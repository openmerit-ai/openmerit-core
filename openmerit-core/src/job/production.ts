// A run on the task's production calls. When the trace store keeps enough of the task's single calls,
// the job measures the cheaper models on them with a selection method (src/selection) in place of an
// eval it writes, and reports that method's pick. Otherwise it says why, and the job measures on an eval.
import type { Ledger } from "../engine/ledger.ts";
import type { ModelClient } from "../ranking/clients.ts";
import type { TaskBundle } from "../ranking/index.ts";
import { MIN_CONFIRM, methodFor, replayableInputs, SCREEN_INPUTS, traceBench, type Option as SelectionOption, type SelectionResult, type Trial, type Verdict } from "../selection/index.ts";
import type { Scope, TraceStore } from "../traces/store.ts";
import type { Option, Pool } from "./pool.ts";
import type { Confidence, JobResult, MeasuredModel } from "./report.ts";

/** Runs read from the store: enough for a screen and a full confirm round after refusals and multi-call runs. */
const RUNS_READ = 100;
/** A kept answer's length in the job's record, whose writes Rivet caps at under 1 MB. */
const ANSWER_CHARS = 300;
/** Verdicts whose answer is kept for a person: the others say nothing a person needs to read. */
const READ: ReadonlySet<Verdict> = new Set(["worse", "better", "contested", "failed"]);

/** What a job's result keeps of a run on production calls. Verdicts are kept for the inputs a person may want to read: lost, better, contested, unjudged or failed. */
export interface ProductionSummary {
  method: string;
  /** Runs read, single calls that can be replayed, calls a replay cannot send, and runs of more than one call, which the method leaves out. */
  runs: number; replayable: number; refused: number; multiCall: number;
  trials: { model: string; endpoint: string; stage: Trial["stage"]; judge: string; passed: boolean; losses: number; floor: number; counted: number; counts: Partial<Record<Verdict, number>>; verdicts: Trial["verdicts"] }[];
  notes: string[];
}

/** What the read found, beside the method's result. */
export interface ProductionRead { runs: number; replayable: number; refused: number; multiCall: number }

export type ProductionOutcome =
  | { kind: "eval"; notice: string | null }
  | { kind: "measured"; selection: SelectionResult; read: ProductionRead };

/** A pool option as a selection method sees it: by the name its endpoint calls it, with its maker for the judge choice. */
export const selectionOption = (option: Option): SelectionOption => ({
  model: option.endpointModel, endpoint: option.endpoint, eci: option.eci, price: option.price, family: (option.model.includes("/") ? option.model.split("/")[0]! : option.endpoint).toLowerCase(),
});

/**
 * Measures the pool's cheaper models on the task's stored production calls, or says why the job should
 * measure on an eval instead: the store keeps none or too few of the task's single calls or cannot be read,
 * `blocked` names a rule the eval enforces and this does not, the current model is not in the pool or has no
 * price, or it cannot be sent these calls again. Its model calls go through `client`, metered in `ledger` under `key`.
 * A notice is given only when the store has some of the task's calls. The selection keeps a short answer only
 * on the verdicts a person may want to read, so the job's record of it stays small.
 */
