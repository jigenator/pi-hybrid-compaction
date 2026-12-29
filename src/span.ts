import type { JsonValue } from "pi-typesafe";
import { isObject, isText } from "./guards.ts";
import { isAbsolute, relative, resolve } from "node:path";

/** One projected session entry: the raw entry id and the model-visible messages it contributes. */
export type SpanEntry = {
	id: string;
	messages: any[];
};

/** inline: small enough to show whole. evidence: excerpt shown. routine: one line, output left in the session file. */
export type CallClass = "inline" | "evidence" | "routine";

export interface Call {
	/** Entry id of the tool result; this is what ledger items cite. */
	id: string;
	tool: string;
	args: Record<string, JsonValue>;
	ok: boolean;
	out: string;
	cls: CallClass;
	finding?: number;
	/** Not a tool call: a long message from an extension, such as a subagent's report or a background job's result. */
	note?: true;
}

/** `asked` on a user event gives the agent's question, not part of the user's answer. */
export type SpanEvent =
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

const textOf = (content: JsonValue | undefined): string =>
	isText(content)
		? content
		: Array.isArray(content)
			? content.map((b) => {
				if (!isObject(b) || !("type" in b)) return "";
				return b.type === "text" && "text" in b ? b.text : b.type === "image" ? "[image]" : "";
			}).filter(Boolean).join("\n")
			: "";

/** The first or last `n` characters, never half of a two-unit character: some model APIs refuse a request that holds one. */
export const first = (s: string, n: number): string => s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");
export const last = (s: string, n: number): string => (n > 0 ? s.slice(-n).replace(/^[\uDC00-\uDFFF]/, "") : "");

const omitted = (n: number) => n ? `\n[… ${n} chars omitted …]\n` : "";
export const excerpt = (s: string, head: number, tail: number): string =>
	s.length <= head + tail + 60 ? s : first(s, head) + omitted(s.length - head - tail) + last(s, tail);

const failure = /\b(?:fail(?:s|ed|ing|ures?)?|fatal|panic(?:ked)?|traceback|assertion|\w{0,40}(?:errors?|exceptions?)|exit(?:ed)?(?: with)?(?:[ _-]?(?:code|status))?[:= ]{1,4}-?[1-9]\d{0,9})\b/gi;
const detail = /\b(?:warn(?:ings?)?|expected|received)\b/gi;
const success = /\b(?:pass(?:ed)?|verified|succeeded)\b/gi;

