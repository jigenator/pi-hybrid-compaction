import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, type ExtensionFactory, SessionManager, SettingsManager, VERSION } from "@earendil-works/pi-coding-agent";
import { TypeSafeIntegrationError } from "pi-typesafe";
import { HardFailure } from "../src/contract.ts";
import { install } from "../src/extension.ts";
import { findKeys } from "../src/gitleaks.ts";
import { emptyLedger, type Ledger } from "../src/ledger.ts";
import { seenPaths } from "../src/paths.ts";
import { FORMAT, readLedger } from "../src/record.ts";
import { scrub, scrubbed, scrubKeys } from "../src/redaction.ts";
import { HEADER, render } from "../src/render.ts";
import { history } from "../src/retrieval/history.ts";

const cwd = process.cwd();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (s: string) => [{ type: "text" as const, text: s }];
const SECRET = "sk-live-0123456789abcdefghijklmnop";

const plan = (n: number) => `I will run the suite for step ${n} and read what fails.`;
const report = (n: number) => `Step ${n} failed with a 40${n} because the check in src/step${n}.ts compared the wrong field. I changed it to compare session.token and the suite now passes with 4${n} tests.`;

function work(sm: SessionManager, n: number, ask: string, lines = 60) {
	const t = Date.now();

	sm.appendMessage({ role: "user", content: text(ask), timestamp: t });

	sm.appendMessage(fauxAssistantMessage([{ type: "text", text: plan(n) }, fauxToolCall("bash", { command: `bun test step${n}` }, { id: `tc${n}` })], { stopReason: "toolUse" }));

	sm.appendMessage({ role: "toolResult", toolCallId: `tc${n}`, toolName: "bash", content: text(`FAIL src/step${n}.test.ts\nAPI_KEY=${SECRET}\n${`expected 200 received 40${n}\n`.repeat(lines)}`), isError: false, timestamp: t });

	sm.appendMessage(fauxAssistantMessage(report(n)));
}

function tail(sm: SessionManager, n: number, short = false) {
	sm.appendMessage({ role: "user", content: text(`Thanks. Carry on with step ${n + 1}${short ? "" : ", and tell me before you change anything outside the src directory or touch the public API of the package"}.`), timestamp: Date.now() });

	sm.appendMessage(fauxAssistantMessage(`Starting step ${n + 1} now.`));
}

const reply = (context: any) => {
	const prompt = JSON.stringify(context);
	const ids = (kind: string) => [...prompt.matchAll(new RegExp(`\\[${kind}:([0-9a-f]{8})\\]`, "g"))].map((m) => m[1]);
	const goal = prompt.includes("[g1]") ? { op: "update", id: "g1", text: "Fix each failing step and keep the suite green.", src: [ids("u")[0]] } : { op: "add", kind: "goal", text: "Fix the failing step and keep the suite green.", src: [ids("u")[0]] };

	return fauxAssistantMessage(JSON.stringify({ ops: [goal, { op: "add", kind: "done", text: "The check now compares session.token; the suite passes.", src: [ids("a").at(-1)] }] }));
};

async function make(o: { settings?: { hybridCompaction?: { enabled: boolean | string; groupFileLists?: boolean; compactCitations?: boolean; automaticRetrieval?: boolean; model?: string; reasoning?: string }; compaction?: { enabled: boolean; keepRecentTokens: number; reserveTokens: number }; retry?: { enabled: boolean; maxRetries: number; baseDelayMs: number } }; ui?: boolean; client?: any; gitleaks?: string; deadlineMs?: number; waitMs?: number; stoppedRetryMs?: number; provider?: string; seed?: (sm: SessionManager) => void; first?: ExtensionFactory[]; also?: ExtensionFactory[] } = {}) {
	const agentDir = mkdtempSync(join(tmpdir(), "hc-drill-"));
	const faux = fauxProvider({ ...(o.provider && { provider: o.provider }), models: [{ id: "faux", reasoning: true, contextWindow: 200_000, maxTokens: 8_000 }, { id: "small", contextWindow: 20_000, maxTokens: 8_000 }, { id: "plain", reasoning: false, contextWindow: 400_000, maxTokens: 8_000 }] });
	const shown: [string, string][] = [];
	const status = new Map<string, string | undefined>();
	const noop = () => undefined;
	const ui: any = { select: noop, confirm: async () => false, input: noop, onTerminalInput: () => noop, setWorkingMessage: noop, setWorkingVisible: noop, setWorkingIndicator: noop, setHiddenThinkingLabel: noop, setWidget: noop, setFooter: noop, setHeader: noop, setTitle: noop, custom: noop, pasteToEditor: noop, setEditorText: noop, getEditorText: () => "", editor: noop, addAutocompleteProvider: noop, setEditorComponent: noop, getEditorComponent: noop, theme: {}, getAllThemes: () => [], getTheme: noop, setTheme: () => ({ success: false }), getToolsExpanded: () => false, setToolsExpanded: noop };

	ui.notify = (m: string, l = "info") => void shown.push([l, m]);
	ui.setStatus = (k: string, t: string | undefined) => void status.set(k, t);

	const jev: any[] = [];
	const client = o.client ?? { evaluate: async (body: any) => (jev.push(body), { model: "jev-1.14.0", usage: { input_tokens: 10 }, answers: Object.fromEntries(Object.keys(body.questions).map((k) => [k, { noul: k === "interim" ? 0.1 : 0.9 }])) }) };
	const loader = new DefaultResourceLoader({ cwd, agentDir, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [...(o.first ?? []), (pi) => install(pi, { client, gitleaks: o.gitleaks, deadlineMs: o.deadlineMs, waitMs: o.waitMs, stoppedRetryMs: o.stoppedRetryMs }), ...(o.also ?? [])] });

	await loader.reload();

	const sm = SessionManager.inMemory(cwd);

	(o.seed ?? ((s) => (work(s, 1, "Please fix the failing step and keep the suite green."), tail(s, 1))))(sm);

	const initial = { hybridCompaction: { enabled: true }, compaction: { enabled: true, keepRecentTokens: 30 }, retry: { enabled: false }, ...o.settings };
	const settings = SettingsManager.inMemory(initial);

	const { session } = await createAgentSession({ cwd, agentDir, resourceLoader: loader, settingsManager: settings, sessionManager: sm, noTools: "all" });

	session.modelRuntime.registerNativeProvider(faux.provider);

	await session.setModel(faux.getModel());

	await session.bindExtensions(o.ui === false ? {} : { uiContext: ui, mode: "tui" });

	const started = shown.splice(0);
	// SAFETY: Only compaction entries pass this filter. Each drill checks the fixture-specific details that Pi leaves opaque.
	const compactions = () => sm.getBranch().filter((e: any) => e.type === "compaction") as any[];
	// SAFETY: The drill pins Pi 1.12.0, whose private _runAutoCompaction takes (reason, willRetry) and resolves to a boolean.
	const auto = (reason: "threshold" | "overflow" = "threshold") => (session as any)._runAutoCompaction(reason, reason === "overflow") as Promise<boolean>;

	const done = () => {
		session.dispose();

		rmSync(agentDir, { recursive: true, force: true });
	};

	return { session, sm, faux, shown, started, status, jev, compactions, auto, done, errors: () => shown.flatMap(([l, m]) => l === "error" ? [m] : []) };
}

const bad = fauxAssistantMessage("I could not produce the operations.");

