import type { JsonValue } from "pi-typesafe";
import { argText, excerpt, first, outputExcerpt } from "./excerpt.ts";
import { isObject, isText } from "./guards.ts";

/** One projected session entry: the raw entry id and the model-visible messages it contributes. */
export type SpanEntry = {
	id: string;
	messages: any[];
};

/** inline: small enough to show whole. evidence: excerpt shown. routine: one line, output left in the session file. */
type CallClass = "inline" | "evidence" | "routine";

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
type SpanEvent =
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

const INLINE_CHARS = 300;

const textOf = (content: JsonValue | undefined): string =>
	isText(content)
		? content
		: Array.isArray(content)
			? content.map((b) => {
				if (!isObject(b) || !("type" in b)) return "";
				return b.type === "text" && "text" in b ? b.text : b.type === "image" ? "[image]" : "";
			}).filter(Boolean).join("\n")
			: "";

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

/** Project entries into a span. Only `userTools` can contribute user answers; `reportTypes` bypass triage as evidence. Outputs up to 300 characters go whole; triage would cost more than it saves. */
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
