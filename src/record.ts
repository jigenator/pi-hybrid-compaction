import { HardFailure } from "./contract.ts";
import { isNumber, isObject, isText } from "./guards.ts";
import { KINDS } from "./items.ts";
import type { Ledger } from "./ledger.ts";
import { isPath, PATHS_KEPT, PATHS_SHOWN } from "./paths.ts";
import { render } from "./render.ts";

/**
 * The version of `render` a record was written with, stored beside its ledger, and raised with every change to what a
 * ledger renders as. A record is continued only when it is held to the exact text it renders as: this format, and
 * format 2, which the first installed copy wrote. Format 1 was written only by replays.
 */
export const FORMAT = 3;

/**
 * The ledger an earlier compaction stored, checked before it is built on: a session file can be edited, cut short or
 * written by another version of this code. It must be whole, and it must be the ledger of `summary`, the record the
 * agent has been reading: rendered, it gives that text again. A record of another format, or of none, is refused.
 */
export function readLedger(details: { ledger?: unknown; format?: unknown } | undefined, summary: string | undefined): Ledger {
	const l = details?.ledger;
	const format = details?.format;
	if (isNumber(format) && Number.isSafeInteger(format) && format > FORMAT) throw new HardFailure(`the record in this session was written in format ${format}, which this copy of hybrid compaction (format ${FORMAT}) cannot read`);
	const whole = (n: unknown): n is number => isNumber(n) && Number.isSafeInteger(n) && n >= 0 && n < 2 ** 40;
	const maybe = <T>(v: T | undefined, is: (v: T) => boolean) => v === undefined || is(v);
	const valid = (l: unknown): l is Ledger => {
		if (!isObject(l) || !("v" in l) || l.v !== 1 || !("seq" in l) || !whole(l.seq) || !("nextId" in l) || !whole(l.nextId) || l.nextId < 1 || !("retired" in l) || !whole(l.retired)) return false;
		const { seq, nextId } = l;
		const paths = "paths" in l ? l.paths : undefined;
		return (!("usersOmitted" in l) || maybe(l.usersOmitted, whole)) && (!("lastSaid" in l) || maybe(l.lastSaid, isText))
			&& "items" in l && Array.isArray(l.items) && "users" in l && Array.isArray(l.users)
			&& "modified" in l && Array.isArray(l.modified) && "read" in l && Array.isArray(l.read)
			&& l.items.every((i: any) =>
				isText(i?.id) && /^[a-z][1-9]\d*$/.test(i.id) && Number(i.id.slice(1)) < nextId && KINDS.includes(i.kind) && isText(i.text) && Array.isArray(i.src) && i.src.every(isText)
				&& whole(i.seq) && i.seq <= seq && maybe(i.status, (v) => v === "passed" || v === "failed" || v === "unverified") && maybe(i.legacy, (v) => v === true) && !(i.legacy && i.src.length))
			&& new Set(l.items.map((i: any) => i.id)).size === l.items.length
			&& l.users.every((u: any) => isText(u?.id) && isText(u.text) && maybe(u.seq, (n) => whole(n) && n <= seq) && maybe(u.agent, isText) && maybe(u.asked, isText))
			&& new Set(l.users.map((u: any) => u.id)).size === l.users.length
			&& l.users.every((u, n, users) => !n || (u.seq ?? 0) >= (users[n - 1].seq ?? 0))
			&& [...l.modified, ...l.read].every(isText)
			&& (format === 2 ? paths === undefined : (!("pathsShown" in l) || maybe(l.pathsShown, (v) => whole(v) && v <= Math.min(PATHS_SHOWN, Array.isArray(paths) ? paths.length : 0))) && maybe(paths, (v) => Array.isArray(v) && v.length <= PATHS_KEPT && v.every((p: any) => isPath(p?.path) && whole(p.n) && p.n >= 1 && whole(p.seq) && p.seq <= seq && maybe(p.out, (o) => o === true)) && new Set(v.map((p: any) => p.path)).size === v.length));
	};
	if (!valid(l) || (format !== FORMAT && format !== 2)) throw new HardFailure("the ledger of the record in this session is missing, damaged or from another version, so the record cannot be continued");
	if (render(l) !== summary) throw new HardFailure("the ledger stored with the record in this session does not give that record when rendered: one of them was changed, or another version wrote them. The record cannot be continued");
	return l;
}
