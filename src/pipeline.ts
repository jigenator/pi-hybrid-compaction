// One compaction, steps 1-8. Model access is injected so the replay, the live hook and the tests share this code.
import { type ApplyContext, type ApplyResult, applyOps, bootstrap, CODE_RECORD, capUser, emptyLedger, fitBudget, fixedChars, type Item, type Ledger, MAX_ITEM_CHARS, pathRoom, render, ruleOps, seenPaths, showPaths } from "./ledger.ts";
import { argText, type Call, chunks, DURABLE, excerpt, extractSpan, fileLists, first, HELD, IMAGE_CHARS, INTERIM, LIFTED, likely, outputExcerpt, SAID, serializeSpan, type Span, type SpanEntry, statements } from "./span.ts";

/**
 * Decision model: for each request, the probability that each statement is true. A missing answer is undefined.
 * `signal` ends the call early: `compactSpan` aborts it when it returns, so no request outlives its compaction.
 */
export type Judge = (requests: { state: Record<string, unknown>; questions: Record<string, string> }[], signal?: AbortSignal) => Promise<(Record<string, number> | undefined)[]>;
/** Reasoning model: one completion. */
export type Reason = (system: string, prompt: string) => Promise<{ text: string; inputTokens?: number; outputTokens?: number }>;

export interface Options {
	cwd: string;
	/** Focus text from `/compact <instructions>`. */
	focus?: string;
	/** Rendered record size above which the oldest material leaves the record. */
	budgetChars: number;
	/** Largest transcript the reasoning model is sent; set it from the model's context window. */
	transcriptChars: number;
	/** Thresholds on the decision model's answers; each was set on hand-labelled samples (see the wording in span.ts). */
	evidenceAt: number;
	/** Probability above which a piece of the record counts as holding a statement. */
	heldAt: number;
	/** Probability above which a line of the agent's own messages counts as worth keeping. */
	durableAt: number;
	/** Probability above which a sentence inside such a line is dropped as pure status ("still running", "no action needed"). */
	interimAt: number;
	/** Probability above which the user messages an operation cites count as saying the goal or constraint it writes. */
	saidAt: number;
	/** Probability above which they count as lifting the goal or constraint it would drop, replace or rewrite. */
	liftAt: number;
	/** Tools whose result holds the user's own answer; the answer is logged and cited as a user message. */
	userTools: string[];
	/** Extension messages that are a finished report; read as evidence without asking the decision model. */
	reportTypes: string[];
	/**
	 * Applied to session text on its way to the decision model, before it is cut or split: a credential that a cut
	 * left half of could not be recognized afterwards. The agent's statements are read through it too, so a note keeps
	 * the blank. The reasoning model reads the transcript as it is.
	 */
	redact?: (text: string) => string;
	/** The user's cancellation, checked between steps. The judge and the reasoning call are given it by their maker. */
	signal?: AbortSignal;
}

export const DEFAULTS: Omit<Options, "cwd"> = { budgetChars: 160_000, transcriptChars: 500_000, evidenceAt: 0.6, heldAt: 0.7, durableAt: 0.6, interimAt: 0.9, saidAt: 0.6, liftAt: 0.5, userTools: ["ask_user_question"], reportTypes: ["subagent-notify"] };
/** The item text a compaction is asked for unless its span is short. */
export const MIN_TARGET = 2_000;
/**
 * Share of the budget one compaction's notes may take. The record is fitted to the budget less this room before the
 * notes are written, so nothing is removed after the check that decided which statements needed one. Over 78 replayed
 * compactions the notes of one took 1,950 characters at the median and 14,050 at most, against 15,000 here: the cap
 * is for a reply that records little, or for "held?" answers that do not arrive.
 */
