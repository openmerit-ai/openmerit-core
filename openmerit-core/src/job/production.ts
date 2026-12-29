// A run on the task's production calls. When the trace store keeps enough of the task's single calls,
// the job measures the cheaper models on them with a selection method (src/selection) in place of an
// eval it writes, and reports that method's pick. Otherwise it says why, and the job measures on an eval.
import { createHash } from "node:crypto";
import type { Ledger } from "../engine/ledger.ts";
import { PAIR_HINT, PAIR_OPTIONS, type Agreement, type GradeQuestion, type PairChoice } from "../eval/loop.ts";
import type { ModelClient } from "../ranking/clients.ts";
import type { TaskBundle } from "../ranking/index.ts";
import { describeInput, judgeAnswer, judgeFor, MATCHES, MIN_CONFIRM, methodFor, replayableInputs, SCREEN_INPUTS, shownAnswer, traceBench, type Bench, type Input, type Option as SelectionOption, type SelectionResult, type Trial, type Verdict } from "../selection/index.ts";
import type { Scope, TraceStore } from "../traces/store.ts";
import type { StoredCall } from "../traces/types.ts";
import type { EvalGrade } from "./workflow.ts";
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
  /** How the judge compared with a person: on the pairs they graded in this run, or on the task's kept pairs, judged again. Absent when nobody has graded. */
  calibration?: Calibration;
}

/** A person's check of the judge: how often a call it counted as lost was one they graded lost, and the reverse; `missedOnPick` counts the pick's calls they graded worse that it did not; `instructions` is how many of their notes the judge read. */
export interface Calibration { source: "this_run" | "kept"; agreement: Agreement; missedOnPick: number; instructions: number }

/** One stored call and two answers for a person to compare: production's and a candidate's, with what the judge decided. */
export interface CalibrationPair { inputId: string; model: string; endpoint: string; judged: Verdict; input: string; production: string; candidate: string }

/** What the read found, beside the method's result. */
export interface ProductionRead { runs: number; replayable: number; refused: number; multiCall: number }

export type ProductionOutcome =
  | { kind: "eval"; notice: string | null }
  | { kind: "measured"; selection: SelectionResult; read: ProductionRead; pairs: CalibrationPair[] };

/** Pairs a person grades to check the judge, from the calls it ruled on. */
export const CALIBRATION_PAIRS = 10;
/** The fewest pairs worth asking about: fewer cannot show how often the judge agrees. */
export const MIN_CALIBRATION_PAIRS = 5;
/** The share of a person's pairs the judge must agree with before its verdicts are trusted. */
export const CALIBRATION_AGREEMENT = 0.9;
/** The order a person sees what the judge ruled on: its uncertain and deciding verdicts first. */
const ASK_FIRST: readonly Verdict[] = ["worse", "better", "same"];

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
  /** What the task's owner said matters, from their calibration notes; the judge reads them with every comparison. */
  instructions?: readonly string[];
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
  const method = methodFor(), instructions = input.instructions?.length ? { instructions: input.instructions } : {};
  const selection = await method.select({
    task: { name: bundle.task, ...(bundle.description ? { description: bundle.description } : {}) }, current, inputs, judges, ...instructions,
    candidates: [...pool.ranked, ...pool.unplaced].map(selectionOption),
    bench: traceBench({ client: input.client, ledger: input.ledger, task: { name: bundle.task, ...(bundle.description ? { description: bundle.description } : {}) }, ...instructions, ...(input.signal ? { signal: input.signal } : {}) }),
    key: input.key,
  });
  if (selection.stopped === "current_unavailable") return { kind: "eval", notice: `${selection.notes.at(-1) ?? `${current.model} cannot be sent the stored calls again`}, so this run measured on an eval.` };
  const pairs = calibrationPairs(selection, inputs);
  const clip = (text: string) => (text.length > ANSWER_CHARS ? `${text.slice(0, ANSWER_CHARS - 1)}…` : text);
  for (const trial of selection.trials) {
    trial.verdicts = trial.verdicts.map(({ answer, ...item }) => (READ.has(item.verdict) && answer !== undefined ? { ...item, answer: clip(answer) } : item));
  }
  return { kind: "measured", selection, read: { runs: runs.length, replayable: inputs.length, refused: refused.length, multiCall }, pairs };
}

