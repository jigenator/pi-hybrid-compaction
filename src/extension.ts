import type { JsonValue } from "pi-typesafe";
import { isBoolean, isNumber, isObject, isText } from "./guards.ts";
import { clampThinkingLevel, retryAssistantCall, uuidv7 } from "@earendil-works/pi-ai";
import { buildSessionProjection, estimateTokens, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent, type SessionBeforeCompactResult } from "@earendil-works/pi-coding-agent";
import { authState, backendFromEnvironment, backendHost, createTypeSafe, describeAuth, modelFromEnvironment } from "pi-typesafe";
import { findKeys } from "./gitleaks.ts";
import { type JevJudge, jevJudge } from "./judge.ts";
import { HEADER, isPath, KINDS, type Ledger, PATHS_KEPT, PATHS_SHOWN, plainPath, render } from "./ledger.ts";
import { compactSpan, DEFAULTS, HardFailure, type Judge, MIN_TARGET, type Reason } from "./pipeline.ts";

const BUDGET_SHARE = 0.2;
/** The Jev model the thresholds in pipeline.ts were set on. `PI_TYPESAFE_MODEL` overrides it. */
export const JEV_MODEL = "jev-1.14.0";
const MAX_JEV_REQUESTS = 20_000;
const JEV_POOL = 24;
const DEADLINE_MS = 15 * 60_000;
const MAX_FAILURES = 3;
const WAIT_MS = 3 * 60_000;
const STOPPED_RETRY_MS = 30 * 60_000;
const BRIDGED = ["antigravity"];
const unserved = (m: { provider: string; api?: string; contextWindow: number }): string | undefined =>
	BRIDGED.includes(m.provider) ? "is served by a bridge that hands its model only the start of a record"
	: m.api === "pi-virtual" || !(m.contextWindow > 0) ? "is a virtual model or states no context window, and a record is sized by one model's window"
	: undefined;
const KEY = "hybrid-compaction";
const EXITS = "/compact tries again now; /hybrid-compaction native compacts once with Pi's own summarizer, which rewrites the record as prose.";

type Level = "info" | "warning" | "error";
const count = (n: number, one: string) => `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;
const pick = (ctx: ExtensionContext, named: string | undefined) => {
	if (!named) return ctx.model;
	const [provider, ...id] = named.split("/");
	return ctx.modelRegistry.find(provider, id.join("/"));
};
const missing = (named: string | undefined) => `the model named in the hybridCompaction setting, ${named}, is not available`;
type JevClient = NonNullable<NonNullable<Parameters<typeof jevJudge>[0]>["client"]>;

const SECRETS: [RegExp, string | ((match: string, ...groups: string[]) => string)][] = [
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]{0,8000}?-----END [A-Z ]*PRIVATE KEY-----|(?:(?:\s|\\[nr])*[A-Za-z0-9+/=]{16,})*)/g, "[private key removed]"],
	[/\b(?:sk-[\w-]{20,}|[sr]k_(?:live|test)_\w{16,}|gh[pousr]_\w{30,}|github_pat_\w{30,}|glpat-[\w-]{20,}|npm_\w{36}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{35})|(?<![\w-])(?:eyJ[\w-]{10,}\.[\w-]{10,}|[MNO][\w-]{23,27}\.[\w-]{6})\.[\w-]{10,}|\bhttps:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[\w/-]+/g, "[secret removed]"],
	[/\b(bearer\s+)[\w.~+/-]{16,}=*/gi, "$1[secret removed]"],
	[/\b([Bb][Aa][Ss][Ii][Cc]\s+)(?=[a-z]{0,200}[A-Z0-9+/][a-z]{0,200}[A-Z0-9+/=])[A-Za-z0-9+/]{8,}={0,2}(?![\w.~-])/g, "$1[secret removed]"],
	[/\b([a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@]*:)[^\s/@]+@/gi, "$1[secret removed]@"],
	[/((?:api[_-]?key|secret|token(?!s|iz)|passw(?:or)?d)\w{0,60}["']?\s*[:=]\s*["']?)(?=[^\s"',;]{0,200}\d)(?!\d+(?:[\s"',;]|$))[^\s"',;]{8,}/gi, "$1[secret removed]"],
	[/(passw(?:or)?d\w{0,30}["']?\s*[:=]\s*")(?=((?:[^"\\\n]+|\\.)*))\2(?=")/gi, (m: string, name: string, value: string) => (value.length >= 6 ? `${name}[secret removed]` : m)],
	[/(passw(?:or)?d\w{0,30}["']?\s*[:=]\s*')(?=((?:[^'\\\n]+|\\.)*))\2(?=')/gi, (m: string, name: string, value: string) => (value.length >= 6 ? `${name}[secret removed]` : m)],
	[/\b([A-Z_]{0,40}PASSW(?:OR)?D[A-Z_]{0,40}=)[^\s"']{6,}/g, "$1[secret removed]"],
	[/\b(?!git@[\w.-]+:)[\w.+-]{1,64}@[\w-]+(?:\.[\w-]+)*\.(?!(?:png|jpe?g|gif|svg|webp|avif|ico|pdf|js|mjs|ts|tsx|jsx|json|css|html?|md|txt)\b)[A-Za-z]{2,}\b/g, "[e-mail address removed]"],
];
export const scrub = (text: string): string => SECRETS.reduce((t, [pattern, to]) => t.replace(pattern, to as string), text);
/**
 * `scrub`, and then the keys gitleaks found in this span are blanked wherever they stand. In that order: a blank has a
 * space in it, and put first into `scheme://key:password@host` it would hide the password from its rule.
 */
