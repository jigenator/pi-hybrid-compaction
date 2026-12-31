import type { Item, Kind } from "./items.ts";
import { type Ledger, userLine } from "./ledger.ts";
import { render } from "./render.ts";

const RETIRE_ORDER: readonly Kind[] = ["note", "evidence", "done", "next", "state"];
const RETIRABLE: ReadonlySet<Kind> = new Set(RETIRE_ORDER);
const SLOW: ReadonlySet<Kind> = new Set(["rejected", "decision", "state"]);
const SLOW_BY = 6;

const USER_SHARE = 0.25;

const OLD_SHARE = 1 / 8;
const STANDING = /^(?:(?:standing|live|new)(?: [\w-]+)? (?:rule|policy)\b|always |never )/i;

/**
 * Step 7. Make the record fit a size by removing the oldest material first. Nothing recorded by the current
 * compaction is removed, so a record can stay above the size when that and what never leaves are too large.
 *
 * 1. User messages, while the record is over the size and the word-for-word log over its share of it: the oldest go,
 *    except the first, which states the task.
 * 2. Items of the oldest compaction, notes first, then evidence, done and next; then the next oldest compaction.
 *    State items, decisions and rejected approaches are in the same queue but count as `SLOW_BY` compactions newer.
 *    So do the goals, constraints and open items taken over from a summary Pi wrote, which nothing else protects; a
 *    converted goal waits until the record holds a goal that cites a user message.
 *    Sourced decisions labelled as standing rules leave last, up to an eighth of the budget in rule text.
 *
 * The newest items of step 2 stay, up to `OLD_SHARE` of the size, whatever else is in the record. When what cannot
 * leave fills the size by itself, removing all of them would still leave the record over it, and holding nothing of
 * the work before this compaction: every decision, state item and note would then last one compaction. The record
 * is over the size by that share at most on their account, and the report says by how much it is over.
 *
 * `reserve` is room items leave for the list of other paths. No user message leaves for it.
 *
 * Returns the ids of the items removed.
 */
export function fitBudget(ledger: Ledger, budgetChars: number, reserve = 0) {
	let userChars = ledger.users.reduce((n, u) => n + userLine(u).length + 1, 0);

	while (render(ledger).length > budgetChars && userChars > budgetChars * USER_SHARE && ledger.users.length > 1 && (ledger.users[1].seq ?? 0) < ledger.seq) {
		userChars -= userLine(ledger.users[1]).length + 1;

		ledger.users.splice(1, 1);

		ledger.usersOmitted = (ledger.usersOmitted ?? 0) + 1;
	}

	const sourcedGoal = ledger.items.some((i) => i.kind === "goal" && !i.legacy);
	const leaves = (i: Item) => (i.legacy ? i.kind !== "goal" || sourcedGoal : RETIRABLE.has(i.kind) || SLOW.has(i.kind));
	const age = (i: Item) => i.seq + (SLOW.has(i.kind) || !RETIRABLE.has(i.kind) ? SLOW_BY : 0);
	const rank = (i: Item) => (RETIRABLE.has(i.kind) ? RETIRE_ORDER.indexOf(i.kind) : RETIRE_ORDER.length);
	const order = ledger.items.filter((i) => i.seq < ledger.seq && leaves(i)).sort((a, b) => age(a) - age(b) || rank(a) - rank(b));
	const last = new Set<Item>();
	let room = budgetChars * OLD_SHARE;

	for (const i of order.toReversed()) {
		if (i.kind !== "decision" || i.legacy || !i.src.length || !STANDING.test(i.text) || i.text.length > room) continue;

		room -= i.text.length;

		last.add(i);
	}

	const retired: string[] = [];
	const without = render({ ...ledger, retired: ledger.retired + order.length, items: ledger.items.filter((i) => !order.includes(i)) }).length;
	const limit = Math.max(budgetChars - reserve, without + budgetChars * OLD_SHARE);

	for (const i of order.sort((a, b) => Number(last.has(a)) - Number(last.has(b)))) {
		if (render(ledger).length <= limit) break;

		ledger.items.splice(ledger.items.indexOf(i), 1);

		ledger.retired++;

		retired.push(i.id);
	}

	return retired;
}

/** What never leaves the record by age: the quoted user messages, sourced goals and constraints, open items and the file lists. */
export const fixedChars = (ledger: Ledger) => render({ ...ledger, retired: 0, pathsShown: 0, items: ledger.items.filter((i) => !i.legacy && !RETIRABLE.has(i.kind) && !SLOW.has(i.kind)) }).length;
