// Model selection on a task's real traffic. How OpenMerit decides which model a task should run is
// expected to change as better approaches are found, so it sits behind one small interface: a
// `SelectionMethod` takes the task's stored inputs, the current model and the candidates, and returns
// a pick with its evidence. Methods do their model work through a `Bench` (send an input to a model,
// compare two answers), so a method can be swapped, or two compared on the same task, without touching
// the job that runs it or the traces it reads.
import type { Answer } from "../traces/replay.ts";
import type { StoredCall } from "../traces/types.ts";
import { pairwiseJudge } from "./pairwise.ts";

export type { Answer };

/** A model a task could run: where it runs, its list price and capability score when known, and its maker, for judge choice. */
export interface Option { model: string; endpoint: string; eci: number | null; price: number | null; family: string }

/** One stored production call to measure on, with the answer production gave. */
export interface Input { id: string; call: StoredCall; production: Answer }

/** How two answers to one input compare: `a` or `b` is better, or they are as good as each other. */
export type Preference = "a" | "b" | "same";

/** A model's answer to one input, or why there is none. `unavailable`: the model cannot run this kind of call at all, so it is untested, not failed. */
export type Attempt = { ok: true; answer: Answer; costUsd: number } | { ok: false; reason: string; unavailable: boolean; costUsd: number };

export interface Bench {
  /** Sends `input` to `option` once, metered under `key`, which must be new for every send. */
  answer(input: Input, option: Option, key: string): Promise<Attempt>;
  /** Asks `judge` which answer is better for `input`, in the order given; `preference` is null when it gave no usable verdict. */
  compare(input: Input, a: Answer, b: Answer, judge: Option, key: string): Promise<{ preference: Preference | null; costUsd: number }>;
}

export interface SelectionInput {
  task: { name: string; description?: string };
  current: Option;
  /** Models the task may switch to; a method decides which it tries and in what order. */
  candidates: readonly Option[];
  inputs: readonly Input[];
  /** Models that may judge, strongest first; a method avoids one from the family it judges. */
  judges: readonly Option[];
  /** What the task's owner said "better" means, from calibration; added to every comparison. */
  instructions?: readonly string[];
  bench: Bench;
  /** Prefixes every metered key, such as the job's ID. */
  key: string;
}

/**
 * How one input came out for a candidate against the current model. `contested`: the judge's verdict
 * flipped with the order, so a person should look. `unjudged`: the judge gave no usable verdict.
 * `failed`: the candidate gave no answer.
 */
export type Verdict = "same" | "better" | "worse" | "contested" | "unjudged" | "failed";

export interface Trial {
  candidate: Option;
  stage: "screen" | "confirm";
  /** The model that judged this round: one from neither compared family when the judges include one. */
  judge: Option;
  passed: boolean;
  /** Inputs the candidate lost, against those the current model's rerun lost to its own production answers on the same inputs (the noise floor). */
  losses: number;
  floor: number;
  /** Inputs the pass rule counted: those the current model answered again. */
  counted: number;
  /** What the candidate's answers in this round cost per input sent, from what the endpoint reported; null when none was sent. */
  costPerInputUsd: number | null;
  /** Every input's verdict; one the judge decided keeps the candidate's answer, shortened, for a person to read. */
  verdicts: { inputId: string; verdict: Verdict; reason?: string; answer?: string }[];
}

export interface SelectionResult {
  method: string;
  /** `switch`: `pick` held up on the screen and the confirm round. `keep_current`: no candidate did. `too_few_inputs`: not enough replayable inputs to measure on. */
  outcome: "switch" | "keep_current" | "too_few_inputs";
  pick: Option | null;
  trials: Trial[];
  /** Candidates that could not run these inputs at all. */
  unavailable: { candidate: Option; reason: string }[];
  /** Inputs the result rests on, and what the method's model calls cost. */
  evidence: { inputs: number; screened: number; confirmed: number };
  /** What the current model's reruns cost per input, as a candidate's cost is measured; null when it was not rerun. */
  currentCostPerInputUsd: number | null;
  /** Why the method stopped before it decided: the ledger refused a call, or the current model cannot run these inputs again. */
  stopped: "budget" | "current_unavailable" | null;
  spentUsd: number;
  notes: string[];
}

export interface SelectionMethod {
  /** Stable name, recorded with every result, such as `pairwise-judge-v1`. */
  id: string;
  select(input: SelectionInput): Promise<SelectionResult>;
}

/** The methods a job can run, by ID. The first is the default. */
export const METHODS: readonly SelectionMethod[] = [pairwiseJudge];
export const methodFor = (id?: string | null): SelectionMethod => METHODS.find(method => method.id === id) ?? METHODS[0]!;

export { judgeAnswer, judgeFor, MATCHES, pairwiseJudge, shownAnswer, SCREEN_INPUTS, CONFIRM_INPUTS, MIN_CONFIRM, MAX_TRIES, sameAnswer } from "./pairwise.ts";
export { traceBench, replayableInputs, readPreference, describeInput, COMPARE_SYSTEM } from "./bench.ts";