export async function measureOnProduction(input: {
  store: () => Promise<Pick<TraceStore, "runs"> | null>; scope: Scope; bundle: TaskBundle; pool: Pool; client: ModelClient; ledger: Ledger;
  judges: readonly string[]; key: string; seed: string; blocked: string | null; signal?: AbortSignal;
}): Promise<ProductionOutcome> {
  const { bundle, pool } = input;
  if (!pool.baseline) return { kind: "eval", notice: null };
  let runs: Awaited<ReturnType<TraceStore["runs"]>>;
  try {
    const store = await input.store();
    if (!store) return { kind: "eval", notice: null };
    runs = await store.runs(input.scope, { task: bundle.task, seed: input.seed, limit: RUNS_READ });
  }
  catch (error) {
    console.error("Reading a task's stored calls failed:", error);
    return { kind: "eval", notice: null };
  }
  if (!runs.length) return { kind: "eval", notice: null };
  if (input.blocked) return { kind: "eval", notice: `The trace store has ${runs.length} runs of this task, but ${input.blocked}, so this run measured on an eval.` };
  const current = selectionOption(pool.baseline);
  if (current.price === null) return { kind: "eval", notice: `The trace store has ${runs.length} runs of this task, but ${current.model} has no list price, so they cannot show a cheaper model: this run measured on an eval.` };
  const { inputs, refused, multiCall } = replayableInputs(runs, input.client.model(current.endpoint, current.model));
  const needed = SCREEN_INPUTS + MIN_CONFIRM;
  if (inputs.length < needed) {
    return { kind: "eval", notice: `The trace store has ${runs.length} runs of this task, ${inputs.length} of them single calls OpenMerit can send again${refused.length ? ` (${refused.length} it cannot, such as: ${refused[0]!.reason})` : ""}${multiCall ? `, and ${multiCall} of more than one call, which it does not measure on yet` : ""}. Measuring on production calls needs ${needed}, so this run measured on an eval.` };
  }
  const judges = input.judges.map(model => ({ model, endpoint: "openrouter", eci: null, price: null, family: (model.split("/")[0] ?? model).toLowerCase() }));
  const method = methodFor();
  const selection = await method.select({
    task: { name: bundle.task, ...(bundle.description ? { description: bundle.description } : {}) }, current, inputs, judges,
    candidates: [...pool.ranked, ...pool.unplaced].map(selectionOption),
    bench: traceBench({ client: input.client, ledger: input.ledger, task: { name: bundle.task, ...(bundle.description ? { description: bundle.description } : {}) }, ...(input.signal ? { signal: input.signal } : {}) }),
    key: input.key,
  });
  if (selection.stopped === "current_unavailable") return { kind: "eval", notice: `${selection.notes.at(-1) ?? `${current.model} cannot be sent the stored calls again`}, so this run measured on an eval.` };
  const clip = (text: string) => (text.length > ANSWER_CHARS ? `${text.slice(0, ANSWER_CHARS - 1)}…` : text);
  for (const trial of selection.trials) {
    trial.verdicts = trial.verdicts.map(({ answer, ...item }) => (READ.has(item.verdict) && answer !== undefined ? { ...item, answer: clip(answer) } : item));
  }
  return { kind: "measured", selection, read: { runs: runs.length, replayable: inputs.length, refused: refused.length, multiCall } };
}

/** The result's record of a run on production calls. */
export function productionSummary(selection: SelectionResult, read: ProductionRead): ProductionSummary {
  return {
    method: selection.method, ...read, notes: selection.notes,
    trials: selection.trials.map(trial => {
      const counts: Partial<Record<Verdict, number>> = {};
      for (const item of trial.verdicts) counts[item.verdict] = (counts[item.verdict] ?? 0) + 1;
      return {
        model: trial.candidate.model, endpoint: trial.candidate.endpoint, stage: trial.stage, judge: trial.judge.model, passed: trial.passed,
        losses: trial.losses, floor: trial.floor, counted: trial.counted, counts, verdicts: trial.verdicts.filter(item => item.verdict !== "same"),
      };
    }),
  };
}

