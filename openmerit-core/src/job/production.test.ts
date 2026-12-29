import assert from "node:assert/strict";
import test from "node:test";
import type { Ledger } from "../engine/ledger.ts";
import type { ModelClient } from "../ranking/clients.ts";
import type { TaskBundle } from "../ranking/index.ts";
import type { Option as SelectionOption, SelectionResult, Trial } from "../selection/index.ts";
import type { Run } from "../traces/store.ts";
import type { Option, Pool } from "./pool.ts";
import { measureOnProduction, poolFor, productionConfidence, productionModels, productionStatus, productionSummary } from "./production.ts";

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
