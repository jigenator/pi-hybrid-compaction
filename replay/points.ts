import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { buildSessionProjection } from "@earendil-works/pi-coding-agent";
import { anchors } from "../src/anchors.ts";
import { isText } from "../src/guards.ts";
import type { SpanEntry } from "../src/span.ts";

export interface Point {
	n: number;
	entries: SpanEntry[];
	native: { summary: string; prose: string; seconds: number; outputTokens?: number; model?: string };
	/** Identifiers the session went on to use that first appeared before the cut and are not in the kept tail. */
	needed: string[];
}

export const stripFileLists = (summary: string) => summary.replace(/<(read-files|modified-files|other-paths)>[\s\S]*?<\/\1>/g, "");

/**
 * Is a value in a record, by exact text? A hybrid record lists files relative to the workspace and Pi's summary lists
 * them as the agent typed them, so a path under the workspace counts in either form.
 */
export function holds(record: string, value: string, cwd: string): boolean {
	if (record.includes(value)) return true;
	for (const root of [cwd, cwd.replace(homedir(), "~")]) {
		if (!value.startsWith(`${root}/`)) continue;
		const rel = value.slice(root.length + 1).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		if (new RegExp(`(^|[^\\w./~-])${rel}($|[^\\w-])`, "m").test(record)) return true;
	}
	return false;
}

/** Rebuild real cuts, summaries and subsequent work from a session file without modifying it. */
export function loadPoints(file: string) {
	const entries: any[] = [];
	let cwd = process.cwd();
	for (const line of readFileSync(file, "utf8").split("\n")) {
		if (!line) continue;
		const e = JSON.parse(line);
		if (e.type === "session") cwd = e.cwd ?? cwd;
		else entries.push(e);
	}
	const byId = new Map(entries.map((e) => [e.id, e]));
	const path: any[] = [];
	for (let e = entries.at(-1); e; e = e.parentId ? byId.get(e.parentId) : undefined) path.unshift(e);

	const textOf = (e: any, withResults: boolean): string => {
		const m = e.type === "message" ? e.message : e.type === "custom_message" ? { role: "custom", content: e.content } : undefined;
		if (!m || m.role === "system" || (m.role === "toolResult" && !withResults)) return "";
		if (isText(m.content)) return m.content;
		return (m.content ?? []).map((b: any) => (b.type === "text" ? b.text : b.type === "toolCall" ? JSON.stringify(b.arguments) : "")).join("\n");
	};

	const points: Point[] = [];
	const compactions = path.flatMap((e, i) => e.type === "compaction" ? [i] : []);
	compactions.forEach((ci, n) => {
		const c = path[ci];
		const projected = buildSessionProjection(path.slice(0, ci)).entries;
		const prev = projected.findIndex((p) => p.sourceEntry.type === "compaction" && p.messages.length > 0);
		const end = c.firstKeptEntryId === c.id ? projected.length : projected.findIndex((p) => p.sourceEntry.id === c.firstKeptEntryId);
		if (end < 0) throw new Error(`point ${n + 1}: kept boundary ${c.firstKeptEntryId} is not in the projection`);
		const span = projected.slice(prev + 1, end).filter((p) => p.messages.length).map((p) => ({ id: p.sourceEntry.id, messages: p.messages }));
		const spanText = span.map((s) => textOf(byId.get(s.id), true)).join("\n");
		const tailText = projected.slice(end).map((p) => textOf(p.sourceEntry, true)).join("\n");
		const nextEnd = compactions[n + 1] ?? path.length;
		const nextText = path.slice(ci + 1, nextEnd).map((e) => textOf(e, false)).join("\n");
		const lastModel = path.slice(0, ci).findLast((e) => e.type === "message" && e.message.role === "assistant")?.message.model;
		points.push({
			n: n + 1,
			entries: span,
			native: {
				summary: c.summary,
				prose: stripFileLists(c.summary),
				seconds: (Date.parse(c.timestamp) - Date.parse(path[ci - 1].timestamp)) / 1000,
				outputTokens: c.usage?.output || undefined,
				model: lastModel,
			},
			needed: [...new Set(anchors(nextText))].filter((a) => spanText.includes(a) && !tailText.includes(a)),
		});
	});
	return { points, cwd, branchLength: path.length };
}
