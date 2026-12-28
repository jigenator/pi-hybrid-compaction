// Jev through the pi-typesafe library, which owns the key store. One small request per item: packing many
// items into one state made identical items score differently (0.98 alone, 0.29-0.75 among 32).
import { setTimeout as sleep } from "node:timers/promises";
import { classifyError, createTypeSafe, fanOut, noul } from "pi-typesafe";
import { HardFailure, type Judge } from "./pipeline.ts";

/** Attempts in a row without an answer after which the service is taken to be down. */
const BREAKER = 16;
/** How long after the last failure a service taken to be down is asked again, by one request, whether it is back. */
const PROBE_MS = 5_000;
/** How long a request that failed in a way waiting can clear waits before its one other attempt. */
const RETRY_MS = 1_000;
/** The library refuses a request above 65,536 bytes as malformed. One near that size is left unanswered instead. */
const MAX_BYTES = 60_000;

export interface JevJudge extends Judge {
	/** Requests sent, second attempts included. */
	requests: number;
	/** Requests that were sent a second time. */
	retried: number;
	inputTokens: number;
	/** Requests left unanswered, by cause. */
	unanswered: Record<string, number>;
	/** The model that answered, as the service names it. */
	model?: string;
	/** The first refusal Jev will repeat, from the moment a request meets it: nothing more is sent after it. */
	refusal?: HardFailure;
}

/**
 * Make one per compaction: the count of unanswered requests in a row belongs to it, and so does the request cap.
 *
 * A request can fail in two ways. Waiting clears an outage, a timeout or a rate limit: the request is sent once more,
 * and if that fails too it is left unanswered and the pipeline takes the cautious default of the step that asked.
 * After `BREAKER` failed attempts in a row the service is taken to be down. One request then finds out, `PROBE_MS`
 * after the last failure, whether it is back, and the others wait for that one: if it is answered they are all sent,
 * and if not, the rest of that call go unsent. So a burst of errors costs the requests it hit one more attempt and
 * leaves the steps that follow checked, and a dead service costs each step of a compaction one wait and one timeout,
 * not a timeout per request. Waiting does not clear a missing or rejected key, a spending or request cap, or a
 * request the service calls malformed: those throw, because a compaction that went on would look healthy while every
 * answer was missing.
 */
