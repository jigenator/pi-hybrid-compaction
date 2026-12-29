import type { JsonValue } from "pi-typesafe";
import { anchors, origin, ORIGIN } from "./anchors.ts";
import { first } from "./excerpt.ts";
import { isObject, isText } from "./guards.ts";
import { type Item, type Kind, KINDS, MAX_ITEM_CHARS, oneLine, PREFIX } from "./items.ts";
import type { Ledger } from "./ledger.ts";

const isUserOwned = (kind: JsonValue | undefined): kind is "goal" | "constraint" => kind === "goal" || kind === "constraint";
const MAX_REMOVALS = 10;
const MAX_UNNAMED_DROPS = 2;
const NOTE_RULE = "a note cannot be changed or dropped: code writes notes and they leave by age";

/** How code's record of a change to the user's goals and constraints opens. No model may write, change or drop one. */
export const CODE_RECORD = /^A (drop|change) of \[/;
const CODE_RULE = "code writes the record of a change to a goal or constraint, and it leaves by age";

export interface ApplyContext {
	/** Entry id -> original text, for this span. */
	raw: Map<string, string>;
	/** User message ids in this span. */
	spanUsers: Set<string>;
	/** Operations from `ruleOps` whose user messages were judged to say what the operation records. No other is the user's. */
	said?: ReadonlySet<unknown>;
	/** By operation from `ruleOps`, the ids of the goals and constraints its user messages lift. One not listed stays as it is. */
	lifted?: ReadonlyMap<unknown, ReadonlySet<string>>;
}

export interface ApplyResult {
	applied: number;
	/** Operations refused whole, and replacements refused on an add that was itself applied. */
	rejected: { op: unknown; why: string }[];
	/** Goals and constraints without the user's word for them, recorded as decisions under `id`. */
	demoted: { op: unknown; id: string }[];
	/** Anchors found in the session but not in the cited entries. */
	miscited: number;
	/** Path-like values found nowhere in the session, and URLs found nowhere on an address that is: counted, not refused. */
	unanchored: number;
	touched: Set<string>;
	/** Items that left: dropped, replaced, or an earlier plan a new one took the place of. */
	removed: Set<string>;
}

const isProposal = (v: JsonValue): v is JsonValue & { op?: JsonValue; id?: JsonValue; kind?: JsonValue; text?: JsonValue; replaces?: JsonValue; beside?: JsonValue; demoted?: JsonValue } => isObject(v);

const tidy = (o: JsonValue) => {
	if (!isProposal(o)) return;

	if (isText(o.text)) o.text = oneLine(o.text);

	delete o.beside;

	delete o.demoted;
};

const cited = (o: any) => {
	const named: unknown[] = [...(Array.isArray(o.src) ? o.src : []), ...(o.op === "drop" && isText(o.reason) ? o.reason.split(/\W+/) : [])];

	return [...new Set(named.flatMap((s) => isText(s) ? [s.replace(/^[a-z]:/, "")] : []))];
};

const laterThan = (ledger: Ledger, ctx: ApplyContext) => {
	const seq = new Map(ledger.users.map((u) => [u.id, u.seq ?? 0]));

	return (old: Item, s: string) => ctx.spanUsers.has(s) || (seq.get(s) ?? 0) > old.seq;
};

const guarded = (i: Item | undefined) => !!i && !i.legacy && isUserOwned(i.kind);
const unlifted = (old: Item) => `no later user message was judged to lift this ${old.kind}`;
const cap8 = (src: string[]) => (src.length > 8 ? [src[0], ...src.slice(-7)] : src);

const readBeside = (o: any, old: Item, later: (old: Item, s: string) => boolean, ctx: ApplyContext) => {
	const named = cited(o).filter((s) => later(old, s));

	return { named: named.length > 0, users: named.length ? cap8(named) : [...ctx.spanUsers].slice(-8) };
};

export interface RuleCheck {
	op: any;
	/** The user messages to read beside it. None: there is nothing to ask, and the answer is no. */
	users: string[];
	/** Set: do those messages lift this item? Unset: do they say what `op` writes? */
	lifts?: Item;
	/** With `lifts`: the user's other goals and constraints, which words that point to "that rule" may mean instead. */
	others?: string[];
}

const othersThan = (ledger: Ledger, item: Item) =>
	ledger.items.map((i, n) => ({ i, n })).filter(({ i }) => i !== item && guarded(i)).sort((a, b) => b.i.seq - a.i.seq || b.n - a.n).map(({ i }) => i.text);

/**
 * Step 6, before anything is applied: what a decision model must be asked about the operations that speak for the user.
 *
 * 1. An operation that would write a goal or constraint and cites a user message for it, with every user message the
 *    item would then rest on: do those messages say what it records? The ones they say come back to `applyOps` as
 *    `said`; every other one is recorded as a decision. An operation that cites no user message is not listed.
 * 2. An operation that would drop a goal or constraint the user gave, or replace or rewrite such a constraint, with
 *    the later user messages it cites: do those messages lift the item? Only the ones they lift come back as `lifted`.
 *    A goal that is rewritten, or that a new goal replaces, is not asked about: the goal is what the user wants now,
 *    the models restate it at most compactions as the work moves on, and the first question covers the new text. Of
 *    the 135 goal rewrites in the saved chains this question passed 7; asked, it would leave a second goal beside the
 *    first at nearly every compaction.
 */
export function ruleOps(ledger: Ledger, ops: JsonValue[], ctx: ApplyContext) {
	const byId = new Map(ledger.items.map((i) => [i.id, i]));
	const known = new Set([...ledger.users.map((u) => u.id), ...ctx.spanUsers]);
	const later = laterThan(ledger, ctx);

	for (const o of ops) tidy(o);

	return ops.flatMap<RuleCheck>((o) => {
		if (!isProposal(o)) return [];

		if (isText(o.text) && o.text.length > MAX_ITEM_CHARS) return [];

		const src = cited(o);
		const item = o.op === "add" || !isText(o.id) ? undefined : byId.get(o.id);

		if (o.op === "drop") {
			return item && guarded(item) ? [{ op: o, lifts: item, others: othersThan(ledger, item), users: readBeside(o, item, later, ctx).users }] : [];
		}

		if ((o.op !== "add" && o.op !== "update") || !isText(o.text) || !isUserOwned(o.op === "add" ? o.kind : item?.kind)) return [];

		if (!src.some((s) => (item ? later(item, s) : known.has(s)))) return [];

		const olds = (o.op === "update" ? [item] : [o.replaces ?? []].flat().map((id) => isText(id) ? byId.get(id) : undefined)).filter((old): old is Item => guarded(old));

		return [
			{ op: o, users: cap8([...new Set([...olds.flatMap((old) => old.src), ...src])].filter((s) => known.has(s))) },
			...olds.filter((old) => old.kind === "constraint").map((old) => ({ op: o, lifts: old, others: othersThan(ledger, old), users: cap8(src.filter((s) => later(old, s))) })),
		];
	});
}

/**
 * Step 6. Each operation is checked on its own; a rejected one leaves its item exactly as it was.
 * Items no operation names are never touched.
 */
export function applyOps(ledger: Ledger, ops: JsonValue[], ctx: ApplyContext) {
	const res: ApplyResult = { applied: 0, rejected: [], demoted: [], miscited: 0, unanchored: 0, touched: new Set(), removed: new Set() };
	const byId = new Map(ledger.items.map((i) => [i.id, i]));
	const knownUsers = new Set([...ledger.users.map((u) => u.id), ...ctx.spanUsers]);
	const later = laterThan(ledger, ctx);
	const spanAll = [...ctx.raw.values()].join("\n");
	const ledgerAll = ledger.items.map((i) => i.text).join("\n");
	const origins = new Set([...`${spanAll}\n${ledgerAll}`.matchAll(ORIGIN)].map((m) => origin(m[0])));
	const changed = new Set<string>();
	const again = (id: string) => `another operation of this reply already changed ${id}`;
	let unnamedDrops = 0;

	const remove = (id: string) => {
		ledger.items = ledger.items.filter((i) => i.id !== id);

		byId.delete(id);

		res.removed.add(id);
	};

	const stays = (old: Item, o: any) => {
		if (old.kind === "note") return NOTE_RULE;

		if (CODE_RECORD.test(old.text)) return CODE_RULE;

		if (changed.has(old.id)) return again(old.id);

		if (guarded(old)) {
			if (o.op === "drop" && unnamedDrops >= MAX_UNNAMED_DROPS && !readBeside(o, old, later, ctx).named) return `one reply drops at most ${MAX_UNNAMED_DROPS} goals and constraints without naming the user message that ends them`;

			if (o.op === "add" && !o.src.some((s: string) => later(old, s))) return `${old.kind} changes only by citing a later user message`;

			if (o.op === "add" && !isUserOwned(o.kind)) return `a ${old.kind} is replaced only by a goal or constraint`;

			if (o.op === "add" && old.kind === "goal") return o.kind === "goal" ? undefined : "a goal is replaced only by a goal";

			return ctx.lifted?.get(o)?.has(old.id) ? undefined : unlifted(old);
		}

		if (res.removed.size >= MAX_REMOVALS) return `one reply removes at most ${MAX_REMOVALS} items`;

		if (old.legacy && old.kind === "goal" && !ledger.items.some((i) => i.kind === "goal" && !i.legacy)) return "a goal taken over from an earlier summary stays until a goal that cites a user message replaces it";
	};

	const dropNote = (old: Item, o: any, allowed: boolean) => {
		const head = `A drop of [${old.id}] was ${allowed ? "allowed" : "refused"}:`;

		if (ledger.items.some((i) => i.kind === "decision" && i.text.startsWith(head))) return;

		const { named, users } = readBeside(o, old, later, ctx);
		const read = users.length ? `the user messages it ${named ? "named" : "was read beside"} (${users.join(", ")}) were${allowed ? "" : " not"} judged to lift the ${old.kind}` : `there was no user message to lift the ${old.kind}`;
		const reason = first(oneLine(o.reason), 300);
		const text = `${head} ${read}${allowed ? "" : ", so it stays in the record"}. The reason given for the drop: ${reason}${allowed ? `${/[.!?]$/.test(reason) ? "" : "."} The ${old.kind} read: ${old.text}` : ""}`;
		const id = `d${ledger.nextId++}`;

		ledger.items.push({ id, kind: "decision", text, src: users, seq: ledger.seq });

		if (allowed) res.touched.add(id);
	};

	const changeNote = (old: Item, text: string, how: string, src: string[]) => {
		if (text.includes(old.text)) return;

		const users = cap8(src.filter((s) => knownUsers.has(s)));
		const id = `d${ledger.nextId++}`;

		ledger.items.push({ id, kind: "decision", text: `A change of [${old.id}] was allowed: ${how} on the user messages it cited (${users.join(", ")}). The ${old.kind} read: ${old.text}`, src: users, seq: ledger.seq });

		res.touched.add(id);
	};

	const check = (o: any) => {
		if (!["add", "update", "close", "drop"].includes(o.op)) return `unknown operation ${o.op}`;

		if (o.op !== "add") delete o.replaces;

		if (o.op === "drop" && res.removed.has(o.id)) return;

		const item = o.op === "add" ? undefined : byId.get(o.id);

		if (o.op !== "add" && !item) return `unknown item ${o.id}`;

		if (item && changed.has(item.id)) return again(item.id);

		if ((item && CODE_RECORD.test(item.text)) || (isText(o.text) && CODE_RECORD.test(o.text))) return CODE_RULE;

		if (o.op === "add" && !KINDS.includes(o.kind)) return `unknown kind ${o.kind}`;

		if (o.op === "add" && o.kind === "note") o.kind = "state";

		if (o.op === "close" && item!.kind !== "open") return "only open items can be closed";

		if (o.op === "drop" && !(isText(o.reason) && o.reason.trim())) return "drop needs a reason";

		const kind: Kind = o.op === "add" ? o.kind : item!.kind;

		if (kind === "note") return NOTE_RULE;

		const src = cited(o).filter((s) => ctx.raw.has(s) || knownUsers.has(s));

		o.src = src;

		if (o.op === "drop") return stays(item!, o);

		if (isUserOwned(kind) && (!src.some((s) => (item ? later(item, s) : knownUsers.has(s))) || !ctx.said?.has(o))) {
			o.op = "add";
			o.kind = "decision";
			o.demoted = true;

			delete o.replaces;
		} else if (item && guarded(item) && item.kind === "constraint" && !ctx.lifted?.get(o)?.has(item.id)) {
			o.op = "add";
			o.kind = "constraint";
			o.beside = item.id;
			o.src = [...new Set([...item.src, ...src])];
		}

		if (!src.length) return "no valid source cited";

		const text = isText(o.text) ? oneLine(o.text) : "";

		o.text = text;

		if (!text && o.op !== "close") return "empty text";

		if (text.length > MAX_ITEM_CHARS) return "item too long";

		if (kind === "evidence" && !o.status) o.status = "unverified";

		if (o.status !== undefined && !["passed", "failed", "unverified"].includes(o.status)) return `bad status ${o.status}`;

		const quoted = src.map((s) => ctx.raw.get(s) ?? "").join("\n") + "\n" + (item?.text ?? "");
		const everywhere = `${spanAll}\n${ledgerAll}`;

		for (const a of anchors(text)) {
			if (a.includes("://") && (!origins.has(origin(a)) || origin(a)!.endsWith("://"))) return `"${a}" does not appear in the session`;

			if (quoted.includes(a) || ctx.raw.has(a)) continue;

			const parts = a.includes("://") ? [a] : a.split("/").filter((s) => s && s !== "." && s !== ".." && s !== "~");

			if (parts.every((s) => quoted.includes(s))) continue;

			if (everywhere.includes(a) || parts.every((s) => everywhere.includes(s))) res.miscited++;
			else if (!a.includes("://") && !a.includes("/")) return `"${a}" does not appear in the session`;
			else res.unanchored++;
		}
	};

	const isDrop = (o: any) => o?.op === "drop";

	// SAFETY: These are mutable JSON proposals, not trusted Ops. Only tidy and defensive probes precede check; no item is applied until it passes.
	for (const o of [...(ops as any[]).filter((o) => !isDrop(o)), ...(ops as any[]).filter(isDrop)]) {
		tidy(o);

		const asWritten = isObject(o) ? { ...o } : o;
		const why = isObject(o) ? check(o) : "not an object";

		if (why) {
			res.rejected.push({ op: asWritten, why });

			const kept = o?.op === "drop" ? byId.get(o.id) : undefined;

			if (kept && why === unlifted(kept)) dropNote(kept, o, false);

			continue;
		}

		res.applied++;

		if (o.op === "drop") {
			const old = byId.get(o.id);

			remove(o.id);

			changed.add(o.id);

			if (guarded(old)) {
				if (!readBeside(o, old!, later, ctx).named) unnamedDrops++;

				dropNote(old!, o, true);
			}
		} else if (o.op === "add") {
			// SAFETY: check accepts only KINDS; its only conversions here are to state, decision or constraint.
			const item: Item = { id: `${PREFIX[o.kind as Kind]}${ledger.nextId++}`, kind: o.kind, text: o.text, src: cap8(o.src), seq: ledger.seq };

			if (o.status) item.status = o.status;

			ledger.items.push(item);

			res.touched.add(item.id);

			if (o.demoted) res.demoted.push({ op: asWritten, id: item.id });

			if (o.beside) res.rejected.push({ op: asWritten, why: `added as ${item.id} without rewriting ${o.beside}: ${unlifted(byId.get(o.beside)!)}` });

			for (const id of new Set<unknown>(o.replaces == null ? [] : [o.replaces].flat())) {
				const old = isText(id) ? byId.get(id) : undefined;
				const whyNot = old ? stays(old, o) : isText(id) && res.removed.has(id) ? undefined : `unknown item ${id}`;

				if (whyNot) res.rejected.push({ op: asWritten, why: `added as ${item.id} without replacing ${id}: ${whyNot}` });
				else if (old) {
					remove(old.id);

					changed.add(old.id);

					if (guarded(old)) {
						changeNote(old, item.text, `[${item.id}] took its place`, o.src);

						item.src = cap8([...new Set([...old.src, ...item.src])]);
					}
				}
			}
		} else {
			const item = byId.get(o.id)!;

			if (guarded(item) && o.text && o.text !== item.text) changeNote({ ...item }, o.text, "it was rewritten", o.src);

			changed.add(item.id);

			if (o.text) item.text = o.text;

			if (o.op === "close") item.kind = "done";

			if (o.status) item.status = o.status;

			item.src = cap8([...new Set([...item.src, ...o.src])]);
			item.seq = ledger.seq;

			delete item.legacy;

			res.touched.add(item.id);
		}
	}

	if (ledger.items.some((i) => i.kind === "next" && i.seq === ledger.seq)) for (const i of ledger.items.filter((i) => i.kind === "next" && i.seq !== ledger.seq)) remove(i.id);

	return res;
}
