import { first } from "./excerpt.ts";
import type { Span } from "./span.ts";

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
