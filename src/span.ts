// Step 2: turn the projected session entries being compacted into a span that code can reason about.
import { isAbsolute, relative, resolve } from "node:path";

/** One projected session entry: the raw entry id and the model-visible messages it contributes. */
export interface SpanEntry {
	id: string;
	messages: any[];
}

/** inline: small enough to show whole. evidence: excerpt shown. routine: one line, output left in the session file. */
export type CallClass = "inline" | "evidence" | "routine";

export interface Call {
	/** Entry id of the tool result; this is what ledger items cite. */
	id: string;
	tool: string;
	args: Record<string, unknown>;
	ok: boolean;
	out: string;
	cls: CallClass;
	finding?: number;
	/** Not a tool call: a long message from an extension, such as a subagent's report or a background job's result. */
	note?: true;
}

export type SpanEvent =
	/** `asked`, on a user event: the questions the agent put through a question tool, which the text answers. */
	| { t: "user" | "assistant" | "note"; id: string; text: string; asked?: string }
	| { t: "call"; call: Call };

export interface Span {
	events: SpanEvent[];
	users: { id: string; text: string; asked?: string }[];
	calls: Call[];
	/** Entry id -> full original text, for checking that ledger text is anchored in the session. */
	raw: Map<string, string>;
	modified: string[];
	read: string[];
	/** Images in the span. The transcript shows each as a placeholder; in Pi's context each costs `IMAGE_CHARS`. */
	images: number;
}

/** What Pi counts an image as when it estimates context (`ESTIMATED_IMAGE_CHARS` in its compaction code). */
export const IMAGE_CHARS = 4800;

/** Outputs this small go to the reasoning model whole; triage would cost more than it saves. */
export const INLINE_CHARS = 300;

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((b) => (b?.type === "text" ? b.text : b?.type === "image" ? "[image]" : "")).filter(Boolean).join("\n")
			: "";

/** The first or last `n` characters, never half of a two-unit character: some model APIs refuse a request that holds one. */
export const first = (s: string, n: number): string => s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");
export const last = (s: string, n: number): string => (n > 0 ? s.slice(-n).replace(/^[\uDC00-\uDFFF]/, "") : ""); // slice(-0) is the whole string

const omitted = (n: number) => n ? `\n[… ${n} chars omitted …]\n` : "";
export const excerpt = (s: string, head: number, tail: number): string =>
	s.length <= head + tail + 60 ? s : first(s, head) + omitted(s.length - head - tail) + last(s, tail);

// A run of passing tests or warnings must not spend the room for the first failure.
// shortcut: words miss measurements and unexpected findings in general, revisit when labelled logs can calibrate scoring.
const failure = /\b(?:fail(?:s|ed|ing|ures?)?|fatal|panic(?:ked)?|traceback|assertion|\w{0,40}(?:errors?|exceptions?)|exit(?:ed)?(?: with)?(?:[ _-]?(?:code|status))?[:= ]{1,4}-?[1-9]\d{0,9})\b/gi;
const detail = /\b(?:warn(?:ings?)?|expected|received)\b/gi;
const success = /\b(?:pass(?:ed)?|verified|succeeded)\b/gi;