/**
 * Up to CALIBRATION_PAIRS calls the judge ruled on, each once, with production's answer and the candidate's: the
 * pick's first, then the other candidates', lost before won before same, so a person checks the verdicts that decided
 * the run. Calls whose answers matched without a judge, or that the judge contested, are left out: they check nothing.
 */
export function calibrationPairs(selection: SelectionResult, inputs: readonly Input[]): CalibrationPair[] {
  const byId = new Map(inputs.map(item => [item.id, item]));
  const pickAt = selection.pick ? `${selection.pick.endpoint}/${selection.pick.model}` : null;
  const ruled = selection.trials.flatMap(trial => trial.verdicts.flatMap(item => {
    const stored = byId.get(item.inputId);
    return stored && item.answer !== undefined && ASK_FIRST.includes(item.verdict) ? [{ trial, item, stored, pick: `${trial.candidate.endpoint}/${trial.candidate.model}` === pickAt }] : [];
  }));
  ruled.sort((x, y) => Number(y.pick) - Number(x.pick) || ASK_FIRST.indexOf(x.item.verdict) - ASK_FIRST.indexOf(y.item.verdict));
  const seen = new Set<string>(), pairs: CalibrationPair[] = [];
  for (const { trial, item, stored } of ruled) {
    if (seen.has(item.inputId) || pairs.length >= CALIBRATION_PAIRS) continue;
    seen.add(item.inputId);
    pairs.push({ inputId: item.inputId, model: trial.candidate.model, endpoint: trial.candidate.endpoint, judged: item.verdict, input: describeInput(stored).slice(-2000), production: shownAnswer(stored.production), candidate: item.answer! });
  }
  return pairs;
}

/** Which side a pair's candidate answer is shown on: fixed by the seed and the call, so a replay asks the same. */
const candidateSide = (seed: string, inputId: string): "A" | "B" => (createHash("sha256").update(`${seed}|${inputId}`).digest()[0]! % 2 ? "A" : "B");
const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40) || "task";

/** One blind question per pair, in the shape the app and `openmerit_answer` take for grading, with the models left out. */
export function calibrationQuestions(bundle: Pick<TaskBundle, "task" | "description">, pairs: readonly CalibrationPair[], seed: string): GradeQuestion[] {
  return pairs.map((pair, index) => {
    const side = candidateSide(seed, pair.inputId);
    const answers = side === "A" ? [pair.candidate, pair.production] : [pair.production, pair.candidate];
    const card = {
      kind: "trace", caseId: pair.inputId, writtenBy: "a recording" as const, task: bundle.description?.trim() || bundle.task, input: pair.input, checks: [],
      answers: (["A", "B"] as const).map((label, at) => ({ side: label, steps: [], output: answers[at]! })),
    };
    return {
      // `grade_` IDs are grades: a coding agent's answer to them is held for the person to confirm.
      id: `grade_${slug(bundle.task)}_calibrate_${index + 1}`, kind: "choice", prompt: `${bundle.task}, production call ${index + 1} of ${pairs.length}: which answers are right?`,
      detail: [`A call your application made, sent again to another model`, `Task: ${card.task}`, `Input:\n${pair.input}`, `Answer A:\n${answers[0]}`, `Answer B:\n${answers[1]}`].join("\n"),
      options: PAIR_OPTIONS, hint: PAIR_HINT, card,
    };
  });
}

/**
 * Whether a person's choice says the candidate lost: they found production's answer right and the candidate's wrong.
 * Null when they could not tell or found both wrong, which says nothing about which is worse.
 */
const personLost = (choice: PairChoice, side: "A" | "B"): boolean | null =>
  choice === "unsure" || choice === "neither" ? null : choice === (side === "A" ? "only_b" : "only_a");

/**
 * How the judge's verdicts compare with a person's on the pairs they graded: a call counts as lost when the judge found it
 * worse in both orders. Calls the judge contested (its verdict followed the order shown) or could not judge count for nothing.
 */
export function calibrationAgreement(pairs: readonly { judged: Verdict; lost: boolean | null; pick: boolean }[]): { agreement: Agreement; missedOnPick: number } {
  const agreement: Agreement = { agreed: 0, total: 0, falsePass: 0, falseFail: 0 };
  let missedOnPick = 0;
  for (const pair of pairs) {
    if (pair.lost === null || pair.judged === "unjudged" || pair.judged === "failed" || pair.judged === "contested") continue;
    const judgeLost = pair.judged === "worse";
    agreement.total += 1;
    if (judgeLost === pair.lost) agreement.agreed += 1;
    else if (pair.lost) { agreement.falsePass += 1; if (pair.pick) missedOnPick += 1; }
    else agreement.falseFail += 1;
  }
  return { agreement, missedOnPick };
}