/** The options a selection refers to, so the job's record keeps those and not the whole pool. */
export function poolFor(selection: SelectionResult, pool: Pool): Pool {
  const used = new Set([...selection.trials.map(trial => trial.candidate), ...selection.unavailable.map(item => item.candidate)].map(item => `${item.endpoint}/${item.model}`));
  const keep = <T extends Option>(items: readonly T[]) => items.filter(option => used.has(`${option.endpoint}/${option.endpointModel}`));
  return { baseline: pool.baseline, ranked: keep(pool.ranked), unplaced: keep(pool.unplaced), notices: [] };
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/**
 * The report's models from a run on production calls. A candidate's passes are the inputs it did not lose,
 * over the inputs counted in every round it ran; the current model's are those its rerun did not lose, over
 * the rounds of the pick, or of the first candidate when there is none. Costs are what the replays cost per call.
 */
export function productionModels(selection: SelectionResult, pool: Pool): { baseline: MeasuredModel; candidates: MeasuredModel[]; pick: MeasuredModel | null } {
  const options = [...pool.ranked, ...pool.unplaced];
  const optionOf = (item: SelectionOption) => options.find(option => option.endpoint === item.endpoint && option.endpointModel === item.model)!;
  const byCandidate = new Map<string, Trial[]>();
  for (const trial of selection.trials) {
    const at = `${trial.candidate.endpoint}/${trial.candidate.model}`;
    byCandidate.set(at, [...(byCandidate.get(at) ?? []), trial]);
  }
  const weighted = (trials: readonly Trial[]) => {
    const priced = trials.filter(trial => trial.costPerInputUsd !== null);
    const weight = priced.reduce((sum, trial) => sum + trial.verdicts.length, 0);
    return weight ? priced.reduce((sum, trial) => sum + trial.costPerInputUsd! * trial.verdicts.length, 0) / weight : null;
  };
  const candidates: MeasuredModel[] = [...byCandidate.values()].map(trials => {
    const option = optionOf(trials[0]!.candidate);
    const total = trials.reduce((sum, trial) => sum + trial.counted, 0), losses = trials.reduce((sum, trial) => sum + trial.losses, 0);
    const qualified = trials.length === 2 && trials.every(trial => trial.passed);
    const note = trials.map(trial => `${trial.stage === "screen" ? "Screen" : "Confirm"}: lost ${trial.losses} of ${trial.counted} calls to production's answers, against ${trial.floor} for the current model's rerun (judge ${trial.judge.model}).`).join(" ");
    return {
      model: option.model, endpoint: option.endpoint, endpointModel: option.endpointModel, role: "candidate", stage: "search", eci: option.eci, inCatalogue: option.inCatalogue, funding: option.funding,
      status: trials[0]!.passed ? "measured" : "screened_out", passes: total - losses, total, costPerCallUsd: weighted(trials), costIsEstimate: false, latencyMs: null, qualified, note,
    };
  });
  for (const { candidate, reason } of selection.unavailable) {
    const option = optionOf(candidate);
    candidates.push({ model: option.model, endpoint: option.endpoint, endpointModel: option.endpointModel, role: "candidate", stage: "search", eci: option.eci, inCatalogue: option.inCatalogue, funding: option.funding, status: "unavailable", passes: 0, total: 0, costPerCallUsd: null, costIsEstimate: false, latencyMs: null, qualified: false, note: reason });
  }
  const pickAt = selection.pick ? `${selection.pick.endpoint}/${selection.pick.model}` : null;
  const basis = (pickAt ? byCandidate.get(pickAt) : [...byCandidate.values()][0]) ?? [];
  const current = pool.baseline!;
  const total = basis.reduce((sum, trial) => sum + trial.counted, 0), floor = basis.reduce((sum, trial) => sum + trial.floor, 0);
  const baseline: MeasuredModel = {
    model: current.model, endpoint: current.endpoint, endpointModel: current.endpointModel, role: "baseline", stage: "baseline", eci: current.eci, inCatalogue: current.inCatalogue, funding: current.funding,
    status: "measured", passes: total - floor, total, costPerCallUsd: selection.currentCostPerInputUsd, costIsEstimate: false, latencyMs: null, qualified: true,
    note: total ? `Sent again on ${plural(total, "stored call")}, it lost ${floor} to its own production answers: the noise floor a candidate is held to.` : "No candidate was measured against it.",
  };
  const pick = pickAt ? candidates.find(item => `${item.endpoint}/${item.endpointModel}` === pickAt) ?? null : null;
  return { baseline, candidates, pick };
}

/** The result's status from a run on production calls. */
export const productionStatus = (selection: SelectionResult): JobResult["status"] =>
  selection.pick ? "picked" : selection.stopped === "budget" ? "stopped" : !selection.trials.length && !selection.unavailable.length ? "no_candidates" : "keep_current";

/**
 * How far a run on production calls can be trusted. The calls are real, so what limits it is the judge, which no
 * person has checked on this task yet, and how many calls the pick or the last round rests on.
 */
export function productionConfidence(status: JobResult["status"], baseline: MeasuredModel): Confidence | null {
  if (status === "stopped" || !baseline.total) return null;
  const reasons = ["A model judged each answer against production's, and no person has yet checked its verdicts on this task's calls."];
  if (baseline.total < SCREEN_INPUTS + MIN_CONFIRM) reasons.push(`The verdict rests on ${plural(baseline.total, "stored call")}, so one call can decide it.`);
  return { level: reasons.length > 1 ? "low" : "medium", reasons, next: null };
}

/** What the run rests on, for the result's "Based on" lines. */
export const productionBasedOn = (summary: ProductionSummary): string[] => [
  `Cases: ${plural(summary.replayable, "stored production call")} of this task, sent again to each model (${summary.method})`,
  `Grader: a judge from another model family than the two it compares, asked which answer is better in both orders, with the current model's own rerun as the bar`,
];