/** Jev can take 600 extra characters. In the transcript the middle comes out of the two ends, half from each. */
export function outputExcerpt(s: string, head: number, tail: number, extra = 0): string {
	const plain = excerpt(s, head, tail);
	if (plain === s) return plain;
	const room = extra || Math.min(1000, (head + tail) / 2);
	// Allow for both outer gaps, and one new guard at the start of the tail and on each selected line.
	const marker = omitted(s.length).length;
	let used = 2 * marker + 1;
	const seen = new Set<string>();
	let middle = "", start = 0, end = 0;
	for (const pattern of [failure, detail, success]) {
		let context = 0;
		for (const { 0: line, index } of s.matchAll(/[^\r\n\u2028\u2029]+/g)) {
			const left = room - used - (middle ? marker : 0) - 1;
			if (index >= s.length - tail || left < 40) break;
			if (index + line.length <= head) continue;
			// A single line can span both cuts. Look for the first match not already shown.
			pattern.lastIndex = 0;
			let hit = pattern.exec(line);
			while (hit && index + pattern.lastIndex <= head) hit = pattern.exec(line);
			if (hit && index + hit.index >= s.length - tail) hit = null;
			if (hit) context = 2; // e.g. expected and received after a failed assertion
			else if (!context) continue;
			else context--;
			if (seen.has(line)) continue;
			seen.add(line);

			const limit = Math.min(hit ? 280 : 100, left);
			// On a long line keep the match itself, not just the start of the line.
			const at = hit && line.length > limit ? hit.index - last(line.slice(0, hit.index), Math.floor(limit / 3)).length : 0;
			const text = first(line.slice(at), limit);
			const gap = middle ? s.slice(end, index + at) : "";
			const join = gap.length <= 2 && !gap.trim() ? gap : omitted(gap.length);
			if (!middle) start = index + at;
			middle += join + text;
			end = index + at + text.length;
			used += join.length + text.length + 1;
		}
		if (middle) break;
	}
	if (!middle) return plain;
	const cut = extra ? 0 : Math.ceil(used / 2);
	const top = first(s, Math.min(head - cut, start));
	const bottom = last(s, Math.min(tail - cut, s.length - end));
	return top + omitted(start - top.length) + middle + omitted(s.length - bottom.length - end) + bottom;
}

/** The one argument that identifies a call, e.g. the command or the path. `redact` is applied before it is cut to `max`. */
export function argText(tool: string, args: Record<string, unknown>, max: number, redact: (text: string) => string = (s) => s): string {
	const main = args.command ?? args.path ?? args.code ?? args.query ?? args.url ?? args.task;
	const s = typeof main === "string" ? main : JSON.stringify(args);
	return excerpt(redact(s.replace(/\s+/g, " ").trim()), max, 0).replace(/\n/g, " ");
}

/**
 * The user's part of what a question tool returned: the options they picked and the text they typed, with the questions
 * apart as what the agent asked. The tool's own text holds both, beside the previews of the options and its advice to
 * the agent; quoted whole as the user's message, all of that would pass for the user's instruction.
 * An option's label and a question are the agent's wording, so each is kept to one line: with a line break in it, a
 * label the user picked could open a line of the record as a message the user never sent.
 * The answers are taken only as the agent was shown them: the tool's text must be the one it writes from them. Pi keeps `details` when an edit of the context replaces a result's text, and an answer edited out
 * of what the agent read must not come back as the user's.
 * shortcut: reads the `details.answers` that ask_user_question writes, and a result of any other shape stays a tool's
 * output; upgrade when another question tool is named in `userTools`.
 */
function answers(details: any, shown: string, args: any): { text: string; asked: string } | undefined {
	// A questionnaire the user declined gave the agent no answer, and a note typed on it was never shown to the agent.
	if (!Array.isArray(details?.answers) || details.cancelled !== false || !shown.startsWith(ANSWERED)) return;
	// The answers only if the text is the one the tool writes from them, whole: an edit anywhere in it (an answer
	// changed, a note lengthened, an old answer left standing in a preview) leaves it a tool's output.
	if (shown !== envelope(details) || !askedSo(details.answers, args?.questions)) return;
	const all: any[] = details.answers;
	const flat = (s: unknown) => (typeof s === "string" ? s.replace(/[\s\u0085]+/g, " ").trim() : "");
	const typed = (s: unknown) => (typeof s === "string" ? s.trim() : "");
	const said: string[] = [];
	const asked: string[] = [];
	for (const [k, a] of all.entries()) {
		if (!["option", "custom", "multi"].includes(a?.kind)) return;
		const picked = a.kind === "multi" ? (Array.isArray(a.selected) ? a.selected.map(flat).filter(Boolean).join(", ") : "") : a.kind === "option" ? flat(a.answer) : typed(a.answer);
		const note = typed(a.notes) ? `(note: ${typed(a.notes)})` : "";
		if (!picked && !note) continue;
		const n = all.length > 1 ? `${k + 1}. ` : "";
		said.push(`${n}${[picked, note].filter(Boolean).join(" ")}`);
		asked.push(`${n}${flat(a.question)}`);
	}
	if (typed(details.globalNote)) said.push(`(note: ${typed(details.globalNote)})`);
	return said.length ? { text: said.join("\n"), asked: excerpt(asked.join(" "), 600, 0).replace(/\n/g, " ") } : undefined;
}

