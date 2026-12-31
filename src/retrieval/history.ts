import { buildSessionProjection, type CompactionEntry, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { HardFailure } from "../contract.ts";
import { findKeys } from "../gitleaks.ts";
import { isObject, isText } from "../guards.ts";
import type { Item } from "../items.ts";
import type { Ledger } from "../ledger.ts";
import { readLedger } from "../record.ts";
import { scrubKeys } from "../redaction.ts";
import { extractSpan } from "../span.ts";
import { sources } from "./reports.ts";

function retired(branch: SessionEntry[], ledger: Ledger) {
	const seen = new Set(ledger.items.map((i) => i.id));
	const archive: (Item & { at: number })[] = [];
	const helpers = new Set(ledger.items.flatMap((i) => i.kind === "state" ? [...i.text.matchAll(/\bsame aliases as (\w+)\b/g)].map((m) => m[1]) : []));
	const available = new Set(branch.map((e) => e.id));
	const edited = new Set(branch.flatMap((e) => e.type === "context_edit" ? [e.targetId] : []));
	const declarations: string[] = [];
	let seq = ledger.seq;

	for (let n = branch.length - 1; n >= 0 && ledger.seq - seq < 12; n--) {
		const entry = branch[n];

		if (entry.type !== "compaction") continue;

		const d = entry.details;

		if (entry.fromHook !== true || !isObject(d) || !("hybrid" in d) || d.hybrid == null || !("ledger" in d)) break;

		let old: Ledger;

		try {
			old = readLedger(d, entry.summary);
		} catch (error) {
			if (error instanceof HardFailure) break;

			throw error;
		}

		if (old.seq !== --seq) break;

		if (helpers.size && ledger.seq - seq <= 3) {
			for (const { sourceEntry, messages } of buildSessionProjection(branch.slice(0, n)).entries) {
				if (edited.has(sourceEntry.id)) continue;

				for (const message of messages) if (message.role === "assistant") for (const block of message.content) {
					if (block.type !== "toolCall" || block.name !== "codemode" || !isText(block.arguments.code)) continue;

					for (const part of block.arguments.code.split(";")) {
						const key = part.match(/^\s*store\(["'](\w+)["'],/)?.[1];

						if (key && helpers.has(key) && part.includes("replace(/^")) declarations.push(part);
					}
				}
			}
		}

		for (const i of old.items) {
			if (seen.has(i.id)) continue;

			seen.add(i.id);

			if (!i.legacy && i.src.length && i.src.every((id) => available.has(id) && !edited.has(id)) && (i.kind === "done" || i.kind === "evidence")) archive.push({ ...i, at: seq });
		}
	}

	return { archive, declarations };
}

async function prepare(branch: SessionEntry[], entry: CompactionEntry, ledger: Ledger, command?: string, signal?: AbortSignal) {
	const path = branch.slice(0, branch.indexOf(entry));
	const projected = buildSessionProjection(path).entries;
	const end = entry.firstKeptEntryId === entry.id ? projected.length : projected.findIndex((p) => p.sourceEntry.id === entry.firstKeptEntryId);

	if (end < 0) return;

	const entries = projected.slice(0, end).flatMap((p) => {
		const messages = p.messages.filter((m) => m.role === "assistant" || m.role === "toolResult");

		return messages.length ? [{ id: p.sourceEntry.id, messages }] : [];
	});

	const span = extractSpan(entries);
	const { archive, declarations } = retired(path, ledger);

	const { keys } = await findKeys([...span.raw.values(), ...span.calls.map((c) => c.args), ...declarations, ...archive.map((i) => i.text)], signal, command);

	signal?.throwIfAborted();

	const scrub = scrubKeys(keys);
	const redact = (s: string) => scrub(s).replace(/passbolt:\/\/[^\s"'`\\]*/gi, "[reference removed]");

	return { ...sources(span, redact, declarations), archive: archive.map((i) => ({ ...i, text: redact(i.text) })) };
}

/** One cut per extension instance. Cache only redacted excerpts and older outcomes, never raw spans or scanner keys. */
export function history(command?: string) {
	let cached: { entry: CompactionEntry; data: Awaited<ReturnType<typeof prepare>> } | undefined;

	return async (branch: SessionEntry[], entry: CompactionEntry, ledger: Ledger, signal?: AbortSignal) => {
		if (branch.slice(branch.indexOf(entry) + 1).some((e) => e.type === "context_edit")) return;

		if (cached?.entry === entry) return cached.data;

		try {
			cached = { entry, data: await prepare(branch, entry, ledger, command, signal) };

			return cached.data;
		} catch (error) {
			if (!signal?.aborted) cached = { entry, data: undefined };

			throw error;
		}
	};
}
