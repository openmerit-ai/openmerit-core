import assert from "node:assert/strict";
import test from "node:test";
import type { StoredCall } from "../traces/types.ts";
import { CONFIRM_INPUTS, MIN_CONFIRM, methodFor, pairwiseJudge, readPreference, sameAnswer, SCREEN_INPUTS, type Answer, type Bench, type Input, type Option } from "./index.ts";

const text = (value: string): Answer => ({ text: value, toolCalls: [] });
const inputs = (count: number): Input[] => Array.from({ length: count }, (_, index) => ({ id: `in${index}`, call: { id: `in${index}` } as unknown as StoredCall, production: text(`good ${index}`) }));
const option = (model: string, family: string, price: number | null, eci: number | null): Option => ({ model, endpoint: "openrouter", family, price, eci });

const current = option("openai/gpt-5", "openai", 10, 150);
const judges = [option("google/gemini-judge", "google", 10, 160), option("openai/gpt-judge", "openai", 10, 160)];

/**
 * A fake bench. `bad[model]` lists the inputs where that model answers worse than production; elsewhere it
 * answers in other words, as well. The judge prefers production on a bad input in both orders, unless
 * `biased` (it always prefers whichever answer is shown first) or `silent` (it gives no verdict).
 * `fails[model]` lists inputs where the model gives no answer; `unavailable` models cannot run at all;
 * after `budget` sends, the ledger refuses.
 */
function fakeBench(bad: Record<string, readonly string[]>, options: { biased?: boolean; silent?: boolean; silentOn?: readonly string[]; contestedOn?: readonly string[]; unavailable?: readonly string[]; fails?: Record<string, readonly string[]>; budget?: number } = {}) {
  const sent: { model: string; inputId: string; key: string }[] = [], judgedBy: string[] = [], keys: string[] = [], refused: string[] = [];
  const bench: Bench = {
    async answer(item, candidate, key) {
      if (options.budget !== undefined && sent.length >= options.budget) refused.push(key);
      if (options.budget !== undefined && sent.length >= options.budget) throw Object.assign(new Error("The job's budget is spent."), { name: "BudgetRefused" });
      sent.push({ model: candidate.model, inputId: item.id, key });
      keys.push(key);
      if (options.unavailable?.includes(candidate.model)) return { ok: false, reason: "No images.", unavailable: true, costUsd: 0 };
      if (options.fails?.[candidate.model]?.includes(item.id)) return { ok: false, reason: "Timed out.", unavailable: false, costUsd: 0.002 };
      return { ok: true, answer: text(bad[candidate.model]?.includes(item.id) ? "wrong" : `also good ${item.id}`), costUsd: 0.001 };
    },
    async compare(item, a, b, judge, key) {
      judgedBy.push(judge.model);
      keys.push(key);
      if (options.silent || options.silentOn?.includes(item.id)) return { preference: null, costUsd: 0.01 };
      if (options.biased || options.contestedOn?.includes(item.id)) return { preference: "a", costUsd: 0.01 };
      return { preference: a.text === "wrong" ? "b" : b.text === "wrong" ? "a" : "same", costUsd: 0.01 };
    },
  };
  return { bench, sent, judgedBy, keys, refused };
}

const run = (bench: Bench, candidates: Option[], count = SCREEN_INPUTS + CONFIRM_INPUTS, judging = judges) =>
  pairwiseJudge.select({ task: { name: "triage" }, current, candidates, inputs: inputs(count), judges: judging, bench, key: "job1" });

test("a candidate passes when it loses no more inputs than the current model loses to itself, and fails past that", async () => {
  const cheap = option("google/flash", "google", 1, 150);
  // The current model's rerun loses in1; the candidate loses in1 too, so it is at the noise floor.
  const atFloor = await run(fakeBench({ "openai/gpt-5": ["in1"], "google/flash": ["in1"] }).bench, [cheap]);
  assert.equal(atFloor.outcome, "switch");
  assert.equal(atFloor.pick?.model, "google/flash");
  assert.deepEqual(atFloor.trials.map(trial => [trial.stage, trial.losses, trial.floor, trial.counted]), [["screen", 1, 1, SCREEN_INPUTS], ["confirm", 0, 0, CONFIRM_INPUTS]]);
  // Each answer the fake sends costs $0.001: a candidate's cost per input, and the current model's from its reruns, are that.
  const micro = (usd: number | null) => usd === null ? null : Math.round(usd * 1e6);
  assert.deepEqual([micro(atFloor.trials[0]!.costPerInputUsd), micro(atFloor.currentCostPerInputUsd), atFloor.stopped], [1000, 1000, null]);
  // One more loss than the floor fails the screen, and there is no confirm round.
  const past = await run(fakeBench({ "openai/gpt-5": ["in1"], "google/flash": ["in1", "in2"] }).bench, [cheap]);
  assert.equal(past.outcome, "keep_current");
  assert.deepEqual(past.trials.map(trial => [trial.stage, trial.losses, trial.floor, trial.passed]), [["screen", 2, 1, false]]);
  // A lost input keeps the candidate's answer for a person; a matching one has nothing to read.
  const lost = past.trials[0]!.verdicts.find(item => item.verdict === "worse")!;
  assert.equal(lost.answer, "wrong");
});