/**
 * `userTools` names the tools whose result holds the user's own answer, such as a question the agent put to the user.
 * `reportTypes` names the extension messages that are a finished report, such as a subagent's: those are read as
 * evidence without asking the decision model, which left all three of one session's as a single line each.
 */
/** How ask_user_question's text opens when the user answered. */
const ANSWERED = "User has answered your questions:";

/**
 * Whether each answer answers a question the paired call asked, as the tool asked it: the question at its index, word
 * for word, an option's label and preview among that question's options, a pick of several only where it allowed
 * several. A result whose text and details agree with each other could still answer another call's questions.
 * The tool turns the call's line breaks into "\n" before asking, and so does this.
 */
function askedSo(all: any[], questions: unknown): boolean {
	// The tool refuses a call with no question, so a result beside one answers nothing (a global note alone included).
	if (!Array.isArray(questions) || !questions.length) return false;
	const nl = (v: unknown) => (typeof v === "string" ? v.replace(/\r\n/g, "\n").replace(/\r/g, "") : undefined);
	return all.every((a) => {
		const q = questions[a.questionIndex];
		if (!q || nl(q.question) !== a.question) return false;
		const options: any[] = Array.isArray(q.options) ? q.options : [];
		const option = (label: unknown) => options.find((o) => nl(o?.label) === label);
		// An option's answer is the label of an option offered, never empty of one.
		if (a.kind === "option") return typeof a.answer === "string" && !!option(a.answer) && (a.preview == null || nl(option(a.answer).preview) === a.preview);
		if (a.kind === "multi") return q.multiSelect === true && a.preview == null && (a.selected ?? []).every((l: string) => !!option(l));
		return a.preview == null; // typed by the user
	});
}

/**
 * The text ask_user_question returns for `details`, built as its `buildQuestionnaireResponse` builds it: one segment
 * per answer in the order of the questions, then the global note, then its advice to the agent.
 * shortcut: a copy of rpiv-ask-user-question's envelope (`tool/response-envelope.ts`); when the tool changes it, no
 * answer matches and every questionnaire stays a tool's output, until this copy follows.
 */
function envelope(details: any): string | undefined {
	const all: any[] = details.answers;
	const str = (v: unknown) => typeof v === "string";
	const ok = (a: any) => Number.isSafeInteger(a?.questionIndex) && str(a.question) && (a.kind === "multi" ? a.selected === undefined || (Array.isArray(a.selected) && a.selected.every(str)) : ["option", "custom"].includes(a.kind) && (a.answer == null || str(a.answer)));
	// Each question answered once, in order: the tool writes the first answer it finds for each.
	if (!all.every(ok) || all.some((a, n) => n && a.questionIndex <= all[n - 1].questionIndex) || !all.every((a) => (a.preview == null || str(a.preview)) && (a.notes == null || str(a.notes)))) return;
	const scalar = (a: any) => (a.kind === "multi" ? (a.selected?.length ? a.selected.join(", ") : "(no input)") : a.kind === "custom" ? a.answer || "(no input)" : (a.answer ?? "(no input)"));
	const segments = all.map((a) => `${[`"${a.question}"="${scalar(a)}"`, ...(a.preview ? [`selected preview: ${a.preview}`] : []), ...(a.notes ? [`user notes: ${a.notes}`] : [])].join(". ")}.`);
	if (details.globalNote != null && !str(details.globalNote)) return;
	if (details.globalNote) segments.push(`global note: ${details.globalNote}.`);
	if (!segments.length) return;
	const typed = all.some((a) => a.kind === "custom" && !!a.answer);
	return `${ANSWERED} ${segments.join(" ")} ${typed ? `${TYPED_NOTE} ` : ""}You can now continue with the user's answers in mind.`;
}
const TYPED_NOTE = "Some answers were typed by the user instead of picked from your options. If a typed answer asks a question or asks you to explain something, answer it in visible message text, not only in your thinking, before you continue or ask more questions.";