export function jevJudge(options: { concurrency?: number; signal?: AbortSignal; maxRequests?: number; client?: Pick<ReturnType<typeof createTypeSafe>, "evaluate">; retryMs?: number; probeMs?: number } = {}): JevJudge {
	let client: Pick<ReturnType<typeof createTypeSafe>, "evaluate">;
	try {
		client = options.client ?? createTypeSafe({ maxRequests: options.maxRequests ?? 1_000_000 });
	} catch (e) {
		throw new HardFailure(`Jev cannot be used: ${e instanceof Error ? e.message : e}`);
	}
	// One limit for the whole compaction: two of its batches run at once, and each would otherwise have its own pool.
	const limit = options.concurrency ?? 16;
	let free = limit;
	const waiting: (() => void)[] = [];
	const admitted = async <T>(send: () => Promise<T>): Promise<T> => {
		if (free > 0) free--;
		else await new Promise<void>((go) => waiting.push(go));
		try {
			// Once one request is refused for good, none is sent, from this call or another that shares the pool.
			if (judge.refusal) throw judge.refusal;
			return await send();
		} finally {
			const next = waiting.shift();
			if (next) next();
			else free++;
		}
	};
	const retryMs = options.retryMs ?? RETRY_MS;
	const probeMs = options.probeMs ?? PROBE_MS;
	let streak = 0;
	let probeAt = 0;
	/** The request that is finding out whether a service taken to be down is back, for the others to wait on. */
	let probing: Promise<void> | undefined;
	const miss = (cause: string) => void (judge.unanswered[cause] = (judge.unanswered[cause] ?? 0) + 1);
	const judge = (async (requests, during) => {
		// The maker's signal is the user's cancellation and the deadline; the caller's ends this one call.
		const signal = options.signal && during ? AbortSignal.any([options.signal, during]) : (options.signal ?? during);
		const pause = (ms: number) => sleep(Math.max(0, ms), undefined, signal ? { signal } : {}).catch(() => {}); // cut short, the request that follows fails at once
		/** A request of this call found the service still down: the rest of the call are not sent. */
		let gaveUp = false;
		const results = await fanOut(
			requests,
			(r) => admitted(async () => {
				const body = { state: r.state as any, questions: Object.fromEntries(Object.entries(r.questions).map(([k, q]) => [k, noul(q)])) };
				if (Buffer.byteLength(JSON.stringify(body)) > MAX_BYTES) return miss("too large to send");
				let cause: string | undefined;
				for (let attempt = 1; ; attempt++) {
					let found: (() => void) | undefined;
					while (streak >= BREAKER && !found) {
						if (gaveUp) return miss(cause ?? "not sent after repeated failures");
						if (probing) {
							await probing;
							gaveUp = streak >= BREAKER;
						} else {
							probing = new Promise((done) => (found = done));
							await pause(probeAt - Date.now());
						}
					}
					try {
						// Met by another request while this one waited to retry: inside the `try`, so that a request finding
						// out whether the service is back still lets the others waiting on it go.
						if (judge.refusal) throw judge.refusal;
						judge.requests++;
						if (attempt > 1) judge.retried++;
						const value = await client.evaluate(body, signal ? { signal } : {});
						streak = 0;
						judge.inputTokens += value.usage?.input_tokens ?? 0;
						judge.model ??= value.model;
						return Object.fromEntries(Object.entries(value.answers).map(([k, a]: [string, any]) => [k, a.noul as number]));
					} catch (e) {
						if (judge.refusal && e === judge.refusal) throw e; // a rejection with no reason is not the latched refusal
						const d = classifyError(e);
						// One unreadable response is not a broken service; the library calls it permanent only because a retry would not help.
						// A cancelled request is among those thrown: it is nobody's outage.
						if (d.status === "permanent" && d.target !== "response") {
							if (d.target !== "cancelled") judge.refusal ??= new HardFailure(`Jev refused a request and will go on refusing: ${e instanceof Error ? e.message : e}`, "refused");
							throw e;
						}
						if (++streak >= BREAKER) probeAt = Date.now() + probeMs;
						if (found) gaveUp = true;
						const why: string = (e as any)?.code === "http" ? `HTTP ${(e as any).status}` : ((e as any)?.code ?? "error");
						if (attempt > 1 || d.status !== "transient" || gaveUp) return miss(why);
						cause = why;
					} finally {
						if (found) {
							probing = undefined;
							found();
						}
					}
					await pause(retryMs);
				}
			}),
			{ concurrency: limit, ...(signal ? { signal } : {}), stopOn: () => true },
		);
		// Only a failure that waiting will not clear, or a cancellation, leaves a request failed or skipped. A refusal met
		// before the cancellation is said first: the cancellation may be only the cleanup that the refusal set off.
		const failed = results.flatMap((r) => (r.status === "failed" ? [r.error] : []));
		if (judge.refusal && failed.length) throw judge.refusal;
		const fatal = failed.find((e) => (classifyError(e) as { target?: string }).target !== "cancelled") ?? (signal?.aborted ? undefined : failed[0]);
		if (fatal !== undefined) throw new HardFailure(`Jev refused a request and will go on refusing: ${fatal instanceof Error ? fatal.message : fatal}`, "refused");
		signal?.throwIfAborted();
		return results.map((r) => (r.status === "succeeded" ? (r.value ?? undefined) : undefined));
	}) as JevJudge;
	judge.requests = 0;
	judge.retried = 0;
	judge.inputTokens = 0;
	judge.unanswered = {};
	return judge;
}
