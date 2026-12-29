import { type Item, type Kind, oneLine, PREFIX } from "./items.ts";
import { first, last } from "./excerpt.ts";

export interface Ledger {
	v: 1;
	seq: number;
	nextId: number;
	items: Item[];
	/**
	 * `seq` is the compaction that recorded the message. `agent` is the end of what the agent had last said when the
	 * user wrote it, kept for the check that a goal or constraint is the user's own: "yes, do that" says nothing alone.
	 * It is not shown in the record. `asked` is: the questions the agent put through a question tool, when the message is
	 * the user's answers to them.
	 */
	users: { id: string; text: string; seq?: number; agent?: string; asked?: string }[];
	/** Older user messages removed from the word-for-word log to keep it within its share of the budget. */
	usersOmitted?: number;
	/** Every file the agent changed or read, newest first. The record shows the newest of each. */
	modified: string[];
	read: string[];
	/**
	 * Paths the agent named in its tool calls, or that two or more outputs showed. `n` is how often (a call counts 2, a
	 * compaction's outputs 1), `seq` the compaction that last saw it, and `out` marks one no call has named. Absent from
	 * a record of format 2.
	 */
	paths?: { path: string; n: number; seq: number; out?: true }[];
	/** How many of them the record lists: those that fitted in the room the rest of it left. */
	pathsShown?: number;
	retired: number;
	/** The end of the agent's last message before the cut: what the first user message of the next span answers. */
	lastSaid?: string;
}

export const emptyLedger = (): Ledger => ({ v: 1, seq: 0, nextId: 1, items: [], users: [], modified: [], read: [], retired: 0 });

export type Op =
	| { op: "add"; kind: Kind; text: string; src: string[]; status?: Item["status"]; replaces?: string[] }
	| { op: "update"; id: string; text: string; src: string[]; status?: Item["status"] }
	| { op: "close"; id: string; text?: string; src: string[] }
	| { op: "drop"; id: string; reason: string; src?: string[] };

/** Step 1, first run on a session compacted the old way: one item per bullet, no model call. */
export function bootstrap(prose: string): Ledger {
	const ledger = emptyLedger();
	const list = (tag: string) => [...new Set([...prose.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, "g"))].flatMap((m) => m[1].split("\n").map((l) => l.trim()).filter(Boolean)))];
	ledger.modified = list("modified-files");
	ledger.read = list("read-files");
	const body = prose.replace(/<(read-files|modified-files)>[\s\S]*?<\/\1>/g, "").replace(/^<other-paths>\n\(named in [^\n]*\n(?:\S+\n)*<\/other-paths>$/gm, "");
	const kindOf = (h: string): Kind =>
		/goal|original request/i.test(h) ? "goal"
		: /constraint|preference/i.test(h) ? "constraint"
		: /decision/i.test(h) ? "decision"
		: /in progress|blocked/i.test(h) ? "open"
		: /done|progress/i.test(h) ? "done"
		: /next/i.test(h) ? "next"
		: "state";
	let kind: Kind = "state";
	let cur: string[] = [];
	const flush = () => {
		const text = oneLine(cur.join("\n"));
		cur = [];
		if (text && !/^[-*_\s]*$/.test(text)) ledger.items.push({ id: `${PREFIX[kind]}${ledger.nextId++}`, kind, text: text.replace(/^([-*]|\d+\.)\s+(\[[ x]\]\s+)?/, ""), src: [], seq: 0, legacy: true });
	};
	for (const line of body.split("\n")) {
		const h = line.match(/^#{2,4}\s+(.*)/);
		if (h) {
			flush();
			kind = kindOf(h[1]);
		} else if (/^([-*]|\d+\.)\s/.test(line) || !line.trim()) {
			flush();
			cur.push(line);
		} else cur.push(line);
	}
	flush();
	return ledger;
}

const USER_CAP = 6000;
/** Messages over 6,000 characters keep their head and tail here; the original stays in session history. */
export const capUser = (text: string): string =>
	text.length <= USER_CAP ? text : `${first(text, 4000)}\n[… ${text.length - 5500} chars omitted; original in session history …]\n${last(text, 1500)}`;

export const userLine = (u: { id: string; text: string; asked?: string }) => `${u.asked ? `(the agent asked, through a question tool: ${u.asked})\n` : ""}[u:${u.id}] ${capUser(u.text)}`;