export function scrubKeys(keys: string[]): (text: string) => string {
	const any = keys.length ? new RegExp(keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : undefined;
	return (text) => (any ? scrub(text).replace(any, "[secret removed]") : scrub(text));
}
function scrubAll(v: Record<string, JsonValue>, redact: typeof scrub): Record<string, JsonValue>;
function scrubAll(v: JsonValue, redact: typeof scrub): JsonValue;
function scrubAll(v: JsonValue, redact: typeof scrub): JsonValue {
	return isText(v) ? redact(v) : Array.isArray(v) ? v.map((x) => scrubAll(x, redact)) : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubAll(x, redact)])) : v;
}
export const scrubbed = (judge: Judge, redact = scrub): Judge =>
	Object.defineProperty((requests: Parameters<Judge>[0], signal?: AbortSignal) => judge(requests.map((r) => ({ ...r, state: scrubAll(r.state, redact) })), signal), "refusal", { get: () => judge.refusal });

/**
 * The version of `render` a record was written with, stored beside its ledger, and raised with every change to what a
 * ledger renders as. A record is continued only when it is held to the exact text it renders as: this format, and
 * format 2, which the first installed copy wrote. Format 1 was written only by replays.
 */
export const FORMAT = 3;

/**
 * The ledger an earlier compaction stored, checked before it is built on: a session file can be edited, cut short or
 * written by another version of this code. It must be whole, and it must be the ledger of `summary`, the record the
 * agent has been reading: rendered, it gives that text again. A record of another format, or of none, is refused.
 */
