import type { JsonValue } from "pi-typesafe";
import type { Ledger } from "./ledger.ts";
import type { Call, SpanEntry } from "./span.ts";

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
	/** Thresholds on the decision model's answers; each was set on hand-labelled samples (see the wording in questions.ts). */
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

interface Stats {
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

/** `files`: what Pi counted as read and changed in this span, which can hold more than its messages show (a call that got no result, a bridge's own file work). */
export type Input = { ledger?: Ledger; previousSummary?: string; entries: SpanEntry[]; files?: { modified: string[]; read: string[] } };
