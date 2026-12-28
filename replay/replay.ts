// Offline replay: rebuild each real compaction point from a session file and run the hybrid pipeline on it.
// Reads session files only; never writes to them. Sends span excerpts to Jev and the transcript to the chosen models.
//
//   bun replay/replay.ts <session.jsonl> --models openai-codex/gpt-6.3-astra,openai-codex/gpt-6.2-sol [--limit 5] [--reasoning low,medium,high]
//     [--budget 120000] [--from 10] [--seed <chain-dir>]
// Every model runs once per reasoning level, each as its own chain, all in parallel.
// --from N starts at point N from the summary Pi wrote at point N-1, as when the extension is switched on mid-session.
// With --seed it starts from the ledger a saved chain held after point N-1 instead, to re-run a few points after a code change.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { retryAssistantCall } from "@earendil-works/pi-ai";
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { backendFromEnvironment, createTypeSafe, modelFromEnvironment } from "pi-typesafe";
import { findKeys } from "../src/gitleaks.ts";
import { JEV_MODEL, scrubbed, scrubKeys } from "../src/extension.ts";
import { jevJudge } from "../src/judge.ts";
import { type Ledger, render } from "../src/ledger.ts";
import { compactSpan, HardFailure, type Reason } from "../src/pipeline.ts";
import { holds, loadPoints } from "./points.ts";

const args = process.argv.slice(2);
const flag = (name: string, fallback: string) => {
	const i = args.indexOf(`--${name}`);
	return i >= 0 ? args.splice(i, 2)[1] : fallback;
};
const efforts = flag("reasoning", "low").split(",");
const models = flag("models", "openai-codex/gpt-6.3-astra").split(",").flatMap((m) => efforts.map((e) => `${m}@${e}`));
const limit = Number(flag("limit", "999"));
const from = Number(flag("from", "1"));
const budgetChars = Number(flag("budget", "0")) || undefined;
const outRoot = flag("out", "replay/out");
const seed = flag("seed", "");
const file = args[0];
if (!file) throw new Error("usage: bun replay/replay.ts <session.jsonl> [--models a/b,c/d] [--limit n] [--reasoning low]");

// Which code produced a row: a hash over the pipeline's source files and the one the redaction is in, written into every result.
const code = createHash("sha256").update(["gitleaks.ts", "judge.ts", "ledger.ts", "pipeline.ts", "span.ts", "extension.ts"].map((f) => readFileSync(join("src", f), "utf8")).join("\0")).digest("hex").slice(0, 12);
const { points, cwd, branchLength } = loadPoints(file);
console.log(`${basename(file)}: ${branchLength} entries on the active branch, ${points.length} compaction points, cwd ${cwd}, code ${code}`);

// --- Models ------------------------------------------------------------------------------------------------------
const { session } = await createAgentSession({ sessionManager: SessionManager.inMemory() });
await session.bindExtensions({}); // extension providers such as the Antigravity bridge only answer after session start
const runtime = session.modelRuntime;
const lastReply = new Map<string, string>(); // raw reply per chain, saved when a point fails
const lastThinking = new Map<string, { reasoningTokens?: number; thinkingChars: number }>();
function modelOf(spec: string) {
	const [provider, ...rest] = spec.split("@")[0].split("/");
	const model = runtime.getModel(provider, rest.join("/"));
	if (!model) throw new Error(`model not found: ${spec}`);
	return model;
}
function reasonWith(spec: string): Reason {
	const reasoning = spec.split("@")[1];
	const model = modelOf(spec);
	return async (systemPrompt, prompt) => {
		// As live: a provider's passing error is retried inside the attempt (Pi's default retry settings), and only a
		// reply cut short at the output limit earns the compaction its second attempt.
		const r = await retryAssistantCall(() => runtime.completeSimple(model, { systemPrompt, messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] }, { reasoning, cacheRetention: "none", sessionId: session.sessionId } as any), { enabled: true, maxRetries: 3, baseDelayMs: 2000 }, undefined);
		const text = r.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
		lastReply.set(spec, text); // before the check below: a reply cut short is saved as that attempt's, not the point before's
		if (r.stopReason !== "stop") throw new HardFailure(`reasoning model stopped with ${r.stopReason}: ${r.errorMessage ?? ""}`.slice(0, 300), r.stopReason === "length" ? "reply" : undefined);
		// Providers differ in what they report: a token count, the thinking text, or neither.
		lastThinking.set(spec, { reasoningTokens: r.usage?.reasoning, thinkingChars: r.content.reduce((n: number, c: any) => n + (c.type === "thinking" ? (c.thinking?.length ?? 0) : 0), 0) });
		return { text, inputTokens: (r.usage?.input ?? 0) + (r.usage?.cacheRead ?? 0) + (r.usage?.cacheWrite ?? 0), outputTokens: r.usage?.output };
	};
}

