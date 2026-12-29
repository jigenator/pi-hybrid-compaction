import type { JsonValue } from "pi-typesafe";
import { type ApplyContext, type ApplyResult, applyOps, bootstrap, CODE_RECORD, capUser, emptyLedger, fitBudget, fixedChars, type Item, type Ledger, MAX_ITEM_CHARS, pathRoom, render, ruleOps, seenPaths, showPaths } from "./ledger.ts";
import { argText, type Call, chunks, DURABLE, excerpt, extractSpan, fileLists, first, HELD, IMAGE_CHARS, INTERIM, LIFTED, likely, outputExcerpt, SAID, serializeSpan, type Span, type SpanEntry, statements } from "./span.ts";

/**
 * Decision model: for each request, the probability that each statement is true. A missing answer is undefined.
 * `signal` ends the call early: `compactSpan` aborts it when it returns, so no request outlives its compaction.
 */
export interface Judge {
	(requests: { state: Record<string, JsonValue>; questions: Record<string, string> }[], signal?: AbortSignal): Promise<(Record<string, number> | undefined)[]>;
	readonly refusal?: HardFailure;
}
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
const NOTE_SHARE = 1 / 8;
const NOTE_OVERHEAD = 40;
const NOTES_HEADING = 120;
const LIKELY_HELD = 0.5;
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
		const text = parts[i].filter(() => (answers[n++]?.interim ?? 0) < opt.interimAt).join(" ");
		return (answers[i]?.durable ?? 0) >= opt.durableAt && text.length >= 40 ? [{ id: s.id, text }] : [];
	});
	return { kept, asked: answers.length, missing: answers.filter((a) => !a).length };
}

const itemLine = (i: Item) => `[${i.id}] #${i.seq} ${i.kind}${i.status ? ` (${i.status})` : ""}: ${i.text}`;

