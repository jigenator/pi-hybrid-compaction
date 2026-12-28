// The live hook: Pi's `session_before_compact`, answered by the hybrid pipeline.
//
// Off until settings.json holds  "hybridCompaction": { "enabled": true }.  A project's own .pi/settings.json can set
// it to false to stand the extension down there. A session that is already running reads its settings from memory:
// it takes a change to the file, in either direction, at /reload. Optional beside it: "model": "provider/id" for the reasoning model
// (default: the session's own) and "reasoning": its effort (default "medium", the level the replays ran at). A level
// the model does not have becomes the nearest it has, and a misspelt one the lowest, by Pi's own rule; each
// compaction's report names the level that was used.
// While it is on, each compaction sends excerpts of the session to the Jev host and the reduced transcript to the
// reasoning model's provider; the session start says so and names both. A print or JSON run has nobody to read an
// error, so there Pi compacts as it always has. It does so too while the session's model or the reasoning model is
// one a record cannot be made for (`unserved`): one served by a bridge that hands its model only the start of a
// record, a virtual model, or one that states no context window.
//
// Load it after the other extensions, as the last package in settings.json: Pi calls this event's handlers in load
// order and the last answer wins, a handler that cancels (a goal out of budget) should do so before a model is paid
// for, and the model bridges mark Pi's signal as this session's summary call in their own handlers of this event.
//
// It never falls back to Pi's own compaction. A failure is shown with its reason and no compaction is recorded. The
// next automatic compaction tries again, and after `MAX_FAILURES` in a row automatic compaction stays off, but for
// one attempt every `STOPPED_RETRY_MS`, until the user acts: /compact tries again, /hybrid-compaction native compacts
// once with Pi's own summarizer, and choosing another model lifts the stop as well.
import { clampThinkingLevel, retryAssistantCall, uuidv7 } from "@earendil-works/pi-ai";
import { buildSessionProjection, estimateTokens, type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent, type SessionBeforeCompactResult } from "@earendil-works/pi-coding-agent";
import { authState, backendFromEnvironment, backendHost, createTypeSafe, describeAuth, modelFromEnvironment } from "pi-typesafe";
import { findKeys } from "./gitleaks.ts";
import { type JevJudge, jevJudge } from "./judge.ts";
import { HEADER, isPath, KINDS, type Ledger, PATHS_KEPT, PATHS_SHOWN, plainPath, render } from "./ledger.ts";
import { compactSpan, DEFAULTS, HardFailure, type Judge, MIN_TARGET, type Reason } from "./pipeline.ts";

/**
 * The record's share of the context a session compacts at, counted as Pi counts context: 4 characters a token. For a
 * session that compacts at 200,000 tokens this is 160,000 characters. At 0.15 a replayed session retired 80 items over
 * ten compactions, and most of the facts its record had lost by the end were in items no longer there.
 */
const BUDGET_SHARE = 0.2;
/** The Jev model the thresholds in pipeline.ts were set on. `PI_TYPESAFE_MODEL` overrides it. */
export const JEV_MODEL = "jev-1.14.0";
/** Requests one compaction may send to Jev; reaching it is a failure. The largest replayed compaction sent 1,404. */
const MAX_JEV_REQUESTS = 20_000;
/** Jev requests in flight. The replays ran 24 a chain, several chains at once, without a refusal. */
const JEV_POOL = 24;
/**
 * Both attempts of a compaction must finish within this. The slowest replayed compaction took 156 seconds, both
 * attempts counted. It stops Jev's requests where they are. A reasoning call in flight cannot be stopped from here:
 * it carries Pi's own signal and no other (see `reason` below). The handler stops waiting for it and the compaction
 * fails; whatever the call returns later is thrown away, and until then it stays open at its provider.
 */
const DEADLINE_MS = 15 * 60_000;
/** Failures in a row after which automatic compaction stops until the user acts. */
const MAX_FAILURES = 3;
/**
 * After a failure, an automatic compaction is not tried again sooner than this, and a stopped session is told why at
 * most this often: Pi asks for a compaction before every response while the context is over its threshold.
 */