export function readLedger(details: { ledger?: unknown; format?: unknown } | undefined, summary: string | undefined): Ledger {
	const l = details?.ledger;
	const format = details?.format;
	if (isNumber(format) && Number.isSafeInteger(format) && format > FORMAT) throw new HardFailure(`the record in this session was written in format ${format}, which this copy of hybrid compaction (format ${FORMAT}) cannot read`);
	const whole = (n: unknown): n is number => isNumber(n) && Number.isSafeInteger(n) && n >= 0 && n < 2 ** 40;
	const maybe = <T>(v: T | undefined, is: (v: T) => boolean) => v === undefined || is(v);
	const valid = (l: unknown): l is Ledger => {
		if (!isObject(l) || !("v" in l) || l.v !== 1 || !("seq" in l) || !whole(l.seq) || !("nextId" in l) || !whole(l.nextId) || l.nextId < 1 || !("retired" in l) || !whole(l.retired)) return false;
		const { seq, nextId } = l;
		const paths = "paths" in l ? l.paths : undefined;
		return (!("usersOmitted" in l) || maybe(l.usersOmitted, whole)) && (!("lastSaid" in l) || maybe(l.lastSaid, isText))
			&& "items" in l && Array.isArray(l.items) && "users" in l && Array.isArray(l.users)
			&& "modified" in l && Array.isArray(l.modified) && "read" in l && Array.isArray(l.read)
			&& l.items.every((i: any) =>
				isText(i?.id) && /^[a-z][1-9]\d*$/.test(i.id) && Number(i.id.slice(1)) < nextId && KINDS.includes(i.kind) && isText(i.text) && Array.isArray(i.src) && i.src.every(isText)
				&& whole(i.seq) && i.seq <= seq && maybe(i.status, (v) => v === "passed" || v === "failed" || v === "unverified") && maybe(i.legacy, (v) => v === true) && !(i.legacy && i.src.length))
			&& new Set(l.items.map((i: any) => i.id)).size === l.items.length
			&& l.users.every((u: any) => isText(u?.id) && isText(u.text) && maybe(u.seq, (n) => whole(n) && n <= seq) && maybe(u.agent, isText) && maybe(u.asked, isText))
			&& new Set(l.users.map((u: any) => u.id)).size === l.users.length
			&& l.users.every((u, n, users) => !n || (u.seq ?? 0) >= (users[n - 1].seq ?? 0))
			&& [...l.modified, ...l.read].every(isText)
			&& (format === 2 ? paths === undefined : (!("pathsShown" in l) || maybe(l.pathsShown, (v) => whole(v) && v <= Math.min(PATHS_SHOWN, Array.isArray(paths) ? paths.length : 0))) && maybe(paths, (v) => Array.isArray(v) && v.length <= PATHS_KEPT && v.every((p: any) => isPath(p?.path) && whole(p.n) && p.n >= 1 && whole(p.seq) && p.seq <= seq && maybe(p.out, (o) => o === true)) && new Set(v.map((p: any) => p.path)).size === v.length));
	};
	if (!valid(l) || (format !== FORMAT && format !== 2)) throw new HardFailure("the ledger of the record in this session is missing, damaged or from another version, so the record cannot be continued");
	if (render(l) !== summary) throw new HardFailure("the ledger stored with the record in this session does not give that record when rendered: one of them was changed, or another version wrote them. The record cannot be continued");
	return l;
}

function handOver(event: SessionBeforeCompactEvent): number {
	let left = 0;
	try {
		const last: any = event.branchEntries.findLast((e) => e.type === "compaction");
		const ledger = last?.fromHook === true && last.details?.hybrid != null ? last.details.ledger : undefined;
		const names = (list: JsonValue | undefined): string[] => (Array.isArray(list) ? list.filter((p): p is string => isText(p) && (plainPath(p) || (left++, false))) : []);
		for (const p of names(ledger?.modified)) event.preparation.fileOps.edited.add(p);
		for (const p of names(ledger?.read)) event.preparation.fileOps.read.add(p);
	} catch {}
	return left;
}
const leftOut = (ctx: ExtensionContext, left: number) =>
	left && ctx.hasUI && ctx.ui.notify(`${left === 1 ? "1 file name" : `${left} file names`} of the record ${left === 1 ? "was" : "were"} left out of Pi's own file lists: Pi writes names as they are, and ${left === 1 ? "this one" : "these"} could pass for a heading or a user's message.`, "warning");

const addUsage = (a: any, b: any): any =>
	isNumber(a) || isNumber(b) ? (a ?? 0) + (b ?? 0)
	: isBoolean(a) || isBoolean(b) ? a === true && b === true
	: a && b ? Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [k, addUsage(a[k], b[k])]))
	: (a ?? b);