// The Jev model the live hook asks, which is the one the thresholds were set on, unless the environment names another.
const backend = backendFromEnvironment();
const jevModel = modelFromEnvironment() ?? (backend === "typesafe" ? JEV_MODEL : undefined);

const recall = (needed: string[], text: string) => (needed.length ? needed.filter((a) => holds(text, a, cwd)).length / needed.length : NaN);
const pct = (x: number) => (Number.isNaN(x) ? "  –" : `${Math.round(x * 100)}%`.padStart(4));

async function runChain(spec: string) {
	const reason = reasonWith(spec);
	const model = modelOf(spec);
	const dir = join(outRoot, basename(file, ".jsonl").slice(-12), spec.replace(/\//g, "_"));
	mkdirSync(dir, { recursive: true });
	let ledger: Ledger | undefined = seed && from > 1 ? JSON.parse(readFileSync(join(seed, `point-${String(from - 1).padStart(2, "0")}.debug.json`), "utf8")).ledger : undefined;
	const rows: any[] = [];
	for (const p of points.slice(from - 1, limit)) {
		const row: any = { model: spec, point: p.n, code, nativeSeconds: p.native.seconds, nativeOut: p.native.outputTokens, nativeProse: p.native.prose.length, nativeTotal: p.native.summary.length, needed: p.needed.length };
		const started = Date.now();
		// One judge per compaction, as live: its count of unanswered requests in a row must not carry into the next point.
		// JEV_POOL caps this when several replays run at once: 130 requests in flight across processes ran without a failure, more is untested.
		const judge = jevJudge({ concurrency: Number(process.env.JEV_POOL) || Math.max(4, Math.floor(48 / models.length)), client: createTypeSafe({ backend, maxRequests: 1_000_000, ...(jevModel ? { model: jevModel } : {}) }) });
		for (let attempt = 1; attempt <= 2 && !row.ok && !row.final; attempt++) try { // a second attempt only for an unusable reply, as live
			lastReply.delete(spec); // an attempt that fails before its reply saves none, not the last one's
			const previousSummary = ledger ? undefined : points[points.indexOf(p) - 1]?.native.summary;
			// Room for the transcript, as live: the context window less the reply, the earlier record as it stands and the rules, at about 3 characters a token.
			const transcriptChars = (model.contextWindow - Math.min(model.maxTokens, 32_000)) * 3 - (ledger ? render({ ...ledger, pathsShown: 0 }).length : (previousSummary?.length ?? 0)) - 10_000;
			// Redacted on the way to Jev as live. Not as live: the file lists come from the span alone, without Pi's own count.
			const redact = scrubKeys((await findKeys([p.entries, previousSummary, ledger && render(ledger)])).keys); // as live, but a gitleaks that fails stops the replay
			const r = await compactSpan({ ledger, previousSummary, entries: p.entries }, { judge: scrubbed(judge, redact), reason }, { cwd, transcriptChars, redact, ...(budgetChars ? { budgetChars } : {}) });
			ledger = r.ledger;
			Object.assign(row, { ok: true, error: undefined, attempts: attempt, effort: spec.split("@")[1], ...lastThinking.get(spec), ...r.stats, jevModel: judge.model, recallHybrid: recall(p.needed, r.summary), recallNative: recall(p.needed, p.native.summary), recallNativeProse: recall(p.needed, p.native.prose) });
			writeFileSync(join(dir, `point-${String(p.n).padStart(2, "0")}.hybrid.md`), r.summary);
			writeFileSync(join(dir, `point-${String(p.n).padStart(2, "0")}.reply.txt`), lastReply.get(spec) ?? ""); // what the model wrote, to read its operations after the fact
			writeFileSync(join(dir, `point-${String(p.n).padStart(2, "0")}.native.md`), p.native.summary);
			writeFileSync(join(dir, `point-${String(p.n).padStart(2, "0")}.debug.json`), JSON.stringify({ ledger: r.ledger, missedByHybrid: p.needed.filter((a) => !holds(r.summary, a, cwd)), missedByNativeProse: p.needed.filter((a) => !holds(p.native.prose, a, cwd)), scores: r.scores }, null, 1));
		} catch (e) {
			if (!(e instanceof HardFailure)) throw e;
			// Live, this is an error and no compaction. The chain stops here: continuing from Pi's summary would mix the two records.
			// Each failed attempt keeps its reason in the row and its reply in a file of its own: a second attempt that
			// succeeds would otherwise leave no trace of the first.
			Object.assign(row, { ok: false, error: e.message, failed: [...(row.failed ?? []), e.message], attempts: attempt, final: e.kind !== "reply" });
			writeFileSync(join(dir, `point-${String(p.n).padStart(2, "0")}.failed-${attempt}.reply.txt`), lastReply.get(spec) ?? "");
		}
		// `ms` and `jevRequests` are of the attempt that succeeded. These are of the point, a failed first attempt included.
		Object.assign(row, { wallSeconds: (Date.now() - started) / 1000, jevSent: judge.requests, jevRetried: judge.retried, jevUnanswered: judge.unanswered });
		rows.push(row);
		writeFileSync(join(dir, "results.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
		console.log(
			row.ok
				? `${spec} #${String(p.n).padStart(2)}  ${(row.ms.total / 1000).toFixed(1).padStart(6)}s${row.attempts > 1 ? ` on attempt ${row.attempts}, ${row.wallSeconds.toFixed(0)}s in all` : ""} (jev ${(row.ms.jev / 1000).toFixed(1)} + reason ${(row.ms.reason / 1000).toFixed(1)} + verify ${(row.ms.verify / 1000).toFixed(1)})  native ${Math.round(p.native.seconds)}s | out ${row.outputTokens} tok (native ${p.native.outputTokens ?? "?"}), wrote ${row.writtenChars} of ${row.targetChars} ch | ops ${row.applied}/${row.ops} rej ${row.rejected.length} miscited ${row.miscited} unanchored ${row.unanchored} jev unanswered ${row.jevMissing} | rules ${row.rules} demoted ${row.demoted.length} lifts ${row.lifted}/${row.lifts} | notes ${row.repaired}/${row.durable}${row.notesCut ? ` (${row.notesCut} cut)` : ""} retired ${row.retiredBudget} | calls e${row.calls.evidence}/r${row.calls.routine}/i${row.calls.inline} | record ${row.summaryChars} ch${row.overBudget ? ` (${row.overBudget} OVER BUDGET)` : ""}, fixed ${row.fixedChars} (native prose ${row.nativeProse}, total ${row.nativeTotal}) | recall hyb ${pct(row.recallHybrid)} nat ${pct(row.recallNative)} prose ${pct(row.recallNativeProse)} of ${row.needed}`
				: `${spec} #${String(p.n).padStart(2)}  FAILED on attempt ${row.attempts}, chain stopped: ${row.error}`,
		);
		if (!row.ok) break;
	}
	return rows;
}

try {
	await Promise.all(models.map(runChain));
} finally {
	session.dispose();
}
process.exit(0);