export function parseOps(text: string): JsonValue[] {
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
	const over = new AbortController();
	const sent: Promise<unknown>[] = [];
	let refused: HardFailure | undefined;
	const judge: Judge = (requests) => {
		if (refused) return Promise.reject(refused);
		const answers = deps.judge(requests, over.signal);
		sent.push(answers.catch((e) => void (e instanceof HardFailure && e.kind === "refused" && (refused ??= e))));
		return answers;
	};
	const settle = async () => {
		over.abort();
		await Promise.all(sent);
	};
	Object.defineProperty(judge, "refusal", { get: () => refused ?? deps.judge.refusal });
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

	const { ledger, span } = await lap("extract", () => {
		const ledger: Ledger = input.ledger ? structuredClone(input.ledger) : input.previousSummary ? bootstrap(input.previousSummary) : emptyLedger();
		ledger.seq++;
		return { ledger, span: extractSpan(input.entries, opt.userTools, opt.reportTypes) };
	});
	const before = new Map(ledger.items.map((i) => [i.id, JSON.stringify(i)]));
	const filesBefore = fileLists(opt.cwd, ledger, { modified: [], read: [] }).modified;
	const lastReport = span.events.findLast((e) => e.t === "assistant");
	const context = {
		goal: first(dim(ledger.items.filter((i) => i.kind === "goal").map((i) => i.text).join(" ")), 1200),
		recent_user: [...ledger.users, ...span.users].slice(-3).map((u) => excerpt(dim(u.text), 500, 200)),
		latest_report: excerpt(dim(lastReport && lastReport.t !== "call" ? lastReport.text : ""), 300, 600),
	};

	const reported = durableStatements(span, deps.judge, opt);
	reported.catch(() => {});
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
			if (a.finding >= opt.evidenceAt) c.cls = "evidence";
		});
	});
	opt.signal?.throwIfAborted();
	await Promise.race([reported, undefined]);
	const refusal = deps.judge.refusal;
	if (refusal) throw refusal;

	const transcript = serializeSpan(span, opt.transcriptChars);
	if (transcript.length > opt.transcriptChars) throw new HardFailure(`the span is ${transcript.length} characters after reduction, more than the reasoning model can take (${opt.transcriptChars})`);
	const targetChars = Math.max(500, Math.round(Math.min(Math.max(transcript.length * 0.05, Math.min(MIN_TARGET, transcript.length / 4)), opt.budgetChars / 8) / 500) * 500);
	const prompt = [
		RULES,
		`<ledger>\n${ledger.items.map(itemLine).join("\n") || "(empty)"}\n</ledger>`,
		`<transcript>\n${transcript}\n</transcript>`,
		RULES,
		`This is compaction ${ledger.seq}. Target size: about ${targetChars} characters of item text in total across your operations, usually ${Math.round(targetChars / 400)} to ${Math.round(targetChars / 250)} items. Much less leaves out what the agent needs; much more crowds older records out.`,
		opt.focus ? `Additional focus from the user: ${opt.focus}` : "",
	].filter(Boolean).join("\n\n");
	const reply = await lap("reason", () => deps.reason(SYSTEM, prompt));
	opt.signal?.throwIfAborted();
	const ops = parseOps(reply.text);

	const ctx: ApplyContext = { raw: span.raw, spanUsers: new Set(span.users.map((u) => u.id)) };
	const userText = new Map([...ledger.users, ...span.users].map((u) => [u.id, u.text]));
	const answered = new Map(ledger.users.map((u) => [u.id, u.agent ?? ""]));
	let lastSaid = ledger.lastSaid ?? "";
	for (const e of span.events) {
		if (e.t === "assistant") lastSaid = excerpt(dim(e.text), 0, 600);
		else if (e.t === "user") answered.set(e.id, e.asked ?? lastSaid);
	}
	const checks = ruleOps(ledger, ops, ctx);
	const hidden = (t: string) => dim(t) !== t;
	const rules = checks.filter((r) => r.users.length && !hidden(r.lifts ? r.lifts.text : r.op.text));
	const said = new Set<unknown>();
	const lifted = new Map<unknown, Set<string>>();
	let liftsJudged = 0;
	await lap("verify", async () => {
		const answers = await deps.judge(
			rules.map((r) => {
				const said = r.users.map((id) => ({ agent: answered.get(id) ?? "", user: capUser(dim(userText.get(id) ?? "")) }));
				while (said.length > 1 && JSON.stringify(said).length > SAID_CHARS) said.splice(r.lifts ? 0 : 1, 1);
				const questions: Record<string, string> = r.lifts ? { lifted: LIFTED } : { said: SAID };
				let room = 3000;
				const others = (r.others ?? []).map((t) => first(dim(t), 300)).filter((t) => (room -= t.length) >= 0);
				const state: Record<string, JsonValue> = r.lifts ? { rule: r.lifts.text, others, said } : { rule: dim(r.op.text), said };
				return { state, questions };
			}),
		);
		rules.forEach((r, n) => {
			const p = r.lifts ? answers[n]?.lifted : answers[n]?.said;
			if (p === undefined) jevMissing++;
			else if (r.lifts) {
				if (p >= opt.liftAt) {
					liftsJudged++;
					lifted.set(r.op, (lifted.get(r.op) ?? new Set()).add(r.lifts.id));
				}
			} else if (p >= opt.saidAt) said.add(r.op);
		});
	});
	const applied: ApplyResult = await lap("apply", () => applyOps(ledger, ops, { ...ctx, said, lifted }));
	const refused = ops.length - applied.applied;
	if (ops.length >= 4 && refused > ops.length / 2) throw new HardFailure(`${refused} of ${ops.length} operations failed validation (${[...new Set(applied.rejected.map((r) => r.why))].slice(0, 3).join("; ")})`, "reply");
	if (!applied.touched.size && span.events.some((e) => e.t === "assistant" || (e.t === "call" && !e.call.note)))
		throw new HardFailure(`the reasoning model's reply recorded nothing of the span (${ops.length} operations, ${refused} failed validation)`, "reply");
	ledger.users.push(...span.users.map((u) => ({ ...u, seq: ledger.seq, ...(answered.get(u.id) && { agent: answered.get(u.id) }) })));
	Object.assign(ledger, fileLists(opt.cwd, ledger, { modified: [...(input.files?.modified ?? []), ...span.modified], read: [...(input.files?.read ?? []), ...span.read] }));
	ledger.paths = seenPaths(opt.cwd, ledger.paths, span.calls, ledger.seq, dim);
	ledger.pathsShown = 0;
	ledger.lastSaid = lastSaid;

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
		const parts = chunks(ledger.items.map((i) => i.text).join("\n"));
		const asks = durable.flatMap((s, n) => likely(s.text, parts, 8).map((part) => ({ n, fact: s.text, part })));
		heldAsked = asks.length;
		const answers = await deps.judge(asks.map((a) => ({ state: { fact: a.fact, record: parts[a.part] }, questions: { held: HELD } })));
		jevMissing += judged.missing + answers.filter((a) => a?.held === undefined).length;
		const best = new Map(durable.map((s, n) => [s, Math.max(0, ...asks.flatMap((a, k) => (a.n === n ? [answers[k]?.held ?? 0] : [])))]));
		const unheld = durable.filter((s) => best.get(s)! < opt.heldAt);
		const spare: Item[] = [];
		let room = noteRoom - NOTES_HEADING;
		const byNeed = unheld.toReversed().sort((a, b) => Number(best.get(a)! >= LIKELY_HELD) - Number(best.get(b)! >= LIKELY_HELD));
		const fits = new Set(byNeed.filter((s) => s.text.length + NOTE_OVERHEAD <= room && (room -= s.text.length + NOTE_OVERHEAD) >= 0));
		let sure = opt.budgetChars * NOTE_SHARE * 0.75 - NOTES_HEADING;
		const extra = new Set([...fits].filter((s) => (sure -= s.text.length + NOTE_OVERHEAD) < 0));
		for (const s of unheld) {
			if (!fits.has(s)) {
				notesCut++;
				continue;
			}
			const item: Item = { id: `a${ledger.nextId++}`, kind: "note", text: s.text, src: [s.id], seq: ledger.seq };
			ledger.items.push(item);
			applied.touched.add(item.id);
			repaired++;
			if (best.get(s)! >= LIKELY_HELD) spare.push(item);
			else if (extra.has(s)) spare.unshift(item);
		}
		while (spare.length && render(ledger).length >= replaced) {
			ledger.items.splice(ledger.items.indexOf(spare.pop()!), 1);
			repaired--;
			notesCut++;
		}
		const size = render(ledger).length;
		showPaths(ledger, Math.min(opt.budgetChars, replaced - 1) - size);
	});
	opt.signal?.throwIfAborted();

	const summary = await lap("render", () => {
		const summary = render(ledger);
		const live = new Map(ledger.items.map((i) => [i.id, i]));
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
			writtenChars: ledger.items.filter((i) => applied.touched.has(i.id) && i.kind !== "note" && !CODE_RECORD.test(i.text) && (!before.has(i.id) || JSON.parse(before.get(i.id)!).text !== i.text)).reduce((n, i) => n + i.text.length, 0),
			inputTokens: reply.inputTokens,
			outputTokens: reply.outputTokens,
			ops: ops.length,
			applied: applied.applied,
			rejected: applied.rejected,
			rules: rules.filter((r) => !r.lifts).length,
			demoted: applied.demoted,
			lifts: rules.filter((r) => r.lifts).length,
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