test("an input counts as lost only when the candidate loses in both orders, and a judge that follows the order or gives no verdict decides nothing", async () => {
  const cheap = option("google/flash", "google", 1, 150);
  const biased = await run(fakeBench({ "google/flash": ["in0", "in1", "in2"] }, { biased: true }).bench, [cheap]);
  const screen = biased.trials[0]!;
  assert.equal(screen.losses, 0);
  assert.ok(screen.verdicts.every(item => item.verdict === "contested"));
  assert.equal(screen.passed, false);
  assert.equal(biased.outcome, "keep_current");
  const silent = await run(fakeBench({}, { silent: true }).bench, [cheap]);
  assert.ok(silent.trials[0]!.verdicts.every(item => item.verdict === "unjudged"));
  assert.equal(silent.outcome, "keep_current");
  // One unjudged input is enough to decide nothing.
  const once = await run(fakeBench({ "google/flash": ["in4"] }, { silentOn: ["in4"] }).bench, [cheap]);
  assert.deepEqual(once.trials.map(trial => [trial.stage, trial.passed]), [["screen", false]]);
  // A third of a round contested still decides; one more does not.
  const third = await run(fakeBench({ "google/flash": ["in0", "in1", "in2", "in3", "in4"] }, { contestedOn: ["in0", "in1", "in2", "in3", "in4"] }).bench, [cheap]);
  assert.equal(third.outcome, "switch");
  const more = await run(fakeBench({ "google/flash": ["in0", "in1", "in2", "in3", "in4", "in5"] }, { contestedOn: ["in0", "in1", "in2", "in3", "in4", "in5"] }).bench, [cheap]);
  assert.deepEqual(more.trials.map(trial => [trial.stage, trial.passed]), [["screen", false]]);
});

test("an input the current model fails to answer again is left out of both counts instead of raising the floor", async () => {
  const cheap = option("google/flash", "google", 1, 150);
  const result = await run(fakeBench({ "google/flash": ["in3", "in4"] }, { fails: { "openai/gpt-5": ["in0", "in1", "in2"] } }).bench, [cheap]);
  assert.deepEqual(result.trials.map(trial => [trial.losses, trial.floor, trial.passed]), [[2, 0, false]]);
  // The current model cannot run the inputs at all: nothing is measured on a floor that does not exist.
  const gone = await run(fakeBench({}, { unavailable: ["openai/gpt-5"] }).bench, [cheap]);
  assert.equal(gone.outcome, "keep_current");
  assert.match(gone.notes.join(" "), /cannot run these inputs again/);
  assert.equal(gone.stopped, "current_unavailable");
});

test("when the ledger refuses, the method stops and returns what it measured", async () => {
  const first = option("deepseek/v4", "deepseek", 1, 155), second = option("google/flash", "google", 3, 151);
  // 15 candidate sends and 15 reruns finish the first screen; the second candidate's screen runs out.
  const { bench, sent, refused } = fakeBench({ "deepseek/v4": ["in0"] }, { budget: 35 });
  const result = await run(bench, [first, second]);
  assert.equal(result.outcome, "keep_current");
  assert.deepEqual(result.trials.map(trial => trial.candidate.model), ["deepseek/v4"]);
  assert.match(result.notes.join(" "), /budget is spent/);
  assert.equal(result.stopped, "budget");
  assert.equal(sent.length, 35);
  // Only the calls already under way when the ledger refused were tried; no worker started another input.
  assert.ok(refused.length <= 5, `${refused.length} calls were tried after the refusal`);
  assert.ok(result.spentUsd > 0);
});