/**
 * This run's calibration: each graded pair against the judge's verdict, and the task's grades to keep, two per pair
 * (production's answer as the current model's, the candidate's), keyed `call:<id>` so later runs can judge them again.
 */
export function gradedCalibration(input: { pairs: readonly CalibrationPair[]; grades: Readonly<Record<string, { choice: PairChoice; note?: string }>>; questions: readonly GradeQuestion[]; seed: string; current: string; pick: SelectionOption | null; by: string | null; instructions: number }): { calibration: Calibration; keep: EvalGrade[] } {
  const keep: EvalGrade[] = [], judged: { judged: Verdict; lost: boolean | null; pick: boolean }[] = [];
  input.pairs.forEach((pair, index) => {
    const grade = input.grades[input.questions[index]!.id];
    if (!grade) return;
    const side = candidateSide(input.seed, pair.inputId), lost = personLost(grade.choice, side);
    judged.push({ judged: pair.judged, lost, pick: !!input.pick && input.pick.model === pair.model && input.pick.endpoint === pair.endpoint });
    if (grade.choice === "unsure") return;
    const right = { both: [true, true], only_a: [true, false], only_b: [false, true], neither: [false, false] }[grade.choice];
    const candidateRight = right[side === "A" ? 0 : 1]!, productionRight = right[side === "A" ? 1 : 0]!;
    const base = { caseKey: `call:${pair.inputId}`, caseId: pair.inputId, toolCalls: [], ...(grade.note ? { note: grade.note } : {}), by: input.by };
    keep.push({ ...base, model: input.current, role: "current", output: pair.production, verdict: productionRight ? "good" : "bad" });
    keep.push({ ...base, model: pair.model, role: "candidate", output: pair.candidate, verdict: candidateRight ? "good" : "bad" });
  });
  const { agreement, missedOnPick } = calibrationAgreement(judged);
  return { calibration: { source: "this_run", agreement, missedOnPick, instructions: input.instructions }, keep };
}

/** The task's kept calibration grades, and the notes in them the judge reads, newest last, at most 10. */
export function keptCalibration(grades: readonly EvalGrade[]): { grades: EvalGrade[]; instructions: string[] } {
  const kept = grades.filter(grade => grade.caseKey.startsWith("call:"));
  const notes = [...new Set(kept.filter(grade => grade.role === "candidate" && grade.note).map(grade => grade.note!.trim().slice(0, 300)))].slice(-10);
  return { grades: kept, instructions: notes };
}

/**
 * The judge, as this run uses it, on the task's kept pairs: each call read again from the store (one past retention is
 * left out) and judged in both orders, against the person's grades. The calibration is null when no kept pair could be
 * judged; `readable` counts the kept pairs whose call the store still has, and `gone` lists the caseKeys of the others.
 */
export async function recheckCalibration(input: { grades: readonly EvalGrade[]; store: Pick<TraceStore, "span">; scope: Scope; bench: Bench; judges: readonly SelectionOption[]; current: SelectionOption; pick: SelectionOption | null; key: string; instructions: number }): Promise<{ calibration: Calibration | null; costUsd: number; readable: number; gone: string[] }> {
  const byCall = new Map<string, { production?: EvalGrade; candidate?: EvalGrade }>();
  for (const grade of input.grades) byCall.set(grade.caseId, { ...byCall.get(grade.caseId), [grade.role === "current" ? "production" : "candidate"]: grade });
  const judged: { judged: Verdict; lost: boolean | null; pick: boolean }[] = [];
  let costUsd = 0, readable = 0;
  const gone: string[] = [];
  for (const [callId, { production, candidate }] of byCall) {
    if (!production || !candidate) continue;
    const span = await input.store.span(input.scope, callId);
    if (!span || !("gen_ai.input.messages" in span.attributes)) { gone.push(production.caseKey); continue; }
    readable += 1;
    const item: Input = { id: callId, call: span as StoredCall, production: { text: production.output, toolCalls: [] } };
    const model: SelectionOption = { model: candidate.model, endpoint: "openrouter", eci: null, price: null, family: (candidate.model.split("/")[0] ?? candidate.model).toLowerCase() };
    const outcome = await judgeAnswer(input.bench, item, { text: candidate.output, toolCalls: [] }, judgeFor(input.judges, [model, input.current]), `${input.key}/${callId}`);
    costUsd += outcome.costUsd;
    const lost = candidate.verdict === "bad" && production.verdict === "bad" ? null : candidate.verdict === "bad" && production.verdict === "good";
    judged.push({ judged: outcome.verdict, lost, pick: input.pick?.model === candidate.model });
  }
  if (!judged.length) return { calibration: null, costUsd, readable, gone };
  const { agreement, missedOnPick } = calibrationAgreement(judged);
  return { calibration: { source: "kept", agreement, missedOnPick, instructions: input.instructions }, costUsd, readable, gone };
}

