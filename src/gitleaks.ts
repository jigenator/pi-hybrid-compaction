// The keys gitleaks finds in what a compaction reads. It is run once over the whole text, where a key still has beside
// it what tells what it is; each key found is then blanked wherever it stands, cut out of its line or not. It knows
// the key formats of far more services than the shapes in extension.ts, and none of the plain passwords those take,
// so it is run beside them. It runs on this machine, reads the text from its input and writes no file.
import { execFile } from "node:child_process";

/** Every text of `values`, each under the name it was given there: a key is often known by its name alone. */
function lines(value: unknown, name = "text"): string[] {
	if (typeof value === "string") return /^(?:text|thinking|thought)Signature$/.test(name) ? [] : [`${name}: ${value}`]; // a provider's own mark, no text
	return value && typeof value === "object" && (value as any).type !== "image" ? Object.entries(value).flatMap(([k, v]) => lines(v, Array.isArray(value) ? name : k)) : [];
}

/**
 * Rejects when gitleaks is not there or does not answer. Its default rules are used whatever the project or the
 * environment sets, and a "gitleaks:allow" in the text lets nothing through.
 * shortcut: a key inside base64 is not looked for, upgrade to blanking the encoded text when gitleaks reports where it stood.
 */
export function findKeys(values: unknown, signal?: AbortSignal, command = "gitleaks"): Promise<{ keys: string[]; rules: string[] }> {
	const env = { PATH: process.env.PATH, HOME: process.env.HOME }; // no rules named by GITLEAKS_*, and no keys of the user's
	const args = ["stdin", "--no-banner", "--log-level", "error", "--exit-code", "0", "--ignore-gitleaks-allow", "--max-decode-depth", "0", "--report-format", "json", "--report-path", "-"];
	return new Promise((resolve, reject) => {
		const child = execFile(command, args, { cwd: "/", env, signal, timeout: 30_000, killSignal: "SIGKILL", maxBuffer: 2 ** 28 }, (error, out) => {
			// Neither the error's own text nor the output is passed on: both can quote what was scanned.
			if (error) return reject(new Error((error as NodeJS.ErrnoException).code === "ENOENT" ? "it is not installed" : "it failed or did not answer in time"));
			try {
				// Its rules for some services take an id of digits alone, or the plain word in "Bearer development". Blanked
				// wherever it stands, such a one would take a rule or goal of the user's that names it out of the checks.
				const found = (JSON.parse(out) as { Secret: string; RuleID: string }[]).map((f) => ({ key: f.Secret.trim(), rule: f.RuleID })).filter((f) => f.key.length >= 8 && !/^(?:\d+|[a-z]+)$/.test(f.key));
				const keys = found.map((f) => f.key)
					// Texts are also read with their line breaks folded into spaces, and arguments as JSON.
					.flatMap((s) => [s, s.replace(/\s+/g, " "), JSON.stringify(s).slice(1, -1)]);
				resolve({ keys: [...new Set(keys)].sort((a, b) => b.length - a.length), rules: [...new Set(found.map((f) => f.rule))].sort() }); // the longest first: one key can hold another
			} catch {
				reject(new Error("its report could not be read"));
			}
		});
		child.stdin?.on("error", () => {}); // one that never started; the callback says so
		child.stdin?.end(lines(values).join("\n\n"));
	});
}
