import { anchors } from "../anchors.ts";
import type { Item } from "../items.ts";
import type { Ledger } from "../ledger.ts";
import { CODE_RECORD } from "../operations.ts";
import { TEST_LIMIT } from "../statements.ts";

const stop = new Set("and for the our that what which with are can could will should give did not you now this from when any have their first last also next over into who how was all then before after about include would has were some where these whether had does there left its them new than while only out".split(" "));

export const words = (s: string) => new Set((s.toLowerCase().match(/#\d+|\b[a-z](?:\/[a-z]){2,}\b|[a-z0-9]{3,}/g) ?? [])
	.flatMap((w) => stop.has(w) ? [] : [w.replace(/ies$/, "y").replace(/([^s])s$/, "$1").replace(/([a-z]{4,})ed$/, "$1")]));

export const tickets = (text: string) => [...text.match(/#\d+\b/g) ?? []];

export const pinned = (i: Item) => ["goal", "constraint", "next", "open", "decision", "rejected"].includes(i.kind)
	|| CODE_RECORD.test(i.text) || (i.kind === "evidence" && i.status !== "passed") || TEST_LIMIT.test(i.text);

/** One ranking per question so that a long subtask cannot take every slot. */
export function rankings(texts: string[], task: string, items?: Item[]) {
	const terms = texts.map(words);
	const counts = new Map<string, number>();

	for (const set of terms) for (const word of set) counts.set(word, (counts.get(word) ?? 0) + 1);

	return task.slice(0, 4000).split(/[?;!\n]|\.\s+/).slice(0, 18).map((part) => {
		const query = [...words(part)];

		return terms.flatMap((set, index) => {
			const hits = query.filter((w) => set.has(w));
			const item = items?.[index];
			let score = hits.reduce((s, w) => s + (item && (w.startsWith("#") || (/\d/.test(w) && w.length >= 4)) ? 25 : Math.log((texts.length + 1) / counts.get(w)!)), 0);

			if (item) {
				if ((item.kind === "open" || item.kind === "done") && hits.includes(primary(item))) score += 80;

				score /= Math.sqrt(1 + set.size / 100);
			}

			return score ? [{ index, hits, score }] : [];
		}).sort((a, b) => b.score - a.score || (items ? items[b.index].seq - items[a.index].seq : b.index - a.index));
	});
}

const primary = (i: Item) => tickets(i.text)[0] ?? "";
const size = (i: Item) => i.text.length + i.src.length * 9 + 32;

/** Select whole items only. Preserve the original ledger order when rendering, not the search ranking. */
export function select(ledger: Ledger, task: string) {
	const shown = new Set(ledger.items.filter((i) => pinned(i) || i.seq === ledger.seq));
	const pool = ledger.items.filter((i) => !shown.has(i));
	const disclosure = /\b(disclos\w*|author\w*|prior involvement|own(?:ed|ership)?)\b/i.test(task);
	let room = disclosure ? 24_000 : 6000;

	const add = (i: Item) => {
		if (shown.has(i) || size(i) > room) return;

		room -= size(i);

		shown.add(i);
	};

	const refs = new Set([...tickets(task), ...anchors(task).filter((s) => !/^([A-Z]\/)+[A-Z]$/.test(s)), ...task.match(/\b[gcdroxvasn]\d+\b/g) ?? []]);

	for (const i of pool) if (refs.has(i.id)) add(i);

	if (refs.size) {
		for (const i of pool.toReversed()) if (refs.has(primary(i))) add(i);

		for (const i of pool.toReversed()) if ([...tickets(i.text), ...anchors(i.text)].some((v) => refs.has(v))) add(i);
	}

	if (disclosure) {
		for (const i of pool) if (i.kind === "note" && /\bcompleted\b.*#\d+|#\d+.*\b(?:pass|hold|clear|blocked)\b/i.test(i.text)) add(i);

		for (const i of pool) if (i.kind === "done" && /\b(?:completed|author\w*)\b/i.test(i.text)) add(i);
	}

	const ranks = rankings(pool.map((i) => i.text), task, pool);

	for (let n = 0; room > 32 && ranks.some((rank) => rank[n]); n++) {
		for (const rank of ranks) if (rank[n]) add(pool[rank[n].index]);
	}

	room = 3600;

	const topics = [...words(task)].filter((w) => !/^\d+$|^(?:report|give|need|work|project|use|session|latest|result|check|task|please|find|statu|change|step|assignment|prepare|draft|relevant|identify|number|earlier|recent|issue|say|show|tell|update|look|detail|handov\w*)$/.test(w));

	const match = (i: Item) => {
		const terms = words(i.text);

		return topics.filter((w) => terms.has(w));
	};

	const questions = task.split(/[?;!\n]|\.\s+/).slice(0, 18).map(words);
	const current = [...shown];
	const done = new Set(current.flatMap((i) => i.kind === "done" ? tickets(i.text).slice(0, 1) : []));
	const completed = new Set(current.flatMap((i) => i.kind === "note" && /\bcompleted\b/i.test(i.text) && match(i).length ? tickets(i.text).slice(0, 1) : []));
	const dependencies = new Set(current.flatMap((i) => i.kind === "open" && match(i).length ? tickets(i.text).slice(1) : []));
	const decisions = current.filter((i) => (i.kind === "decision" || /\b(hold|refused|blocked|failed)\b/i.test(i.text)) && (match(i).length >= 2 || refs.has(i.id) || tickets(i.text).some((t) => refs.has(t))));
	const linked = [];

	for (const i of pool) {
		if (shown.has(i) || !i.src.length || !(i.kind === "done" || i.kind === "evidence")) continue;

		const hits = match(i);
		const owner = primary(i);
		const completion = i.kind === "done" && completed.has(owner) && !done.has(owner);
		const dependency = dependencies.has(owner) && questions.some((q) => hits.filter((w) => q.has(w)).length >= 2);
		const support = decisions.filter((d) => d.src.some((s) => i.src.includes(s)) && tickets(d.text).some((t) => tickets(i.text).includes(t)));

		if (!completion && !dependency && !(support.length && hits.length >= 2)) continue;

		const weight = completion ? 18 : support.some((d) => d.kind === "decision") ? 14 : dependency ? 12 : 6;

		linked.push({ i, score: weight + Number(i.kind === "done") * 2 + Math.min(hits.length, 5) });
	}

	for (const { i } of linked.sort((a, b) => b.score - a.score || b.i.seq - a.i.seq)) add(i);

	return ledger.items.filter((i) => shown.has(i));
}

/** Retired outcomes can explain an incident, never supply a current decision or permission. */
export function earlier(items: (Item & { at: number })[], task: string) {
	const past = /\b(?:previous|earlier|original|history|prior|when we|happened|used to|last time|tried)\b/i;
	const questions = task.split(/[?;!]|\.\s+/).filter((q) => past.test(q)).join("?");
	const found = new Set<number>();
	let room = 1800;

	if (questions) for (const rank of rankings(items.map((i) => i.text), questions)) {
		for (const { index, hits } of rank) {
			if (found.has(index) || size(items[index]) > room || hits.filter((w) => !past.test(w) && !/^(author|own|review|test|number|non|task|work|statu)$/.test(w)).length < 2) continue;

			room -= size(items[index]);

			found.add(index);
		}
	}

	return items.filter((_, n) => found.has(n));
}