const WAIT_MS = 3 * 60_000;
/**
 * While automatic compaction is stopped, one is tried all the same this often. A session that nobody is watching, in a
 * pane or behind an RPC client, would otherwise never compact again.
 */
const STOPPED_RETRY_MS = 30 * 60_000;
/**
 * Providers the record cannot be handed to whole. The Antigravity bridge passes its model the first 24,000 characters
 * of a compaction summary by default (`DEFAULT_ACP_DIGEST_MAX_CHARS` in version 1.23.3), and a record puts its goal,
 * state and next steps after the quoted user messages: of two replayed records of 146,542 and 221,622 characters the
 * model would have been handed the state and next steps of neither, and the goal of one. While the session's model
 * or the reasoning model is one of these, Pi compacts as it always has.
 */
const BRIDGED = ["antigravity"];
/**
 * Why no record is made while `m` is the session's model or the reasoning model, if none is. Besides `BRIDGED`: the
 * record's size and the transcript's are set from one model's context window, and a virtual model (`VIRTUAL_MODEL_API`
 * in Pi) is routed to another model at each request, with a window of its own.
 */
const unserved = (m: { provider: string; api?: string; contextWindow: number }): string | undefined =>
	BRIDGED.includes(m.provider) ? "is served by a bridge that hands its model only the start of a record"
	: m.api === "pi-virtual" || !(m.contextWindow > 0) ? "is a virtual model or states no context window, and a record is sized by one model's window"
	: undefined;
const KEY = "hybrid-compaction";
const EXITS = "/compact tries again now; /hybrid-compaction native compacts once with Pi's own summarizer, which rewrites the record as prose.";