test("cheaper candidates are tried cheapest-capable first, the first that holds up is the pick, and its confirm round uses inputs it has not seen", async () => {
  const capableCheap = option("deepseek/v4", "deepseek", 1, 155), capableDearer = option("google/flash", "google", 3, 151);
  const weak = option("meta/llama", "meta", 0.5, 120), dearer = option("anthropic/opus", "anthropic", 20, 170);
  const { bench, sent, keys } = fakeBench({ "deepseek/v4": ["in3"] });
  const result = await run(bench, [weak, dearer, capableDearer, capableCheap, capableCheap]);
  assert.equal(result.pick?.model, "google/flash");
  assert.deepEqual(result.trials.map(trial => `${trial.candidate.model}:${trial.stage}:${trial.passed}`), ["deepseek/v4:screen:false", "google/flash:screen:true", "google/flash:confirm:true"]);
  assert.ok(!sent.some(item => item.model === "anthropic/opus" || item.model === "meta/llama"), "a dearer model is never tried, nor one after the pick");
  const screened = new Set(sent.filter(item => item.key.includes("/screen/")).map(item => item.inputId));
  const confirmed = sent.filter(item => item.key.includes("/confirm/")).map(item => item.inputId);
  assert.equal(confirmed.length, CONFIRM_INPUTS);
  assert.ok(confirmed.every(id => !screened.has(id)));
  assert.equal(new Set(keys).size, keys.length, "every send and every judge call is metered under its own key");
  // The current model is rerun once per input, however many candidates are measured on it.
  const reruns = sent.filter(item => item.model === "openai/gpt-5").map(item => item.inputId);
  assert.equal(new Set(reruns).size, reruns.length);
  assert.equal(reruns.length, SCREEN_INPUTS + CONFIRM_INPUTS);
});

test("the judge comes from neither compared family when it can, and a candidate that cannot run the inputs is skipped as untested", async () => {
  const google = option("google/flash", "google", 1, 150), deepseek = option("deepseek/v4", "deepseek", 2, 150);
  const { bench, judgedBy } = fakeBench({ "deepseek/v4": ["in0"] }, { unavailable: ["google/flash"] });
  // The strongest judge is OpenAI's, the current model's family, so it is passed over for Google's.
  const result = await run(bench, [google, deepseek], SCREEN_INPUTS + CONFIRM_INPUTS, [...judges].reverse());
  assert.deepEqual(result.unavailable.map(item => item.candidate.model), ["google/flash"]);
  assert.equal(result.outcome, "keep_current");
  // Rerun of openai/gpt-5 and deepseek against openai/gpt-5: Google's judge, never OpenAI's.
  assert.ok(judgedBy.length > 0 && judgedBy.every(model => model === "google/gemini-judge"));
  assert.deepEqual(result.trials.map(trial => trial.judge.model), ["google/gemini-judge"]);
});

test("too few replayable inputs for a screen and a confirm round measure nothing, so no pick rests on a screen alone", async () => {
  const { bench, sent } = fakeBench({});
  const result = await run(bench, [option("google/flash", "google", 1, 150)], SCREEN_INPUTS + MIN_CONFIRM - 1);
  assert.equal(result.outcome, "too_few_inputs");
  assert.equal(sent.length, 0);
  // With just enough, the pick still needs its confirm round, on the inputs that are left.
  const enough = await run(fakeBench({}).bench, [option("google/flash", "google", 1, 150)], SCREEN_INPUTS + MIN_CONFIRM);
  assert.deepEqual(enough.trials.map(trial => [trial.stage, trial.verdicts.length]), [["screen", SCREEN_INPUTS], ["confirm", MIN_CONFIRM]]);
  assert.equal(enough.outcome, "switch");
});

test("answers that say the same thing need no judge, and the judge's reply is read from its last JSON", () => {
  assert.ok(sameAnswer(text('{"a": 1, "b": [2]}'), text('{ "b": [2], "a": 1 }')));
  assert.ok(sameAnswer(text("Refund "), text("refund")));
  assert.ok(!sameAnswer(text("A long answer that says one thing in detail here."), text("a long answer that says one thing in detail here.")));
  assert.ok(sameAnswer({ text: "", toolCalls: [{ id: "1", name: "route", arguments: '{"q":"x","n":1}' }] }, { text: "", toolCalls: [{ id: "9", name: "route", arguments: '{"n":1,"q":"x"}' }] }));
  assert.ok(!sameAnswer({ text: "", toolCalls: [{ id: "1", name: "route", arguments: '{"q":"x"}' }] }, { text: "", toolCalls: [{ id: "1", name: "route", arguments: '{"q":"y"}' }] }));
  assert.equal(readPreference('Thinking {"x": 1}\n```json\n{"reason": "B misses the order ID", "better": "A"}\n```'), "a");
  assert.equal(readPreference('{"better": "Same"}'), "same");
  assert.equal(readPreference("A is better."), null);
  assert.equal(readPreference('{"reason": "B drops the {id} field", "better": "A"}'), "a");
  assert.equal(methodFor("unknown").id, "pairwise-judge-v1");
});
