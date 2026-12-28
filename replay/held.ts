// Does a record hold a fact? Jev judges one fact against one chunk of the record; any chunk holding it counts.
import { scrubbed } from "../src/extension.ts";
import { jevJudge } from "../src/judge.ts";
import { chunks, HELD } from "../src/span.ts";

export const judge = jevJudge({ concurrency: 32 });
/** As live, what is shaped like a credential or an e-mail address is blanked on the way to Jev. */
export const ask = scrubbed(judge);
export async function held(facts: string[], record: string): Promise<number[]> {
	const parts = chunks(record);
	const requests = facts.flatMap((fact) => parts.map((part) => ({ state: { fact: fact.slice(0, 1500), record: part }, questions: { held: HELD } })));
	const answers = await ask(requests);
	// A measurement must not read an unanswered request as "not held". The few a passing error leaves are asked once more.
	const again = answers.flatMap((a, i) => (a?.held === undefined ? [i] : []));
	if (again.length) (await ask(again.map((i) => requests[i]))).forEach((a, k) => (answers[again[k]] = a));
	const unanswered = answers.filter((a) => a?.held === undefined).length;
	if (unanswered) throw new Error(`Jev left ${unanswered} of ${answers.length} requests unanswered (${JSON.stringify(judge.unanswered)}); run the check again`);
	return facts.map((_, f) => Math.max(...parts.map((_, p) => answers[f * parts.length + p]?.held ?? 0)));
}