/**
 * pi-goal sends its prompts as the user's messages: its own rules for the agent, with the Goal's objective among them
 * and, on a resume after a wait, a reason the agent wrote. None of it is the user's message, the objective included:
 * telling the objective apart has left the agent's words passing for the user's in three reviews in a row, and pi-goal
 * gives the agent the objective again with every turn while the Goal runs. The prompt is context, as an extension's
 * message is; text before it, put there by the user or another extension, stays the user's.
 * A prompt is known as pi-goal's runtime knows its own: the message ends with its marker. It starts at the first of its
 * openings, so that nothing the agent wrote inside it (a wait reason) can move its start later.
 * shortcut: a message whose marker was edited away is the user's whole; knows pi-goal 0.58's wording, upgrade when that
 * changes (the test on its prompt builders fails then).
 */
const GOAL_MARK = /<!-- pi-goal-(?:prompt|continuation):[^\s>]+ -->$/;
const GOAL_OPEN = /Goal mode is active\. Complete this goal fully:|The active goal objective was updated\. |The user explicitly resumed the [\w-]+ goal\. |The active goal was waiting for an external event, and the user explicitly resumed it\. |Continue the active goal until it is complete:/;
function goalPrompt(text: string): { user?: string; note: string } | undefined {
	if (!GOAL_MARK.test(text)) return;
	const at = Math.max(0, text.search(GOAL_OPEN));
	const user = text.slice(0, at).trim();
	return { ...(user && { user }), note: `pi-goal: ${first(text.slice(at).split("\n")[0], 300)}` };
}