type Level = "info" | "warning" | "error";
const count = (n: number, one: string) => `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;
/** The reasoning model: the one the setting names, else the session's own. */
const pick = (ctx: ExtensionContext, named: string | undefined) => {
	if (!named) return ctx.model;
	const [provider, ...id] = named.split("/");
	return ctx.modelRegistry.find(provider, id.join("/"));
};
const missing = (named: string | undefined) => `the model named in the hybridCompaction setting, ${named}, is not available`;
type JevClient = NonNullable<NonNullable<Parameters<typeof jevJudge>[0]>["client"]>;

/**
 * Jev is a second outside service the session's text goes to. What is shaped like a credential or an e-mail address is
 * blanked on the way there: in the pipeline before a text is cut or split (`redact`), since half a credential cannot
 * be recognized, and once more on every request as it leaves. The reasoning model reads the transcript as the
 * session's own model did. These are shapes, not a guarantee: a secret of no known shape goes through.
 *
 * They run over whole tool outputs, so none may look far ahead from many places at once: a name, a scheme and a
 * look for a digit are bounded, and a three-part token is tried only where its run of characters starts. Unbounded,
 * they took 1 to 8 seconds over 200,000 characters of words joined by hyphens or repeated without a break.
 */
const SECRETS: [RegExp, string | ((match: string, ...groups: string[]) => string)][] = [
	// To the END line. Of a key cut short, the lines of key text that follow and no more: not the rest of the text.
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]{0,8000}?-----END [A-Z ]*PRIVATE KEY-----|(?:(?:\s|\\[nr])*[A-Za-z0-9+/=]{16,})*)/g, "[private key removed]"],
	[/\b(?:sk-[\w-]{20,}|[sr]k_(?:live|test)_\w{16,}|gh[pousr]_\w{30,}|github_pat_\w{30,}|glpat-[\w-]{20,}|npm_\w{36}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{35})|(?<![\w-])(?:eyJ[\w-]{10,}\.[\w-]{10,}|[MNO][\w-]{23,27}\.[\w-]{6})\.[\w-]{10,}|\bhttps:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[\w/-]+/g, "[secret removed]"],
	[/\b(bearer\s+)[\w.~+/-]{16,}=*/gi, "$1[secret removed]"],
	// Base64 of user:password, which can be short and hold no digit. A word is not one: it has no capital after its first letter.
	[/\b([Bb][Aa][Ss][Ii][Cc]\s+)(?=[a-z]{0,200}[A-Z0-9+/][a-z]{0,200}[A-Z0-9+/=])[A-Za-z0-9+/]{8,}={0,2}(?![\w.~-])/g, "$1[secret removed]"],
	// The password in scheme://user:password@host, and in scheme://:password@host.
	[/\b([a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@]*:)[^\s/@]+@/gi, "$1[secret removed]@"],
	// NAME=value and "name": "value" where the name says what the value is, as in an .env file or a printed config.
	// A count of tokens is not one: neither "tokens" nor a value of digits alone is taken. Nor is a value with no digit
	// in it, which is a word far more often than a secret ("token: identifier", "apiKey = process.env.KEY").
	// The match starts at the telling word, wherever in the name it stands: what comes before it is left as it is.
	[/((?:api[_-]?key|secret|token(?!s|iz)|passw(?:or)?d)\w{0,60}["']?\s*[:=]\s*["']?)(?=[^\s"',;]{0,200}\d)(?!\d+(?:[\s"',;]|$))[^\s"',;]{8,}/gi, "$1[secret removed]"],
	// A password with no digit, where nothing else can be meant: a quoted value given to a password, or an .env line.
	// To the quote that closes the value: the other quote, and an escaped one of its own kind, are inside it. A scan
	// stops at the next unescaped quote of its kind or a line end. Runs of plain characters are taken at once, inside a
	// lookahead that is never tried again shorter, so the scan is linear: one character at a time, an unclosed value of
	// 200,000 characters took 36 ms. Six characters at least, as for the other values.
	[/(passw(?:or)?d\w{0,30}["']?\s*[:=]\s*")(?=((?:[^"\\\n]+|\\.)*))\2(?=")/gi, (m: string, name: string, value: string) => (value.length >= 6 ? `${name}[secret removed]` : m)],
	[/(passw(?:or)?d\w{0,30}["']?\s*[:=]\s*')(?=((?:[^'\\\n]+|\\.)*))\2(?=')/gi, (m: string, name: string, value: string) => (value.length >= 6 ? `${name}[secret removed]` : m)],
	[/\b([A-Z_]{0,40}PASSW(?:OR)?D[A-Z_]{0,40}=)[^\s"']{6,}/g, "$1[secret removed]"],
	// The user's address and other people's. A version (name@1.10.0) is not one: the last part must be letters. Nor is
	// a file at a scale (logo@2x.png) or git's address for a remote (git@github.com:org/repo).
	[/\b(?!git@[\w.-]+:)[\w.+-]{1,64}@[\w-]+(?:\.[\w-]+)*\.(?!(?:png|jpe?g|gif|svg|webp|avif|ico|pdf|js|mjs|ts|tsx|jsx|json|css|html?|md|txt)\b)[A-Za-z]{2,}\b/g, "[e-mail address removed]"],
];
export const scrub = (text: string): string => SECRETS.reduce((t, [shape, to]) => t.replace(shape, to as string), text);
/**
 * `scrub`, and then the keys gitleaks found in this span are blanked wherever they stand. In that order: a blank has a
 * space in it, and put first into `scheme://key:password@host` it would hide the password from its rule.
 */
export function scrubKeys(keys: string[]): (text: string) => string {
	const any = keys.length ? new RegExp(keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : undefined;
	return (text) => (any ? scrub(text).replace(any, "[secret removed]") : scrub(text));
}
const scrubAll = (v: unknown, redact: typeof scrub): unknown =>
	typeof v === "string" ? redact(v) : Array.isArray(v) ? v.map((x) => scrubAll(x, redact)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubAll(x, redact)])) : v;
// The judge's refusal is passed through: the pipeline reads it before it pays for the reasoning model.
export const scrubbed = (judge: Judge, redact = scrub): Judge =>
	Object.defineProperty((requests: Parameters<Judge>[0], signal?: AbortSignal) => judge(requests.map((r) => ({ ...r, state: scrubAll(r.state, redact) as Record<string, unknown> })), signal), "refusal", { get: () => (judge as { refusal?: unknown }).refusal });