const NOTE_SHARE = 1 / 8;
/** A note's line beyond its text: id, compaction number, source id, line break. And the heading the first note brings. */
const NOTE_OVERHEAD = 40;
const NOTES_HEADING = 120;
/** At this probability the record likely holds a statement in other words: its note is the first to go when a compaction would gain nothing. */
const LIKELY_HELD = 0.5;
/** Most text of user messages sent with one "did the user say this?" question; Jev takes 65,536 bytes a request. */
const SAID_CHARS = 20_000;

export interface Stats {
	ms: Record<"extract" | "jev" | "reason" | "apply" | "verify" | "render" | "total", number>;
	calls: Record<Call["cls"], number>;
	jevRequests: number;
	/** Requests Jev did not answer, in any step. Each takes the cautious default of its step. */
	jevMissing: number;
	promptChars: number;
	/** Item text the reasoning model was asked for, and what its applied operations wrote. */
	targetChars: number;
	writtenChars: number;
	inputTokens?: number;
	outputTokens?: number;
	ops: number;
	applied: number;
	rejected: { op: unknown; why: string }[];
	/** Goal and constraint operations the decision model was asked about, and those recorded as decisions instead. */
	rules: number;
	demoted: { op: unknown; id: string }[];
	/** Goals and constraints a reply would have dropped, replaced or rewritten, and those the user's messages were judged to lift. */
	lifts: number;
	lifted: number;
	miscited: number;
	unanchored: number;
	retiredBudget: number;
	/** Durable agent statements the reasoning model left out, appended word for word. */
	repaired: number;
	durable: number;
	/** Such statements left out because this compaction's notes had reached their share of the budget. */
	notesCut: number;
	items: number;
	summaryChars: number;
	/** Characters above the budget, when what never leaves and this compaction's own items exceed it. */
	overBudget: number;
	/** Size of what never leaves by age: quoted user messages, sourced goals and constraints, open items, file lists. */
	fixedChars: number;
}

export interface Result {
	ledger: Ledger;
	summary: string;
	stats: Stats;
	/** Raw decision-model scores, for calibrating thresholds in replay. */
	scores: { calls: { tool: string; ok: boolean; chars: number; cls: Call["cls"]; finding?: number }[] };
}

/**
 * A compaction that must not be committed. `reply` marks the one kind another attempt can clear, an unusable reply
 * from the reasoning model; `gain` the one that is no fault, a span too short for a record to save anything.
 */
export class HardFailure extends Error {
	constructor(
		message: string,
		readonly kind?: "reply" | "gain" | "refused",
	) {
		super(message);
	}
}

const SYSTEM = `You maintain the working memory of a coding agent. Older history is about to be removed from the agent's context; the ledger is what it will have left. You never rewrite the ledger: you reply with one JSON object {"ops":[...]} holding only the operations that change it, and nothing else.`;

