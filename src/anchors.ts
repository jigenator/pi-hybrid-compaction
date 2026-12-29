export const ORIGIN = /\b[a-z][\w+.-]{0,30}:\/\/(?:\[[\w:.%-]*\]|[^\s/?#)>[\]"'`])*/gi;
export const origin = (url: string) => url.match(new RegExp(ORIGIN.source, "i"))?.[0].replace(/[.,;:]+$/, "").toLowerCase();

/** Literal values a model must not invent: URLs, file paths, commit-like hashes. */
export function anchors(text: string): string[] {
	const found = new Set<string>();
	for (const m of text.matchAll(/https?:\/\/(?:\[[\w:.%-]*\]|[^\s)>[\]"'`])*/gi)) found.add(m[0].replace(/[.,;:]+$/, ""));
	const rest = text.replace(/https?:\/\/\S+/gi, " ");
	for (const m of rest.matchAll(/~?\/?(?:[\w.@+-]+\/)+[\w.@+-]*\w/g)) {
		const p = m[0];
		const segs = p.split("/").filter(Boolean);
		if (segs.filter((x) => /^[\d.]/.test(x)).length * 2 > segs.length) continue;
		if (/\.\w{1,8}$/.test(p) || p.split("/").length > 2 || /^[~/]/.test(p)) found.add(p);
	}
	for (const m of rest.matchAll(/\b[0-9a-f]{7,40}\b/g)) if (/\d/.test(m[0]) && /[a-f]/.test(m[0])) found.add(m[0]);
	return [...found];
}