/**
 * The version of `render` a record was written with, stored beside its ledger, and raised with every change to what a
 * ledger renders as. A record is continued only when it is held to the exact text it renders as: this format, and
 * format 2, which the first installed copy wrote. Format 1 was written only by replays.
 */
export const FORMAT = 3; // 2: file names that open as a record line does are quoted. 3: `paths`, without which a record renders as format 2

/**
 * The ledger an earlier compaction stored, checked before it is built on: a session file can be edited, cut short or
 * written by another version of this code. It must be whole, and it must be the ledger of `summary`, the record the
 * agent has been reading: rendered, it gives that text again. A record of another format, or of none, is refused.
 */
export function readLedger(details: unknown, summary: unknown): Ledger {
	const l = (details as any)?.ledger;
	const format = (details as any)?.format;
	if (Number.isSafeInteger(format) && format > FORMAT) throw new HardFailure(`the record in this session was written in format ${format}, which this copy of hybrid compaction (format ${FORMAT}) cannot read`);
	// Well short of the largest safe integer: a counter one step from it would write a record the next compaction refuses.
	const whole = (n: unknown) => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) < 2 ** 40;
	const maybe = (v: unknown, is: (v: unknown) => boolean) => v === undefined || is(v);
	const text = (v: unknown) => typeof v === "string";
	const ok =
		l?.v === 1 && whole(l.seq) && whole(l.nextId) && l.nextId >= 1 && whole(l.retired) && maybe(l.usersOmitted, whole) && maybe(l.lastSaid, text) && [l.items, l.users, l.modified, l.read].every(Array.isArray)
		&& l.items.every((i: any) =>
			typeof i?.id === "string" && /^[a-z][1-9]\d*$/.test(i.id) && Number(i.id.slice(1)) < l.nextId && KINDS.includes(i.kind) && text(i.text) && Array.isArray(i.src) && i.src.every(text)
			&& whole(i.seq) && i.seq <= l.seq && maybe(i.status, (v) => ["passed", "failed", "unverified"].includes(v as string)) && maybe(i.legacy, (v) => v === true) && !(i.legacy && i.src.length))
		&& new Set(l.items.map((i: any) => i.id)).size === l.items.length
		&& l.users.every((u: any) => text(u?.id) && text(u.text) && maybe(u.seq, (n) => whole(n) && (n as number) <= l.seq) && maybe(u.agent, text) && maybe(u.asked, text))
		&& new Set(l.users.map((u: any) => u.id)).size === l.users.length
		// Recorded in the order they were said: a later compaction never records a message before an earlier one's.
		&& l.users.every((u: any, n: number) => !n || (u.seq ?? 0) >= (l.users[n - 1].seq ?? 0))
		&& [...l.modified, ...l.read].every(text)
		&& (format === 2 ? l.paths === undefined : maybe(l.pathsShown, (v) => whole(v) && (v as number) <= Math.min(PATHS_SHOWN, l.paths?.length ?? 0)) && maybe(l.paths, (v) => Array.isArray(v) && v.length <= PATHS_KEPT && v.every((p: any) => isPath(p?.path) && whole(p.n) && p.n >= 1 && whole(p.seq) && p.seq <= l.seq && maybe(p.out, (o) => o === true)) && new Set(v.map((p: any) => p.path)).size === v.length));
	if (!ok || (format !== FORMAT && format !== 2)) throw new HardFailure("the ledger of the record in this session is missing, damaged or from another version, so the record cannot be continued");
	if (render(l) !== summary) throw new HardFailure("the ledger stored with the record in this session does not give that record when rendered: one of them was changed, or another version wrote them. The record cannot be continued");
	return l;
}

/**
 * On the way out to Pi's own compaction, the record's file lists go into Pi's count of this span's files, as a bridge
 * adds its agent's file work there. Pi carries earlier file lists over from a compaction it wrote itself and from no
 * extension's: its summarizer, run on a saved record of 211,369 characters, listed none of the files that record
 * named as changed.
 */