// Try any change to this text on one saved compaction point before a replay: rewording the note rule without
// "leave notes alone" made one model drop all 85 notes in a ledger, where either wording with it dropped none.
const RULES = `Write operations that bring the ledger up to date with the transcript.

Kinds:
- goal: what the user wants now. constraint: a standing rule or preference of the user's, one that applies to all later work. decision: a choice made, with the reason.
- rejected: an approach tried or considered and dropped, with the reason. open: work in progress, something the user asked for that is not finished, blockers, unanswered questions, promises made to the user, background jobs still running.
- done: completed work, with commit or file references. evidence: a test, measurement or failure; needs "status": "passed", "failed" or "unverified".
- state: facts needed to resume (branch, directory, ports, job ids). next: what to do next.
- note: the agent's own earlier words, copied in by code because no other item recorded them. Leave notes alone: you cannot add, change or drop one. What you want to record goes in one of the other kinds.

Rules:
- Record only what is new or changed in this transcript. Never restate an existing item; update it instead. An update replaces the whole text: carry over every fact, number and reason of the old text that still holds. An item holds at most ${MAX_ITEM_CHARS} characters, and a longer one is refused: put what does not fit in an item of its own.
- User messages ([u:...]) are kept verbatim elsewhere. Do not copy them. Record a rule or preference that should shape later work as a short constraint. A request for one piece of work is not a constraint: record it as open while it is unfinished and as done once it is. Update the goal when the objective changes.
- Every operation needs "src": the ids of the transcript lines that support it (the part after the colon, e.g. "8d3a6c7a").
- Copy file paths, commit hashes, URLs, numbers and identifiers exactly as they appear. Never invent one.
- Say "unverified" for anything claimed but not checked. Keep what failed and why.
- Be complete within the target size stated at the end: the agent must be able to continue without the transcript. Record decisions with their reasons, measurements and test results with their numbers, failures with their causes, how each change was implemented (files, functions, parameters, thresholds), the commands and tools that worked, and environment facts discovered. If it will not all fit, keep what would be hardest to find again.
- One fact or one tightly related group of facts per item, a few sentences at most, understandable without the transcript.
- close an open item when it is finished. drop an item that is obsolete, with a reason. The next items you add replace all earlier ones. Keep one goal item where you can: update it when the objective changes instead of adding another.
- When a new item takes the place of an old one (an instruction the user reversed, a part redesigned, a fact corrected), add the new item with "replaces": the ids of the items it takes the place of. They leave the ledger when your new item is accepted. Do not leave an item that a newer one contradicts.
- A goal or constraint changes only when a later user message says so; cite that message. One the cited message does not say is recorded as a decision instead. A constraint is dropped, replaced or rewritten only when the user reversed it, ended it or asked for what it forbids. When the user adds to one, or changes one part of it, leave it as it is and add the new rule as a constraint of its own.
- In the ledger, the number after # is the compaction that wrote or last changed an item; a higher number is newer.
- Name each existing item in one operation at most: a second operation on the same item is discarded.

Output shape:
{"ops":[{"op":"add","kind":"decision","text":"...","src":["..."]},{"op":"add","kind":"constraint","text":"...","src":["..."],"replaces":["c4"]},{"op":"add","kind":"evidence","status":"failed","text":"...","src":["..."]},{"op":"update","id":"s2","text":"...","src":["..."]},{"op":"close","id":"o1","text":"...","src":["..."]},{"op":"drop","id":"n3","reason":"..."}]}

Check before you reply: every add, update and close carries "src" with at least one id from this transcript, and every drop carries "reason". An operation without them is discarded.`;

/**
 * What the agent itself reported in this span that is worth keeping: durable lines of its messages, with sentences
 * that are pure status removed. Step 7 checks the record against these; the replay uses the same list as a yardstick.
 */
