// Fidelity against the original history, not against Pi's summary.
// The yardstick is what the agent itself reported at the time: every durable statement in its own messages from the
// start of the session up to a compaction point. Each one is checked against Pi's summary and against each hybrid record.
//
//   bun replay/truth.ts <session.jsonl> replay/out-v3/<session> [--points 4,8] [--records opus,astra]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scrub } from "../src/extension.ts";
import { DEFAULTS, durableStatements } from "../src/pipeline.ts";
import { extractSpan } from "../src/span.ts";
import { ask, held, judge } from "./held.ts";
import { loadPoints, stripFileLists } from "./points.ts";

const [file, outDir] = process.argv.slice(2);
const only = process.argv.includes("--points") ? process.argv[process.argv.indexOf("--points") + 1].split(",").map(Number) : undefined;
if (!file || !outDir) throw new Error("usage: bun replay/truth.ts <session.jsonl> replay/out/<session> [--points 4,8] [--records opus,astra]");

const { points } = loadPoints(file);

// What the agent reported, as the repair step sees it: durable lines with pure-status sentences removed.
// `span` is the compaction point that removed the statement from context.
// Judged once and saved: Jev's "durable?" answers differ a little between runs (783 statements, then 775, on one
// session), and a run that adds a record or goes on from saved rows must check the same statements.
const factsPath = join(outDir, "truth-facts.json");
const seen = new Set<string>();
const facts: { span: number; text: string }[] = existsSync(factsPath) ? JSON.parse(readFileSync(factsPath, "utf8")) : [];
if (!facts.length) {
	for (const p of points) for (const s of (await durableStatements(extractSpan(p.entries), ask, { ...DEFAULTS, redact: scrub })).kept) if (!seen.has(s.text) && seen.add(s.text)) facts.push({ span: p.n, text: s.text });
	writeFileSync(factsPath, JSON.stringify(facts, null, 1));
}
console.log(`${facts.length} durable statements in the agent's messages`);

const pct = (ps: number[]) => (ps.length ? `${Math.round((100 * ps.filter((p) => p >= 0.5).length) / ps.length)}%`.padStart(4) : "   –");
const models = readdirSync(outDir).filter((d) => existsSync(join(outDir, d, "results.jsonl")));
// A run that was cut short goes on from what it saved: a record already checked against the same statements is not checked again.
const saved = join(outDir, "truth.json");
const rows: any[] = existsSync(saved) ? JSON.parse(readFileSync(saved, "utf8")) : [];
const pick = process.argv.includes("--records") ? process.argv[process.argv.indexOf("--records") + 1].split(",") : undefined; // only these chains, by a part of their name
for (const p of points) {
	if (only && !only.includes(p.n)) continue;
	const pool = facts.filter((f) => f.span <= p.n);
	const records: [string, string][] = [["Pi's summary", p.native.prose]];
	for (const m of models) {
		const path = join(outDir, m, `point-${String(p.n).padStart(2, "0")}.hybrid.md`);
		if (existsSync(path) && (!pick || pick.some((part) => m.includes(part)))) records.push([m, stripFileLists(readFileSync(path, "utf8"))]);
	}
	for (const [name, record] of records) {
		const spans = pool.map((f) => f.span);
		const old = rows.find((r) => r.point === p.n && r.record === name && r.chars === record.length && JSON.stringify(r.spans) === JSON.stringify(spans));
		const ps: number[] = old?.held ?? (await held(pool.map((f) => f.text), record));
		const age = (lo: number, hi: number) => ps.filter((_, i) => p.n - pool[i].span >= lo && p.n - pool[i].span <= hi);
		if (!old) rows.push({ point: p.n, record: name, chars: record.length, facts: pool.length, spans, held: ps, missing: pool.map((f, i) => ({ ...f, p: ps[i] })).filter((x) => x.p < 0.5) });
		console.log(`#${p.n} ${name.padEnd(34)} ${String(record.length).padStart(6)} ch | holds ${pct(ps)} of ${pool.length} | latest span ${pct(age(0, 0))} of ${age(0, 0).length} | 1-2 back ${pct(age(1, 2))} of ${age(1, 2).length} | older ${pct(age(3, 99))} of ${age(3, 99).length}`);
		writeFileSync(saved, JSON.stringify(rows, null, 1)); // after each record: a request left unanswered twice ends the run
	}
}
console.log(`jev: ${judge.requests} requests, ${judge.inputTokens} input tokens`);