function handOver(event: SessionBeforeCompactEvent): number {
	let left = 0;
	try {
		const last: any = event.branchEntries.findLast((e) => e.type === "compaction");
		const ledger = last?.fromHook === true && last.details?.hybrid != null ? last.details.ledger : undefined; // this extension's own record only
		// Pi lists the names as they are: one the record had to quote would open a line of Pi's summary as a heading or a
		// user's message, and is left out.
		const names = (list: unknown): string[] => (Array.isArray(list) ? list.filter((p) => typeof p === "string" && (plainPath(p) || (left++, false))) : []);
		for (const p of names(ledger?.modified)) event.preparation.fileOps.edited.add(p);
		for (const p of names(ledger?.read)) event.preparation.fileOps.read.add(p);
	} catch {} // the way out must not fail on a record that cannot be read
	return left;
}
/** The names `handOver` left out, said where someone can read it. */
const leftOut = (ctx: ExtensionContext, left: number) =>
	left && ctx.hasUI && ctx.ui.notify(`${left === 1 ? "1 file name" : `${left} file names`} of the record ${left === 1 ? "was" : "were"} left out of Pi's own file lists: Pi writes names as they are, and ${left === 1 ? "this one" : "these"} could pass for a heading or a user's message.`, "warning");

/** The sum of two of Pi's usage records, as Pi sums the two calls of a split turn: counts add, and a flag holds only if it holds for both. */
const addUsage = (a: any, b: any): any =>
	typeof a === "number" || typeof b === "number" ? (a ?? 0) + (b ?? 0)
	: typeof a === "boolean" || typeof b === "boolean" ? a === true && b === true
	: a && b ? Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [k, addUsage(a[k], b[k])]))
	: (a ?? b);