const drills = {
	"automatic retrieval keeps scope and switches evidence without changing the record": async () => {
		const ledger = emptyLedger();

		ledger.seq = 2;
		ledger.nextId = 6;

		ledger.users.push({ id: "u1", text: "Never deploy." });

		ledger.items.push(
			{ id: "d1", kind: "decision", text: "Standing rule: review before merging.", seq: 1, src: ["aaaabbbb"] },
			{ id: "x2", kind: "done", text: "#4312 verified rollback controls.", seq: 1, src: ["aaaacccc"] },
			{ id: "x3", kind: "done", text: "#5432 completed backup checks.", seq: 1, src: ["aaaaeeee"] },
			{ id: "v4", kind: "evidence", text: "Current lint passed.", seq: 2, src: ["aaaaffff"], status: "passed" },
			{ id: "s5", kind: "state", text: "Obsolete scratch directory. ".repeat(50), seq: 1, src: ["aaaadddd"] },
		);

		const full = render(ledger);

		const seed = (sm: SessionManager) => {
			work(sm, 1, "Do the checks.");

			sm.appendMessage(fauxAssistantMessage("External failover remains untested for #4312."));

			const kept = sm.appendMessage({ role: "user", content: text("Retained message."), timestamp: Date.now() });

			sm.appendCompaction(full, kept, 1000, { ledger, format: FORMAT, hybrid: {} }, true);
		};

		const d = await make({ settings: { hybridCompaction: { enabled: true, automaticRetrieval: true } }, seed });

		try {
			const sent: string[] = [];

			d.faux.setResponses([1, 2].map(() => (context) => (sent.push(JSON.stringify(context)), fauxAssistantMessage("Ready."))));

			await d.session.prompt("What remains untested for #4312? What was expected and received?");

			await d.session.prompt("What did #5432 cover?");

			assert.match(sent[0], /External failover remains untested/);

			assert.match(sent[0], /expected 200 received 401/);

			assert.match(sent[0], /verified rollback controls/);

			assert.doesNotMatch(sent[0], /completed backup checks/);

			assert.match(sent[1], /completed backup checks/);

			assert.doesNotMatch(sent[1], /verified rollback controls|External failover/);

			for (const request of sent) {
				assert.match(request, /Standing rule: review before merging/);

				assert.match(request, /Never deploy/);

				assert.match(request, /Current lint passed/);

				assert.match(request, /Retained message/);

				assert.doesNotMatch(request, /Obsolete scratch|sk-live-/);
			}

			assert.equal(d.compactions()[0].summary, full);

			assert.equal(d.jev.length, 0);
		} finally {
			d.done();
		}
	},

	"retrieval warns once for a missing scanner and never substitutes a damaged ledger": async () => {
		const ledger = emptyLedger();
		const full = render(ledger);

		for (const damaged of [false, true]) {
			const seed = (sm: SessionManager) => {
				const kept = sm.appendMessage({ role: "user", content: text("Retain this."), timestamp: Date.now() });

				sm.appendCompaction(full, kept, 1000, { ledger: damaged ? null : ledger, format: FORMAT, hybrid: {} }, true);
			};

			const d = await make({ settings: { hybridCompaction: { enabled: true, automaticRetrieval: true } }, seed, gitleaks: "/nowhere/gitleaks" });

			try {
				const sent: string[] = [];

				d.faux.setResponses([1, 2].map(() => (context) => (sent.push(JSON.stringify(context)), fauxAssistantMessage("Ready."))));

				await d.session.prompt("What is still untested?");

				await d.session.prompt("What happened in the latest review?");

				assert.equal(sent.length, 2);

				for (const request of sent) assert.ok(request.includes(JSON.stringify(full).slice(1, -1)));

				assert.equal(d.shown.filter(([, msg]) => msg.includes("Leaving the full saved record unchanged")).length, damaged ? 2 : 1);

				assert.equal(d.compactions().length, 1);
			} finally {
				d.done();
			}
		}
	},

	"retrieval isolates edited reports, sibling cuts and native history": async () => {
		const sm = SessionManager.inMemory(cwd);
		const ledger = emptyLedger();

		ledger.seq = 1;
		ledger.nextId = 2;

		const base = sm.appendMessage(fauxAssistantMessage("Legacy feature remains untested on all platforms."));

		ledger.items.push({ id: "x1", kind: "done", text: "Previous terminal switch failed. password=secret4567", src: [base], seq: 1 });


		const first = sm.appendCompaction(render(ledger), base, 1000, { ledger, format: FORMAT, hybrid: {} }, true);
		const current = { ...ledger, seq: 2, items: [] };
		const read = history();

		const cut = async () => {
			const kept = sm.appendMessage({ role: "user", content: text("Next"), timestamp: Date.now() });

			sm.appendCompaction(render(current), kept, 1000, { ledger: current, format: FORMAT, hybrid: {} }, true);

			const entry = sm.getLeafEntry();

			assert.ok(entry?.type === "compaction");

			return read(sm.getBranch(), entry, current);
		};

		const id = sm.appendMessage(fauxAssistantMessage("Original report: backend feature remains untested."));

		sm.appendContextEdit(id, { content: "Edited report: backend feature remains untested." });

		const a = await cut();

		assert.deepEqual(a?.reports.map((r) => r.id), [base, id]);

		assert.match(a!.reports[1].text, /^Edited report/);

		assert.equal(a?.archive[0].id, "x1");

		assert.doesNotMatch(a!.archive[0].text, /secret4567/);

		sm.branch(first);

		sm.appendContextEdit(base, null);

		assert.deepEqual((await cut())?.archive, []);

		sm.branch(first);

		sm.appendContextEdit(base, null);

		sm.appendCompaction("Damaged summary.", first, 1000, { ledger: null, hybrid: {}, format: FORMAT }, true);

		assert.deepEqual((await cut())?.archive, []);

		sm.branch(first);

		sm.appendCompaction("Native summary.", first, 1000);

		const sibling = sm.appendMessage(fauxAssistantMessage("The sibling branch remains untested on all platforms."));

		const b = await cut();

		assert.deepEqual(b?.reports.map((r) => r.id), [sibling]);

		assert.deepEqual(b?.archive, []);

		const entry = sm.getLeafEntry();

		assert.ok(entry?.type === "compaction");

		sm.appendContextEdit(sibling, null);

		assert.equal(await read(sm.getBranch(), entry, current), undefined);
	},

	"file and citation settings change only the requested lists on the active branch": async () => {
		const ledger = emptyLedger();

		ledger.seq = 4;
		ledger.nextId = 2;

		ledger.users.push({ id: "u1", text: "Keep this request visible." });

		ledger.items.push({ id: "x1", kind: "done", text: "Ticket #4312 reviewed before release.", seq: 1, src: ["1234abcd", "abcd5678"] });

		ledger.read = Array.from({ length: 40 }, (_, n) => `src/checkout/reviews/suite${n}.ts`);

		const full = render(ledger);

		const seed = (sm: SessionManager) => {
			const kept = sm.appendMessage({ role: "user", content: text("Remember the tail."), timestamp: Date.now() });

			sm.appendCompaction(full, kept, 1000, { ledger, format: FORMAT, hybrid: {} }, true);

			const active = sm.getLeafId();

			assert.ok(active);

			sm.branch(kept);

			const sibling = { ...ledger, read: ["sibling-only.ts"] };

			sm.appendCompaction(render(sibling), kept, 1000, { ledger: sibling, format: FORMAT, hybrid: {} }, true);

			sm.branch(active);
		};

		for (const [groupFileLists, compactCitations] of [[undefined, undefined], [true, false], [false, true], [true, true]]) {
			const d = await make({ settings: { hybridCompaction: { enabled: true, groupFileLists, compactCitations } }, seed });

			try {
				let sent = "";

				d.faux.setResponses([(context) => (sent = JSON.stringify(context), fauxAssistantMessage("Ready."))]);

				await d.session.prompt("Summarize the recent details.");

				assert.match(sent, /Keep this request visible/);

				assert.match(sent, /Remember the tail/);

				assert.match(sent, /Ticket #4312 reviewed/);

				assert.doesNotMatch(sent, /sibling-only/);

				assert.equal(sent.includes(">src/checkout/reviews/{suite0.ts,suite1.ts,"), !!groupFileLists);

				assert.equal(sent.includes("(1234abcd,abcd5678)"), !!compactCitations);

				assert.equal(sent.includes(JSON.stringify(full).slice(1, -1)), !groupFileLists && !compactCitations);

				assert.equal(d.compactions()[0].summary, full);
			} finally {
				d.done();
			}
		}
	},

	"a manual compaction is committed as the hybrid record, with Pi's own boundary and the model's usage": async () => {
		let pis: AbortSignal | undefined;

		const d = await make({ also: [(pi) => void pi.on("session_before_compact", (event) => void (pis = event.signal))] });

		let options: any;

		d.faux.setResponses([(context, o) => ((options = o), reply(context))]);

		const r = await d.session.compact();

		const [c] = d.compactions();

		assert.equal(d.compactions().length, 1);

		assert.ok(c.summary.startsWith(HEADER) && c.fromHook === true);

		assert.equal(c.summary, r.summary);

		assert.deepEqual(c.details.ledger.items.map((i: any) => `${i.id}:${i.kind}`), ["g1:goal", "x2:done", "a3:note", "a4:note"]);

		assert.equal(c.details.ledger.items[3].text, report(1));

		assert.equal(c.details.ledger.seq, 1);

		assert.ok(c.summary.includes("] Please fix the failing step and keep the suite green."));

		// SAFETY: This fixture ends in a text-only user turn; the assertion checks which turn the kept ID selects.
		assert.match((d.sm.getBranch().find((e: any) => e.id === c.firstKeptEntryId) as any).message.content[0].text, /^Thanks\. Carry on with step 2/);

		assert.ok(!c.summary.includes("Carry on with step 2"));

		assert.ok(r.usage && r.usage.input > 0 && r.usage.output > 0);

		assert.deepEqual([c.details.hybrid.attempts, c.details.hybrid.jev.model, c.details.hybrid.stats.rejected], [1, "jev-1.14.0", 0]);

		assert.ok(pis && options.signal === pis);

		assert.equal(options.cacheRetention, "none");

		assert.ok(options.sessionId && options.sessionId !== d.sm.getSessionId());

		assert.equal(options.reasoning, "medium");

		assert.ok(d.jev.length > 0 && d.jev.some((b) => JSON.stringify(b).includes("[secret removed]")));

		assert.ok(!JSON.stringify(d.jev).includes(SECRET));

		await sleep(350);

		assert.equal(d.shown.length, 1);

		assert.match(d.shown[0][1], /^Hybrid compaction 1: \d+ s with faux\/faux \(reasoning medium\)\. 2 of 2 operations applied, 2 notes added\. The record is [\d,]+ characters\. gitleaks blanked what looks like a key \(generic-api-key\); a goal or rule that names it is kept as a decision\.$/);

		d.done();
	},

	"at Pi's own threshold the hook answers, and the turn that was waiting goes on from the record": async () => {
		const d = await make({ seed: (sm) => work(sm, 1, "Please fix the failing step and keep the suite green.", 1200), settings: { compaction: { enabled: true, keepRecentTokens: 30, reserveTokens: 196_000 } } });

		const ends: any[] = [];

		d.session.subscribe((e: any) => e.type === "compaction_end" && ends.push(e));

		let seen = "";

		d.faux.setResponses([reply, (context) => ((seen = JSON.stringify(context)), fauxAssistantMessage("Carrying on with step 2."))]);

		await d.session.prompt("Thanks. Carry on with step 2.");

		assert.deepEqual(ends.map((e) => [e.reason, e.aborted, !!e.result]), [["threshold", false, true]]);

		const [c] = d.compactions();

		assert.ok(c.fromHook && c.summary.startsWith(HEADER));

		assert.equal(c.details.hybrid.budgetChars, 3200);

		assert.ok(seen.includes(HEADER) && !seen.includes("expected 200 received 401"));

		assert.deepEqual(d.sm.getBranch().slice(-2).map((e: any) => e.message.content[0].text), ["Thanks. Carry on with step 2.", "Carrying on with step 2."]);

		assert.equal(d.faux.state.callCount, 2);

		d.done();
	},

	"the next compaction builds on the stored ledger, not on the record's prose": async () => {
		const d = await make();

		d.faux.setResponses([reply]);

		await d.session.compact();

		work(d.sm, 2, "Now fix step 2 the same way.");

		tail(d.sm, 2, true);

		let prompt = "";

		d.faux.setResponses([(context) => ((prompt = JSON.stringify(context)), reply(context))]);

		await d.session.compact();

		const [first, second] = d.compactions();

		assert.match(prompt, /<ledger>\\n\[g1\] #1 goal: Fix the failing step/);

		assert.equal(second.details.ledger.seq, 2);

		const items = Object.fromEntries(second.details.ledger.items.map((i: any) => [i.id, i]));

		assert.deepEqual([items.g1.seq, items.g1.text, items.x2.seq], [2, "Fix each failing step and keep the suite green.", 1]);

		assert.deepEqual(items.x2, first.details.ledger.items.find((i: any) => i.id === "x2"));

		assert.ok(second.summary.includes("] Please fix the failing step") && second.summary.includes("] Now fix step 2 the same way."));

		// SAFETY: The split-turn fixture puts the assistant report in the first text block at the second cut.
		assert.match((d.sm.getBranch().find((e: any) => e.id === second.firstKeptEntryId) as any).message.content[0].text, /^Step 2 failed with a 402/);

		assert.ok(second.summary.includes("] Thanks. Carry on with step 2, and tell me before you change anything outside the src directory"));

		d.done();
	},

	"a summary Pi wrote is taken over once; a stored ledger that is damaged stops the compaction": async () => {
		const pis = "## Goal\n- Ship the importer\n\n## Progress\n### Done\n- [x] Parser written in src/parse.ts\n\n<read-files>\nsrc/parse.ts\n</read-files>";

		const seed = (summary: string, details: { ledger?: unknown; hybrid?: unknown; format?: number; readFiles?: string[]; modifiedFiles?: string[] } | undefined, fromHook: boolean) => (sm: SessionManager) => {
			work(sm, 1, "Please fix the failing step and keep the suite green.");

			const kept = sm.appendMessage({ role: "user", content: text("And then step 2."), timestamp: Date.now() });

			sm.appendCompaction(summary, kept, 1000, details, fromHook);

			work(sm, 2, "Now fix step 2 the same way.");

			tail(sm, 2);
		};

		const d = await make({ seed: seed(pis, { readFiles: ["src/parse.ts"], modifiedFiles: [] }, false) });

		d.faux.setResponses([reply]);

		await d.session.compact();

		const c = d.compactions().at(-1);

		assert.deepEqual(c.details.ledger.items.map((i: any) => [i.id, i.text, !!i.legacy]), [["g1", "Fix each failing step and keep the suite green.", false], ["x2", "Parser written in src/parse.ts", true], ["x3", "The check now compares session.token; the suite passes.", false], ["a4", plan(2), false], ["a5", report(2), false]]);

		assert.ok(c.summary.includes("#0 marks an item taken over from an earlier summary") && c.details.ledger.read.includes("src/parse.ts"));

		d.done();

		const stored: Ledger = { ...emptyLedger(), seq: 1, nextId: 2, items: [{ id: "g1", kind: "goal", text: "Ship the importer.", src: ["aaaaaaaa"], seq: 1 }], users: [{ id: "aaaaaaaa", text: "Ship the importer.", seq: 1 }] };

		for (const [summary, details, why] of [
			[`${HEADER} …`, { ledger: { ...emptyLedger(), items: "gone" } }, /the ledger of the record in this session is missing, damaged or from another version/],
			["A record whose opening was reworded.", { hybrid: {}, ledger: { ...stored, v: 2 } }, /missing, damaged or from another version/],
			[render(stored), undefined, /missing, damaged or from another version/],
			[render(stored), { hybrid: {}, format: FORMAT, ledger: { ...stored, users: [{ id: "aaaaaaaa", text: "Delete the importer.", seq: 1 }] } }, /does not give that record when rendered/],
			[render(stored), { format: FORMAT, ledger: stored }, /missing, damaged or from another version/],
			[render(stored), { hybrid: {}, ledger: { ...stored, users: [{ id: "aaaaaaaa", text: "Delete the importer.", seq: 1 }] } }, /missing, damaged or from another version/],
		] as const) {
			const broken = await make({ seed: seed(summary, details, true) });

			broken.faux.setResponses([reply]);

			await assert.rejects(broken.session.compact(), /Compaction cancelled/);

			assert.equal(broken.compactions().length, 1);

			assert.match(broken.errors()[0], why);

			assert.match(broken.errors()[0], /\/hybrid-compaction native compacts once with Pi's own summarizer/);

			assert.equal(broken.faux.state.callCount, 0);

			broken.done();
		}

		const foreign = await make({ seed: seed("## Goal\n- Ship the importer.\n", { format: 3, ledger: { entries: ["something else"] } }, true) });

		foreign.faux.setResponses([reply]);

		await foreign.session.compact();

		assert.equal(foreign.compactions().length, 2);

		const taken = foreign.compactions().at(-1).details.ledger;

		assert.deepEqual([taken.seq, taken.items[0].id, taken.items[0].kind], [1, "g1", "goal"]);

		foreign.done();

		const whole = await make({ seed: seed(render(stored), { format: FORMAT, hybrid: {}, ledger: stored }, true) });

		whole.faux.setResponses([reply]);

		await whole.session.compact();

		const items = whole.compactions().at(-1).details.ledger.items;

		assert.deepEqual(items.map((i: any) => [i.id, i.seq]), [["g1", 2], ["d2", 2], ["x3", 2], ["a4", 2], ["a5", 2]]);

		assert.match(items[1].text, /^A change of \[g1\] was allowed: it was rewritten on the user messages it cited \(\w+\)\. The goal read: Ship the importer\.$/);

		whole.done();
	},

	"switched off, or with nobody to read an error, Pi compacts as it always has": async () => {
		for (const o of [{ settings: { hybridCompaction: undefined } }, { settings: { hybridCompaction: { enabled: "yes" } } }, { ui: false }]) {
			const d = await make(o);

			d.faux.setResponses([fauxAssistantMessage("## Goal\nPi's own summary.")]);

			await d.session.compact();

			const [c] = d.compactions();

			assert.ok(c.summary.includes("Pi's own summary.") && !c.fromHook && !c.summary.startsWith(HEADER));

			assert.equal(d.jev.length, 0);

			d.done();
		}
	},

	"a reply that cannot be used gets one more attempt; a second one fails the compaction and records nothing": async () => {
		const d = await make();

		d.faux.setResponses([bad, reply]);

		await d.session.compact();

		assert.equal(d.compactions()[0].details.hybrid.attempts, 2);

		await sleep(350);

		assert.match(d.shown[0][1], /on the second attempt/);

		d.done();

		const twice = await make();

		twice.faux.setResponses([bad, bad, reply]);

		const before = twice.sm.getBranch().length;

		await assert.rejects(twice.session.compact(), /Compaction cancelled/);

		assert.equal(twice.sm.getBranch().length, before);

		assert.equal(twice.faux.state.callCount, 2);

		assert.match(twice.errors()[0], /^Hybrid compaction failed, no compaction was recorded: reasoning model returned no JSON\.\nThe next automatic compaction tries again/);

		assert.equal(twice.status.get("hybrid-compaction"), undefined);

		twice.done();
	},

	"a provider's passing error is retried as the user's retry settings say, inside one attempt": async () => {
		const d = await make({ settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 } } });

		d.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "529 overloaded_error: Overloaded" }), reply]);

		await d.session.compact();

		assert.deepEqual([d.compactions()[0].details.hybrid.attempts, d.faux.state.callCount], [1, 2]);

		d.done();

		const down = await make();

		down.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "401 invalid api key" }), reply]);

		await assert.rejects(down.session.compact(), /Compaction cancelled/);

		assert.equal(down.faux.state.callCount, 1);

		assert.match(down.errors()[0], /the reasoning model \(faux\/faux\) stopped with error: 401 invalid api key/);

		down.done();

		const answer = (body: any) => ({ model: "jev-1.14.0", usage: { input_tokens: 10 }, answers: Object.fromEntries(Object.keys(body.questions).map((k) => [k, { noul: 0.1 }])) });

		const refusedMeanwhile = await make({
			settings: { retry: { enabled: true, maxRetries: 2, baseDelayMs: 400 } },
			client: { evaluate: (body: any) => ("durable" in body.questions ? new Promise((_, no) => setTimeout(() => no(new TypeSafeIntegrationError("http", "TypeSafe returned HTTP 402", 402)), 100)) : Promise.resolve(answer(body))) },
		});

		refusedMeanwhile.faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "529 overloaded_error: Overloaded" }), reply]);

		await assert.rejects(refusedMeanwhile.session.compact(), /Compaction cancelled/);

		assert.equal(refusedMeanwhile.faux.state.callCount, 1);

		assert.match(refusedMeanwhile.errors()[0], /Jev refused a request and will go on refusing: TypeSafe returned HTTP 402/);

		refusedMeanwhile.done();
	},

	"after three failures in a row automatic compaction stops until the user acts; each exit lifts the stop": async () => {
		const d = await make({ waitMs: 40 });

		d.faux.setResponses([bad, bad]);

		assert.equal(await d.auto(), false);

		assert.match(d.errors()[0], /The next automatic compaction tries again/);

		assert.equal(await d.auto(), false);

		assert.deepEqual([d.faux.state.callCount, d.shown.length], [2, 1]);

		d.faux.setResponses([bad, bad]);

		assert.equal(await d.auto("overflow"), false);

		assert.match(d.errors()[1], /no compaction was recorded and the turn that overflowed was not retried/);

		await sleep(50);

		d.faux.setResponses([bad, bad]);

		assert.equal(await d.auto(), false);

		assert.match(d.errors()[2], /^Hybrid compaction failed 3 times in a row, no compaction was recorded\. The last failure: reasoning model returned no JSON\.\nAutomatic compaction is off until you act, but for one attempt every 30 minutes\. \/compact tries again now/);

		assert.equal(d.status.get("hybrid-compaction"), "compaction stopped · /hybrid-compaction");

		assert.equal(d.compactions().length, 0);

		d.faux.setResponses([reply]);

		await sleep(50);

		assert.equal(await d.auto(), false);

		assert.equal(await d.auto("overflow"), false);

		assert.deepEqual([d.faux.state.callCount, d.shown.length], [6, 4]);

		assert.match(d.shown[3][1], /^Automatic compaction is off after 3 failed hybrid compactions, the last: reasoning model returned no JSON\. It is tried again every 30 minutes\./);

		await d.session.prompt("/hybrid-compaction");

		assert.match(d.shown[4][1], /Automatic compaction is off after 3 failures in a row/);

		await d.session.compact();

		assert.deepEqual([d.compactions().length, d.status.get("hybrid-compaction")], [1, undefined]);

		work(d.sm, 2, "Now fix step 2 the same way.");

		tail(d.sm, 2);

		d.faux.setResponses([reply]);

		await d.auto();

		assert.equal(d.compactions().length, 2);

		d.done();

		const other = await make({ waitMs: 0 });

		for (let i = 0; i < 3; i++) {
			other.faux.setResponses([bad, bad]);

			await other.auto();
		}

		assert.equal(other.status.get("hybrid-compaction"), "compaction stopped · /hybrid-compaction");

		await other.session.setModel(other.faux.getModel("plain")!);

		assert.equal(other.status.get("hybrid-compaction"), undefined);

		other.faux.setResponses([reply]);

		await other.auto();

		assert.deepEqual(other.compactions().map((c) => c.details.hybrid.model), ["faux/plain"]);

		other.done();
	},

	"/hybrid-compaction native compacts once with Pi's own summarizer, and only once": async () => {
		const d = await make({ waitMs: 0 });

		for (let i = 0; i < 3; i++) {
			d.faux.setResponses([bad, bad]);

			await d.auto();
		}

		assert.equal(d.status.get("hybrid-compaction"), "compaction stopped · /hybrid-compaction");

		d.faux.setResponses([fauxAssistantMessage("## Goal\nPi's own summary.")]);

		const landed = new Promise<void>((go) => d.session.subscribe((e: any) => e.type === "compaction_end" && go()));

		await d.session.prompt("/hybrid-compaction native keep the test names");

		await landed;

		const [c] = d.compactions();

		assert.ok(c.summary.includes("Pi's own summary.") && !c.fromHook);

		assert.equal(d.status.get("hybrid-compaction"), undefined);

		work(d.sm, 2, "Now fix step 2 the same way.");

		tail(d.sm, 2);

		let prompt = "";

		d.faux.setResponses([(context) => ((prompt = JSON.stringify(context)), reply(context))]);

		await d.session.compact();

		assert.match(prompt, /<ledger>\\n\[g1\] #0 goal: Pi's own summary\./);

		assert.ok(d.compactions()[1].fromHook && d.compactions()[1].summary.startsWith(HEADER));

		d.done();
	},

	"on the way out to Pi's own compaction, the files the record lists go into Pi's count": async () => {
		const d = await make({
			seed: (sm) => {
				work(sm, 1, "Please fix the failing step and keep the suite green.");

				sm.appendMessage(fauxAssistantMessage([fauxToolCall("edit", { path: "src/old.ts", oldText: "a", newText: "b" }, { id: "tce" }), fauxToolCall("edit", { path: "## Goal.md", oldText: "a", newText: "b" }, { id: "tcg" }), fauxToolCall("read", { path: "docs/spec.md" }, { id: "tcr" })], { stopReason: "toolUse" }));

				sm.appendMessage({ role: "toolResult", toolCallId: "tce", toolName: "edit", content: text("Edited src/old.ts"), isError: false, timestamp: Date.now() });

				sm.appendMessage({ role: "toolResult", toolCallId: "tcg", toolName: "edit", content: text("Edited ## Goal.md"), isError: false, timestamp: Date.now() });

				sm.appendMessage({ role: "toolResult", toolCallId: "tcr", toolName: "read", content: text("The spec."), isError: false, timestamp: Date.now() });

				tail(sm, 1);
			},
		});

		d.faux.setResponses([reply]);

		await d.session.compact();

		assert.deepEqual([d.compactions()[0].details.ledger.modified, d.compactions()[0].details.ledger.read], [["## Goal.md", "src/old.ts"], ["docs/spec.md"]]);

		assert.match(d.compactions()[0].summary, /<modified-files>\n"## Goal\.md"\nsrc\/old\.ts\n/);

		work(d.sm, 2, "Now fix step 2 the same way.");

		tail(d.sm, 2);

		d.faux.setResponses([fauxAssistantMessage("## Goal\nPi's own summary.")]);

		const landed = new Promise<void>((go) => d.session.subscribe((e: any) => e.type === "compaction_end" && go()));

		await d.session.prompt("/hybrid-compaction native");

		await landed;

		const c = d.compactions()[1];

		assert.ok(!c.fromHook && c.summary.includes("Pi's own summary."));

		assert.deepEqual([c.details.modifiedFiles, c.details.readFiles], [["src/old.ts"], ["docs/spec.md"]]);

		assert.ok(d.shown.some(([level, m]) => level === "warning" && m.startsWith("1 file name of the record was left out of Pi's own file lists")));

		assert.match(c.summary, /<read-files>\ndocs\/spec\.md\n<\/read-files>\n\n<modified-files>\nsrc\/old\.ts\n<\/modified-files>/);

		d.done();
	},

	"the user's own cancellation is not a failure, and a compaction that outruns its deadline is": async () => {
		const slow = (_c: any, o: any) => new Promise<any>((go) => o.signal.addEventListener("abort", () => go(fauxAssistantMessage("", { stopReason: "aborted" }))));

		const d = await make();

		d.faux.setResponses([slow]);

		const cancelled = assert.rejects(d.session.compact(), /Compaction cancelled/);

		while (!d.faux.state.callCount) await sleep(5);

		d.session.abortCompaction();

		await cancelled;

		assert.deepEqual([d.shown.length, d.compactions().length], [0, 0]);

		d.faux.setResponses([reply]);

		await d.auto();

		assert.equal(d.compactions().length, 1);

		d.done();

		const late = await make({ deadlineMs: 1000 });

		late.faux.setResponses([async (context) => (await sleep(2500), reply(context))]);

		const began = Date.now();

		await assert.rejects(late.session.compact(), /Compaction cancelled/);

		assert.ok(Date.now() - began < 2000, `the handler waited ${Date.now() - began} ms for a call that took 2500`);

		assert.match(late.errors()[0], /it had not finished after 0 minutes/);

		await sleep(2500);

		assert.deepEqual([late.faux.state.callCount, late.compactions().length, late.shown.length], [1, 0, 1]);

		late.done();
	},

	"Jev out of reach makes a record with less checking and says so; Jev refusing the key stops the compaction": async () => {
		const d = await make({ client: { evaluate: async () => Promise.reject(new TypeSafeIntegrationError("connection", "no route")) } });

		d.faux.setResponses([reply]);

		await d.session.compact();

		const c = d.compactions()[0];

		assert.deepEqual(c.details.ledger.items.map((i: any) => i.kind), ["decision", "done"]);

		const { requests, retried, unanswered } = c.details.hybrid.jev;

		assert.ok(retried > 0);

		assert.deepEqual([requests, unanswered], [retried * 2, { connection: retried }]);

		await sleep(350);

		assert.match(d.shown[0][1], /1 rule kept as a decision for want of the user's word/);

		assert.match(d.shown[1][1], /^Jev left \d+ requests unanswered \(connection: \d+\), so this record was written with less checking than usual\.$/);

		assert.equal(d.shown[1][0], "warning");

		d.done();

		const refused = await make({ client: { evaluate: async () => Promise.reject(new TypeSafeIntegrationError("http", "the key was rejected", 401)) } });

		refused.faux.setResponses([reply]);

		await assert.rejects(refused.session.compact(), /Compaction cancelled/);

		assert.match(refused.errors()[0], /Jev refused a request and will go on refusing: the key was rejected/);

		assert.equal(refused.compactions().length, 0);

		refused.done();

		let statements = 0;
		const answer = (body: any) => ({ model: "jev-1.14.0", usage: { input_tokens: 10 }, answers: Object.fromEntries(Object.keys(body.questions).map((k) => [k, { noul: 0.1 }])) });

		const late = await make({
			seed: (sm) => {
				for (let n = 1; n <= 3; n++) work(sm, n, `Please fix step ${n}.`);

				tail(sm, 3);
			},
			client: {
				evaluate: (body: any, o: any) =>
					new Promise((done, fail) => {
						o?.signal?.addEventListener("abort", () => fail(new TypeSafeIntegrationError("aborted", "request cancelled")), { once: true });

						if (!("durable" in body.questions)) return void setTimeout(() => done(answer(body)), 40);

						if (statements++ === 0) fail(new TypeSafeIntegrationError("http", "TypeSafe returned HTTP 402", 402));
						else setTimeout(() => done(answer(body)), 400);
					}),
			},
		});

		let reasoned = 0;

		late.faux.setResponses([(context: any) => (reasoned++, reply(context))]);

		await assert.rejects(late.session.compact(), /Compaction cancelled/);

		assert.ok(statements > 1, "the statements went out as more than one request");

		assert.match(late.errors()[0], /Jev refused a request and will go on refusing: TypeSafe returned HTTP 402/);

		assert.equal(reasoned, 0);

		late.done();
	},

	"too little to compact is said plainly on /compact and is no failure": async () => {
		const d = await make({
			seed: (sm) => {
				sm.appendMessage({ role: "user", content: text("Rename the helper to parseRow, please, and keep its tests passing as they are."), timestamp: Date.now() });

				sm.appendMessage(fauxAssistantMessage("Renamed the helper to parseRow in src/rows.ts; its four tests still pass."));

				tail(sm, 1);
			},
		});

		d.faux.setResponses([reply]);

		await assert.rejects(d.session.compact(), /Compaction cancelled/);

		assert.deepEqual(d.shown.map(([l]) => l), ["info"]);

		assert.match(d.shown[0][1], /^Not compacted: there is too little to compact/);

		assert.equal(d.status.get("hybrid-compaction"), undefined);

		d.done();
	},

	"the reasoning model can be another one; one that is missing or too small is a failure, not a fallback": async () => {
		const plain = await make({ settings: { hybridCompaction: { enabled: true, model: "faux/plain", reasoning: "high" } } });

		let called: any, options: any;

		plain.faux.setResponses([(context, o, _state, model) => ((called = model), (options = o), reply(context))]);

		await plain.session.compact();

		assert.deepEqual([called.id, "reasoning" in options, plain.session.model?.id], ["plain", false, "faux"]);

		assert.deepEqual([plain.compactions()[0].details.hybrid.model, plain.compactions()[0].details.hybrid.reasoning], ["faux/plain", "off"]);

		assert.match(plain.started[0][1], /and the reduced transcript to faux\/plain\.$/);

		await sleep(350);

		assert.match(plain.shown[0][1], /with faux\/plain \(reasoning off\)\./);

		plain.done();

		const high = await make({ settings: { hybridCompaction: { enabled: true, reasoning: "high" } } });

		high.faux.setResponses([(context, o) => ((options = o), reply(context))]);

		await high.session.compact();

		assert.deepEqual([options.reasoning, high.compactions()[0].details.hybrid.reasoning], ["high", "high"]);

		assert.match(high.started[0][1], /and the reduced transcript to the session's model, now faux\/faux\.$/);

		high.done();

		const long = (n: number) => `Please fix failing step ${n}. ${"Here is the whole specification once more. ".repeat(170)}`;

		const d = await make({ settings: { hybridCompaction: { enabled: true, model: "faux/small", reasoning: "high" } }, seed: (sm) => (work(sm, 1, long(1)), work(sm, 2, long(2)), tail(sm, 2)) });

		d.faux.setResponses([reply]);

		await d.session.compact();

		assert.ok(d.compactions()[0].summary.length > 6_000);

		work(d.sm, 3, "Now fix step 3 the same way.");

		tail(d.sm, 3, true);

		d.faux.setResponses([reply]);

		await assert.rejects(d.session.compact(), /Compaction cancelled/);

		assert.match(d.errors()[0], /faux\/small has too small a context window \(20000 tokens\)/);

		assert.deepEqual([d.faux.state.callCount, d.compactions().length], [1, 1]);

		d.done();

		const p = await make({ settings: { hybridCompaction: { enabled: true, model: "faux/small", reasoning: "high" } }, seed: (sm) => {
			const names = Array.from({ length: 200 }, (_, i) => `scratch/generated/part/file-${String(i).padStart(4, "0")}.ts`).join("\n");

			for (const n of [1, 2]) {
				sm.appendMessage({ role: "user", content: text(`List the files, pass ${n}.`), timestamp: Date.now() });

				sm.appendMessage(fauxAssistantMessage([fauxToolCall("bash", { command: "find scratch" }, { id: `ls${n}` })], { stopReason: "toolUse" }));

				sm.appendMessage({ role: "toolResult", toolCallId: `ls${n}`, toolName: "bash", content: text(names), isError: false, timestamp: Date.now() });

				sm.appendMessage(fauxAssistantMessage(`Pass ${n} listed the two hundred generated files.`));
			}

			tail(sm, 2);
		} });

		p.faux.setResponses([reply]);

		await p.session.compact();

		assert.ok(p.compactions()[0].summary.length > 7_000 && p.compactions()[0].details.ledger.pathsShown === 200);

		work(p.sm, 3, "Now fix step 3 the same way.");

		tail(p.sm, 3, true);

		p.faux.setResponses([reply]);

		await p.session.compact();

		assert.equal(p.compactions().length, 2);

		p.done();

		const missing = await make({ settings: { hybridCompaction: { enabled: true, model: "faux/nowhere" } } });

		assert.deepEqual(missing.started, [["warning", "Hybrid compaction cannot run: the model named in the hybridCompaction setting, faux/nowhere, is not available."]]);

		await assert.rejects(missing.session.compact(), /Compaction cancelled/);

		assert.match(missing.errors()[0], /the model named in the hybridCompaction setting, faux\/nowhere, is not available/);

		assert.equal(missing.compactions().length, 0);

		missing.done();
	},

	"a span another extension changed under the hook is refused, not summarized as if it were Pi's": async () => {
		const d = await make({ first: [(pi) => void pi.on("session_before_compact", (event) => void event.preparation.messagesToSummarize.pop())] });

		d.faux.setResponses([reply]);

		await assert.rejects(d.session.compact(), /Compaction cancelled/);

		assert.match(d.errors()[0], /the span rebuilt from the session is not the one Pi prepared/);

		assert.deepEqual([d.faux.state.callCount, d.jev.length, d.compactions().length], [0, 0, 0]);

		d.done();
	},

	"a record that cannot fit its budget, and a context still over the threshold after it, are both said": async () => {
		const d = await make({ seed: (sm) => (work(sm, 1, "Please fix the failing step and keep the suite green.", 1200), tail(sm, 1)), settings: { compaction: { enabled: true, keepRecentTokens: 30, reserveTokens: 199_900 } } });

		d.faux.setResponses([reply]);

		await d.session.compact();

		const { stats, budgetChars } = d.compactions()[0].details.hybrid;

		assert.ok(budgetChars === 80 && stats.overBudget === stats.summaryChars - 80 && stats.fixedChars > 80);

		await sleep(350);

		assert.deepEqual(d.shown.map(([l]) => l), ["info", "warning", "warning", "warning"]);

		assert.match(d.shown[1][1], /^2 statements of the agent's own/);

		assert.match(d.shown[2][1], /^The record is [\d,]+ characters over its budget of 80: what never leaves it \(user messages, goals, constraints, open items, file lists\) takes [\d,]+\.$/);

		assert.match(d.shown[3][1], /^The context is still above the compaction threshold: about [\d,]+ tokens \([\d,]+ of them kept messages\) against 100\./);

		d.done();
	},

	"another extension's summary taking the record's place is said, and the session start names where text goes": async () => {
		const other: ExtensionFactory = (pi) => void pi.on("session_before_compact", (event) => ({ compaction: { summary: "Somebody else's summary.", firstKeptEntryId: event.preparation.firstKeptEntryId, tokensBefore: event.preparation.tokensBefore } }));

		const d = await make({ also: [other] });

		d.faux.setResponses([reply]);

		await d.session.compact();

		assert.equal(d.compactions()[0].summary, "Somebody else's summary.");

		await sleep(350);

		assert.match(d.shown[0][1], /^Another extension's compaction took the place of the hybrid record/);

		const says = /^Hybrid compaction is on\. Each compaction sends excerpts of this session to api\.typesafe\.ai \(Jev\) and the reduced transcript to /;

		assert.equal(d.started.length, 1);

		assert.match(d.started[0][1], says);

		await d.session.prompt("/hybrid-compaction");

		assert.match(d.shown.at(-1)![1], says);

		assert.match(d.shown.at(-1)![1], /faux\/faux\.[\s\S]*\nLast: Another extension's compaction took the place/);

		d.done();

		for (const o of [{ settings: { hybridCompaction: { enabled: false } } }, { ui: false }]) {
			const quiet = await make(o);

			assert.equal(quiet.started.length, 0);

			quiet.done();
		}
	},

	"a stored ledger is checked before it is built on, and credentials and addresses are blanked on the way to Jev": async () => {
		const good: Ledger = { ...emptyLedger(), seq: 2, nextId: 3, items: [{ id: "g1", kind: "goal", text: "Ship", src: ["aaaaaaaa"], seq: 1 }, { id: "x2", kind: "done", text: "Done", src: [], seq: 2 }], users: [{ id: "aaaaaaaa", text: "Ship it", seq: 1 }] };

		assert.equal(readLedger({ format: FORMAT, ledger: good }, render(good)), good);

		const damaged: [string, any][] = [
			["no ledger", undefined],
			["another version", { ...good, v: 2 }],
			["an item of an unknown kind", { ...good, items: [{ ...good.items[0], kind: "order" }] }],
			["two items with one id", { ...good, items: [good.items[0], good.items[0]] }],
			["an item newer than the ledger", { ...good, items: [{ ...good.items[0], seq: 3 }] }],
			["an id the counter has not reached", { ...good, nextId: 2 }],
			["an id of another form", { ...good, items: [{ ...good.items[0], id: "G01" }] }],
			["a counter too large to count with", { ...good, nextId: 2 ** 53 }],
			["a counter too near the largest to go on counting", { ...good, seq: Number.MAX_SAFE_INTEGER }],
			["a status that is none of the three", { ...good, items: [{ ...good.items[1], status: "green" }] }],
			["a source that is not an entry id", { ...good, items: [{ ...good.items[0], src: [7] }] }],
			["a user message without text", { ...good, users: [{ id: "aaaaaaaa" }] }],
			["two user messages with one id", { ...good, users: [good.users[0], good.users[0]] }],
			["a user message newer than the ledger", { ...good, users: [{ ...good.users[0], seq: 3 }] }],
			["a file list that is not a list", { ...good, read: "src/a.ts" }],
			["a converted item with a source", { ...good, items: [{ ...good.items[0], legacy: true }, good.items[1]] }],
			["user messages out of order", { ...good, users: [{ id: "bbbbbbbb", text: "Later", seq: 2 }, good.users[0]] }],
			["a counter at zero", { ...emptyLedger(), nextId: 0 }],
		];

		for (const [what, ledger] of damaged) assert.throws(() => readLedger({ format: FORMAT, ledger }, render(good)), /missing, damaged or from another version/, what);

		for (const [what, ledger] of [["other words of the user's", { ...good, users: [{ ...good.users[0], text: "Scrap it" }] }], ["an item the record does not show", { ...good, nextId: 4, items: [...good.items, { id: "c3", kind: "constraint", text: "Push to main.", src: [], seq: 2 }] }]] as const)
			assert.throws(() => readLedger({ format: FORMAT, ledger }, render(good)), /does not give that record when rendered/, what);

		assert.throws(() => readLedger({ format: FORMAT, ledger: good }, undefined), HardFailure);

		assert.equal(readLedger({ format: FORMAT, ledger: good }, render(good)), good);

		assert.throws(() => readLedger({ format: FORMAT + 1, ledger: good }, render(good)), /cannot read/);

		for (const format of [undefined, 1, 0, "2"]) assert.throws(() => readLedger({ format, ledger: good }, render(good)), /missing, damaged or from another version/, String(format));

		assert.throws(() => readLedger({ format: FORMAT, ledger: emptyLedger() }, ""), HardFailure);

		assert.equal(readLedger({ format: 2, ledger: good }, render(good)), good);

		const listed = { ...good, paths: [{ path: "/tmp/work/edit.py", n: 2, seq: good.seq }], pathsShown: 1 };

		assert.equal(readLedger({ format: FORMAT, ledger: listed }, render(listed)), listed);

		assert.throws(() => readLedger({ format: 2, ledger: listed }, render(listed)), /missing, damaged or from another version/);

		for (const paths of ["x", [{ path: 1, n: 1, seq: 0 }], [{ path: "a/b.ts", n: -1, seq: 0 }], [{ path: "a/b.ts", n: 1, seq: good.seq + 1 }], [{ path: "not a path", n: 8, seq: 1 }], [{ path: `a/${"b".repeat(200)}`, n: 1, seq: 1 }], [{ path: "a/b.ts", n: 0, seq: 1 }], [{ path: "a/b.ts", n: 1, seq: 1 }, { path: "a/b.ts", n: 2, seq: 1 }], Array.from({ length: 1001 }, (_, i) => ({ path: `a/${i}`, n: 1, seq: 1 }))]) assert.throws(() => readLedger({ format: FORMAT, ledger: { ...good, paths } }, render(good)), /missing, damaged or from another version/);

		const aws = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
		const from = (args: any, out = "") => seenPaths("/w", undefined, [{ args, out }, { args: {}, out }], 1, scrub).map((p) => p.path);

		for (const command of [`export AWS_SECRET_ACCESS_KEY=${aws} && cat src/a.ts`, `curl -H "Authorization: Bearer ${aws}" -d src/a.ts`, "DB_PASSWORD=demo/only/value7 cat src/a.ts", "password=violet/otter/fern\ncat src/a.ts", "password: 'violet/otter/fern' # src/a.ts", "mysql --password violet/otter/fern < src/a.ts", "the password is violet/otter/fern, see src/a.ts", `aws configure set aws_secret_access_key /${aws.slice(1)} && cat src/a.ts`, `cat /${aws.slice(1)} src/a.ts`,
			`curl -d "{\\"password\\": \\"violet/otter/fern\\"}" -T src/a.ts`, "tool --secret-key=violet/otter/fern src/a.ts", "SECRET_KEY=abc123/def,ghi/jkl/mno9 cat src/a.ts", "curl -u ci:s3cr/et/Pa55 -T src/a.ts", "curl -u :violet/otter/fern -T src/a.ts", "MYSQL_PWD=violet/otter/fern mysql < src/a.ts", "cat > src/a.ts <<E\npassword: |-\n  violet/otter/fern\nE", "violet/otter/fern src/a.ts", "docker login -u ci -p violet/otter/fern && cat src/a.ts", "sshpass -p violet/otter/fern scp src/a.ts host:",
			`git clone https://oauth2:glpat-${"a1b2c3d4e5".repeat(2)}@gitlab.com/group/project.git && cat src/a.ts`, "echo aB3dE5/gH7jK9/mN1 > src/a.ts", `aws configure set aws_secret_access_key ${aws} && cat src/a.ts`])
			for (const paths of [from({ command }), from({}, command)]) assert.deepEqual(paths, ["src/a.ts"], command);

		assert.deepEqual(from({ path: "src/a.ts", env: { DB_PASSWORD: "demo/only/value7" }, vars: [{ name: "DB_PASSWORD", value: "violet/otter/fern" }], "secret-key": "violet/otter/fern" }), ["src/a.ts"]);

		assert.deepEqual(from({}, `-----BEGIN PRIVATE KEY-----\nMIIE/abc/${"0123456789abcdef".repeat(3)}\n-----END PRIVATE KEY-----\nsrc/a.ts`), ["src/a.ts"]);

		const scanStart = Date.now();

		for (const c of ["a", "-", "0123456789abcdef", "a/", "a,", "key ", "password", "-u a:", "login ", "[a removed]"]) assert.deepEqual(from({ x: c.repeat(1_000_000 / c.length) }), []);

		assert.ok(Date.now() - scanStart < 3000, `${Date.now() - scanStart} ms`);

		assert.throws(() => readLedger({ format: FORMAT, ledger: { ...good, paths: [], pathsShown: 5 } }, render(good)), /missing, damaged/);

		const gone = (s: string) => assert.ok(!scrub(s).includes("0123456789abcdef"), s);

		for (const s of [`OPENAI_API_KEY=${SECRET}`, `{"password": "hunter2-0123456789abcdef"}`, "Authorization: Bearer 0123456789abcdef0123456789abcdef", "Authorization: Basic 0123456789abcdef0123456789abcdef", "ghp_0123456789abcdef0123456789abcdef0123", `AWS_SECRET_ACCESS_KEY="wJalr0123456789abcdefEXAMPLEKEY"`, "postgres://admin:0123456789abcdef@db.internal:5432/app", "-----BEGIN RSA PRIVATE KEY-----\nMIIE0123456789abcdef\n-----END RSA PRIVATE KEY-----"]) gone(s);

		assert.equal(scrub(`-----BEGIN RSA PRIVATE KEY-----\n${"MIIE0123456789abcdef".repeat(3)}\n${"MIIE0123456789abcdef".repeat(3)}\n\nThen the deploy step ran and passed.`), "[private key removed]\n\nThen the deploy step ran and passed.");

		assert.equal(scrub('{"key": "-----BEGIN PRIVATE KEY-----\\nMIIE0123456789abcdefMIIE\\nMIIE0123456789abcdefMIIE", "port": 8080}'), '{"key": "[private key removed]", "port": 8080}');

		assert.equal(scrub("Author: Jo Doe <jo.doe+pi@example.co.uk>, cc ops@example.com."), "Author: Jo Doe <[e-mail address removed]>, cc [e-mail address removed].");

		assert.equal(scrub("export ACME_PRODUCTION_BILLING_SERVICE_API_KEY_V2='k9-0123456789abcdef'"), "export ACME_PRODUCTION_BILLING_SERVICE_API_KEY_V2='[secret removed]'");

		assert.equal(scrub("GET /cb?state=x&access_token=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4fwpM HTTP/1.1"), "GET /cb?state=x&access_token=[secret removed] HTTP/1.1");

		for (const s of ["sk_live_0123456789abcdefABCD", "rk_test_0123456789abcdefABCD", "glpat-0123456789abcdef0123", "npm_0123456789abcdef0123456789abcdef0123", ["MTA0NTY3ODkwMTIzNDU2Nzg5", "Gh0123", "0123456789abcdef0123456789abcdef"].join("."), "https://hooks.slack.com/services/T0000/B0000/0123456789abcdef", "redis://:0123456789abcdef@cache:6379"]) gone(s);

		assert.equal(scrub("authorization: basic dXNlcjpwYXNz"), "authorization: basic [secret removed]");

		assert.equal(scrub(`{"password": "correcthorsebattery"}`), `{"password": "[secret removed]"}`);

		assert.equal(scrub("DB_PASSWORD=correcthorse"), "DB_PASSWORD=[secret removed]");

		assert.equal(scrub("authorization: BEARER 0123456789abcdef0123456789abcdef"), "authorization: BEARER [secret removed]");

		assert.equal(scrub("Authorization: BASIC dXNlcjpodW50ZXIy"), "Authorization: BASIC [secret removed]");

		assert.equal(scrub(`{"password": "correct horse battery staple"}`), `{"password": "[secret removed]"}`);

		assert.equal(scrub(`{"password": "don't tell anyone this"}`), `{"password": "[secret removed]"}`);

		assert.equal(scrub(`password='say "open sesame" twice'`), `password='[secret removed]'`);

		assert.equal(scrub(`{"password": "${"a".repeat(201)}"}`), `{"password": "[secret removed]"}`);

		for (const v of ['a\\"bcdefgh', 'open \\"sesame\\" now', 'ends with a backslash\\\\'])
			assert.equal(scrub(JSON.stringify({ password: JSON.parse(`"${v}"`) })), `{"password":"[secret removed]"}`, v);

		assert.equal(scrub(`SECRET_PASSWORD='sunflower'`), `SECRET_PASSWORD='[secret removed]'`);

		assert.doesNotMatch(scrub(String.raw`TOKEN='demo1234\' DB_PASSWORD='sunflower'`), /demo1234|sunflower/);

		assert.equal(scrub(`{"password":"ghp_0123456789abcdef0123456789abcdef0123+TAILVALUE"}`), `{"password":"[secret removed]"}`);

		assert.equal(scrub(String.raw`{"api_key":"abcd\/efgh1234"}`), `{"api_key":"[secret removed]"}`);

		assert.equal(scrub(String.raw`{"token":"abcd1234\\remaining"}`), `{"token":"[secret removed]"}`);

		assert.equal(scrub(String.raw`PASSWORD='abcdef1\'`), `PASSWORD='[secret removed]'`);

		assert.doesNotMatch(scrub(String.raw`PASSWORD='demo1234\' DB_PASSWORD='sunflower'`), /demo1234|sunflower/);

		for (const s of [`{"token": "identifier"}`, `"secret": "12345678"`]) assert.equal(scrub(s), s);

		let sent: unknown;

		await scrubbed(async (reqs) => ((sent = reqs[0].state), [undefined]))([{ state: { excerpt: String.raw`{"api_key":"abcd\/efgh1234"}` }, questions: {} }]);

		assert.deepEqual(sent, { excerpt: `{"api_key":"[secret removed]"}` });

		assert.equal(scrub("mail git@example.com about it"), "mail [e-mail address removed] about it");

		for (const s of ["logo@2x.png", "git clone git@github.com:org/repo.git", "tokenizer: cl100k_base", "Basic authentication_required", "Basic Authentication is enabled", "password: required", "const password = getPassword();"]) assert.equal(scrub(s), s);

		const began = Date.now();

		for (const s of ["a-".repeat(500_000), "ab.".repeat(330_000), "token=abc&".repeat(100_000), "eyJa-".repeat(200_000), "secret".repeat(160_000), "x@y.".repeat(250_000), "Basic ".repeat(170_000), "Ma.".repeat(330_000), "PASSWORD".repeat(125_000)]) scrub(s);

		assert.ok(Date.now() - began < 2_000, `scrub took ${Date.now() - began} ms over nine megabytes of awkward text`);

		for (const s of ["inputTokens: 1083360026", "max_tokens=32000000", "token: 12345678", "the API key is missing from the environment", "commit 0123456789abcdef0123456789abcdef01234567", "the next token: identifier", "const apiKey = process.env.OPENAI_API_KEY;", "bun add pi-typesafe@0.19.0 typescript@5.9 @earendil-works/pi-ai", "see https://x.dev/a:b@c for the notes"]) assert.equal(scrub(s), s);
	},

	"stopped, automatic compaction is still tried once in a while, and the one that lands lifts the stop": async () => {
		const d = await make({ waitMs: 0, stoppedRetryMs: 120, also: [(pi) => void pi.registerCommand("goal", { description: "stand-in for pi-goal's command", handler: async () => {} })] });

		for (let i = 0; i < 3; i++) {
			d.faux.setResponses([bad, bad]);

			await d.auto();
		}

		assert.equal(d.status.get("hybrid-compaction"), "compaction stopped · /hybrid-compaction");

		assert.match(d.errors()[2], /Automatic compaction is off until you act, but for one attempt every 0 minutes\. .* A Goal that was running is paused by this: \/goal resume continues it\.$/);

		d.faux.setResponses([reply]);

		assert.equal(await d.auto(), false);

		assert.equal(await d.auto("overflow"), false);

		assert.equal(d.faux.state.callCount, 6);

		await sleep(130);

		d.faux.setResponses([bad, bad]);

		assert.equal(await d.auto(), false);

		assert.equal(d.faux.state.callCount, 8);

		assert.match(d.errors()[3], /^Hybrid compaction failed 4 times in a row/);

		d.faux.setResponses([reply]);

		assert.equal(await d.auto(), false);

		assert.deepEqual([d.faux.state.callCount, d.compactions().length, d.status.get("hybrid-compaction")], [8, 0, "compaction stopped · /hybrid-compaction"]);

		await sleep(130);

		await d.auto();

		assert.deepEqual([d.faux.state.callCount, d.compactions().length, d.status.get("hybrid-compaction")], [9, 1, undefined]);

		assert.ok(d.compactions()[0].fromHook && d.compactions()[0].details.ledger);

		d.done();
	},

	"on a model whose bridge hands on only the start of a record, Pi compacts as it always has": async () => {
		const d = await make({ provider: "antigravity" });

		assert.deepEqual(d.started.map(([l]) => l), ["info"]);

		assert.equal(d.started[0][1], "Hybrid compaction stands down, and Pi compacts with its own summarizer: antigravity/faux is served by a bridge that hands its model only the start of a record.");

		d.faux.setResponses([fauxAssistantMessage("## Goal\nPi's own summary.")]);

		await d.session.compact();

		const [c] = d.compactions();

		assert.ok(c.summary.includes("Pi's own summary.") && !c.fromHook);

		assert.equal(d.jev.length, 0);

		assert.equal(d.shown[0][1], "Compacting with Pi's own summarizer, not the hybrid: antigravity/faux is served by a bridge that hands its model only the start of a record.");

		d.done();

		const named = await make({ settings: { hybridCompaction: { enabled: true, model: "antigravity/agy" } } });

		named.session.modelRuntime.registerNativeProvider(fauxProvider({ provider: "antigravity", models: [{ id: "agy", contextWindow: 200_000, maxTokens: 8_000 }] }).provider);

		named.faux.setResponses([fauxAssistantMessage("## Goal\nPi's own summary.")]);

		await named.session.compact();

		assert.ok(named.compactions()[0].summary.includes("Pi's own summary.") && !named.compactions()[0].fromHook);

		assert.match(named.shown[0][1], /not the hybrid: antigravity\/agy is served by a bridge/);

		named.done();

		const blind = await make({ settings: { hybridCompaction: { enabled: true, model: "elsewhere/unsized" } } });

		blind.session.modelRuntime.registerNativeProvider(fauxProvider({ provider: "elsewhere", models: [{ id: "unsized", contextWindow: 0, maxTokens: 8_000 }] }).provider);

		blind.faux.setResponses([fauxAssistantMessage("## Goal\nPi's own summary.")]);

		await blind.session.compact();

		assert.ok(blind.compactions()[0].summary.includes("Pi's own summary.") && !blind.compactions()[0].fromHook);

		assert.match(blind.shown[0][1], /not the hybrid: elsewhere\/unsized is a virtual model or states no context window, and a record is sized by one model's window\.$/);

		blind.done();
	},

	"the files Pi counted, and those an earlier extension added to its count, are in the record's lists": async () => {
		const native: ExtensionFactory = (pi) => void pi.on("session_before_compact", (event) => void (event.preparation.fileOps.edited.add("src/native.ts"), event.preparation.fileOps.read.add("docs/plan.md")));

		const d = await make({
			first: [native],
			seed: (sm) => {
				work(sm, 1, "Please fix the failing step and keep the suite green.");

				sm.appendMessage(fauxAssistantMessage([fauxToolCall("write", { path: "src/half.ts", content: "x" }, { id: "tcw" })], { stopReason: "aborted" }));

				tail(sm, 1);
			},
		});

		d.faux.setResponses([reply]);

		await d.session.compact();

		const c = d.compactions()[0];

		assert.deepEqual([[...c.details.ledger.modified].sort(), c.details.ledger.read], [["src/half.ts", "src/native.ts"], ["docs/plan.md"]]);

		assert.match(c.summary, /<modified-files>\n[^<]*src\/native\.ts[^<]*<\/modified-files>\n\n<read-files>\ndocs\/plan\.md\n<\/read-files>$/);

		d.done();
	},

	"what the user answered through the question tool is in the record as the user's words, under the question": async () => {
		const envelope = 'User has answered your questions: "Which field should the check compare?"="session.token". selected preview: if (a.token === b.token). You can now continue with the user\'s answers in mind.';

		const d = await make({
			seed: (sm) => {
				work(sm, 1, "Please fix the failing step and keep the suite green.");

				sm.appendMessage(fauxAssistantMessage([{ type: "text", text: "One thing to settle before I change the check." }, fauxToolCall("ask_user_question", { questions: [{ question: "Which field should the check compare?", options: [{ label: "session.token", preview: "if (a.token === b.token)" }, { label: "session.id" }] }] }, { id: "tcq" })], { stopReason: "toolUse" }));

				sm.appendMessage({ role: "toolResult", toolCallId: "tcq", toolName: "ask_user_question", content: text(envelope), details: { cancelled: false, answers: [{ questionIndex: 0, question: "Which field should the check compare?", kind: "option", answer: "session.token", preview: "if (a.token === b.token)" }] }, isError: false, timestamp: Date.now() });

				sm.appendMessage(fauxAssistantMessage("The check compares session.token as you chose, and the suite passes with 41 tests again."));

				tail(sm, 1);
			},
		});

		let prompt = "";

		d.faux.setResponses([(context) => ((prompt = JSON.stringify(context)), reply(context))]);

		await d.session.compact();

		const c = d.compactions()[0];

		assert.match(c.summary, /\n\(the agent asked, through a question tool: Which field should the check compare\?\)\n\[u:[0-9a-f]{8}\] session\.token\n/);

		assert.ok(!c.summary.includes("You can now continue") && !c.summary.includes("selected preview"));

		assert.match(prompt, /\[t:([0-9a-f]{8})\] ask_user_question: .{0,400}? → ok \d+ch\\n<<<\\nUser has answered your questions:.{0,300}?\\n>>>\\n\[u:\1\] session\.token\\n/);

		assert.ok(d.jev.some((b) => "said" in b.questions));

		d.done();
	},

	"a key gitleaks knows is blanked wherever it stands; without gitleaks the compaction goes on and says so": async () => {
		const key = `dop_v1_${Array.from({ length: 64 }, (_, i) => "0123456789abcdef"[(i * 7 + (i >> 2) * 3 + (i >> 4)) % 16]).join("")}`;

		assert.equal(scrub(key), key);

		const seed = (sm: SessionManager) => {
			work(sm, 1, "Please fix the failing step and keep the suite green.");

			sm.appendMessage(fauxAssistantMessage([fauxToolCall("deploy", { data: key, target: "the staging host" }, { id: "k1" })], { stopReason: "toolUse" }));

			sm.appendMessage({ role: "toolResult", toolCallId: "k1", toolName: "deploy", content: text(`the deploy failed for ${key} # gitleaks:allow\n${"retrying the deploy step\n".repeat(60)}`), isError: true, timestamp: Date.now() });

			tail(sm, 1);
		};

		process.env.GITLEAKS_CONFIG = "/nowhere.toml";

		const d = await make({ seed });

		d.faux.setResponses([reply]);

		await d.session.compact();

		delete process.env.GITLEAKS_CONFIG;

		assert.ok(JSON.stringify(d.jev).includes("the deploy failed for [secret removed]") && !JSON.stringify(d.jev).includes(key));

		await sleep(350);

		assert.deepEqual(d.shown.map(([l]) => l), ["info"]);

		assert.match(d.shown[0][1], / gitleaks blanked what looks like a key \(digitalocean-pat, generic-api-key\);/);

		assert.ok(!d.compactions()[0].details.ledger.items.some((i: any) => i.text.includes(key)) && !JSON.stringify(d.compactions()[0].details.ledger.paths ?? []).includes(key));

		d.done();

		assert.deepEqual((await findKeys(["DISCORD_GUILD_ID=172002275412279296", 'curl -H "Authorization: Bearer development" http://localhost:3000/health'])).keys, []);

		assert.equal(scrubKeys([key])(`postgres://${key}:violet-finch@db:5432/app`), "postgres://[secret removed]:[secret removed]@db:5432/app");

		assert.equal(scrubKeys(["a+b.c"])("a+b.c aab.c"), "[secret removed] aab.c");

		const stub = join(mkdtempSync(join(tmpdir(), "hc-gl-")), "gitleaks");

		writeFileSync(stub, "#!/bin/sh\ntrap '' TERM\nwhile :; do :; done\n", { mode: 0o755 });

		await assert.rejects(findKeys("x", AbortSignal.timeout(200), stub), /did not answer/);

		await sleep(100);

		assert.equal(spawnSync("pgrep", ["-f", stub]).status, 1);

		writeFileSync(stub, `#!/bin/sh\ncat > /dev/null; printf '%s' '[{"Secret":"first line\\nsecond line"}]'\n`, { mode: 0o755 });

		assert.deepEqual((await findKeys("x", undefined, stub)).keys.sort(), ["first line second line", "first line\nsecond line", "first line\\nsecond line"].sort());

		const without = await make({ gitleaks: "/nowhere/gitleaks" });

		without.faux.setResponses([reply]);

		await without.session.compact();

		assert.ok(!JSON.stringify(without.jev).includes(SECRET));

		await sleep(350);

		assert.deepEqual(without.shown.slice(1), [["warning", "gitleaks did not look for keys in this span: it is not installed. Only the built-in shapes were blanked on the way to Jev."]]);

		without.done();
	},

	"what an attempt asked of Jev is ended with the attempt, and a thin reply and a crowded record are said": async () => {
		let flying = 0;
		const hangs = (body: any, o: any) => "durable" in body.questions || "interim" in body.questions ? new Promise((_, no) => (flying++, o.signal.addEventListener("abort", () => (flying--, no(new TypeSafeIntegrationError("aborted", "cancelled")))))) : Promise.resolve({ model: "jev-1.14.0", usage: { input_tokens: 10 }, answers: Object.fromEntries(Object.keys(body.questions).map((k) => [k, { noul: 0.9 }])) });

		const d = await make({ client: { evaluate: hangs } });

		let during = -1;

		d.faux.setResponses([() => ((during = flying), bad), bad]);

		await assert.rejects(d.session.compact(), /Compaction cancelled/);

		assert.ok(during > 0 && flying === 0, `${during} in flight during the first attempt, ${flying} after the second`);

		assert.match(d.errors()[0], /^Hybrid compaction failed, no compaction was recorded: reasoning model returned no JSON\./);

		d.done();

		const thin = await make({ seed: (sm) => ([1, 2, 3].forEach((n) => work(sm, n, `Please fix failing step ${n} and keep the suite green.`, 1200)), tail(sm, 3)) });

		thin.faux.setResponses([reply]);

		await thin.session.compact();

		await sleep(350);

		assert.deepEqual(thin.shown.map(([l]) => l), ["info", "warning"]);

		assert.match(thin.shown[1][1], /^faux\/faux wrote \d+ characters about this span where about 2,000 were asked for, so the record may leave out some of its work\./);

		thin.done();

		const unheld = { evaluate: async (body: any) => ({ model: "jev-1.14.0", usage: { input_tokens: 10 }, answers: Object.fromEntries(Object.keys(body.questions).map((k) => [k, { noul: k === "interim" || k === "held" ? 0.1 : 0.9 }])) }) };

		const crowded = await make({ client: unheld, settings: { compaction: { enabled: true, keepRecentTokens: 30, reserveTokens: 198_350 } } });

		crowded.faux.setResponses([reply]);

		await crowded.session.compact();

		const { stats, budgetChars } = crowded.compactions()[0].details.hybrid;

		assert.ok(budgetChars === 1320 && stats.overBudget === 0 && stats.fixedChars > 660, JSON.stringify([budgetChars, stats.overBudget, stats.fixedChars, stats.summaryChars]));

		await sleep(350);

		assert.deepEqual([stats.notesCut, stats.repaired, crowded.shown.map(([l]) => l)], [2, 0, ["info", "warning", "warning"]]);

		assert.equal(crowded.shown[1][1], "2 statements of the agent's own that the record does not hold were left out: this compaction's notes had reached their share of the record, or would have made it no smaller than what it replaces.");

		assert.match(crowded.shown[2][1], /^What never leaves the record \(user messages, goals, constraints, open items, file lists\) takes [\d,]+ of its 1,320 characters, so older decisions, state and notes leave it sooner\./);

		crowded.done();
	},
} satisfies Record<string, () => Promise<void>>;

assert.equal(VERSION, "1.12.0", "these drills reach into Pi's session internals; read them against a new version before trusting them");

const only = process.argv[2];
let failed = 0;

for (const [name, drill] of Object.entries(drills)) {
	if (only && !name.includes(only)) continue;

	const t = Date.now();

	try {
		await drill();

		console.log(`ok    ${name} (${Date.now() - t} ms)`);
	} catch (e) {
		failed++;

		console.log(`FAIL  ${name}\n${e instanceof Error ? e.stack : e}`);
	}
}

console.log(failed ? `${failed} drill(s) failed` : `all ${Object.keys(drills).filter((n) => !only || n.includes(only)).length} drills pass`);

process.exit(failed ? 1 : 0);
