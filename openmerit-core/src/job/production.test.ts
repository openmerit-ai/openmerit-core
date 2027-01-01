import assert from "node:assert/strict";
import test from "node:test";
import type { Ledger } from "../engine/ledger.ts";
import type { ModelClient } from "../ranking/clients.ts";
import type { TaskBundle } from "../ranking/index.ts";
import type { Option as SelectionOption, SelectionResult, Trial } from "../selection/index.ts";
import { MATCHES, shownAnswer } from "../selection/index.ts";
import type { Run } from "../traces/store.ts";
import type { Option, Pool } from "./pool.ts";
import { calibrationPairs, calibrationQuestions, gradedCalibration, keptCalibration, measureOnProduction, poolFor, productionConfidence, productionModels, productionStatus, productionSummary } from "./production.ts";

const option = (model: string, price: number, endpointModel = model): Option & { eci: number } => ({ key: model, model, endpoint: "openrouter", endpointModel, eci: 150, price, funding: "openmerit", inCatalogue: true });
const current = option("openai/gpt-5", 10), cheap = option("google/flash", 1, "google/flash-001"), cheaper = option("deepseek/v4", 0.5), unused = option("meta/llama", 0.2);
const pool: Pool = { baseline: current, ranked: [cheaper, cheap, unused], unplaced: [], notices: ["a notice"] };
const as = (item: Option): SelectionOption => ({ model: item.endpointModel, endpoint: item.endpoint, eci: item.eci, price: item.price, family: item.model.split("/")[0]! });
const judge = as(option("anthropic/judge", 10));
const trial = (candidate: Option, stage: Trial["stage"], fields: Partial<Trial>): Trial => ({ candidate: as(candidate), stage, judge, passed: true, losses: 0, floor: 0, counted: 0, costPerInputUsd: null, verdicts: [], ...fields });
const verdicts = (count: number) => Array.from({ length: count }, (_, at) => ({ inputId: `in${at}`, verdict: "same" as const }));

const result = (fields: Partial<SelectionResult>): SelectionResult => ({
  method: "pairwise-judge-v1", outcome: "keep_current", pick: null, trials: [], unavailable: [], evidence: { inputs: 45, screened: 15, confirmed: 30 },
  currentCostPerInputUsd: 0.004, stopped: null, spentUsd: 0.2, notes: [], ...fields,
});

test("a pick's passes are the calls it did not lose in both rounds, the current model's those its rerun did not lose on the same rounds, and costs weigh each round by its calls", () => {
  const selection = result({
    outcome: "switch", pick: as(cheap),
    trials: [
      trial(cheaper, "screen", { passed: false, losses: 3, floor: 1, counted: 15, costPerInputUsd: 0.0001, verdicts: verdicts(15) }),
      trial(cheap, "screen", { losses: 1, floor: 1, counted: 15, costPerInputUsd: 0.002, verdicts: verdicts(15) }),
      trial(cheap, "confirm", { losses: 2, floor: 2, counted: 28, costPerInputUsd: 0.001, verdicts: verdicts(30) }),
    ],
    unavailable: [{ candidate: as(unused), reason: "No images." }],
  });
  const { baseline, candidates, pick } = productionModels(selection, pool);
  assert.deepEqual([pick?.model, pick?.endpointModel, pick?.passes, pick?.total, pick?.qualified], ["google/flash", "google/flash-001", 40, 43, true]);
  // (15 × 0.002 + 30 × 0.001) / 45: the confirm round's calls outweigh the screen's.
  assert.equal(Math.round(pick!.costPerCallUsd! * 1e6), Math.round(((15 * 0.002 + 30 * 0.001) / 45) * 1e6));
  assert.deepEqual([baseline.passes, baseline.total, baseline.costPerCallUsd], [40, 43, 0.004]);
  assert.deepEqual(candidates.map(item => [item.model, item.status, item.passes, item.total]), [["deepseek/v4", "screened_out", 12, 15], ["google/flash", "measured", 40, 43], ["meta/llama", "unavailable", 0, 0]]);
  assert.equal(productionStatus(selection), "picked");
  // The record keeps the options the selection names and not the rest of the pool.
  assert.deepEqual(poolFor(selection, pool).ranked.map(item => item.model), ["deepseek/v4", "google/flash", "meta/llama"]);
  assert.deepEqual(poolFor(result({ trials: [selection.trials[1]!] }), pool).ranked.map(item => item.model), ["google/flash"]);
});