/** `deps` is for the drills: a stand-in for Jev, another command for gitleaks, and short waits. */
export function install(pi: ExtensionAPI, deps: { client?: JevClient; gitleaks?: string; deadlineMs?: number; waitMs?: number; stoppedRetryMs?: number } = {}) {
	/** Failed compactions in a row, and when the last one failed. */
	let failures = 0;
	let failedAt = 0;
	/** Why the last of `MAX_FAILURES` failed. While set, automatic compactions are refused without being tried. */
	let stopped: string | undefined;
	let reminded = 0;
	/** The user asked for Pi's own compaction: the next manual one only. */
	let nativeOnce = false;
	/** What the last compaction handed to Pi, and what to say about it once Pi has recorded it. */
	let handed: { summary: string; report: [string, Level][] } | undefined;
	let lastReport = "";
	const deadlineMs = deps.deadlineMs ?? DEADLINE_MS;
	const waitMs = deps.waitMs ?? WAIT_MS;
	const stoppedRetryMs = deps.stoppedRetryMs ?? STOPPED_RETRY_MS;
	const every = `${Math.round(stoppedRetryMs / 60_000)} minutes`;
	/** The model the hybrid stands down for, with the reason, if the session's or the reasoning model is one. */
	const standsDown = (ctx: ExtensionContext, named: string | undefined) => [ctx.model, pick(ctx, named)].flatMap((m) => (m && unserved(m) ? [`${m.provider}/${m.id} ${unserved(m)}`] : []))[0];

	const config = () => {
		const c = (pi.getSettings() as any).hybridCompaction ?? {};
		return { enabled: c.enabled === true, model: typeof c.model === "string" && c.model ? (c.model as string) : undefined, reasoning: typeof c.reasoning === "string" ? (c.reasoning as string) : "medium" };
	};

	async function answer(event: SessionBeforeCompactEvent, ctx: ExtensionContext, signal: AbortSignal, seen: { judge?: JevJudge } = {}): Promise<SessionBeforeCompactResult | undefined> {
		handed = undefined;
		const cfg = config();
		const native = event.reason === "manual" && nativeOnce;
		if (native) nativeOnce = false;
		// Pi's own compaction where nobody is there to read an error and act on it: a print or JSON run cannot be rescued.
		if (native || !cfg.enabled || !ctx.hasUI) return void leftOut(ctx, handOver(event));
		const down = standsDown(ctx, cfg.model);
		if (down) {
			leftOut(ctx, handOver(event));
			ctx.ui.notify(`Compacting with Pi's own summarizer, not the hybrid: ${down}.`, "info");
			return;
		}
		// Stopped, automatic compaction is still tried once in a while: nobody may be there to act.
		if (event.reason !== "manual" && stopped && Date.now() - failedAt < stoppedRetryMs) {
			if (Date.now() - reminded > waitMs) {
				reminded = Date.now();
				ctx.ui.notify(`Automatic compaction is off after ${failures} failed hybrid compactions, the last: ${stopped}. It is tried again every ${every}. ${EXITS}`, "warning");
			}
			return { cancel: true };
		}
		// An overflow cannot wait: its turn is lost unless something is compacted now.
		if (event.reason === "threshold" && failures && !stopped && Date.now() - failedAt < waitMs) return { cancel: true };

		const started = Date.now();
		const { preparation } = event;
		const session = ctx.model;
		if (!session) throw new HardFailure("no model is selected");
		const model = pick(ctx, cfg.model);
		if (!model) throw new HardFailure(missing(cfg.model));
		const level = clampThinkingLevel(model, cfg.reasoning as any);
		const name = `${model.provider}/${model.id}`;

		// The span, rebuilt entry by entry because the record cites entry ids. It must be the one Pi prepared.
		const projected = buildSessionProjection(event.branchEntries).entries;
		const prev = projected.findIndex((p) => p.sourceEntry.type === "compaction" && p.messages.length > 0);
		const end = projected.findIndex((p) => p.sourceEntry.id === preparation.firstKeptEntryId);
		const entries = projected
			.slice(prev + 1, Math.max(end, 0))
			.map((p) => ({ id: p.sourceEntry.id as string, messages: p.sourceEntry.type === "compaction" ? [] : (p.messages as any[]).filter((m) => m.role !== "system") }))
			.filter((e) => e.messages.length);
		const mine = entries.flatMap((e) => e.messages);
		const pis: any[] = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
		if (end < 0 || mine.length !== pis.length || mine.some((m, i) => m !== pis[i] && JSON.stringify(m) !== JSON.stringify(pis[i]))) throw new HardFailure("the span rebuilt from the session is not the one Pi prepared");

		// Earlier memory: this extension's own ledger, or a summary Pi or another extension wrote, which is taken over.
		// Its own record is never read back as prose: without its ledger the items would lose their ids, kinds and
		// sources. It is known by what only this extension stores with it (`hybrid`); one that has lost that still opens
		// as a record does, and is refused. Another extension's `ledger` or `format` does not make a record this one's.
		const last: any = prev >= 0 ? projected[prev].sourceEntry : undefined;
		const ours = last?.fromHook === true && (last.details?.hybrid != null || (typeof last.summary === "string" && last.summary.startsWith(HEADER)));
		// What Pi counted as read and changed: every call of the span, answered or not, the calls a script made, and
		// what the extensions that answered this event before this one added, such as a bridge's own file work.
		const ops = preparation.fileOps;
		const files = { modified: [...(ops?.edited ?? []), ...(ops?.written ?? [])], read: [...(ops?.read ?? [])] };
		const input = { entries, files, ...(ours ? { ledger: readLedger(last.details?.hybrid != null ? last.details : undefined, last.summary) } : { previousSummary: preparation.previousSummary }) };

		const threshold = session.contextWindow - preparation.settings.reserveTokens; // tokens at which this session compacts
		const budgetChars = threshold > 0 ? Math.round(threshold * BUDGET_SHARE * 4) : DEFAULTS.budgetChars;
		// Room for the transcript in the reasoning model's window, at about 3 characters a token (the densest replayed
		// prompt had 3.25): less the reply, the rules, stated twice, the user's focus, and the ledger. The ledger is
		// counted at the length of the earlier record without its list of other paths, which holds all of it and more:
		// that can be well over the budget, when the record could not be fitted or was taken over from a long summary of Pi's.
		// shortcut: text mostly in Chinese, Japanese or Korean runs nearer one character a token. That matters only for
		// a reasoning model with a smaller window than the session's, whose call then fails with its provider's error;
		// upgrade to counting such characters singly when a session in one of those languages names such a model.
		const prior = ("ledger" in input ? render({ ...input.ledger, pathsShown: 0 }).length : preparation.previousSummary?.length) ?? 0;
		const transcriptChars = (model.contextWindow - Math.min(model.maxTokens, 32_000)) * 3 - prior - 10_000 - (event.customInstructions?.length ?? 0);
		if (transcriptChars < 20_000) throw new HardFailure(`${name} has too small a context window (${model.contextWindow} tokens) to compact this session${prior ? `, whose record takes ${count(prior, "character")} of it` : ""}`);

		let usage: any;
		const retry = { enabled: true, maxRetries: 3, baseDelayMs: 2000, ...(pi.getSettings() as any).retry };
		const reason: Reason = async (systemPrompt, prompt) => {
			// As Pi's own summarizer calls a model: no cache write, a routing id of its own so the call is no part of the
			// conversation, the user's retry settings for a provider's passing errors, and Pi's own signal for this
			// compaction, by which the model bridges know the call for this session's summary call.
			const options = { signal: event.signal, cacheRetention: "none" as const, sessionId: uuidv7(), ...(level !== "off" ? { reasoning: level } : {}) };
			const context = { systemPrompt, messages: [{ role: "user" as const, content: [{ type: "text" as const, text: prompt }], timestamp: Date.now() }] };
			// A refusal Jev met while the reasoning model was waiting to retry ends the wait: it would fail the compaction anyway.
			const r = await retryAssistantCall(() => {
				if (seen.judge?.refusal) throw seen.judge.refusal;
				return ctx.modelRegistry.streamSimple(model, context, options).result();
			}, retry, signal);
			usage = usage ? addUsage(usage, r.usage) : r.usage;
			if (r.stopReason === "aborted") signal.throwIfAborted();
			// Another attempt can clear a reply cut short at the output limit. An error has had its retries already.
			if (r.stopReason !== "stop") throw new HardFailure(`the reasoning model (${name}) stopped with ${r.stopReason}${r.errorMessage ? `: ${r.errorMessage}` : ""}`.slice(0, 400), r.stopReason === "length" ? "reply" : undefined);
			return { text: r.content.filter((c: any) => c.type === "text").map((c: any) => c.text).join(""), inputTokens: (r.usage?.input ?? 0) + (r.usage?.cacheRead ?? 0) + (r.usage?.cacheWrite ?? 0), outputTokens: r.usage?.output };
		};
		const backend = backendFromEnvironment();
		// Said before the reasoning model is paid for, not after: a missing or rejected key fails every request.
		const auth = deps.client ? undefined : authState({ backend });
		if (auth && !auth.usable) throw new HardFailure(`Jev cannot answer (${describeAuth(auth).text})`);
		const jevModel = modelFromEnvironment() ?? (backend === "typesafe" ? JEV_MODEL : undefined);
		// One judge for both attempts: they share its pool and its cap, and the second starts from what the first found
		// out about a service that had stopped answering.
		const judge = (seen.judge = jevJudge({ signal, concurrency: JEV_POOL, client: deps.client ?? createTypeSafe({ backend, maxRequests: MAX_JEV_REQUESTS, ...(jevModel ? { model: jevModel } : {}) }) }));

		// Without gitleaks the shapes above still stand, as they did before it was added; the report says it did not run.
		let unscanned: string | undefined;
		const { keys, rules } = await findKeys([entries, preparation.previousSummary, last?.summary, event.customInstructions], signal, deps.gitleaks).catch((e: Error) => ((unscanned = e.message), { keys: [], rules: [] }));
		signal.throwIfAborted();
		const redact = scrubKeys(keys);

		for (let attempt = 1; ; attempt++) {
			let r: Awaited<ReturnType<typeof compactSpan>>;
			try {
				r = await compactSpan(input, { judge: scrubbed(judge, redact), reason }, { cwd: ctx.cwd, signal, budgetChars, transcriptChars, redact, ...(event.customInstructions ? { focus: event.customInstructions } : {}) });
			} catch (e) {
				// A second attempt only for a reply that could not be used. Anything else would fail the same way again.
				if (attempt === 1 && !signal.aborted && e instanceof HardFailure && e.kind === "reply") continue;
				throw e;
			}
			signal.throwIfAborted(); // past the deadline nobody is waiting for this
			// A record the next compaction could not read would stop it there, with this one's work already given to Pi.
			readLedger({ format: FORMAT, ledger: r.ledger }, r.summary);
			// Pi refuses to move to another branch while it compacts. This is the same check from this side.
			if (!ctx.sessionManager.getBranch().some((e) => e.id === event.branchEntries.at(-1)?.id)) throw new HardFailure("the session moved to another branch while it was being compacted");

			const s = r.stats;
			const kept = projected.slice(end).flatMap((p) => p.messages as any[]).reduce((n, m) => n + estimateTokens(m), 0);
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
			// A model that writes a third of what was asked leaves out work of the span, and nothing else here shows it.
			// A short span is asked for little, and a line or two can be all there is to say of it.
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
					...(usage ? { usage } : {}),
					// Counts only: what a model wrote and code refused is not kept.
					details: { format: FORMAT, ledger: r.ledger, hybrid: { model: name, reasoning: level, attempts: attempt, budgetChars, jev: { host: backendHost(backend), model: judge.model, requests: judge.requests, retried: judge.retried, unanswered: judge.unanswered }, stats: { ...s, rejected: s.rejected.length, demoted: s.demoted.length } } },
				},
			};
		}
	}

	pi.on("session_before_compact", async (event, ctx) => {
		const late = new AbortController();
		const timer = setTimeout(() => late.abort(), deadlineMs);
		const deadline = late.signal;
		const seen: { judge?: JevJudge } = {};
		try {
			const work = answer(event, ctx, AbortSignal.any([event.signal, deadline]), seen);
			work.catch(() => {}); // it can fail after this handler has stopped waiting for it
			return await Promise.race([work, new Promise<never>((_, fail) => deadline.addEventListener("abort", () => fail(deadline.reason), { once: true }))]);
		} catch (e) {
			// Pi runs its own compaction when a handler throws, so nothing leaves this block but a cancellation.
			try {
				if (event.signal.aborted) return { cancel: true }; // the user's own cancellation; Pi says so itself
				// A refusal Jev will repeat is the reason, even when the deadline came first: waiting longer would not have helped.
				const refusal = seen.judge?.refusal;
				const why = refusal ? refusal.message.replace(/\.+$/, "") : deadline.aborted ? `it had not finished after ${Math.round(deadlineMs / 60_000)} minutes` : (e instanceof Error ? e.message : String(e)).replace(/\.+$/, "");
				// Too little to compact is no failure when the user asked. When Pi did, it counts as one: the context is over
				// its threshold and Pi asks again before every response, which the wait after a failure spaces out.
				if (e instanceof HardFailure && e.kind === "gain" && event.reason === "manual") ctx.ui.notify(`Not compacted: ${why}.`, "info");
				else {
					failures++;
					failedAt = reminded = Date.now();
					// Pi reports a cancelled compaction as aborted, and pi-goal pauses a Goal whose run ends that way.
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

	// Any compaction Pi records, its own included, is the user's way out of a stop.
	pi.on("session_compact", (event, ctx) => {
		clear(ctx);
		const mine = handed;
		handed = undefined;
		if (!mine) return;
		// The last handler to answer wins in Pi, so another extension's summary can take this one's place.
		const report: [string, Level][] = event.compactionEntry.summary === mine.summary ? mine.report : [["Another extension's compaction took the place of the hybrid record. The next hybrid compaction will start over from that summary.", "warning"]];
		lastReport = report.map(([text]) => text).join("\n");
		// shortcut: Pi redraws the chat when a compaction lands, wiping what was shown before it, so the report waits a moment;
		// /hybrid-compaction shows it again. Upgrade to a rendered session entry if reports get lost.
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
			// Said at the session's start, not hours later at the first compaction.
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
			// Pi shows a failure of its own compaction itself. One that never started must not leave the next /compact native.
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