/** `deps` is for the drills: a stand-in for Jev, another command for gitleaks, and short waits. */
export function install(pi: ExtensionAPI, deps: { client?: JevClient; gitleaks?: string; deadlineMs?: number; waitMs?: number; stoppedRetryMs?: number } = {}) {
	let failures = 0;
	let failedAt = 0;
	let stopped: string | undefined;
	let reminded = 0;
	let nativeOnce = false;
	let handed: { summary: string; report: [string, Level][] } | undefined;
	let lastReport = "";
	const deadlineMs = deps.deadlineMs ?? DEADLINE_MS;
	const waitMs = deps.waitMs ?? WAIT_MS;
	const stoppedRetryMs = deps.stoppedRetryMs ?? STOPPED_RETRY_MS;
	const every = `${Math.round(stoppedRetryMs / 60_000)} minutes`;
	const standsDown = (ctx: ExtensionContext, named: string | undefined) => [ctx.model, pick(ctx, named)].flatMap((m) => (m && unserved(m) ? [`${m.provider}/${m.id} ${unserved(m)}`] : []))[0];

	const config = () => {
		const settings = pi.getSettings();
		const raw = "hybridCompaction" in settings ? settings.hybridCompaction : undefined;
		const c = isObject(raw) ? raw : {};
		return { enabled: "enabled" in c && c.enabled === true, model: "model" in c && isText(c.model) && c.model ? c.model : undefined, reasoning: "reasoning" in c && isText(c.reasoning) ? c.reasoning : "medium" };
	};

	type JudgeRef = { judge?: JevJudge };
	async function answer(event: SessionBeforeCompactEvent, ctx: ExtensionContext, signal: AbortSignal, seen: JudgeRef = {}): Promise<SessionBeforeCompactResult | undefined> {
		handed = undefined;
		const cfg = config();
		const native = event.reason === "manual" && nativeOnce;
		if (native) nativeOnce = false;
		if (native || !cfg.enabled || !ctx.hasUI) return void leftOut(ctx, handOver(event));
		const down = standsDown(ctx, cfg.model);
		if (down) {
			leftOut(ctx, handOver(event));
			ctx.ui.notify(`Compacting with Pi's own summarizer, not the hybrid: ${down}.`, "info");
			return;
		}
		if (event.reason !== "manual" && stopped && Date.now() - failedAt < stoppedRetryMs) {
			if (Date.now() - reminded > waitMs) {
				reminded = Date.now();
				ctx.ui.notify(`Automatic compaction is off after ${failures} failed hybrid compactions, the last: ${stopped}. It is tried again every ${every}. ${EXITS}`, "warning");
			}
			return { cancel: true };
		}
		if (event.reason === "threshold" && failures && !stopped && Date.now() - failedAt < waitMs) return { cancel: true };

		const started = Date.now();
		const { preparation } = event;
		const session = ctx.model;
		if (!session) throw new HardFailure("no model is selected");
		const model = pick(ctx, cfg.model);
		if (!model) throw new HardFailure(missing(cfg.model));
		const level = clampThinkingLevel(model, cfg.reasoning as any);
		const name = `${model.provider}/${model.id}`;

		const projected = buildSessionProjection(event.branchEntries).entries;
		const prev = projected.findIndex((p) => p.sourceEntry.type === "compaction" && p.messages.length > 0);
		const end = projected.findIndex((p) => p.sourceEntry.id === preparation.firstKeptEntryId);
		const entries = projected
			.slice(prev + 1, Math.max(end, 0))
			.map((p) => ({ id: p.sourceEntry.id, messages: p.sourceEntry.type === "compaction" ? [] : p.messages.filter((m) => m.role !== "system") }))
			.filter((e) => e.messages.length);
		const mine = entries.flatMap((e) => e.messages);
		const pis: any[] = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
		if (end < 0 || mine.length !== pis.length || mine.some((m, i) => m !== pis[i] && JSON.stringify(m) !== JSON.stringify(pis[i]))) throw new HardFailure("the span rebuilt from the session is not the one Pi prepared");

		const last: any = prev >= 0 ? projected[prev].sourceEntry : undefined;
		const ours = last?.fromHook === true && (last.details?.hybrid != null || (isText(last.summary) && last.summary.startsWith(HEADER)));
		const ops = preparation.fileOps;
		const files = { modified: [...(ops?.edited ?? []), ...(ops?.written ?? [])], read: [...(ops?.read ?? [])] };
		const input = { entries, files, ...(ours ? { ledger: readLedger(last.details?.hybrid != null ? last.details : undefined, last.summary) } : { previousSummary: preparation.previousSummary }) };

		const threshold = session.contextWindow - preparation.settings.reserveTokens;
		const budgetChars = threshold > 0 ? Math.round(threshold * BUDGET_SHARE * 4) : DEFAULTS.budgetChars;
		const prior = ("ledger" in input ? render({ ...input.ledger, pathsShown: 0 }).length : preparation.previousSummary?.length) ?? 0;
		const transcriptChars = (model.contextWindow - Math.min(model.maxTokens, 32_000)) * 3 - prior - 10_000 - (event.customInstructions?.length ?? 0);
		if (transcriptChars < 20_000) throw new HardFailure(`${name} has too small a context window (${model.contextWindow} tokens) to compact this session${prior ? `, whose record takes ${count(prior, "character")} of it` : ""}`);

		let usage: any;
		const retry = { enabled: true, maxRetries: 3, baseDelayMs: 2000, ...pi.getSettings().retry };
		const reason: Reason = async (systemPrompt, prompt) => {
			const options = { signal: event.signal, cacheRetention: "none" as const, sessionId: uuidv7(), ...(level !== "off" && { reasoning: level }) };
			const context = { systemPrompt, messages: [{ role: "user" as const, content: [{ type: "text" as const, text: prompt }], timestamp: Date.now() }] };
			const r = await retryAssistantCall(() => {
				if (seen.judge?.refusal) throw seen.judge.refusal;
				return ctx.modelRegistry.streamSimple(model, context, options).result();
			}, retry, signal);
			usage = usage ? addUsage(usage, r.usage) : r.usage;
			if (r.stopReason === "aborted") signal.throwIfAborted();
			if (r.stopReason !== "stop") throw new HardFailure(`the reasoning model (${name}) stopped with ${r.stopReason}${r.errorMessage ? `: ${r.errorMessage}` : ""}`.slice(0, 400), r.stopReason === "length" ? "reply" : undefined);
			return { text: r.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join(""), inputTokens: (r.usage?.input ?? 0) + (r.usage?.cacheRead ?? 0) + (r.usage?.cacheWrite ?? 0), outputTokens: r.usage?.output };
		};
		const backend = backendFromEnvironment();
		const auth = deps.client ? undefined : authState({ backend });
		if (auth && !auth.usable) throw new HardFailure(`Jev cannot answer (${describeAuth(auth).text})`);
		const jevModel = modelFromEnvironment() ?? (backend === "typesafe" ? JEV_MODEL : undefined);
		const judge = (seen.judge = jevJudge({ signal, concurrency: JEV_POOL, client: deps.client ?? createTypeSafe({ backend, maxRequests: MAX_JEV_REQUESTS, ...(jevModel && { model: jevModel }) }) }));

		let unscanned: string | undefined;
		const { keys, rules } = await findKeys([entries, preparation.previousSummary, last?.summary, event.customInstructions], signal, deps.gitleaks).catch((e: Error) => ((unscanned = e.message), { keys: [], rules: [] }));
		signal.throwIfAborted();
		const redact = scrubKeys(keys);

		for (let attempt = 1; ; attempt++) {
			let r: Awaited<ReturnType<typeof compactSpan>>;
			try {
				r = await compactSpan(input, { judge: scrubbed(judge, redact), reason }, { cwd: ctx.cwd, signal, budgetChars, transcriptChars, redact, ...(event.customInstructions && { focus: event.customInstructions }) });
			} catch (e) {
				if (attempt === 1 && !signal.aborted && e instanceof HardFailure && e.kind === "reply") continue;
				throw e;
			}
			signal.throwIfAborted();
			readLedger({ format: FORMAT, ledger: r.ledger }, r.summary);
			if (!ctx.sessionManager.getBranch().some((e) => e.id === event.branchEntries.at(-1)?.id)) throw new HardFailure("the session moved to another branch while it was being compacted");

			const s = r.stats;
			const kept = projected.slice(end).flatMap((p) => p.messages).reduce((n, m) => n + estimateTokens(m), 0);
			const after = Math.ceil((r.summary.length + ctx.getSystemPrompt().length) / 4) + kept;
			const missed = Object.entries(judge.unanswered);
			const report: [string, Level][] = [[
				`Hybrid compaction ${r.ledger.seq}: ${Math.round((Date.now() - started) / 1000)} s with ${name} (reasoning ${level})${attempt > 1 ? ", on the second attempt" : ""}. ${s.applied} of ${count(s.ops, "operation")} applied, ${count(s.repaired, "note")} added`
				+ `${s.retiredBudget ? `, ${count(s.retiredBudget, "old item")} retired` : ""}${s.demoted.length ? `, ${count(s.demoted.length, "rule")} kept as ${s.demoted.length === 1 ? "a decision" : "decisions"} for want of the user's word` : ""}`
				+ `${s.lifts ? `, the user's words judged to lift a goal or constraint in ${s.lifted} of ${count(s.lifts, "check")}` : ""}. The record is ${count(s.summaryChars, "character")}.`
				+ `${rules.length ? ` gitleaks blanked what looks like a key (${rules.join(", ")}); a goal or rule that names it is kept as a decision.` : ""}`,
				"info",
			]];
			if (unscanned) report.push([`gitleaks did not look for keys in this span: ${unscanned}. Only the built-in shapes were blanked on the way to Jev.`, "warning"]);
			if (missed.length) report.push([`Jev left ${count(missed.reduce((n, [, k]) => n + k, 0), "request")} unanswered (${missed.map(([why, k]) => `${why}: ${k}`).join(", ")}), so this record was written with less checking than usual.`, "warning"]);
			if (judge.model && judge.model !== JEV_MODEL) report.push([`Jev answered as ${judge.model}; the thresholds were set on ${JEV_MODEL}.`, "warning"]);
			if (s.targetChars >= MIN_TARGET && s.writtenChars < s.targetChars / 2) report.push([`${name} wrote ${count(s.writtenChars, "character")} about this span where about ${s.targetChars.toLocaleString("en-US")} were asked for, so the record may leave out some of its work. A higher reasoning level, or another model, writes more.`, "warning"]);
			if (s.notesCut) report.push([`${count(s.notesCut, "statement")} of the agent's own that the record does not hold ${s.notesCut === 1 ? "was" : "were"} left out: this compaction's notes had reached their share of the record, or would have made it no smaller than what it replaces.`, "warning"]);
			if (s.overBudget) report.push([`The record is ${count(s.overBudget, "character")} over its budget of ${budgetChars.toLocaleString("en-US")}: what never leaves it (user messages, goals, constraints, open items, file lists) takes ${s.fixedChars.toLocaleString("en-US")}.`, "warning"]);
			else if (s.fixedChars > budgetChars / 2) report.push([`What never leaves the record (user messages, goals, constraints, open items, file lists) takes ${s.fixedChars.toLocaleString("en-US")} of its ${budgetChars.toLocaleString("en-US")} characters, so older decisions, state and notes leave it sooner. /hybrid-compaction native rewrites the record as prose.`, "warning"]);
			if (threshold > 0 && after > threshold) report.push([`The context is still above the compaction threshold: about ${after.toLocaleString("en-US")} tokens (${kept.toLocaleString("en-US")} of them kept messages) against ${threshold.toLocaleString("en-US")}. A model with a larger context window, or /tree to an earlier point, is the way out.`, "warning"]);
			handed = { summary: r.summary, report };
			return {
				compaction: {
					summary: r.summary,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					...(usage && { usage }),
					details: { format: FORMAT, ledger: r.ledger, hybrid: { model: name, reasoning: level, attempts: attempt, budgetChars, jev: { host: backendHost(backend), model: judge.model, requests: judge.requests, retried: judge.retried, unanswered: judge.unanswered }, stats: { ...s, rejected: s.rejected.length, demoted: s.demoted.length } } },
				},
			};
		}
	}

	pi.on("session_before_compact", async (event, ctx) => {
		const late = new AbortController();
		const timer = setTimeout(() => late.abort(), deadlineMs);
		const deadline = late.signal;
		const seen: JudgeRef = {};
		try {
			const work = answer(event, ctx, AbortSignal.any([event.signal, deadline]), seen);
			return await Promise.race([work, new Promise<never>((_, fail) => deadline.addEventListener("abort", () => fail(deadline.reason), { once: true }))]);
		} catch (e) {
			try {
				if (event.signal.aborted) return { cancel: true };
				const refusal = seen.judge?.refusal;
				const why = refusal ? refusal.message.replace(/\.+$/, "") : deadline.aborted ? `it had not finished after ${Math.round(deadlineMs / 60_000)} minutes` : (e instanceof Error ? e.message : String(e)).replace(/\.+$/, "");
				if (e instanceof HardFailure && e.kind === "gain" && event.reason === "manual") ctx.ui.notify(`Not compacted: ${why}.`, "info");
				else {
					failures++;
					failedAt = reminded = Date.now();
					const said = `no compaction was recorded${event.willRetry ? " and the turn that overflowed was not retried" : ""}`;
					const goal = pi.getCommands().some((c) => c.name === "goal") ? " A Goal that was running is paused by this: /goal resume continues it." : "";
					if (failures < MAX_FAILURES) ctx.ui.notify(`Hybrid compaction failed, ${said}: ${why}.\nThe next automatic compaction tries again, no sooner than ${Math.round(waitMs / 60_000)} minutes from now. ${EXITS}${goal}`, "error");
					else {
						stopped = why;
						ctx.ui.setStatus(KEY, "compaction stopped · /hybrid-compaction");
						ctx.ui.notify(`Hybrid compaction failed ${failures} times in a row, ${said}. The last failure: ${why}.\nAutomatic compaction is off until you act, but for one attempt every ${every}. ${EXITS}${goal}`, "error");
					}
				}
			} catch {}
			return { cancel: true };
		} finally {
			clearTimeout(timer);
		}
	});

	const clear = (ctx: ExtensionContext) => {
		failures = 0;
		stopped = undefined;
		ctx.ui.setStatus(KEY, undefined);
	};

	pi.on("session_compact", (event, ctx) => {
		clear(ctx);
		const mine = handed;
		handed = undefined;
		if (!mine) return;
		const report: [string, Level][] = event.compactionEntry.summary === mine.summary ? mine.report : [["Another extension's compaction took the place of the hybrid record. The next hybrid compaction will start over from that summary.", "warning"]];
		lastReport = report.map(([text]) => text).join("\n");
		setTimeout(() => {
			try {
				for (const [text, level] of report) ctx.ui.notify(text, level);
			} catch {}
		}, 300).unref?.();
	});

	pi.on("model_select", (_event, ctx) => {
		if (failures) clear(ctx);
	});

	const describe = (ctx: ExtensionContext): [string, Level] => {
		try {
			const cfg = config();
			if (!cfg.enabled) return [`Hybrid compaction is off. It is turned on with "hybridCompaction": { "enabled": true } in settings.json, which a running session reads again at /reload.`, "info"];
			if (cfg.model && !pick(ctx, cfg.model)) return [`Hybrid compaction cannot run: ${missing(cfg.model)}.`, "warning"];
			const down = standsDown(ctx, cfg.model);
			if (down) return [`Hybrid compaction stands down, and Pi compacts with its own summarizer: ${down}.`, "info"];
			const backend = backendFromEnvironment();
			const auth = describeAuth(authState({ backend }));
			const model = cfg.model ?? `the session's model${ctx.model ? `, now ${ctx.model.provider}/${ctx.model.id}` : ""}`;
			return [
				`Hybrid compaction is on. Each compaction sends excerpts of this session to ${backendHost(backend)} (Jev) and the reduced transcript to ${model}.`
				+ (auth.level === "error" ? `\nJev cannot answer as things stand (${auth.text}); a compaction will stop with that error.` : "")
				+ (stopped ? `\nAutomatic compaction is off after ${failures} failures in a row, the last: ${stopped}. It is tried again every ${every}. ${EXITS}` : failures ? `\nThe last ${failures === 1 ? "compaction" : `${failures} compactions`} failed; the next automatic one tries again. ${EXITS}` : "")
				+ (lastReport ? `\nLast: ${lastReport}` : ""),
				auth.level === "error" || failures ? "warning" : "info",
			];
		} catch (e) {
			return [`Hybrid compaction cannot run: ${e instanceof Error ? e.message : e}`, "warning"];
		}
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.hasUI && config().enabled) ctx.ui.notify(...describe(ctx));
	});

	pi.registerCommand("hybrid-compaction", {
		description: "Hybrid compaction: show its state, or `native` to compact once with Pi's own summarizer",
		handler: async (args, ctx) => {
			const [word, ...rest] = args.trim().split(/\s+/);
			if (word !== "native") return ctx.ui.notify(...describe(ctx));
			nativeOnce = true;
			try {
				ctx.compact({ customInstructions: rest.join(" ") || undefined, onError: () => void (nativeOnce = false) });
			} catch (e) {
				nativeOnce = false;
				throw e;
			}
		},
	});
}

export default (pi: ExtensionAPI) => install(pi);
