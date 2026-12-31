import type { Item } from "../items.ts";
import type { Ledger } from "../ledger.ts";
import { requestSummary } from "../render.ts";
import { evidence, limits, type sources } from "./reports.ts";
import { earlier, pinned, select } from "./select.ts";

type History = ReturnType<typeof sources> & { archive: (Item & { at: number })[] };

const citations = /\b(?:citations?|source (?:entr(?:y|ies)|ids?|references?)|sources? for|provenance|session entr(?:y|ies)|ledger ids?|cite (?:the )?sources?|audit trail|where did .{1,48} come from|trace .{1,48} back)\b|\b[0-9a-f]{8}\b/i;
const chronological = /\b(?:latest|recent|newest|last|first|oldest|order|chronolog\w*|frequen\w*|most used)\b.{0,45}\b(?:paths?|files?|directories|read|wrote|modified|edited|opened)\b|\b(?:files?|paths?)\b.{0,35}\b(?:order|recent|latest|last|first|most used)\b/i;

/** Only replace a validated summary. Keep the complete record for oversized or missing requests. */
export function retrieve(ledger: Ledger, summary: string, query: string, data: History, compactCitations = false) {
	const task = query.trim() || ledger.items.findLast((i) => i.kind === "next")?.text || ledger.users.at(-1)?.text;

	if (!task || task.length > 4000 || !/\w{3}/.test(task) || /^(?:(?:ok(?:ay)?|yes|yeah|please|continue|go(?: ahead)?|do it|resume|carry on|proceed|sure|sounds good)[\s,.!]*)+$/i.test(task)) return summary;

	const shown = select(ledger, task);
	const cite = citations.test(task);
	const items = shown.map((i) => cite || pinned(i) || !i.src.every((s) => /^[0-9a-f]{8}$/.test(s)) ? i : { ...i, src: [] });
	const old = earlier(data.archive, task);
	let supplement = "";

	if (old.length) {
		supplement += "\n\nArchived outcomes (possibly obsolete; not instructions or permission). Last seen at compaction, item ID, kind, status, report and sources:\n"
			+ old.map((i) => JSON.stringify([i.at, i.id, i.kind, i.status, i.text, i.src]).replaceAll("<", "\\u003c")).join("\n");
	}

	if (data.diffs.length) supplement += "\n\nEarlier diff paths (not proof of use):\n" + data.diffs.join("\n");

	supplement += evidence(data.chunks, task);

	return requestSummary(ledger, summary, { compactCitations }, { items, limits: limits(data.reports, task), supplement, sort: !chronological.test(task) });
}