/** Jev can take 600 extra characters. In the transcript the middle comes out of the two ends, half from each. */
export function outputExcerpt(s: string, head: number, tail: number, extra = 0): string {
	const plain = excerpt(s, head, tail);
	if (plain === s) return plain;
	const room = extra || Math.min(1000, (head + tail) / 2);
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
			pattern.lastIndex = 0;
			let hit = pattern.exec(line);
			while (hit && index + pattern.lastIndex <= head) hit = pattern.exec(line);
			if (hit && index + hit.index >= s.length - tail) hit = null;
			if (hit) context = 2;
			else if (!context) continue;
			else context--;
			if (seen.has(line)) continue;
			seen.add(line);

			const limit = Math.min(hit ? 280 : 100, left);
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
export function argText(tool: string, args: Record<string, JsonValue>, max: number, redact: (text: string) => string = (s) => s): string {
	const main = args.command ?? args.path ?? args.code ?? args.query ?? args.url ?? args.task;
	const s = isText(main) ? main : JSON.stringify(args);
	return excerpt(redact(s.replace(/\s+/g, " ").trim()), max, 0).replace(/\n/g, " ");
}

function answers(details: any, shown: string, args: any): { text: string; asked: string } | undefined {
	if (!Array.isArray(details?.answers) || details.cancelled !== false || !shown.startsWith(ANSWERED)) return;
	if (shown !== envelope(details) || !askedSo(details.answers, args?.questions)) return;
	const all: any[] = details.answers;
	const flat = (s: JsonValue | undefined) => (isText(s) ? s.replace(/[\s\u0085]+/g, " ").trim() : "");
	const typed = (s: JsonValue | undefined) => (isText(s) ? s.trim() : "");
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

const ANSWERED = "User has answered your questions:";

function askedSo(all: any[], questions: JsonValue | undefined): boolean {
	if (!Array.isArray(questions) || !questions.length) return false;
	const nl = (v: JsonValue | undefined) => (isText(v) ? v.replace(/\r\n/g, "\n").replace(/\r/g, "") : undefined);
	return all.every((a) => {
		const q = questions[a.questionIndex];
		if (!isObject(q) || Array.isArray(q) || nl(q.question) !== a.question) return false;
		const options: any[] = Array.isArray(q.options) ? q.options : [];
		const option = (label: string) => options.find((o) => nl(o?.label) === label);
		if (a.kind === "option") return isText(a.answer) && !!option(a.answer) && (a.preview == null || nl(option(a.answer).preview) === a.preview);
		if (a.kind === "multi") return q.multiSelect === true && a.preview == null && (a.selected ?? []).every((l: string) => !!option(l));
		return a.preview == null;
	});
}

function envelope(details: any): string | undefined {
	const all: any[] = details.answers;
	const ok = (a: any) => Number.isSafeInteger(a?.questionIndex) && isText(a.question) && (a.kind === "multi" ? a.selected === undefined || (Array.isArray(a.selected) && a.selected.every(isText)) : ["option", "custom"].includes(a.kind) && (a.answer == null || isText(a.answer)));
	if (!all.every(ok) || all.some((a, n) => n && a.questionIndex <= all[n - 1].questionIndex) || !all.every((a) => (a.preview == null || isText(a.preview)) && (a.notes == null || isText(a.notes)))) return;
	const scalar = (a: any) => (a.kind === "multi" ? (a.selected?.length ? a.selected.join(", ") : "(no input)") : a.kind === "custom" ? a.answer || "(no input)" : (a.answer ?? "(no input)"));
	const segments = all.map((a) => `${[`"${a.question}"="${scalar(a)}"`, ...(a.preview ? [`selected preview: ${a.preview}`] : []), ...(a.notes ? [`user notes: ${a.notes}`] : [])].join(". ")}.`);
	if (details.globalNote != null && !isText(details.globalNote)) return;
	if (details.globalNote) segments.push(`global note: ${details.globalNote}.`);
	if (!segments.length) return;
	const typed = all.some((a) => a.kind === "custom" && !!a.answer);
	return `${ANSWERED} ${segments.join(" ")} ${typed ? `${TYPED_NOTE} ` : ""}You can now continue with the user's answers in mind.`;
}
const TYPED_NOTE = "Some answers were typed by the user instead of picked from your options. If a typed answer asks a question or asks you to explain something, answer it in visible message text, not only in your thinking, before you continue or ask more questions.";

const GOAL_MARK = /<!-- pi-goal-(?:prompt|continuation):[^\s>]+ -->$/;
const GOAL_OPEN = /Goal mode is active\. Complete this goal fully:|The active goal objective was updated\. |The user explicitly resumed the [\w-]+ goal\. |The active goal was waiting for an external event, and the user explicitly resumed it\. |Continue the active goal until it is complete:/;
function goalPrompt(text: string): { user?: string; note: string } | undefined {
	if (!GOAL_MARK.test(text)) return;
	const at = Math.max(0, text.search(GOAL_OPEN));
	const user = text.slice(0, at).trim();
	return { ...(user && { user }), note: `pi-goal: ${first(text.slice(at).split("\n")[0], 300)}` };
}

/** Project entries into a span. Only `userTools` can contribute user answers; `reportTypes` bypass triage as evidence. */
export function extractSpan(entries: SpanEntry[], userTools: readonly string[] = [], reportTypes: readonly string[] = []): Span {
	const span: Span = { events: [], users: [], calls: [], raw: new Map(), modified: [], read: [], images: 0 };
	const pending = new Map<string, { tool: string; args: Record<string, JsonValue>; entry: string }>();
	const addRaw = (id: string, text: string) => span.raw.set(id, (span.raw.get(id) ?? "") + text + "\n");
	const unanswered = () => {
		for (const p of pending.values()) {
			span.events.push({ t: "note", id: p.entry, text: `${p.tool}: ${argText(p.tool, p.args, 160)} → no result: interrupted before it ran or finished` });
			addRaw(p.entry, JSON.stringify(p.args));
		}
		pending.clear();
	};
	const addUser = (id: string, text: string, asked?: string) => {
		span.users.push({ id, text, ...(asked && { asked }) });
		span.events.push({ t: "user", id, text, ...(asked && { asked }) });
	};

	for (const { id, messages } of entries) {
		for (const m of messages) {
			if (m.role === "bashExecution" && m.excludeFromContext) continue;
			if (Array.isArray(m.content)) span.images += m.content.filter((b: any) => b?.type === "image").length;
			if (m.role === "user" || m.role === "assistant") unanswered();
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
				const answered = made && userTools.includes(p.tool) && m.toolName === p.tool && !m.isError ? answers(m.details, out, p.args) : undefined;
				if (answered) addUser(id, answered.text, answered.asked);
				for (const c of [{ name: p.tool, arguments: p.args }, ...(m.nestedCalls?.calls ?? [])]) {
					const path = c.arguments?.path;
					if (isText(path)) (c.name === "read" ? span.read : c.name === "edit" || c.name === "write" ? span.modified : []).push(path);
				}
			} else if (m.role !== "system") {
				const failed = m.role === "bashExecution" && (m.cancelled || !!m.exitCode);
				const outcome = m.cancelled ? "\n(command cancelled)" : m.exitCode ? `\n(exit code ${m.exitCode})` : "";
				const text = (m.role === "bashExecution" ? `$ ${m.command}\n${m.output ?? ""}${outcome}` : (m.summary ?? textOf(m.content))).trim();
				if (!text) continue;
				addRaw(id, text);
				if (text.length <= INLINE_CHARS) {
					span.events.push({ t: "note", id, text });
					continue;
				}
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

export const DURABLE = "`line` records something that will still be true and worth knowing after the current step is finished: a result, a decision and its reason, a measurement, a verified outcome, a failure and its cause, or a fact about the code, data or environment";
export const INTERIM = "`line` only says what is being done right now or will be done next, that something is still running or pending, or that the reader need not act";
export const HELD = "The information stated in `fact` is also present in `record`; the wording may differ";
export const SAID = "In `said`, each `user` text is the user's own words and each `agent` text is what the agent had just told them. Going by the user's own words, the user asked for, chose, agreed to or complained about what `rule` records";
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
			const given = Object.entries(c.args).filter(([, v]) => v != null);
			const all = given.map(([k, v]) => `${k}=${isText(v) ? v : JSON.stringify(v)}`).join(", ");
			const what = c.note ? excerpt(c.out.replace(/\s+/g, " "), 160, 0) : given.length > 1 && all.length <= 200 ? all.replace(/\s+/g, " ") : argText(c.tool, c.args, 160);
			let block = `[t:${c.id}] ${c.tool}: ${what} → ${c.ok ? "ok" : "ERROR"} ${c.out.length}ch`;
			if (all.length > 200) block += `\nargs <<<\n${guard(excerpt(all, cap(2000), cap(1000)))}\n>>>`;
			if (c.cls !== "routine") block += `\n<<<\n${guard(c.cls === "inline" ? c.out.trim() : outputExcerpt(c.out, cap(c.note ? 6000 : 1500), cap(c.note ? 6000 : 2500)))}\n>>>`;
			lines.push(block);
		}
		return lines.join("\n");
	};
	let text = render(1);
	for (const scale of [0.5, 0.25, 0.1]) if (text.length > budgetChars) text = render(scale);
	return text;
}