export function extractSpan(entries: SpanEntry[], userTools: readonly string[] = [], reportTypes: readonly string[] = []): Span {
	const span: Span = { events: [], users: [], calls: [], raw: new Map(), modified: [], read: [], images: 0 };
	const pending = new Map<string, { tool: string; args: Record<string, unknown>; entry: string }>();
	const addRaw = (id: string, text: string) => span.raw.set(id, (span.raw.get(id) ?? "") + text + "\n");
	// A call the user interrupted has no result. It keeps a line, or the record could not say it was ever started.
	const unanswered = () => {
		for (const p of pending.values()) {
			span.events.push({ t: "note", id: p.entry, text: `${p.tool}: ${argText(p.tool, p.args, 160)} → no result: interrupted before it ran or finished` });
			addRaw(p.entry, JSON.stringify(p.args));
		}
		pending.clear();
	};
	// What the user said in an entry whose text is counted on its own: what a record replaces is the context, once.
	const addUser = (id: string, text: string, asked?: string) => {
		span.users.push({ id, text, ...(asked && { asked }) });
		span.events.push({ t: "user", id, text, ...(asked && { asked }) });
	};

	for (const { id, messages } of entries) {
		for (const m of messages) {
			// `!!` output: the user ran the command on condition that no model sees it, and Pi leaves it out of every request.
			if (m.role === "bashExecution" && m.excludeFromContext) continue;
			if (Array.isArray(m.content)) span.images += m.content.filter((b: any) => b?.type === "image").length;
			if (m.role === "user" || m.role === "assistant") unanswered(); // results follow their calls directly
			if (m.role === "user") {
				const text = textOf(m.content).trim();
				if (!text) continue;
				addRaw(id, text);
				const goal = goalPrompt(text);
				if (!goal) addUser(id, text);
				else {
					span.events.push({ t: "note", id, text: goal.note });
					if (goal.user) addUser(id, goal.user);
				}
			} else if (m.role === "assistant") {
				const blocks: any[] = Array.isArray(m.content) ? m.content : [];
				const text = blocks.flatMap((b) => b.type === "text" ? [b.text] : []).join("\n").trim();
				if (text) {
					span.events.push({ t: "assistant", id, text });
					addRaw(id, text);
				}
				for (const b of blocks) if (b.type === "toolCall") pending.set(b.id, { tool: b.name, args: b.arguments ?? {}, entry: id });
			} else if (m.role === "toolResult") {
				const made = pending.get(m.toolCallId);
				const p = made ?? { tool: m.toolName ?? "tool", args: {} };
				pending.delete(m.toolCallId);
				const out = textOf(m.content);
				const call: Call = { id, tool: p.tool, args: p.args, ok: !m.isError, out, cls: out.length <= INLINE_CHARS ? "inline" : "routine" };
				span.calls.push(call);
				span.events.push({ t: "call", call });
				addRaw(id, `${JSON.stringify(p.args)}\n${out}`);
				// What the user answered through a question tool is the user's own words: quoted in the log, and what a goal or
				// constraint may cite. As a tool result it was neither, and in replay three chains had a goal change refused for
				// citing one. Only the answers are: the call above keeps the questions and the tool's text, as a tool's.
				const answered = made && userTools.includes(p.tool) && m.toolName === p.tool && !m.isError ? answers(m.details, out, p.args) : undefined;
				if (answered) addUser(id, answered.text, answered.asked);
				// Calls made from codemode scripts are recorded on the script's result, as Pi's own file tracking reads them.
				for (const c of [{ name: p.tool, arguments: p.args }, ...(m.nestedCalls?.calls ?? [])]) {
					const path = c.arguments?.path;
					if (typeof path === "string") (c.name === "read" ? span.read : c.name === "edit" || c.name === "write" ? span.modified : []).push(path);
				}
			} else if (m.role !== "system") {
				// Extension notifications, user `!` commands, branch summaries: context, but not the user's own words.
				const failed = m.role === "bashExecution" && (m.cancelled || !!m.exitCode);
				const outcome = m.cancelled ? "\n(command cancelled)" : m.exitCode ? `\n(exit code ${m.exitCode})` : "";
				const text = (m.role === "bashExecution" ? `$ ${m.command}\n${m.output ?? ""}${outcome}` : (m.summary ?? textOf(m.content))).trim();
				if (!text) continue;
				addRaw(id, text);
				if (text.length <= INLINE_CHARS) {
					span.events.push({ t: "note", id, text });
					continue;
				}
				// A long one is triaged like tool output, where a job notification becomes one line. A finished report is not asked about.
				const call: Call = { id, tool: m.customType ?? m.role, args: {}, ok: !failed, out: text, cls: reportTypes.includes(m.customType) ? "evidence" : "routine", note: true };
				span.calls.push(call);
				span.events.push({ t: "call", call });
			}
		}
	}
	unanswered();
	return span;
}

/**
 * Every file the agent changed or read, newest first, counted as Pi counts them: scratch files and files outside the
 * workspace included, because later work went back to them. A file read and later changed is listed as changed only.
 */
export function fileLists(cwd: string, prev: { modified: string[]; read: string[] }, span: Pick<Span, "modified" | "read">) {
	const norm = (p: string) => {
		const abs = isAbsolute(p) ? resolve(p) : resolve(cwd, p);
		const rel = relative(cwd, abs);
		return rel && !rel.startsWith("..") ? rel : abs;
	};
	// The earlier lists are normalized too: those taken over from one of Pi's summaries hold paths as the agent typed them.
	const modified = [...new Set([...span.modified.toReversed(), ...prev.modified].map(norm))];
	const read = [...new Set([...span.read.toReversed(), ...prev.read].map(norm))].filter((p) => !modified.includes(p));
	return { modified, read };
}

