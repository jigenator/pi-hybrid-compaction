import type { JsonValue } from "pi-typesafe";
import { isObject, isText } from "./guards.ts";
import { execFile } from "node:child_process";

function lines(value: JsonValue | (JsonValue | undefined)[] | undefined, name = "text"): string[] {
	if (isText(value)) return /^(?:text|thinking|thought)Signature$/.test(name) ? [] : [`${name}: ${value}`];

	return isObject(value) && !("type" in value && value.type === "image") ? Object.entries(value).flatMap(([k, v]) => lines(v, Array.isArray(value) ? name : k)) : [];
}

/**
 * Scan named text once on this machine via stdin, without writing a file. Blank matches everywhere, alongside
 * the built-in patterns: gitleaks recognizes more services but misses plain passwords.
 * Rejects when gitleaks is not there or does not answer. Its default rules are used whatever the project or the
 * environment sets, and a "gitleaks:allow" in the text lets nothing through.
 * shortcut: a key inside base64 is not looked for, upgrade to blanking the encoded text when gitleaks reports where it stood.
 */
export function findKeys(values: string | (JsonValue | undefined)[], signal?: AbortSignal, command = "gitleaks") {
	const env = { PATH: process.env.PATH, HOME: process.env.HOME };
	const args = ["stdin", "--no-banner", "--log-level", "error", "--exit-code", "0", "--ignore-gitleaks-allow", "--max-decode-depth", "0", "--report-format", "json", "--report-path", "-"];

	return new Promise<{ keys: string[]; rules: string[] }>((resolve, reject) => {
		const child = execFile(command, args, { cwd: "/", env, signal, timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 2 ** 28 }, (error, out) => {
			if (error) return reject(new Error(error.code === "ENOENT" ? "it is not installed" : "it failed or did not answer in time"));

			try {
				// SAFETY: The CLI JSON report supplies Secret and RuleID. Parsing, trimming secrets and sorting rule IDs all run inside the redacting catch.
				const found = (JSON.parse(out) as { Secret: string; RuleID: string }[]).map((f) => ({ key: f.Secret.trim(), rule: f.RuleID })).filter((f) => f.key.length >= 8 && !/^(?:\d+|[a-z]+)$/.test(f.key));

				const keys = found.map((f) => f.key)
					.flatMap((s) => [s, s.replace(/\s+/g, " "), JSON.stringify(s).slice(1, -1)]);

				resolve({ keys: [...new Set(keys)].sort((a, b) => b.length - a.length), rules: [...new Set(found.map((f) => f.rule))].sort() });
			} catch {
				reject(new Error("its report could not be read"));
			}
		});

		child.stdin?.on("error", () => {});

		child.stdin?.end(lines(values).join("\n\n"));
	});
}
