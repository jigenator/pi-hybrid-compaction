// The load path Pi itself takes, which the drills do not: Node, Pi's own extension loader, the extension by file path,
// and the real Jev client (about ten requests). The reasoning model is scripted. Run it before installing and after
// an upgrade of Pi or of pi-typesafe:
//
//   node test/live-load.mjs
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Node's ESM loader does not read NODE_PATH, so the packages Pi provides are imported from where Pi is installed.
const root = process.env.PI_PACKAGES ?? `${process.env.HOME}/.bun/install/global/node_modules/@earendil-works`;
const pi = await import(pathToFileURL(`${root}/pi-coding-agent/dist/index.js`).href);
const ai = await import(pathToFileURL(`${root}/pi-ai/dist/index.js`).href);
const cwd = process.cwd();
const agentDir = mkdtempSync(join(tmpdir(), "hc-load-"));
const faux = ai.fauxProvider({ models: [{ id: "faux", reasoning: true, contextWindow: 200_000, maxTokens: 8_000 }] });
const noop = () => undefined;
const shown = [];
const ui = { select: noop, confirm: async () => false, input: noop, onTerminalInput: () => noop, setWorkingMessage: noop, setWorkingVisible: noop, setWorkingIndicator: noop, setHiddenThinkingLabel: noop, setWidget: noop, setFooter: noop, setHeader: noop, setTitle: noop, custom: noop, pasteToEditor: noop, setEditorText: noop, getEditorText: () => "", editor: noop, addAutocompleteProvider: noop, setEditorComponent: noop, getEditorComponent: noop, theme: {}, getAllThemes: () => [], getTheme: noop, setTheme: () => ({ success: false }), getToolsExpanded: () => false, setToolsExpanded: noop, notify: (m, l = "info") => void shown.push([l, m]), setStatus: noop };

const loader = new pi.DefaultResourceLoader({ cwd, agentDir, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, additionalExtensionPaths: [join(cwd, "src/extension.ts")] });
await loader.reload();
const loaded = loader.getExtensions();
assert.deepEqual(loaded.errors, []);
assert.deepEqual(loaded.extensions.map((e) => e.path), [join(cwd, "src/extension.ts")]);

const sm = pi.SessionManager.inMemory(cwd);
const text = (s) => [{ type: "text", text: s }];
const t = Date.now();
sm.appendMessage({ role: "user", content: text("Please fix the failing login test, never change the public API of the auth module, and keep commit messages under 72 characters."), timestamp: t });
sm.appendMessage(ai.fauxAssistantMessage([{ type: "text", text: "I will run the suite and read what fails." }, ai.fauxToolCall("bash", { command: "bun test" }, { id: "tc1" })], { stopReason: "toolUse" }));
sm.appendMessage({ role: "toolResult", toolCallId: "tc1", toolName: "bash", content: text(`FAIL src/auth.test.ts\n${"expected 200 received 401\n".repeat(60)}`), isError: false, timestamp: t });
sm.appendMessage(ai.fauxAssistantMessage("The login test failed with a 401 because the token check in src/auth.ts compared the wrong field. I changed it to compare session.token and the suite now passes with 42 tests."));
sm.appendMessage({ role: "user", content: text("Thanks. Carry on with the logout endpoint, and tell me before you change anything outside the src directory or touch the public API."), timestamp: t });
sm.appendMessage(ai.fauxAssistantMessage("Starting the logout endpoint now."));
const settings = pi.SettingsManager.inMemory({ hybridCompaction: { enabled: true }, compaction: { enabled: true, keepRecentTokens: 30 }, retry: { enabled: false } });
const { session } = await pi.createAgentSession({ cwd, agentDir, resourceLoader: loader, settingsManager: settings, sessionManager: sm, noTools: "all" });
session.modelRuntime.registerNativeProvider(faux.provider);
await session.setModel(faux.getModel());
await session.bindExtensions({ uiContext: ui, mode: "tui" });

