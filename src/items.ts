export const KINDS = ["goal", "constraint", "decision", "rejected", "open", "done", "evidence", "note", "state", "next"] as const;

export type Kind = (typeof KINDS)[number];

export const PREFIX: Record<Kind, string> = { goal: "g", constraint: "c", decision: "d", rejected: "r", open: "o", done: "x", evidence: "v", note: "a", state: "s", next: "n" };

export interface Item {
	id: string;
	kind: Kind;
	text: string;
	/** Session entry ids this item came from. */
	src: string[];
	/** Compaction number that created or last changed it. */
	seq: number;
	status?: "passed" | "failed" | "unverified";
	/**
	 * Converted from a summary Pi wrote; has no source. Nothing shows the user said it, so whatever its kind it may be
	 * dropped without a user message and leaves late when the record outgrows its budget.
	 */
	legacy?: true;
}

export const MAX_ITEM_CHARS = 1500;
export const oneLine = (s: string) => s.replace(/\s*[\n\r\v\f\u0085\u2028\u2029]\s*/g, " ").replace(/^[\s\u0085]+|[\s\u0085]+$/g, "");