export async function durableStatements(span: Span, judge: Judge, opt: Pick<Options, "durableAt" | "interimAt" | "redact">): Promise<{ kept: { id: string; text: string }[]; asked: number; missing: number }> {
	const said = statements(span, opt.redact);
	const parts = said.map((s) => (s.text.startsWith("|") ? [s.text] : s.text.split(/(?<=[.!?])\s+(?=[A-Z[*“"])/)));
	const answers = await judge([
		...said.map((s) => ({ state: { line: s.text }, questions: { durable: DURABLE } })),
		...parts.flat().map((line) => ({ state: { line }, questions: { interim: INTERIM } })),
	]);
	let n = said.length;
	const kept = said.flatMap((s, i) => {
		// A missing answer keeps the sentence and drops the line: when Jev is down nothing is appended.
		const text = parts[i].filter(() => (answers[n++]?.interim ?? 0) < opt.interimAt).join(" ");
		return (answers[i]?.durable ?? 0) >= opt.durableAt && text.length >= 40 ? [{ id: s.id, text }] : [];
	});
	return { kept, asked: answers.length, missing: answers.filter((a) => !a).length };
}

const itemLine = (i: Item) => `[${i.id}] #${i.seq} ${i.kind}${i.status ? ` (${i.status})` : ""}: ${i.text}`;

export function parseOps(text: string): unknown[] {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) throw new HardFailure("reasoning model returned no JSON", "reply");
	let parsed: any;
	try {
		parsed = JSON.parse(text.slice(start, end + 1));
	} catch {
		throw new HardFailure("reasoning model returned invalid JSON", "reply");
	}
	if (!Array.isArray(parsed?.ops)) throw new HardFailure("reasoning model returned no ops array", "reply");
	return parsed.ops;
}

/** `files`: what Pi counted as read and changed in this span, which can hold more than its messages show (a call that got no result, a bridge's own file work). */
export type Input = { ledger?: Ledger; previousSummary?: string; entries: SpanEntry[]; files?: { modified: string[]; read: string[] } };

export async function compactSpan(input: Input, deps: { judge: Judge; reason: Reason }, options: Partial<Options> & { cwd: string }): Promise<Result> {
	// However this ends, nothing it asked the decision model is left running: the agent's statements are judged beside
	// the steps that follow, and a failure in one of those would otherwise leave that work going into the next attempt.
	const over = new AbortController();
	const sent: Promise<unknown>[] = [];
	/**
	 * A refusal Jev will repeat, once met: no more is sent, and it is what the compaction fails with. Met in the
	 * background while the reasoning model's reply turned out unusable, it was otherwise hidden behind that reply's
	 * error, and a second attempt was paid for that the refusal would stop.
	 */
	let refused: unknown;
	const judge: Judge & { refusal?: unknown } = (requests) => {
		if (refused) return Promise.reject(refused);
		const answers = deps.judge(requests, over.signal);
		sent.push(answers.catch((e) => void (e instanceof HardFailure && e.kind === "refused" && (refused ??= e))));
		return answers;
	};
	const settle = async () => {
		over.abort();
		await Promise.all(sent);
	};
	// A refusal the judge met in any of its batches, as soon as it met it, not when that batch has drained.
	Object.defineProperty(judge, "refusal", { get: () => refused ?? (deps.judge as { refusal?: unknown }).refusal });
	try {
		return await compact(input, { ...deps, judge }, options);
	} catch (e) {
		await settle();
		throw refused ?? e;
	} finally {
		await settle();
	}
}

async function compact(input: Input, deps: { judge: Judge; reason: Reason }, options: Partial<Options> & { cwd: string }): Promise<Result> {
	const opt: Options = { ...DEFAULTS, ...options };
	const dim = opt.redact ?? ((text: string) => text);
	const t0 = Date.now();
	const ms = { extract: 0, jev: 0, reason: 0, apply: 0, verify: 0, render: 0, total: 0 };
	const lap = async <T>(key: keyof typeof ms, fn: () => T | Promise<T>): Promise<T> => {
		const t = Date.now();
		try {
			return await fn();
		} finally {
			ms[key] += Date.now() - t;
		}
	};

	// Steps 1-2: previous memory enters exactly once, either as a ledger or converted from old prose.
	const { ledger, span } = await lap("extract", () => {
		const ledger: Ledger = input.ledger ? structuredClone(input.ledger) : input.previousSummary ? bootstrap(input.previousSummary) : emptyLedger();
		ledger.seq++;
		return { ledger, span: extractSpan(input.entries, opt.userTools, opt.reportTypes) };
	});
	// What the final gate holds the result to: every earlier item as it stood, and every file already listed as changed.
	const before = new Map(ledger.items.map((i) => [i.id, JSON.stringify(i)]));
	const filesBefore = fileLists(opt.cwd, ledger, { modified: [], read: [] }).modified;
	const lastReport = span.events.findLast((e) => e.t === "assistant");
	const context = {
		goal: first(dim(ledger.items.filter((i) => i.kind === "goal").map((i) => i.text).join(" ")), 1200),
		recent_user: [...ledger.users, ...span.users].slice(-3).map((u) => excerpt(dim(u.text), 500, 200)),
		latest_report: excerpt(dim(lastReport && lastReport.t !== "call" ? lastReport.text : ""), 300, 600),
	};

	// Step 3: triage tool calls. A missing answer leaves the call as one line.
	// The agent's own statements are judged at the same time but only needed in step 7, so they do not hold up step 5.
	const reported = durableStatements(span, deps.judge, opt);
	reported.catch(() => {}); // awaited in step 7; a failure before then must not go unhandled
	const triage = span.calls.filter((c) => c.cls === "routine");
	let jevMissing = 0;
	await lap("jev", async () => {
		const answers = await deps.judge(
			triage.map((c) => ({
				state: { ...context, call: { tool: c.tool, input: argText(c.tool, c.args, 300, dim), outcome: c.ok ? "ok" : "error", chars: c.out.length, excerpt: outputExcerpt(dim(c.out), 700, 900, 600) } },
				questions: { finding: "The `call.excerpt` reports a failure, a test or verification outcome, a measurement, or an unexpected finding" },
			})),
		);
		triage.forEach((c, n) => {
			const a = answers[n];
			if (a?.finding === undefined) return void jevMissing++;
			c.finding = a.finding;
			// The verdict only decides how much of the output the reasoning model reads; every call keeps its line.
			if (a.finding >= opt.evidenceAt) c.cls = "evidence";
		});
	});
	opt.signal?.throwIfAborted();
	// A refusal that will not clear, if those statements have met one by now, is not left for after the reasoning model is paid.
	await Promise.race([reported, undefined]);
	const refusal = (deps.judge as { refusal?: unknown }).refusal;
	if (refusal) throw refusal;

	// Step 5: the reasoning model writes only what changed.
	// Nothing here asks it to drop old items: an earlier version listed items a decision model scored as no longer
	// needed, and the reasoning models dropped records of finished work on that advice. Old material leaves in step 7.
	const transcript = serializeSpan(span, opt.transcriptChars);
	// shortcut: a span too large for the model is an error, upgrade to compacting it in two passes when a real session hits this.
	if (transcript.length > opt.transcriptChars) throw new HardFailure(`the span is ${transcript.length} characters after reduction, more than the reasoning model can take (${opt.transcriptChars})`);
	// Without a size to aim for, one model wrote 1,500 characters about a span and another 28,000. On the session this was
	// tuned on, Pi's own summaries grew by 4% to 8% of the transcript per compaction when they grew. An eighth of the budget
	// as the ceiling leaves room for eight compactions before the oldest material starts to leave. A short span is asked
	// for at most a quarter of its own length, or its record could not come out smaller than the span.
	const targetChars = Math.max(500, Math.round(Math.min(Math.max(transcript.length * 0.05, Math.min(MIN_TARGET, transcript.length / 4)), opt.budgetChars / 8) / 500) * 500);
	const prompt = [
		RULES, // stated before and after the transcript: one model lost the citation rule when it came only at the end
		`<ledger>\n${ledger.items.map(itemLine).join("\n") || "(empty)"}\n</ledger>`,
		`<transcript>\n${transcript}\n</transcript>`,
		RULES,
		`This is compaction ${ledger.seq}. Target size: about ${targetChars} characters of item text in total across your operations, usually ${Math.round(targetChars / 400)} to ${Math.round(targetChars / 250)} items. Much less leaves out what the agent needs; much more crowds older records out.`,
		opt.focus ? `Additional focus from the user: ${opt.focus}` : "",
	].filter(Boolean).join("\n\n");
	const reply = await lap("reason", () => deps.reason(SYSTEM, prompt));
	opt.signal?.throwIfAborted();
	const ops = parseOps(reply.text);

	// Step 6: validate each operation and apply it; untouched items are not rewritten.
	// First the operations that speak for the user: a second model reads each beside the user messages it cites, with
	// what the agent had just said, since "yes, do that" says nothing without it.
	const ctx: ApplyContext = { raw: span.raw, spanUsers: new Set(span.users.map((u) => u.id)) };
	const userText = new Map([...ledger.users, ...span.users].map((u) => [u.id, u.text]));
	const answered = new Map(ledger.users.map((u) => [u.id, u.agent ?? ""]));
	let lastSaid = ledger.lastSaid ?? "";
	for (const e of span.events) {
		if (e.t === "assistant") lastSaid = excerpt(dim(e.text), 0, 600);
		// What a question tool's answers answer is the question, not the agent's last message.
		else if (e.t === "user") answered.set(e.id, e.asked ?? lastSaid);
	}
	// Every operation is read against the ledger as it stood before the reply, here and in `applyOps`. A check with no
	// user message to read is not asked: its answer is no.
	const checks = ruleOps(ledger, ops, ctx);
	// A rule that redaction changes is not judged: where the user wrote one address and the operation another, Jev would
	// see "[e-mail address removed]" in both and a yes would cover the one the user never gave. Such an operation is not
	// the user's, and lifts nothing: the rule it would remove stays.
	const hidden = (t: string) => dim(t) !== t;
	const rules = checks.filter((r) => r.users.length && !hidden(r.lifts ? r.lifts.text : r.op.text));
	const said = new Set<unknown>();
	const lifted = new Map<unknown, Set<string>>();
	let liftsJudged = 0; // favourable answers, counted as `lifts` counts questions
	await lap("verify", async () => {
		const answers = await deps.judge(
			rules.map((r) => {
				const said = r.users.map((id) => ({ agent: answered.get(id) ?? "", user: capUser(dim(userText.get(id) ?? "")) }));
				// The first is where an item began; a lift is said by the newest.
				while (said.length > 1 && JSON.stringify(said).length > SAID_CHARS) said.splice(r.lifts ? 0 : 1, 1);
				const questions: Record<string, string> = r.lifts ? { lifted: LIFTED } : { said: SAID };
				// The whole text the operation would store: `ruleOps` has put it on one line and passes none too long to keep.
				// The user's other rules, redacted and then cut: 300 characters each, 3,000 in all.
				let room = 3000;
				const others = (r.others ?? []).map((t) => first(dim(t), 300)).filter((t) => (room -= t.length) >= 0);
				return { state: r.lifts ? { rule: r.lifts.text, others, said } : { rule: dim(r.op.text), said }, questions };
			}),
		);
		rules.forEach((r, n) => {
			const p = r.lifts ? answers[n]?.lifted : answers[n]?.said;
			if (p === undefined) jevMissing++;
			// Unanswered counts as not said and not lifted: nothing becomes the user's instruction, and none of the user's
			// instructions leaves, unchecked.
			if (r.lifts) p !== undefined && p >= opt.liftAt && (liftsJudged++, lifted.set(r.op, (lifted.get(r.op) ?? new Set()).add(r.lifts.id)));
			else if (p !== undefined && p >= opt.saidAt) said.add(r.op);
		});
	});
	const applied: ApplyResult = await lap("apply", () => applyOps(ledger, ops, { ...ctx, said, lifted }));
	const refused = ops.length - applied.applied;
	if (ops.length >= 4 && refused > ops.length / 2) throw new HardFailure(`${refused} of ${ops.length} operations failed validation (${[...new Set(applied.rejected.map((r) => r.why))].slice(0, 3).join("; ")})`, "reply");
	// A reply that writes nothing would let the agent's work in this span leave context with only the user's messages
	// and the notes recorded, and the notes only if Jev answered. Whether one item or twenty were due is not judged here.
	if (!applied.touched.size && span.events.some((e) => e.t === "assistant" || (e.t === "call" && !e.call.note)))
		throw new HardFailure(`the reasoning model's reply recorded nothing of the span (${ops.length} operations, ${refused} failed validation)`, "reply");
	ledger.users.push(...span.users.map((u) => ({ ...u, seq: ledger.seq, ...(answered.get(u.id) ? { agent: answered.get(u.id) } : {}) })));
	Object.assign(ledger, fileLists(opt.cwd, ledger, { modified: [...(input.files?.modified ?? []), ...span.modified], read: [...(input.files?.read ?? []), ...span.read] }));
	ledger.paths = seenPaths(opt.cwd, ledger.paths, span.calls, ledger.seq, dim);
	ledger.pathsShown = 0; // until the rest of the record is settled
	ledger.lastSaid = lastSaid;

	// Step 7: fit the budget, then let a second model check the first one's work against what is left. The agent's
	// own durable statements are repaired: one the record does not hold is appended as it was said. The fit comes
	// first and leaves room for those notes, so the item that held a statement cannot be retired after the check.
	// Measured as Pi measures context: an image counts for what it costs there, not for its placeholder.
	const replaced = (input.ledger ? render(input.ledger).length : (input.previousSummary?.length ?? 0)) + [...span.raw.values()].reduce((n, t) => n + t.length, 0) + span.images * IMAGE_CHARS;
	let repaired = 0;
	let notesCut = 0;
	let heldAsked = 0;
	let durable: { id: string; text: string }[] = [];
	let durableAsked = 0;
	let retired: string[] = [];
	await lap("verify", async () => {
		const judged = await reported;
		({ kept: durable, asked: durableAsked } = judged);
		const noteRoom = Math.min(opt.budgetChars * NOTE_SHARE, durable.reduce((n, s) => n + s.text.length + NOTE_OVERHEAD, durable.length ? NOTES_HEADING : 0));
		retired = fitBudget(ledger, opt.budgetChars - noteRoom, pathRoom(ledger, opt.budgetChars));
		// Each statement is checked against the pieces of the ledger likeliest to hold it.
		const parts = chunks(ledger.items.map((i) => i.text).join("\n"));
		const asks = durable.flatMap((s, n) => likely(s.text, parts, 8).map((part) => ({ n, fact: s.text, part })));
		heldAsked = asks.length;
		const answers = await deps.judge(asks.map((a) => ({ state: { fact: a.fact, record: parts[a.part] }, questions: { held: HELD } })));
		jevMissing += judged.missing + answers.filter((a) => a?.held === undefined).length;
		// A missing answer counts as not held: when in doubt the statement is kept.
		const best = new Map(durable.map((s, n) => [s, Math.max(0, ...asks.flatMap((a, k) => (a.n === n ? [answers[k]?.held ?? 0] : [])))]));
		const unheld = durable.filter((s) => best.get(s)! < opt.heldAt);
		// When they will not all fit, those the record does not hold in any words come first, and of them the newest stay: the agent's last report is where the work resumes. One too long
		// for the room that is left takes none of it from the shorter ones before it. A record that what never leaves
		// has already put over its size gets these notes all the same: they are this compaction's own.
		const spare: Item[] = [];
		let room = noteRoom - NOTES_HEADING;
		const byNeed = unheld.toReversed().sort((a, b) => Number(best.get(a)! >= LIKELY_HELD) - Number(best.get(b)! >= LIKELY_HELD));
		const fits = new Set(byNeed.filter((s) => s.text.length + NOTE_OVERHEAD <= room && (room -= s.text.length + NOTE_OVERHEAD) >= 0));
		// Those beyond three quarters of the most notes may take, the oldest of them, may leave again below.
		let sure = opt.budgetChars * NOTE_SHARE * 0.75 - NOTES_HEADING;
		const extra = new Set([...fits].filter((s) => (sure -= s.text.length + NOTE_OVERHEAD) < 0));
		for (const s of unheld) {
			if (!fits.has(s)) {
				notesCut++;
				continue;
			}
			// A table keeps its rows on their own lines. Each opens with "|", so none can pass for a heading or a quoted message.
			const item: Item = { id: `a${ledger.nextId++}`, kind: "note", text: s.text, src: [s.id], seq: ledger.seq };
			ledger.items.push(item);
			applied.touched.add(item.id);
			repaired++;
			if (best.get(s)! >= LIKELY_HELD) spare.push(item);
			else if (extra.has(s)) spare.unshift(item);
		}
		// A statement the record likely holds in other words is not worth a compaction that would gain nothing, nor are
		// notes beyond the share they had when the budget was three quarters of what it is: a short session compacted then.
		while (spare.length && render(ledger).length >= replaced) {
			ledger.items.splice(ledger.items.indexOf(spare.pop()!), 1);
			repaired--;
			notesCut++;
		}
		const size = render(ledger).length;
		showPaths(ledger, Math.min(opt.budgetChars, replaced - 1) - size);
	});
	opt.signal?.throwIfAborted();

	// Step 8: render, and run the final gate against what was recorded before any model ran.
	const summary = await lap("render", () => {
		const summary = render(ledger);
		const live = new Map(ledger.items.map((i) => [i.id, i]));
		// Every earlier item is still exactly as it stood, or an applied operation changed it, or it left for a counted reason.
		for (const [id, json] of before) {
			const item = live.get(id);
			if (!item && !applied.removed.has(id) && !retired.includes(id)) throw new HardFailure(`item ${id} left the record without an operation`);
			if (item && !applied.touched.has(id) && JSON.stringify(item) !== json) throw new HardFailure(`item ${id} changed without an operation`);
		}
		for (const u of span.users) if (!summary.includes(`[u:${u.id}] ${capUser(u.text)}`)) throw new HardFailure(`user message ${u.id} missing from the record`);
		if (new Set(ledger.items.map((i) => i.id)).size !== ledger.items.length) throw new HardFailure("duplicate item id");
		for (const p of filesBefore) if (!ledger.modified.includes(p)) throw new HardFailure(`changed file ${p} dropped from the record`);
		if (summary.length >= replaced) throw new HardFailure(`there is too little to compact: the record (${summary.length} characters) would be no smaller than what it replaces (${replaced})`, "gain");
		return summary;
	});

	ms.total = Date.now() - t0;
	const calls = { inline: 0, evidence: 0, routine: 0 };
	for (const c of span.calls) calls[c.cls]++;
	return {
		ledger,
		summary,
		scores: { calls: span.calls.map((c) => ({ tool: c.tool, ok: c.ok, chars: c.out.length, cls: c.cls, finding: c.finding })) },
		stats: {
			ms,
			calls,
			jevRequests: triage.length + durableAsked + rules.length + heldAsked,
			jevMissing,
			promptChars: prompt.length,
			targetChars,
			// What the reasoning model wrote: not the notes, nor code's records of changes to the user's rules, nor the text
			// of an item it only closed.
			writtenChars: ledger.items.filter((i) => applied.touched.has(i.id) && i.kind !== "note" && !CODE_RECORD.test(i.text) && (!before.has(i.id) || JSON.parse(before.get(i.id)!).text !== i.text)).reduce((n, i) => n + i.text.length, 0),
			inputTokens: reply.inputTokens,
			outputTokens: reply.outputTokens,
			ops: ops.length,
			applied: applied.applied,
			rejected: applied.rejected,
			rules: rules.filter((r) => !r.lifts).length,
			demoted: applied.demoted,
			lifts: rules.filter((r) => r.lifts).length, // the checks asked of the judge (one too large to send, or held back by a breaker, is left unanswered)
			lifted: liftsJudged,
			miscited: applied.miscited,
			unanchored: applied.unanchored,
			retiredBudget: retired.length,
			repaired,
			durable: durable.length,
			notesCut,
			items: ledger.items.length,
			summaryChars: summary.length,
			overBudget: Math.max(0, summary.length - opt.budgetChars),
			fixedChars: fixedChars(ledger),
		},
	};
}