/**
 * The agent's own messages, one statement per line; these are what the repair step checks the record against.
 * Fenced code is skipped and a table stays whole: a single row or a line of code means nothing on its own.
 * `redact` is applied to a message before it is split, so a credential spread over several lines is blanked whole.
 */
export function statements(span: Span, redact: (text: string) => string = (s) => s): { id: string; text: string }[] {
	const seen = new Set<string>();
	const out: { id: string; text: string }[] = [];
	for (const e of span.events) {
		if (e.t !== "assistant") continue;
		const units: string[] = [];
		let fenced = false;
		let table = false;
		// Every kind of line break, so that no statement can carry a second line into the record.
		for (const raw of redact(e.text).split(/\r?\n|[\r\v\f\u0085\u2028\u2029]/)) {
			const line = raw.trim();
			if (line.startsWith("```")) fenced = !fenced;
			else if (fenced) continue;
			else if (line.startsWith("|") && table) units[units.length - 1] += `\n${line}`;
			else units.push(line.replace(/^([-*]|\d+\.)\s+/, ""));
			table = !fenced && line.startsWith("|");
		}
		for (const u of units) if (u.length >= 40 && !u.startsWith("```") && !seen.has(u) && seen.add(u)) out.push({ id: e.id, text: u.length > 800 ? `${first(u, 800)} […]` : u });
	}
	return out;
}

/**
 * Split text on line breaks into pieces small enough for Jev to find a fact in. Measured on 50 notes that were in a
 * record word for word: found in 20% of cases with 20,000-character pieces, 92% at 8,000 and 100% at 2,500.
 */
export function chunks(text: string, size = 2_500): string[] {
	const out: string[] = [];
	let cur = "";
	for (const line of text.split("\n")) {
		if (cur.length + line.length > size && cur) {
			out.push(cur);
			cur = "";
		}
		cur += `${line}\n`;
	}
	return cur.trim() ? [...out, cur] : out;
}

/**
 * The pieces most likely to hold a fact, by shared words, so the live check asks Jev about a few pieces and not all.
 * A paraphrase sharing no words with its piece is missed and counts as not held, which errs toward keeping the fact.
 */
export function likely(fact: string, parts: string[], k = 5): number[] {
	const words = [...new Set(fact.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])];
	return parts
		.flatMap((p, i) => {
			const n = words.filter((w) => p.toLowerCase().includes(w)).length;
			return n > 0 ? [{ i, n }] : [];
		})
		.sort((a, b) => b.n - a.n)
		.slice(0, k)
		.map((x) => x.i);
}

