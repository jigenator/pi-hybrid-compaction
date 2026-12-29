import { setTimeout as sleep } from "node:timers/promises";
import { type NoulQuestion, type SystemOneRequest, classifyError, createTypeSafe, fanOut, noul } from "pi-typesafe";
import { HardFailure, type Judge } from "./contract.ts";

const BREAKER = 16;
const PROBE_MS = 5_000;
const RETRY_MS = 1_000;
const MAX_BYTES = 60_000;

/** The Jev model the thresholds in pipeline.ts were set on. `PI_TYPESAFE_MODEL` overrides it. */
export const JEV_MODEL = "jev-1.14.0";

export interface ScoreReply {
	model: string;
	answers: Record<string, { noul: number }>;
	usage?: { input_tokens: number | null };
}

export interface JevClient {
	evaluate(request: SystemOneRequest<Record<string, NoulQuestion>>, options: { signal?: AbortSignal }): Promise<ScoreReply>;
}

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
export function jevJudge(options: { concurrency?: number; signal?: AbortSignal; maxRequests?: number; client?: JevClient; retryMs?: number; probeMs?: number } = {}) {
	let client: JevClient;

	try {
		client = options.client ?? createTypeSafe({ maxRequests: options.maxRequests ?? 1_000_000 });
	} catch (e) {
		throw new HardFailure(`Jev cannot be used: ${e instanceof Error ? e.message : e}`);
	}

	const limit = options.concurrency ?? 16;
	let free = limit;
	const waiting: (() => void)[] = [];

	const admitted = async <T>(send: () => Promise<T>) => {
		if (free > 0) free--;
		else await new Promise<void>((go) => waiting.push(go));

		try {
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
	let probing: Promise<void> | undefined;
	const miss = (cause: string) => void (judge.unanswered[cause] = (judge.unanswered[cause] ?? 0) + 1);

	// SAFETY: The callable receives every required counter below, before it can be returned or invoked.
	const judge = (async (requests, during) => {
		const signal = options.signal && during ? AbortSignal.any([options.signal, during]) : (options.signal ?? during);
		const pause = (ms: number) => sleep(Math.max(0, ms), undefined, signal ? { signal } : {}).catch(() => {});
		let gaveUp = false;

		const results = await fanOut(
			requests,
			(r) => admitted(async () => {
				const body = { state: r.state, questions: Object.fromEntries(Object.entries(r.questions).map(([k, q]) => [k, noul(q)])) };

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
						if (judge.refusal) throw judge.refusal;

						judge.requests++;

						if (attempt > 1) judge.retried++;

						const value = await client.evaluate(body, signal ? { signal } : {});

						streak = 0;

						judge.inputTokens += value.usage?.input_tokens ?? 0;
						judge.model ??= value.model;

						return Object.fromEntries(Object.entries(value.answers).map(([k, a]) => [k, a.noul]));
					} catch (e) {
						if (judge.refusal && e === judge.refusal) throw e;

						const d = classifyError(e);

						if (d.status === "permanent" && d.target !== "response") {
							if (d.target !== "cancelled") judge.refusal ??= new HardFailure(`Jev refused a request and will go on refusing: ${e instanceof Error ? e.message : e}`, "refused");

							throw e;
						}

						if (++streak >= BREAKER) probeAt = Date.now() + probeMs;

						if (found) gaveUp = true;

						// SAFETY: Only the diagnostic bucket uses optional provider fields; classifyError above controls retry and refusal.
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
			{ concurrency: limit, ...(signal && { signal }), stopOn: () => true },
		);

		const failed = results.flatMap((r) => (r.status === "failed" ? [r.error] : []));

		if (judge.refusal && failed.length) throw judge.refusal;

		const fatal = failed.find((e) => {
			const disposition = classifyError(e);

			return !("target" in disposition) || disposition.target !== "cancelled";
		}) ?? (signal?.aborted ? undefined : failed[0]);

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
