import { first } from "./excerpt.ts";
import type { Span } from "./span.ts";

export const TEST_LIMIT = /\b(?:untested|unverified|unrun|skipped|out of scope|(?:not|never|cannot|\w+n['’]t)(?: \w+){0,2} (?:test(?:ed)?|run|ran|verif(?:y|ied)|exercised?|validated?|cover(?:ed)?|launch(?:ed)?))\b/i;

/**
 * The agent's own messages, one statement per line; these are what the repair step checks the record against.
 * Fenced code is skipped and a table stays whole: a single row or a line of code means nothing on its own.
 * `redact` is applied to a message before it is split, so a credential spread over several lines is blanked whole.
 */
export function statements(span: Span, redact: (text: string) => string = (s) => s, minimum = 40) {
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

		for (const u of units) if (u.length >= minimum && !u.startsWith("```") && !seen.has(u) && seen.add(u)) out.push({ id: e.id, text: u.length > 800 ? `${first(u, 800)} […]` : u });
	}

	return out;
}

/**
 * Split text on line breaks into pieces small enough for Jev to find a fact in. Measured on 50 notes that were in a
 * record word for word: found in 20% of cases with 20,000-character pieces, 92% at 8,000 and 100% at 2,500.
 */
export function chunks(text: string, size = 2_500) {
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

const numbers = (text: string) => (text.match(/(?<![\w.])#?[+-]?\d+(?:,\d{3})*(?:\.\d+)?(?:\/\d+)?(?!\d|\.\d)(?: ?%| (?:ns|µs|ms|s|min|h|[KMGT]i?B)\b|[a-zA-Zµ]\w*)?/g) ?? []).map((n) => n.replace(/[, ]/g, ""));

/**
 * The pieces most likely to hold a fact, by shared words, so the live check asks Jev about a few pieces and not all.
 * For numeric claims, show only items with all stated values; nearby numbers may refer to unrelated work.
 * A paraphrase sharing no words with its piece is missed and counts as not held, which errs toward keeping the fact.
 */
export function likely(fact: string, parts: string[], k = 5) {
	const words = [...new Set(fact.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])];

	const required = numbers(fact);

	return parts
		.flatMap((p) => {
			const part = required.length ? p.split("\n").filter((line) => {
				const values = numbers(line);

				return required.every((v) => values.includes(v));
			}).join("\n") : p;

			const lower = part.toLowerCase();
			const n = words.filter((w) => lower.includes(w)).length;

			return n > 0 ? [{ part, n }] : [];
		})
		.sort((a, b) => b.n - a.n)
		.slice(0, k)
		.map((x) => x.part);
}
