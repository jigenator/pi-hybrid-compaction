import type { JsonValue } from "pi-typesafe";
import { isText } from "./guards.ts";

/** The first or last `n` characters, never half of a two-unit character: some model APIs refuse a request that holds one. */
export const first = (s: string, n: number): string => s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");
export const last = (s: string, n: number): string => (n > 0 ? s.slice(-n).replace(/^[\uDC00-\uDFFF]/, "") : "");

const omitted = (n: number) => n ? `\n[… ${n} chars omitted …]\n` : "";
export const excerpt = (s: string, head: number, tail: number): string =>
	s.length <= head + tail + 60 ? s : first(s, head) + omitted(s.length - head - tail) + last(s, tail);

const failure = /\b(?:fail(?:s|ed|ing|ures?)?|fatal|panic(?:ked)?|traceback|assertion|\w{0,40}(?:errors?|exceptions?)|exit(?:ed)?(?: with)?(?:[ _-]?(?:code|status))?[:= ]{1,4}-?[1-9]\d{0,9})\b/gi;
const detail = /\b(?:warn(?:ings?)?|expected|received)\b/gi;
const success = /\b(?:pass(?:ed)?|verified|succeeded)\b/gi;

/** Jev can take 600 extra characters. In the transcript the middle comes out of the two ends, half from each. */
export function outputExcerpt(s: string, head: number, tail: number, extra = 0): string {
	const plain = excerpt(s, head, tail);
	if (plain === s) return plain;
	const room = extra || Math.min(1000, (head + tail) / 2);
	const marker = omitted(s.length).length;
	let used = 2 * marker + 1;
	const seen = new Set<string>();
	let middle = "", start = 0, end = 0;
	for (const pattern of [failure, detail, success]) {
		let context = 0;
		for (const { 0: line, index } of s.matchAll(/[^\r\n\u2028\u2029]+/g)) {
			const left = room - used - (middle ? marker : 0) - 1;
			if (index >= s.length - tail || left < 40) break;
			if (index + line.length <= head) continue;
			pattern.lastIndex = 0;
			let hit = pattern.exec(line);
			while (hit && index + pattern.lastIndex <= head) hit = pattern.exec(line);
			if (hit && index + hit.index >= s.length - tail) hit = null;
			if (hit) context = 2;
			else if (!context) continue;
			else context--;
			if (seen.has(line)) continue;
			seen.add(line);

			const limit = Math.min(hit ? 280 : 100, left);
			const at = hit && line.length > limit ? hit.index - last(line.slice(0, hit.index), Math.floor(limit / 3)).length : 0;
			const text = first(line.slice(at), limit);
			const gap = middle ? s.slice(end, index + at) : "";
			const join = gap.length <= 2 && !gap.trim() ? gap : omitted(gap.length);
			if (!middle) start = index + at;
			middle += join + text;
			end = index + at + text.length;
			used += join.length + text.length + 1;
		}
		if (middle) break;
	}
	if (!middle) return plain;
	const cut = extra ? 0 : Math.ceil(used / 2);
	const top = first(s, Math.min(head - cut, start));
	const bottom = last(s, Math.min(tail - cut, s.length - end));
	return top + omitted(start - top.length) + middle + omitted(s.length - bottom.length - end) + bottom;
}

/** The one argument that identifies a call, e.g. the command or the path. `redact` is applied before it is cut to `max`. */
export function argText(tool: string, args: Record<string, JsonValue>, max: number, redact: (text: string) => string = (s) => s): string {
	const main = args.command ?? args.path ?? args.code ?? args.query ?? args.url ?? args.task;
	const s = isText(main) ? main : JSON.stringify(args);
	return excerpt(redact(s.replace(/\s+/g, " ").trim()), max, 0).replace(/\n/g, " ");
}