test("a run's status and confidence say whether it stopped, found nothing to try, or rests on few calls", () => {
  const screened = result({ trials: [trial(cheap, "screen", { passed: false, losses: 2, counted: 15, verdicts: verdicts(15) })] });
  assert.equal(productionStatus(screened), "keep_current");
  assert.equal(productionStatus(result({ stopped: "budget", trials: screened.trials })), "stopped");
  assert.equal(productionStatus(result({})), "no_candidates");
  const few = productionConfidence("keep_current", productionModels(screened, pool).baseline);
  assert.equal(few?.level, "low", "15 calls: one can decide the verdict");
  const enough = productionConfidence("picked", { ...productionModels(screened, pool).baseline, total: 45 });
  assert.deepEqual([enough?.level, enough?.reasons.length], ["medium", 1]);
  assert.equal(productionConfidence("stopped", { ...productionModels(screened, pool).baseline, total: 45 }), null);
  assert.equal(productionConfidence("keep_current", productionModels(result({}), pool).baseline), null, "nothing was measured");
  // Every call matched production word for word, so no run can ask a person to check the judge: it says so, and asks nothing of them.
  const matched = (count: number, judged: number) => result({ trials: [trial(cheap, "screen", { counted: 15, verdicts: [
    ...Array.from({ length: count }, (_, at) => ({ inputId: `in${at}`, verdict: "same" as const, reason: MATCHES })),
    // Judged "same" verdicts keep no answer in the run's record, but a person could still be asked about them.
    ...Array.from({ length: judged }, (_, at) => ({ inputId: `in${count + at}`, verdict: "same" as const })),
  ] })] });
  const total = { ...productionModels(screened, pool).baseline, total: 45 };
  const copied = productionConfidence("picked", total, null, matched(13, 2));
  assert.match(copied!.reasons[0]!, /word for word on 13 calls, the strongest evidence a call gives; the judge decided only 2 calls/);
  assert.equal(copied!.next, null);
  assert.match(productionConfidence("picked", total, null, matched(9, 6))!.next!, /Grade the pairs/, "6 judged calls: a run asks a person to grade them");
  assert.match(productionConfidence("picked", total, null, screened)!.next!, /Grade the pairs/, "nothing matched word for word");
  const summary = productionSummary(screened, { runs: 50, replayable: 40, refused: 10, multiCall: 0 });
  assert.deepEqual([summary.runs, summary.trials[0]!.counts, summary.trials[0]!.verdicts.length], [50, { same: 15 }, 0]);
});

test("a task with no readable calls falls back silently, and a rule the run cannot honour falls back with a notice once there are calls", async () => {
  const bundle = { task: "triage", current: { model: "openai/gpt-5" } } as unknown as TaskBundle;
  const base = { scope: { accountId: "a", projectId: "p" }, bundle, pool, client: {} as ModelClient, ledger: {} as Ledger, judges: ["anthropic/judge"], key: "job", seed: "t" };
  const runs = (count: number) => async () => ({ runs: async () => Array.from({ length: count }, (): Run => ({ traceId: "t", calls: [], feedback: [] })) });
  const broken = await measureOnProduction({ ...base, store: async () => { throw new Error("database down"); }, blocked: null });
  assert.deepEqual(broken, { kind: "eval", notice: null });
  assert.deepEqual(await measureOnProduction({ ...base, store: runs(0), blocked: "a latency limit" }), { kind: "eval", notice: null });
  const blocked = await measureOnProduction({ ...base, store: runs(3), blocked: "this task has a latency limit" });
  assert.equal(blocked.kind === "eval" && blocked.notice, "The trace store has 3 runs of this task, but this task has a latency limit, so this run measured on an eval.");
});