// Wording and threshold chosen on 90 hand-labelled lines from one session: this kept 91% of the lines worth keeping
// and let in 24% of the rest, against 88% and 36% for the first wording at 0.5.
export const DURABLE = "`line` records something that will still be true and worth knowing after the current step is finished: a result, a decision and its reason, a measurement, a verified outcome, a failure and its cause, or a fact about the code, data or environment";
// At 0.9 this picked out only pure status sentences ("Validation is still running.", "No action needed.") in a sample of 75.
export const INTERIM = "`line` only says what is being done right now or will be done next, that something is still running or pending, or that the reader need not act";
export const HELD = "The information stated in `fact` is also present in `record`; the wording may differ";
// Asked of every goal or constraint a reply writes. Wording and threshold chosen on 106 hand-labelled pairs from three
// saved chains: 50 rules beside the user messages they cite, 30 beside another user message of the session, and 26
// items the agent wrote from its own work beside a user message of the same span. At 0.6 this kept 50 of the 50 and let
// in 6 of the 56; twelve invented instructions scored 0.38 or lower. A wording that required the messages to state
// everything in the rule let in fewer (1 of the 56 at 0.4) but lost 5 of the 50.
export const SAID = "In `said`, each `user` text is the user's own words and each `agent` text is what the agent had just told them. Going by the user's own words, the user asked for, chose, agreed to or complained about what `rule` records";
// Asked before a reply may drop, replace or rewrite a constraint the user gave, or drop a goal. Wording and threshold
// chosen on the operations the saved chains hold and on made-up cases, each rule beside the user messages cited for it
// and the other goals and constraints of a replay ledger that held it. At 0.5 this passed the 3 drops the user had
// asked for, the 4 drops read beside the last eight messages of their span, 7 of 11 made-up lifts and 7 of 8 lifts
// made by pointing ("No, that rule no longer applies" after the agent named the rule). It passed 1 of 110 saved rules
// beside a later message that did not lift them, 1 of 49 beside the last eight messages of a span, none of 13 made-up
// ones, and none of 8 where the user ended another rule by pointing at it.
// The user's other rules are shown beside the one asked about, and words that end one of those do not end it. With the
// earlier wording, "that rule no longer applies" said of one rule ended any rule it was asked about (0.88 to 0.97,
// with or without the others shown). The lift it misses is a wait
// the user ended by giving what was waited for ("which colour?" "Black. Go ahead"): that rule stays, with a note.
// Asking about the old and the new text together was no use: it passed 7 of 8 hand-made rewrites that left out what
// the user had not lifted. Nor was asking apart whether the user's words were about the rule: that refused every real
// drop. The counts are .pi/tmp/review-r4/liftcal9-scores.json.
export const LIFTED = "In `said`, each `user` text is the user's own words and each `agent` text is what the agent had just told them. Going by the user's own words, the user asked for something that `rule` forbids or holds back, or said that `rule` itself is over, reversed, replaced or no longer wanted. When the user ends a rule without naming it, it is `rule` only if the agent's words just before, or the rest of the user's words, were about `rule` and no other rule. `others` are the user's other rules: words that end one of those do not end `rule`";

/**
 * The span as the reasoning model reads it.
 *
 * A call's arguments are the agent's own actions: the code it wrote, the edits it made, the commands it ran. They are
 * shown nearly whole, as Pi shows them to its own summarizer; a line holding only the path of an edit would hide what
 * was implemented. Outputs are shown by triage class: whole, as an excerpt, or not at all.
 *
 * If the result would not fit `budgetChars`, every cap is scaled down together until it does.
 */
export function serializeSpan(span: Span, budgetChars = 500_000): string {
	// Text from a tool or a file could otherwise open a line that reads as one of this transcript's own markers.
	const guard = (s: string) => s.replace(/^(?=\[[uant]:|<<<|>>>|<\/?(?:transcript|ledger)>)/gm, "\\");
	const render = (scale: number) => {
		const cap = (n: number) => Math.round(n * scale);
		const lines: string[] = [];
		for (const e of span.events) {
			if (e.t !== "call") {
				lines.push(`[${e.t[0]}:${e.id}] ${guard(e.text)}`);
				continue;
			}
			const c = e.call;
			const given = Object.entries(c.args).filter(([, v]) => v != null); // some models send every optional argument as null
			const all = given.map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ");
			// A short call with several arguments shows them all: the path alone would hide what a small edit changed.
			const what = c.note ? excerpt(c.out.replace(/\s+/g, " "), 160, 0) : given.length > 1 && all.length <= 200 ? all.replace(/\s+/g, " ") : argText(c.tool, c.args, 160);
			let block = `[t:${c.id}] ${c.tool}: ${what} → ${c.ok ? "ok" : "ERROR"} ${c.out.length}ch`;
			if (all.length > 200) block += `\nargs <<<\n${guard(excerpt(all, cap(2000), cap(1000)))}\n>>>`;
			// Pi gives its summarizer extension messages whole, so a report gets far more room than a command's output.
			if (c.cls !== "routine") block += `\n<<<\n${guard(c.cls === "inline" ? c.out.trim() : outputExcerpt(c.out, cap(c.note ? 6000 : 1500), cap(c.note ? 6000 : 2500)))}\n>>>`;
			lines.push(block);
		}
		return lines.join("\n");
	};
	let text = render(1);
	for (const scale of [0.5, 0.25, 0.1]) if (text.length > budgetChars) text = render(scale);
	return text;
}
