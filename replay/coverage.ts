import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { held, judge } from "./held.ts";
import { stripFileLists } from "./points.ts";
import type { Item } from "../src/items.ts";
import { bootstrap } from "../src/ledger.ts";

const dir = process.argv[2];
const only = process.argv.includes("--points") ? process.argv[process.argv.indexOf("--points") + 1].split(",").map(Number) : undefined;
const oneWay = process.argv.includes("--pi-facts-only");

if (!dir) throw new Error("usage: bun replay/coverage.ts replay/out/<session>/<model> [--points 1,4,7] [--pi-facts-only]");

const share = (ps: number[]) => (ps.length ? `${Math.round((100 * ps.filter((p) => p >= 0.5).length) / ps.length)}%`.padStart(4) : "   –");
const rows: any[] = [];

for (let n = 1; n <= 99; n++) {
	if ((only && !only.includes(n)) || !existsSync(join(dir, `point-${String(n).padStart(2, "0")}.debug.json`))) continue;

	const base = join(dir, `point-${String(n).padStart(2, "0")}`);
	const hybrid = readFileSync(`${base}.hybrid.md`, "utf8");
	const nativeProse = stripFileLists(readFileSync(`${base}.native.md`, "utf8"));
	const nativeFacts = bootstrap(nativeProse).items.map((i) => i.text).filter((t) => t.length > 20);
	const hybridFacts = JSON.parse(readFileSync(`${base}.debug.json`, "utf8")).ledger.items.map((i: Item) => i.text);

	const [nativeInHybrid, hybridInNative] = await Promise.all([held(nativeFacts, hybrid), oneWay ? [] : held(hybridFacts, nativeProse)]);

	const missing = nativeFacts.map((fact, i) => ({ fact, p: nativeInHybrid[i] })).filter((x) => x.p < 0.5).sort((a, b) => a.p - b.p);

	rows.push({ point: n, nativeFacts: nativeFacts.length, nativeInHybrid, hybridFacts: hybridFacts.length, hybridInNative, missing });

	console.log(`#${String(n).padStart(2)}  hybrid holds ${share(nativeInHybrid)} of ${String(nativeFacts.length).padStart(3)} native facts | ${oneWay ? "other direction not asked" : `native holds ${share(hybridInNative)} of ${String(hybridFacts.length).padStart(3)} hybrid items`}`);

	writeFileSync(join(dir, "coverage.json"), JSON.stringify(rows, null, 1));
}

console.log(`jev: ${judge.requests} requests, ${judge.inputTokens} input tokens`);