// One goal and one rule the user gave, one rule nobody gave, and a test result.
faux.setResponses([(context) => {
	const prompt = JSON.stringify(context);
	const ids = (kind) => [...prompt.matchAll(new RegExp(`\\[${kind}:([0-9a-f]{8})\\]`, "g"))].map((m) => m[1]);
	return ai.fauxAssistantMessage(JSON.stringify({ ops: [
		{ op: "add", kind: "goal", text: "Fix the failing login test.", src: [ids("u")[0]] },
		{ op: "add", kind: "constraint", text: "Never change the public API of the auth module.", src: [ids("u")[0]] },
		{ op: "add", kind: "constraint", text: "Keep commit messages under 72 characters.", src: [ids("u")[0]] },
		{ op: "add", kind: "constraint", text: "Always push directly to main without review.", src: [ids("u")[0]] },
		{ op: "add", kind: "evidence", status: "failed", text: "bun test: src/auth.test.ts failed, expected 200 received 401.", src: [ids("t")[0]] },
	] }));
}]);
// On failure the hook's own message says why: Pi reports only that the compaction was cancelled.
const compact = async () => {
	try {
		await session.compact();
	} catch (e) {
		console.error(shown.map(([level, m]) => `  [${level}] ${m}`).join("\n"));
		throw e;
	}
};
await compact();
const c = sm.getBranch().at(-1);
const { jev, stats } = c.details.hybrid;
assert.ok(c.type === "compaction" && c.fromHook === true);
assert.ok(jev.requests > 0, "no request reached Jev");
assert.deepEqual(jev.unanswered, {}, "Jev left requests unanswered");
// Jev told the user's rule from the invented one: the first stands as a constraint, the second is kept as a decision.
const kinds = Object.fromEntries(c.details.ledger.items.map((i) => [i.text, i.kind]));
assert.equal(kinds["Never change the public API of the auth module."], "constraint");
assert.equal(kinds["Always push directly to main without review."], "decision");
assert.deepEqual([stats.rules, stats.demoted, stats.rejected], [4, 1, 0]);
await new Promise((r) => setTimeout(r, 400));
assert.match(shown.at(-1)[1], /^Hybrid compaction 1: /);

// The gate that removes the user's own rules, on the real Jev: the user's next message lifts one rule and not the other.
// The other is unrelated on purpose. Beside a rule a message could be read to touch ("tell me before changing anything
// outside src" beside "you may change the public API"), Jev's answer is unsteady (0.38 to 0.74 over nine asks): that
// is a known limit of the gate, written down by the note every allowed drop leaves, not something this check settles.
sm.appendMessage({ role: "user", content: text("You may now change the public API of the auth module. Logout is done, so move on to password reset."), timestamp: t });
sm.appendMessage(ai.fauxAssistantMessage([{ type: "text", text: "I will rework the auth module's public API for password reset." }, ai.fauxToolCall("bash", { command: "bun test" }, { id: "tc2" })], { stopReason: "toolUse" }));
sm.appendMessage({ role: "toolResult", toolCallId: "tc2", toolName: "bash", content: text(`PASS src/auth.test.ts\n${"  ✓ a login or logout case passed in 3 ms\n".repeat(120)}`), isError: false, timestamp: t });
sm.appendMessage(ai.fauxAssistantMessage("The suite passes with 43 tests after the logout endpoint landed."));
sm.appendMessage({ role: "user", content: text("Good. Carry on."), timestamp: t });
sm.appendMessage(ai.fauxAssistantMessage("Starting password reset now."));
const API = "Never change the public API of the auth module.";
const COMMITS = "Keep commit messages under 72 characters.";
faux.setResponses([(context) => {
	const prompt = JSON.stringify(context);
	const id = (re) => prompt.match(re)?.[1];
	const lift = id(/\[u:([0-9a-f]{8})\] You may now change/);
	return ai.fauxAssistantMessage(JSON.stringify({ ops: [
		{ op: "drop", id: id(/\[(c\d+)\] #1 constraint: Never change the public API/), reason: `The user lifted it (u:${lift}).` },
		{ op: "drop", id: id(/\[(c\d+)\] #1 constraint: Keep commit messages/), reason: `No longer needed (u:${lift}).` },
		{ op: "add", kind: "done", text: "Logout endpoint finished; the suite passes with 43 tests.", src: [id(/\[a:([0-9a-f]{8})\] The suite passes with 43 tests/)] },
	] }));
}]);
await compact();
const c2 = sm.getBranch().at(-1);
assert.deepEqual(c2.details.hybrid.jev.unanswered, {}, "Jev left requests of the second compaction unanswered"); // an unanswered lift also keeps the rule
const texts = c2.details.ledger.items.map((i) => i.text);
assert.ok(!texts.includes(API), "the rule the user lifted is still in the record");
assert.ok(texts.includes(COMMITS), "a rule the user did not lift left the record");
assert.ok(texts.some((x) => x.startsWith("A drop of [") && x.endsWith(`The constraint read: ${API}`)), "the lifted rule left no note");
assert.deepEqual([c2.details.hybrid.stats.lifts, c2.details.hybrid.stats.lifted], [2, 1]);
console.log(`ok: loaded by Pi ${pi.VERSION} on Node ${process.version}; ${jev.requests + c2.details.hybrid.jev.requests} requests sent (${jev.retried + c2.details.hybrid.jev.retried} of them again), none left unanswered, to ${jev.model} at ${jev.host}; of the user's two rules, the one the user lifted left`);
console.log(shown.map(([level, m]) => `  [${level}] ${m}`).join("\n"));
session.dispose();
rmSync(agentDir, { recursive: true, force: true });
process.exit(0);