/** The result's record of a run on production calls. */
export function productionSummary(selection: SelectionResult, read: ProductionRead, calibration: Calibration | null = null): ProductionSummary {
  return {
    method: selection.method, ...read, notes: selection.notes, ...(calibration ? { calibration } : {}),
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
 * How far a run on production calls can be trusted. The calls are real, so what limits it is the judge: whether a
 * person checked it on this task and how often it agreed with them, whether they found the pick worse where it did
 * not, and how many calls the pick or the last round rests on. A pick they found worse, or two limits, make it low.
 */
export function productionConfidence(status: JobResult["status"], baseline: MeasuredModel, calibration: Calibration | null = null, selection?: SelectionResult): Confidence | null {
  if (status === "stopped" || !baseline.total) return null;
  const reasons: string[] = [];
  let next: string | null = null;
  const agreement = calibration?.agreement;
  if (calibration?.missedOnPick) reasons.push(`You graded the pick's answer worse than production's on ${plural(calibration.missedOnPick, "call")} the judge counted as no worse.`);
  // Calls the judge ruled on, which a person could check; a cheaper model that gave production's answer word for word needs no judge.
  const verdicts = selection?.trials.flatMap(trial => trial.verdicts) ?? [];
  // By reason, not answer: the run's record drops the answer of every verdict a person need not read, judged "same" ones included.
  const calls = (keep: (item: Trial["verdicts"][number]) => boolean) => new Set(verdicts.filter(keep).map(item => item.inputId)).size;
  const decided = calls(item => ASK_FIRST.includes(item.verdict) && item.reason !== MATCHES);
  const copied = calls(item => item.reason === MATCHES);
  if (!agreement?.total && copied && decided < MIN_CALIBRATION_PAIRS) {
    reasons.push(`The cheaper models gave production's answer word for word on ${plural(copied, "call")}, the strongest evidence a call gives; the judge decided only ${plural(decided, "call")}, too few for a person to check it.`);
  } else if (!agreement || agreement.total < MIN_CALIBRATION_PAIRS) {
    reasons.push(agreement?.total
      ? `A model judged each answer against production's, and a person's grades checked it on only ${plural(agreement.total, "call")} it decided; it needs ${MIN_CALIBRATION_PAIRS}.`
      : "A model judged each answer against production's, and no person has yet checked its verdicts on this task's calls.");
    next = "Grade the pairs of answers a run on this task asks about, so a person checks the judge.";
  } else if (agreement.agreed < agreement.total * CALIBRATION_AGREEMENT) {
    reasons.push(`The judge agreed with your grades on ${agreement.agreed} of ${agreement.total} calls, under ${Math.round(CALIBRATION_AGREEMENT * 100)}%.`);
    next = "Add a note to your grades saying what makes an answer right, which the judge reads in later runs.";
  }
  if (baseline.total < SCREEN_INPUTS + MIN_CONFIRM) reasons.push(`The verdict rests on ${plural(baseline.total, "stored call")}, so one call can decide it.`);
  const level = calibration?.missedOnPick || reasons.length > 1 ? "low" : reasons.length ? "medium" : "high";
  return { level, reasons, next };
}

/** What the run rests on, for the result's "Based on" lines. */
export const productionBasedOn = (summary: ProductionSummary): string[] => [
  `Cases: ${plural(summary.replayable, "stored production call")} of this task, sent again to each model (${summary.method})`,
  `Grader: a judge from another model family than the two it compares, asked which answer is better in both orders, with the current model's own rerun as the bar`,
];
