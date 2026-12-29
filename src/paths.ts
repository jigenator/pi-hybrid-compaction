import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import type { JsonValue } from "pi-typesafe";
import { anchors } from "./anchors.ts";
import { isObject, isText } from "./guards.ts";
import type { Ledger } from "./ledger.ts";
import type { Call, Span } from "./span.ts";

/**
 * How many other paths the record lists. The lists above hold only what the read and edit tools opened; in replay most
 * of the identifiers a record lacked were paths the agent used in shell commands. 400 held 0 to 2 points more than 200.
 */
export const PATHS_SHOWN = 200;
/** How many are kept to choose from: one the record names elsewhere is not listed, until the item that names it leaves. */
export const PATHS_KEPT = 1000;

const SECRET_NAME = "passw|passphrase|passcode|secret|token|credential|api[_-]?key|(?:access|private|auth|account|signing|encryption)[_-]?key|authorization|bearer";
const NAMED_SECRET = new RegExp(`(?:${SECRET_NAME}|\\b(?:pwd|pass|key)\\b)[\\w-]{0,60}["'\`\\]]{0,2}(?:\\s{0,20}(?:=>|[:=])\\s{0,20}|[ \\t]{1,20})(?:(?:is|to|was|bearer|basic)[ \\t]{1,20})?(?:"[^"\\n]{0,500}"?|'[^'\\n]{0,500}'?|[^\\s"']{1,500})`, "gi");

const onDisk = (cwd: string, path: string) => existsSync(path.startsWith("~/") ? join(homedir(), path.slice(2)) : resolve(cwd, path));

/** The characters a listed path is made of. None can open a line of the record as something else, or end the list. */
export const isPath = (p: JsonValue | undefined): p is string => isText(p) && p.length <= 200 && p.includes("/") && /^[\w.@+\-/~]+$/.test(p);

/**
 * The paths of the calls being compacted, added to those already known: the most recent and most used first. Only the
 * agent's calls and what they returned are read, after `redact`: cut out of its line, the value of `NAME=value` has
 * nothing before it that tells what it is.
 */
export function seenPaths(cwd: string, prev: Ledger["paths"], calls: Pick<Call, "args" | "out" | "note">[], seq: number, redact: (text: string) => string = (s) => s, exists = (path: string) => onDisk(cwd, path)): NonNullable<Ledger["paths"]> {
	const listed = (p: string) => isPath(p) && redact(p) === p && !/^\/(?:dev|bin|proc)\//.test(p) && (/[^/]\.[A-Za-z]\w{0,9}$/.test(p) || exists(p));
	const seen = new Map((prev ?? []).filter((p) => listed(p.path)).map((p) => [p.path, { ...p }]));
	const secret = (name: string) => new RegExp(SECRET_NAME, "i").test(name);
	const strings = (v: JsonValue): string[] => (isText(v) ? [v] : isObject(v) && !secret(String(("name" in v ? v.name : null) ?? ("key" in v ? v.key : null) ?? "")) ? Object.entries(v).flatMap(([k, x]) => (secret(k) ? [] : strings(x))) : []);
	const pathsIn = (text: string) => anchors(redact(text).replace(/["']?\[[^\]\n]{1,30} removed\]\S*/g, "x").replace(/https?:\/\/\S+/gi, " ").replace(/[\w.@+\-/~]{201,}/g, " ").replace(/\\(?=["'])/g, "").replace(NAMED_SECRET, " "))
		.map((p) => (p.startsWith(`${cwd}/`) ? p.slice(cwd.length + 1) : p))
		.filter(listed);
	const add = (path: string, n: number, out: boolean) => {
		const old = seen.get(path);
		seen.set(path, { path, n: (old?.n ?? 0) + n, seq, ...(out && (!old || old.out) && { out: true }) });
	};
	const shown = new Map<string, number>();
	for (const c of calls) {
		for (const p of new Set(strings(c.args).flatMap(pathsIn))) add(p, 2, false);
		if (!c.note) for (const p of new Set(pathsIn(c.out))) shown.set(p, (shown.get(p) ?? 0) + 1);
	}
	for (const [p, n] of shown) if (n >= 2) add(p, 1, true);
	const rank = (p: { n: number; seq: number; out?: true }) => p.seq + Math.log2(1 + p.n / 2) - (p.out ? 2 : 0);
	let outs = 0;
	return [...seen.values()].sort((a, b) => rank(b) - rank(a)).filter((p) => !p.out || outs++ < PATHS_KEPT / 4).slice(0, PATHS_KEPT);
}

/**
 * Every file the agent changed or read, newest first, counted as Pi counts them: scratch files and files outside the
 * workspace included, because later work went back to them. A file read and later changed is listed as changed only.
 */
export function fileLists(cwd: string, prev: { modified: string[]; read: string[] }, span: Pick<Span, "modified" | "read">) {
	const norm = (p: string) => {
		const abs = isAbsolute(p) ? resolve(p) : resolve(cwd, p);
		const rel = relative(cwd, abs);
		return rel && !rel.startsWith("..") ? rel : abs;
	};
	const modified = [...new Set([...span.modified.toReversed(), ...prev.modified].map(norm))];
	const read = [...new Set([...span.read.toReversed(), ...prev.read].map(norm))].filter((p) => !modified.includes(p));
	return { modified, read };
}