test("calibration asks first about the pick's calls the judge ruled on, lost before won and same, each call once, and shows production's answer as a candidate's is shown", () => {
  const verdict = (inputId: string, value: Trial["verdicts"][number]["verdict"], answer?: string) => ({ inputId, verdict: value, ...(answer === undefined ? {} : { answer }) });
  const inputs = ["c1", "c2", "c3", "c4", "c5"].map(id => ({ id, call: { attributes: { "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: `question ${id}` }] }] } }, production: id === "c4" ? { text: "p".repeat(600), toolCalls: [{ id: "t1", name: "route", arguments: "{}" }] } : { text: `prod ${id}`, toolCalls: [] } })) as unknown as Parameters<typeof calibrationPairs>[1];
  const selection = result({
    pick: as(cheap),
    trials: [
      trial(cheaper, "screen", { passed: false, verdicts: [verdict("c1", "worse", "x1"), verdict("c2", "contested", "x2")] }),
      // c5 matched production without a judge, so it keeps no answer and checks nothing.
      trial(cheap, "screen", { verdicts: [verdict("c3", "same", "y3"), verdict("c1", "better", "y1"), verdict("c4", "worse", "y4"), verdict("c5", "same")] }),
    ],
  });
  const pairs = calibrationPairs(selection, inputs);
  // c2 was contested: the judge decided nothing there, so a person's grade could not check it.
  assert.deepEqual(pairs.map(pair => [pair.inputId, pair.model, pair.judged]), [["c4", "google/flash-001", "worse"], ["c1", "google/flash-001", "better"], ["c3", "google/flash-001", "same"]]);
  // Cut and written like a candidate's answer, so its length or tool-call wording cannot say which side is production's.
  assert.deepEqual([pairs[0]!.production, pairs[0]!.candidate], [shownAnswer({ text: "p".repeat(600), toolCalls: [{ id: "t1", name: "route", arguments: "{}" }] }), "y4"]);
  assert.equal(pairs[0]!.production.length, 500);
  assert.match(pairs[0]!.input, /question c4/);
});

test("a person's grades count against the judge only where they say whether the candidate lost, and are kept as two grades per call", () => {
  const pairs = ["p1", "p2", "p3", "p4", "p5", "p6"].map((inputId, at) => ({ inputId, model: at < 3 ? "google/flash-001" : "deepseek/v4", endpoint: "openrouter", judged: (["same", "worse", "better", "same", "worse", "contested"] as const)[at]!, input: "in", production: `prod ${inputId}`, candidate: `cand ${inputId}` }));
  const questions = calibrationQuestions({ task: "triage" }, pairs, "job7");
  assert.ok(questions.every(question => question.id.startsWith("grade_triage_calibrate_")), "grade IDs, which a coding agent cannot answer alone");
  const candidateSide = (index: number) => (questions[index]!.card.answers[0]!.output.startsWith("cand") ? "a" : "b");
  const productionOnly = (index: number) => (candidateSide(index) === "a" ? "only_b" : "only_a");
  const candidateOnly = (index: number) => (candidateSide(index) === "a" ? "only_a" : "only_b");
  // p1: the judge called it the same, the person found the candidate wrong on the pick's call. p2: the judge found it worse, the person both right.
  // p3: the judge found it better, the person agrees it did not lose. p4: they could not tell. p5: both wrong says neither lost.
  // p6: the judge contested it, so it decided nothing to agree with.
  const grades = { [questions[0]!.id]: { choice: productionOnly(0), note: "must name the queue" }, [questions[1]!.id]: { choice: "both" }, [questions[2]!.id]: { choice: candidateOnly(2) }, [questions[3]!.id]: { choice: "unsure" }, [questions[4]!.id]: { choice: "neither" }, [questions[5]!.id]: { choice: productionOnly(5) } } as const;
  const { calibration, keep } = gradedCalibration({ pairs, grades, questions, seed: "job7", current: "openai/gpt-5", pick: as(cheap), by: "user_1", instructions: 0 });
  assert.deepEqual(calibration.agreement, { agreed: 1, total: 3, falsePass: 1, falseFail: 1 });
  assert.equal(calibration.missedOnPick, 1);
  assert.deepEqual(keep.map(grade => [grade.caseKey, grade.role, grade.model, grade.verdict]), [
    ["call:p1", "current", "openai/gpt-5", "good"], ["call:p1", "candidate", "google/flash-001", "bad"],
    ["call:p2", "current", "openai/gpt-5", "good"], ["call:p2", "candidate", "google/flash-001", "good"],
    ["call:p3", "current", "openai/gpt-5", "bad"], ["call:p3", "candidate", "google/flash-001", "good"],
    ["call:p5", "current", "openai/gpt-5", "bad"], ["call:p5", "candidate", "deepseek/v4", "bad"],
    ["call:p6", "current", "openai/gpt-5", "good"], ["call:p6", "candidate", "deepseek/v4", "bad"],
  ]);
  assert.deepEqual(keptCalibration([...keep, { ...keep[0]!, caseKey: "abc" }]).instructions, ["must name the queue"]);
  const baseline = { ...productionModels(result({}), pool).baseline, total: 45 };
  assert.equal(productionConfidence("picked", baseline, calibration)?.level, "low", "the person found the pick worse where the judge did not");
  assert.equal(productionConfidence("picked", baseline, { ...calibration, missedOnPick: 0, agreement: { agreed: 9, total: 10, falsePass: 1, falseFail: 0 } })?.level, "high");
  assert.equal(productionConfidence("picked", baseline, { ...calibration, missedOnPick: 0, agreement: { agreed: 8, total: 10, falsePass: 1, falseFail: 1 } })?.level, "medium");
});
