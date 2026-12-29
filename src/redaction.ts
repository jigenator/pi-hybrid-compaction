import type { JsonValue } from "pi-typesafe";
import type { Judge } from "./contract.ts";
import { isObject, isText } from "./guards.ts";

const SECRETS: [RegExp, string | ((match: string, ...groups: string[]) => string)][] = [
	[/-----BEGIN [A-Z ]*PRIVATE KEY-----(?:[\s\S]{0,8000}?-----END [A-Z ]*PRIVATE KEY-----|(?:(?:\s|\\[nr])*[A-Za-z0-9+/=]{16,})*)/g, "[private key removed]"],
	[/\b(?:sk-[\w-]{20,}|[sr]k_(?:live|test)_\w{16,}|gh[pousr]_\w{30,}|github_pat_\w{30,}|glpat-[\w-]{20,}|npm_\w{36}|xox[abprs]-[\w-]{10,}|AKIA[0-9A-Z]{16}|AIza[\w-]{35})|(?<![\w-])(?:eyJ[\w-]{10,}\.[\w-]{10,}|[MNO][\w-]{23,27}\.[\w-]{6})\.[\w-]{10,}|\bhttps:\/\/hooks\.slack\.com\/(?:services|workflows|triggers)\/[\w/-]+/g, "[secret removed]"],
	[/\b(bearer\s+)[\w.~+/-]{16,}=*/gi, "$1[secret removed]"],
	[/\b([Bb][Aa][Ss][Ii][Cc]\s+)(?=[a-z]{0,200}[A-Z0-9+/][a-z]{0,200}[A-Z0-9+/=])[A-Za-z0-9+/]{8,}={0,2}(?![\w.~-])/g, "$1[secret removed]"],
	[/\b([a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@]*:)[^\s/@]+@/gi, "$1[secret removed]@"],
	[/((?:api[_-]?key|secret|token(?!s|iz)|passw(?:or)?d)\w{0,60}["']?\s*[:=]\s*["']?)(?=[^\s"',;]{0,200}\d)(?!\d+(?:[\s"',;]|$))[^\s"',;]{8,}/gi, "$1[secret removed]"],
	[/(passw(?:or)?d\w{0,30}["']?\s*[:=]\s*")(?=((?:[^"\\\n]+|\\.)*))\2(?=")/gi, (m: string, name: string, value: string) => (value.length >= 6 ? `${name}[secret removed]` : m)],
	[/(passw(?:or)?d\w{0,30}["']?\s*[:=]\s*')(?=((?:[^'\\\n]+|\\.)*))\2(?=')/gi, (m: string, name: string, value: string) => (value.length >= 6 ? `${name}[secret removed]` : m)],
	[/\b([A-Z_]{0,40}PASSW(?:OR)?D[A-Z_]{0,40}=)[^\s"']{6,}/g, "$1[secret removed]"],
	[/\b(?!git@[\w.-]+:)[\w.+-]{1,64}@[\w-]+(?:\.[\w-]+)*\.(?!(?:png|jpe?g|gif|svg|webp|avif|ico|pdf|js|mjs|ts|tsx|jsx|json|css|html?|md|txt)\b)[A-Za-z]{2,}\b/g, "[e-mail address removed]"],
];

// SAFETY: String.replace accepts both entries of the replacement union at runtime; its two TS overloads do not accept the union together.
export const scrub = (text: string) => SECRETS.reduce((t, [pattern, to]) => t.replace(pattern, to as string), text);

/**
 * `scrub`, and then the keys gitleaks found in this span are blanked wherever they stand. In that order: a blank has a
 * space in it, and put first into `scheme://key:password@host` it would hide the password from its rule.
 */
export function scrubKeys(keys: string[]) {
	const any = keys.length ? new RegExp(keys.map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g") : undefined;

	return (text: string) => (any ? scrub(text).replace(any, "[secret removed]") : scrub(text));
}

function scrubAll(v: Record<string, JsonValue>, redact: typeof scrub): Record<string, JsonValue>;
function scrubAll(v: JsonValue, redact: typeof scrub): JsonValue;
function scrubAll(v: JsonValue, redact: typeof scrub): JsonValue {
	return isText(v) ? redact(v) : Array.isArray(v) ? v.map((x) => scrubAll(x, redact)) : isObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubAll(x, redact)])) : v;
}

export const scrubbed = (judge: Judge, redact = scrub) =>
	Object.defineProperty((requests: Parameters<Judge>[0], signal?: AbortSignal) => judge(requests.map((r) => ({ ...r, state: scrubAll(r.state, redact) })), signal), "refusal", { get: () => judge.refusal });
