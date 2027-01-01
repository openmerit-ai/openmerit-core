// The task job: one task's measurement as a Rivet workflow, the same in every host.
//
//   Source ▶ Cases (label check: wait for answers) ▶ Eval ▶ Models ▶ Ranking, or Try this model ⇄ pair grading ▶ Agent eval ▶ Action
//
// Every step is recorded, so a crash or a deploy resumes at the first unfinished step, and a job that
// waits on a question sleeps on its queue until the answers arrive. Each measure call is its own step.
// Rivet runs a step again when its result was not recorded, so model calls are not exactly-once, but
// each one reserves and settles under a key made of the job, the step, the candidate and the case
// (openmerit/ranking's `createMeasure` keys): a replayed step finds its keys in the host's ledger and
// counts no spend twice.
//
// A host runs it with `runTaskJob(ctx, host)` from its workflow actor: the cloud's job actor, with its
// account, task and catalogue actors behind `JobHost`. Endpoint keys reach the job from the host and
// stay in this process's memory; they are never in step results or workflow state, which are on disk.
//
// This module imports nothing from @rivet-dev/workflows but `Loop`, whose results are plain objects: a
// host and openmerit-core may load different copies of the package, so the workflow context is typed
// structurally and step failures are told apart by their names.
import { createHash } from "node:crypto";
import { Loop } from "@rivet-dev/workflows";
import { applyLabelCheck, BudgetRefused, callCost, caseKind, checksBasedOn, completeWith, createClient, createMeasure, flow, graderFor, needsJudge, invalidCases, labelCheck, LABEL_CHECK_QUESTION, shortfallNote, writeCases, WRITTEN_CASES, type Case, type Complete, type EndpointConfig, type MeasureResult, type TaskBundle } from "../ranking/index.ts";
import { approvalQuestion, basedOn, baselineResult, byKind, CandidateUnavailable, catalogueIndex, CHALLENGERS, checkAgent, DEFAULT_REPEATS, EndChallengers, evaluateTask, stableSample, ungradableNotice, FINALISTS, floorNote, mergeEvidence, modelResult, newProgress, redact, SAMPLE_SIZE, score, SMALL_EVAL, strongest, taskResult, tryOrder, TRY_MODELS, type AgentRun, type Evaluated, type Catalogue, type CatalogueModel, type Funding, type Ledger, type ModelResult, type ReserveResult, type ResolvedGuardrails, type Settlement, settledUsd } from "../engine/index.ts";
import { agentBundle, caseEvidence } from "../connectors/agent-bundle.ts";
import { evalEvidence } from "../connectors/eval-command.ts";
import { EvalProxy, retryable } from "../eval/proxy.ts";
import { runEval } from "../eval/runner.ts";
import type { Harness } from "../harness/harness.ts";
import { agreementOf, beforeAndAfter, PAIRS, criteriaOf, disagrees, gradesOf, pairQuestions, pickPairs, readPairGrade, type Agreement, type CaseAnswer, type Pair, type PairCard, type PairChoice, type Sample, type SampleGrade, sampleOf } from "../eval/loop.ts";
import { buildPool, OPENROUTER, regionNotice, type EndpointInfo, type Option, type Pool, type Provisional } from "./pool.ts";
import { calibrationQuestions, gradedCalibration, keptCalibration, measureOnProduction, MIN_CALIBRATION_PAIRS, poolFor, productionBasedOn, productionConfidence, productionModels, productionStatus, productionSummary, recheckCalibration, selectionOption, type Calibration, type ProductionOutcome } from "./production.ts";
import { traceBench } from "../selection/index.ts";
import type { TraceStore } from "../traces/store.ts";
import { confidenceOf, paybackCalls, proposeEdit, renderMarkdown, type AgentEvalSummary, type Fix, type JobResult, type MeasuredModel } from "./report.ts";

/** The words a refusal for the job's own budget contains, which the fix for it looks for. */
export const JOB_BUDGET = "budget for this job";

/**
 * The part of a task's spec its eval owns, which the app edits: what the judge checks each case on.
 * A job runs the bundle the coding agent sent with these fields replaced by the eval's.
 */
export type EvalSpec = Pick<TaskBundle, "description" | "input" | "steps" | "criteria" | "guardrails">;
/**
 * Who wrote the accepted eval: OpenMerit's case writer, a member's subscription or the coding agent's examples alone (each by a first run),
 * a person in the app, or a person grading a run's answers, after OpenMerit wrote it again from any grades that disagreed.
 */
export type EvalSource = "openmerit" | "chatgpt" | "harness" | "examples" | "app" | "grading";
/** What a model must meet: the current model's score, or the eval's checks once a person marked the current model's own answers wrong. */
export type EvalBar = "current" | "criteria";
/**
 * An answer a person graded, kept with the task across rounds, runs and eval versions: its case (caseKey, by its input, and the
 * case's ID when it was graded), the model and its role then, what it answered, the verdict and note, and who graded it.
 */
export interface EvalGrade { caseKey: string; caseId: string; model: string; role: Sample["role"]; output: string; toolCalls: { name: string; arguments: string }[]; verdict: "good" | "bad"; note?: string; by: string | null }
export const specOf = (bundle: TaskBundle): EvalSpec => Object.fromEntries((["description", "input", "steps", "criteria", "guardrails"] as const).filter(key => bundle[key] !== undefined).map(key => [key, bundle[key]])) as EvalSpec;

/** The project of tasks and jobs recorded before projects, and of a coding agent's call that names none. */
export const DEFAULT_PROJECT = "default";
/** A task's ID: one per project, environment and task name, the same whichever job or host sees it. The default project's leave the project out, as before projects. */
export const taskIdFor = (projectId: string, environment: string, task: string) =>
  `t_${createHash("sha256").update(projectId === DEFAULT_PROJECT ? `${environment}\0${task}` : `${projectId}\0${environment}\0${task}`).digest("hex").slice(0, 16)}`;

/** Redacts every string in a bundle (or any JSON value): secrets the coding agent pasted never reach a model or the disk. */
export function redactBundle<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map(item => redactBundle(item)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactBundle(item)])) as T;
  return value;
}

/** The `questions` and `answers` shape openmerit_scout uses. */
export type Answer = string | string[] | boolean | number;
export type Answers = Record<string, Answer>;
export interface Question {
  id: string;
  kind: "choice" | "multi" | "confirm" | "text";
  prompt: string;
  detail?: string;
  options?: { value: string; label: string; detail?: string }[];
  default?: Answer;
  hint?: string;
  /** A grade question's card: the task, the input and the checks once, then two answers to grade with one click (openmerit/eval's `PairCard`). */
  card?: PairCard;
}

/** A tool result's text, as a Pi transcript holds it. */
const toolText = (content: unknown): string => (Array.isArray(content) ? content.map(part => (part && typeof part === "object" && typeof part.text === "string" ? part.text : "")).join("") : typeof content === "string" ? content : "");

/** Where a job was started: app.openmerit.ai, an MCP tool call, or a task's watch. */
export type JobTrigger = "app" | "mcp" | "watch";

export interface JobInput {
  accountId: string;
  /** The task's project; absent on jobs started before projects, which are in the default project. */
  projectId?: string;
  taskId: string;
  environment: string;
  agent: string | null;
  bundle: TaskBundle;
  kind: "run" | "watch";
  /** Absent on jobs started before it was recorded: those are watch jobs or MCP runs, by kind. */
  trigger?: JobTrigger;
  /** The Clerk user who started the job; null for a watch job, and absent on jobs started before it was recorded. */
  userId?: string | null;
  provisional: Provisional;
  createdAt: string;
}

export type JobStatus = "queued" | "running" | "needs_input" | "done" | "failed" | "stopped";

export interface JobState {
  input: JobInput;
  status: JobStatus;
  /** `grading`: a person compares pairs of answers (Try this model). */
  phase: "source" | "cases" | "label_check" | "models" | "ranking" | "grading" | "agent_eval" | "action" | "done";
  questions: Question[];
  notices: string[];
  /** Fixes for notices recorded in steps; the result adds those of its last stages. Absent from jobs started before them. */
  fixes?: Fix[];
  progress: { measured: number; planned: number | null };
  /** The measure step running now, case by case, for the app's live view; null between steps and once the job ends. Absent from jobs started before it. */
  live?: LiveProgress | null;
  /** When the first measure step started, to estimate the time left. */
  measuringSince?: string | null;
  result: JobResult | null;
  error: string | null;
  updatedAt: string;
}

export interface JobView extends Omit<JobState, "input"> { jobId: string; taskId: string; task: string; provisional: Provisional; createdAt: string }

/** The candidate a measure step runs, its pass rate after each case so far, and the current model's pass rate on the same cases. */
export interface LiveProgress {
  model: string;
  endpoint: string;
  /** The current model and its pass rate, 0 to 100, over its runs so far; null while it is the one measured. */
  baseline: { model: string; rate: number } | null;
  done: number;
  total: number;
  passes: number;
  /** Pass rate so far, 0 to 100, after each case; time is Unix seconds. */
  history: { time: number; rate: number }[];
  minutesLeft: number | null;
}

/** The answers queue's message. `by` is the user who sent the answers, when the sender knows it: a grade's author. */
/**
 * A task's own eval command, which a self-hosted server runs on its machine to measure each model (README
 * "Eval contract"): the customer's eval decides pass or fail per item, with its own threshold. root is the
 * repository's absolute path, and cwd is relative to it.
 */
export interface EvalCommandSpec { command: string; root: string; cwd?: string; env?: Record<string, string>; threshold?: number | null; timeoutMs?: number }

/** The server's own settings and secrets, which an eval command does not get. Its other environment passes through, as in Scout. */
const SERVER_ENV = /^(OPENMERIT_|RIVET|CLERK_|STRIPE_|POSTHOG_|OPENROUTER_|OPENAI_|ANTHROPIC_)/;

export interface AnswersMessage { answers: Answers; by?: string | null }

/** The step context the job uses: a host's @rivet-dev/workflows step context has these and more. */
export interface JobStepContext {
  readonly state: JobState;
  readonly abortSignal: AbortSignal;
  waitUntil(promise: Promise<void>): void;
}
interface StepConfig<S, T> { name: string; timeout?: number; maxRetries?: number; run: (s: S) => Promise<T> }
type LoopResult<T, R> = { continue: true; state: T } | { break: true; value: R };
/** The workflow context the job uses, in a loop's iterations as well. */
export interface JobLoopContext<S> {
  step<T>(name: string, run: (s: S) => Promise<T>): Promise<T>;
  step<T>(config: StepConfig<S, T>): Promise<T>;
  readonly queue: { next(name: string, options: { names: ["answers"] }): Promise<{ body: AnswersMessage }> };
}
export interface JobContext<S> extends JobLoopContext<S> {
  readonly key: readonly string[];
  loop<T, R>(config: { name: string; state: T; run: (loop: JobLoopContext<S>, state: T) => Promise<LoopResult<T, R>> }): Promise<R>;
  getVersion(name: string, latest: number): Promise<number>;
  /** Marks a step an older version of the job recorded, and this one no longer takes, as visited, so its replay does not diverge. */
  removed(name: string, originalType: "step"): Promise<void>;
}

/** The account's side of a job: its guardrails, eval, endpoints, ledger and records. */
export interface JobAccount {
  resolveGuardrails(input: { projectId?: string; environment: string; agent?: string | null; taskId?: string }): Promise<ResolvedGuardrails>;
  jobUpdate(input: { jobId: string; status: string; budgetUsd?: number; capOpenmeritUsd?: number | null; capCustomerUsd?: number | null; measured?: boolean }): Promise<void>;
  /** The task's confirmed eval command, which a self-hosted server runs to measure; null when it has none. */
  evalCommandFor(taskId: string): Promise<EvalCommandSpec | null>;
  /** The task's accepted eval, which the job runs on unchanged; null before it has one. */
  evalFor(taskId: string): Promise<{ version: number; spec: EvalSpec; cases: Case[]; bar: EvalBar } | null>;
  /** Accepts a first run's eval as version 1; returns the version the job ran on. */
  acceptFirstEval(input: { taskId: string; bundle: TaskBundle; spec: EvalSpec; cases: Case[]; source: EvalSource; by: string | null; bar?: EvalBar }): Promise<number>;
  /** A changed task's draft, which a run grades before any search; null when the task has none. */
  changedDraftFor(taskId: string): Promise<{ version: number; spec: EvalSpec; cases: Case[]; bar: EvalBar } | null>;
  /** Accepts a changed task's draft, as a run graded it, as the next version; returns the version the job ran on. */
  acceptReopenedEval(input: { taskId: string; spec: EvalSpec; cases: Case[]; by: string | null; bar: EvalBar; source: EvalSource }): Promise<number>;
  /** Accepts an accepted eval, as a run rewrote its disputed cases, as the next version; returns the version the job ran on. */
  acceptRewrittenEval(input: { taskId: string; from: number; spec: EvalSpec; cases: Case[]; by: string | null; bar: EvalBar }): Promise<number>;
  /** The task's kept grades, adding to them, and retiring those of cases, by caseKey. */
  taskGrades(taskId: string): Promise<EvalGrade[]>;
  addTaskGrades(input: { taskId: string; grades: EvalGrade[] }): Promise<void>;
  retireTaskGrades(input: { taskId: string; caseKeys: string[] }): Promise<void>;
  setJobEval(input: { jobId: string; version: number }): Promise<void>;
  /** Endpoints with their keys, which the job keeps in memory only. */
  endpointSecrets(projectId?: string): Promise<EndpointConfig[]>;
  endpointsForJob(projectId?: string): Promise<EndpointInfo[]>;
  reserve(input: { jobId: string; key: string; usd: number; funding: Funding; model?: string; endpoint?: string }): Promise<ReserveResult>;
  settle(input: { key: string; cost: Settlement }): Promise<void>;
  release(key: string): Promise<void>;
  spent(input: { jobId: string }): Promise<{ openmeritUsd: number; customerUsd: number }>;
  saveReport(input: { jobId: string; taskId: string; json: unknown; markdown: string }): Promise<void>;
}

/** The task's side: labels a person gave and written cases they approved in earlier runs, and its results. */
export interface JobTask {
  labels(): Promise<Record<string, { expected: unknown; approved: boolean }>>;
  written(): Promise<Case[] | null>;
  saveLabels(labels: Record<string, { expected: unknown; approved: boolean }>): Promise<void>;
  saveWritten(cases: Case[]): Promise<void>;
  recordResult(input: { jobId: string; status: string; result: JobResult | null }): Promise<void>;
}

/** What a host gives the job: its records, the catalogue, a member's own case writer, its settings and analytics. */
export interface JobHost<S extends JobStepContext> {
  account(s: S, accountId: string): JobAccount;
  task(s: S, accountId: string, taskId: string): JobTask;
  catalogue(s: S): Promise<Catalogue>;
  /**
   * The case writer on the user's own plan instead of OpenMerit's key: hosted, the subscription of the
   * member who started the run; self-hosted, OpenMerit Harness as `openmerit connect` set it up. Its
   * source, a sentence saying who wrote the cases, and a way to open it for a task whose answer is JSON
   * or not; `harness` also rewrites an eval from grades. Null when there is none; rejects when it cannot be used.
   */
  memberWriter(s: S, userId: string | null): Promise<{ source: EvalSource; by: (model: string) => string; open: (signal: AbortSignal, json: boolean) => Promise<{ complete: Complete; model: string; harness?: Harness }> } | null>;
  settings(): {
    config: { mode: "hosted" | "self-hosted"; appUrl: string; openrouter: { apiKey: string | null }; models: { caseWriter: string; judge: string; secondJudge: string }; limits: { defaultJobBudgetUsd: number } };
    fetch: typeof fetch;
    /** The trace store, whose stored calls of a task the job measures on when it keeps enough; null when the server keeps no traces. */
    traces: (() => Promise<{ store: Pick<TraceStore, "runs" | "span"> } | null>) | null;
    /** Runs an agent end to end on its agent cases; null when the agent has no eval. */
    agentEval: (input: { accountId: string; environment: string; agent: string }) => ((assignment: ReadonlyMap<string, { model: string; endpoint: string }>) => Promise<AgentRun>) | null;
  };
  /** The job ended: called once, on the transition from a live status to a terminal one. */
  completed(s: S, status: "done" | "stopped" | "failed"): void;
}

/** A measure step's outcome. A run Try this model keeps also has its answers, redacted, for the pairs and the before and after. */
type Measured = ({ kind: "ok"; answers?: CaseAnswer[] } & MeasureResult) | { kind: "unavailable" | "refused" | "error"; reason: string };

/**
 * Retries for the steps that call models. @rivet-dev/workflows counts a step that the actor's stop
 * aborts, as on a deploy's drain, as a failed attempt; with no retries that one abort exhausts the
 * step and the workflow stays failed. These steps return their own failures as values, so a thrown
 * error is almost always an interruption, and the step runs again where the actor moves, reusing its
 * `<job>/<step>` ledger keys.
 */
const INTERRUPTIONS = 5;

/** A fix before it is tied to its notice's text. */
type FixFor = Fix extends infer F ? F extends Fix ? Omit<F, "notice"> : never : never;

/** Ends the job early; caught by the workflow, which records why and what fixes it. */
class JobStop extends Error {
  readonly status: "done" | "stopped" | "failed";
  readonly resultStatus: JobResult["status"] | null;
  readonly fix: FixFor | null;
  constructor(status: "done" | "stopped" | "failed", resultStatus: JobResult["status"] | null, message: string, fix: FixFor | null = null) { super(message); this.status = status; this.resultStatus = resultStatus; this.fix = fix; }
}

/** Endpoints with their keys, by job, in this process only. */
const endpointKeys = new Map<string, Promise<EndpointConfig[]>>();
/** Drops a job's endpoint keys from memory, as when its actor is destroyed. */
export const forgetJob = (jobId: string) => { endpointKeys.delete(jobId); };

function keysFor(jobId: string, account: JobAccount, projectId: string): Promise<EndpointConfig[]> {
  let keys = endpointKeys.get(jobId);
  if (!keys) {
    keys = account.endpointSecrets(projectId).catch((error: unknown) => { endpointKeys.delete(jobId); throw error; });
    endpointKeys.set(jobId, keys);
  }
  return keys;
}

/** The account's ledger for one job. Keys come from openmerit/ranking and already start with the job ID. */
const jobLedger = (account: JobAccount, jobId: string): Ledger => ({
  reserve: reservation => account.reserve({ ...reservation, jobId }),
  settle: (key, cost) => account.settle({ key, cost }),
  release: key => account.release(key),
  spent: async () => { const spent = await account.spent({ jobId }); return { openmeritUsd: spent.openmeritUsd, customerUsd: spent.customerUsd }; },
});

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
/** The key a case's label is saved under in the task, so a later run need not ask again. */
export const caseKey = (input: Record<string, string>) => hash(Object.entries(input).sort(([a], [b]) => a.localeCompare(b)));


const labeled = (item: Case) => item.expected !== undefined && item.approved !== false;
const show = (input: Record<string, string>) => Object.entries(input).map(([name, value]) => `${name}: ${value.length > 400 ? `${value.slice(0, 400)}…` : value}`).join("\n");

/** Written cases the user has not yet confirmed in the label check. */
const unchecked = (cases: readonly Case[]) => cases.filter(item => item.origin === "written" && item.approved === undefined);

/**
 * The label check: a question for each case with no answer, such as an example without one, and
 * openmerit/ranking's `label_check` for the written cases the user has not confirmed yet.
 */
export function labelQuestions(bundle: TaskBundle, cases: readonly Case[]): Question[] {
  const questions = cases.flatMap((item): Question[] => {
    if (item.approved === false || item.expected !== undefined) return [];
    const base = { id: `label_${item.id}`, prompt: `What is the correct ${bundle.output.kind === "json" ? "JSON answer" : "answer"} for case ${item.id} of ${bundle.task}?`, detail: show(item.input), hint: "Answer skip to leave this case out." };
    return [bundle.output.kind === "label"
      ? { ...base, kind: "choice", options: [...bundle.output.labels, "skip"].map(value => ({ value, label: value })) }
      : { ...base, kind: "text" }];
  });
  const check = labelCheck(bundle, unchecked(cases));
  return check ? [...questions, check] : questions;
}

/** Applies answers to the label check. Unanswered questions stay; a wrong answer is reported and asked again. */
export function applyAnswers(bundle: TaskBundle, cases: readonly Case[], answers: Answers): { cases: Case[]; problems: string[] } {
  const problems: string[] = [];
  const check = answers[LABEL_CHECK_QUESTION];
  // Ticked written cases are approved; unticked ones stay in the list as not approved, so they are neither measured nor asked about again.
  const ticked = check === undefined ? null : new Set(applyLabelCheck(unchecked(cases), check).map(item => item.id));
  const next = cases.map((item): Case => {
    const label = answers[`label_${item.id}`];
    if (label !== undefined && item.expected === undefined) {
      const text = String(label).trim();
      if (text.toLowerCase() === "skip") return { ...item, approved: false };
      if (bundle.output.kind === "label" && !bundle.output.labels.includes(text)) { problems.push(`label_${item.id}: ${text} is not one of ${bundle.output.labels.join(", ")}`); return item; }
      if (bundle.output.kind === "json") {
        try { return { ...item, expected: JSON.parse(text) as unknown, approved: true }; } catch { problems.push(`label_${item.id}: not valid JSON`); return item; }
      }
      return { ...item, expected: text, approved: true };
    }
    if (ticked && item.origin === "written" && item.approved === undefined) return { ...item, approved: ticked.has(item.id) };
    return item;
  });
  return { cases: next, problems };
}

const now = () => new Date().toISOString();

/**
 * About how many measure steps a job takes, as the CLI estimates its runs: the current model's runs,
 * the search's screens (about log₂ of the ladder, then the finalists' neighbours), the finalists' runs
 * on every case, and the challengers, every unplaced model among them, each screened and then run.
 */
export function plannedSteps(ranked: number, unplaced: number, repeats: number): number {
  const screens = Math.min(Math.ceil(Math.log2(ranked + 1)) + FINALISTS + 1, ranked);
  return repeats + screens + Math.min(FINALISTS, ranked) * repeats + (Math.min(CHALLENGERS, ranked) + unplaced) * (1 + repeats);
}

/** What a job will make, cost and take, roughly, before it spends: case runs, dollars (null when a price is unknown), the budget that caps them, and a range of minutes. */
/** `tries` is how many cheaper models a task's first run may try in turn (Try this model), each once on every case; 0 for a search. */
export interface JobEstimate { caseRuns: number; usd: number | null; budgetUsd: number; minutes: { low: number; high: number }; tries: number }

/**
 * A job's estimate from its pool before anything runs: the current model's runs, then, as the search's planned steps,
 * the finalists' and challengers' runs on every case and screens on up to SMALL_EVAL cases, or with `trying`, one run
 * on every case of each model Try this model may try; and a judge call per case run when the output needs one. A
 * case run costs callCost on its model; search candidates are priced at the pool's median. A step takes a quarter of a
 * minute to a minute.
 */
export function estimateJob(pool: Pool, bundle: TaskBundle, input: { repeats: number; budgetUsd: number; costPerCall: (model: string) => number | null; judge: string | null; trying: boolean }): JobEstimate {
  const cases = (bundle.examples ?? []).filter(example => example.expected !== undefined).length + WRITTEN_CASES;
  const ranked = pool.ranked.length, unplaced = pool.unplaced.length;
  const baselineRuns = input.repeats * cases;
  const baseline = pool.baseline ? input.costPerCall(pool.baseline.endpointModel) : null;
  const judge = input.judge === null ? 0 : input.costPerCall(input.judge);
  let candidateRuns: number, candidateUsd: number | null, steps: number;
  const tries = input.trying ? tryOrder(pool.ranked, pool.baseline?.eci ?? null).slice(0, TRY_MODELS) : [];
  if (input.trying) {
    candidateRuns = tries.length * cases;
    const prices = tries.map(option => input.costPerCall(option.endpointModel));
    candidateUsd = prices.some(price => price === null) ? null : prices.reduce((sum: number, price) => sum + price! * cases, 0);
    steps = input.repeats + tries.length;
  } else {
    const searchScreens = Math.min(Math.ceil(Math.log2(ranked + 1)) + FINALISTS + 1, ranked);
    const challengers = Math.min(CHALLENGERS, ranked) + unplaced;
    const fullRuns = (Math.min(FINALISTS, ranked) + challengers) * input.repeats;
    candidateRuns = (searchScreens + challengers) * Math.min(cases, SMALL_EVAL) + fullRuns * cases;
    const prices = [...pool.ranked, ...pool.unplaced].map(option => input.costPerCall(option.endpointModel)).filter((value): value is number => value !== null).sort((a, b) => a - b);
    const median = prices.length ? prices[Math.floor(prices.length / 2)]! : null;
    candidateUsd = median === null ? null : candidateRuns * median;
    steps = plannedSteps(ranked, unplaced, input.repeats);
  }
  const usd = baseline === null || candidateUsd === null || judge === null ? null : baselineRuns * baseline + candidateUsd + (baselineRuns + candidateRuns) * judge;
  return { caseRuns: baselineRuns + candidateRuns, usd: usd === null ? null : Math.min(usd, input.budgetUsd), budgetUsd: input.budgetUsd, minutes: { low: Math.max(1, Math.round(steps / 4)), high: Math.max(1, steps) }, tries: tries.length };
}

/** The estimate in one sentence, for the coding agent and the person it asks. */
export const estimateLine = (estimate: JobEstimate) =>
  `Measuring makes about ${estimate.caseRuns.toLocaleString("en-US")} case runs, ${estimate.usd === null ? "at a cost OpenMerit cannot estimate" : `about $${estimate.usd < 0.1 ? estimate.usd.toFixed(3) : estimate.usd.toFixed(2)}`}, never more than the $${estimate.budgetUsd.toFixed(2)} budget per job, and takes about ${estimate.minutes.low === estimate.minutes.high ? estimate.minutes.low : `${estimate.minutes.low} to ${estimate.minutes.high}`} minutes.${estimate.tries ? ` It tries up to ${estimate.tries} cheaper model${estimate.tries === 1 ? "" : "s"} in turn, and asks you to compare ${PAIRS} pairs of answers from each one that matches your current model.` : ""}`;

/** The result's pick: its figures, the saving per call against the current model, and the calls that repay `runUsd`. */
function pickOf(chosen: MeasuredModel, baseline: MeasuredModel, runUsd: number): NonNullable<JobResult["pick"]> {
  const saving = baseline.costPerCallUsd !== null && chosen.costPerCallUsd !== null ? baseline.costPerCallUsd - chosen.costPerCallUsd : null;
  return { model: chosen.model, endpoint: chosen.endpoint, endpointModel: chosen.endpointModel, passes: chosen.passes, total: chosen.total, costPerCallUsd: chosen.costPerCallUsd, savingPerCallUsd: saving, paybackCalls: paybackCalls(runUsd, saving) };
}

/** A new job's state. */
export const newJobState = (input: JobInput): JobState => ({
  input, status: "queued", phase: "source", questions: [], notices: [], progress: { measured: 0, planned: null }, result: null, error: null, updatedAt: now(),
});

/** What a job's status action shows: its state without the input. */
export function jobView(state: JobState, jobId: string): JobView {
  const { input, measuringSince: _since, ...rest } = state;
  return { ...rest, live: rest.live ?? null, jobId, taskId: input.taskId, task: input.bundle.task, provisional: input.provisional, createdAt: input.createdAt };
}

/** Runs one job, as the workflow of the host's job actor keyed by the job ID. */
export async function runTaskJob<S extends JobStepContext>(ctx: JobContext<S>, host: JobHost<S>): Promise<void> {
  const jobId = ctx.key[0]!;
  /** The report of what was measured so far, once the pool is known; a stopped or failed job saves it. */
  let partial: ((status: JobResult["status"], notices: string[], fixes: Fix[], spent: { openmeritUsd: number; customerUsd: number }) => JobResult) | null = null;
  try {

    // 1. Source: redact the bundle, resolve the task's guardrails, set the job's spend limits.
    const source = await ctx.step({
      name: "source", timeout: 60_000,
      run: async s => {
        const { input } = s.state;
        const bundle = redactBundle(input.bundle);
        const account = host.account(s, input.accountId);
        const projectId = input.projectId ?? DEFAULT_PROJECT;
        const guardrails = await account.resolveGuardrails({ projectId, environment: input.environment, agent: input.agent, taskId: input.taskId });
        const { effective } = guardrails;
        await account.jobUpdate({ jobId, status: "running", budgetUsd: effective.budgetUsd ?? host.settings().config.limits.defaultJobBudgetUsd, capOpenmeritUsd: effective.spendCapUsd ?? null, capCustomerUsd: effective.customerSpendCapUsd ?? null });
        s.state.status = "running"; s.state.phase = "cases"; s.state.updatedAt = now();
        return { bundle, guardrails, accountId: input.accountId, projectId, environment: input.environment, agent: input.agent, provisional: input.provisional };
      },
    });
    const { guardrails } = source as { guardrails: ResolvedGuardrails };
    const sent = (source as { bundle: TaskBundle }).bundle;
    const input = { accountId: source.accountId, environment: source.environment, agent: source.agent };
    // A job whose source step ran before projects replays without one: it is in the default project.
    const projectId = (source as { projectId?: string }).projectId ?? DEFAULT_PROJECT;
    const taskId = taskIdFor(projectId, input.environment, sent.task);
    const budgetUsd = guardrails.effective.budgetUsd ?? host.settings().config.limits.defaultJobBudgetUsd;
    /** What fixes a refused spend: the job's budget is the task's to raise, a cap for the job is a guardrail, and a monthly cap waits for next month. */
    const refusalFix = (reason: string): FixFor | null => reason.includes(JOB_BUDGET) ? { kind: "raise_budget", budgetUsd: Math.ceil(budgetUsd * 2) }
      : reason.includes("cap for this job") ? { kind: "open", label: "Review guardrails", path: `/guardrails/?level=task&id=${encodeURIComponent(taskId)}` } : null;
    const tie = (fix: FixFor | null, notice: string): Fix[] => (fix ? [{ ...fix, notice } as Fix] : []);
    // A job recorded before this step returned its provisional pick has none here.
    const told = (source as { provisional?: Provisional }).provisional ?? null;

    // 2. Cases. A task with an accepted eval runs on it unchanged: its cases, and its spec in place of the
    // bundle's, with no label check; examples the bundle adds wait for someone to revise the eval. Before
    // the task has one, the bundle's examples come first, with labels the user gave in earlier runs, then
    // cases a model writes on OpenMerit's OpenRouter key or the member's subscription. Then the label check,
    // whose answers make the eval the run accepts.
    // A task with its own eval command, on a self-hosted server, is measured by it: no cases, label check or grading.
    const command = await ctx.step("eval-command", async s => host.settings().config.mode === "self-hosted" ? host.account(s, s.state.input.accountId).evalCommandFor(s.state.input.taskId) : null);
    if (command) await ctx.step("eval-command-notice", async s => { s.state.notices.push(`Measured with your eval command, \`${redact(command.command)}\`: its pass or fail per item decides${command.threshold != null ? `, with its threshold of ${command.threshold}` : ""}.`); });

    // 2a. Production calls. A task the trace store keeps enough single calls of is measured on them by a selection
    // method (src/selection), which replays them on cheaper models and has a judge compare each answer with production's,
    // in place of an eval. A task's own eval command comes first; with too few calls the job says why and measures on an eval.
    // A job that took steps past here before this version replays without it; one recorded at version 2 asks no calibration.
    // Calibration: a run a person started, on a task nobody has calibrated, asks them to grade pairs the judge ruled on;
    // a task with kept pairs has the judge, with their notes, judge those pairs again instead.
    const productionVersion = await ctx.getVersion("production-calls", 3);
    const production = productionVersion >= 2 && !command ? await ctx.step({
      name: "production", timeout: 0, maxRetries: INTERRUPTIONS,
      run: async (s): Promise<(Extract<ProductionOutcome, { kind: "measured" }> & { pool: Pool; poolSize: { ranked: number; unplaced: number }; catalogueVersion: string; ask?: boolean; recheck?: Calibration | null; retire?: string[]; instructions?: number }) | null> => {
        const { config, fetch, traces } = host.settings();
        if (!traces || !config.openrouter.apiKey) return null;
        // Rules the eval path enforces and this one does not yet: the data stays off OpenRouter, every switch needs the agent's eval, a latency limit.
        const { region, agentEvalRequired, latencyMs } = guardrails.effective;
        const blocked = region ? `the ${region} data-region guardrail keeps its calls from OpenRouter, where the judge runs`
          : input.agent && agentEvalRequired === "required" ? "a switch in this agent needs its agent eval, which a run on production calls does not run yet"
          : latencyMs != null || sent.constraints?.maxLatencyMs != null ? "a run on production calls does not measure latency yet, and this task has a latency limit" : null;
        const account = host.account(s, input.accountId);
        const catalogue = await host.catalogue(s);
        const pool = buildPool({ catalogue, endpoints: await account.endpointsForJob(projectId), bundle: sent, guardrails: guardrails.effective });
        const index = catalogueIndex(catalogue), judges = [config.models.judge, config.models.secondJudge];
        const priced: Record<string, CatalogueModel> = {};
        for (const option of [pool.baseline, ...pool.ranked, ...pool.unplaced]) {
          const model = option?.inCatalogue ? index.find(option.model) : null;
          if (option && model) priced[option.endpointModel] = model;
        }
        for (const judge of judges) { const model = index.find(judge); if (model) priced[judge] = model; }
        const client = createClient(await keysFor(jobId, account, projectId), { fetch, model: model => priced[model] ?? null });
        s.state.phase = "ranking"; s.state.updatedAt = now();
        const kept = productionVersion === 3 ? keptCalibration(await account.taskGrades(taskId)) : { grades: [], instructions: [] };
        const ledger = jobLedger(account, jobId), scope = { accountId: input.accountId, projectId };
        const outcome = await measureOnProduction({
          store: async () => (await traces())?.store ?? null, scope, bundle: sent, pool, client, ledger,
          judges, key: `${jobId}/production`, seed: taskId, blocked, signal: s.abortSignal, instructions: kept.instructions,
        });
        if (outcome.kind === "measured") {
          // Fewer than MIN_CALIBRATION_PAIRS kept pairs whose calls the store still has, or a failed re-judge, ask the person
          // again; the pairs whose calls are gone are retired then, and the rest keep their notes. A run stopped on its
          // budget skips judging them, and a refused judge call leaves the result as measured.
          let recheck: Calibration | null = null, stale = false, gone: string[] = [];
          if (kept.grades.length && pool.baseline && outcome.selection.stopped !== "budget") {
            try {
              const store = (await traces())?.store;
              const task = { name: sent.task, ...(sent.description ? { description: sent.description } : {}) };
              const bench = traceBench({ client, ledger, task, instructions: kept.instructions, signal: s.abortSignal });
              const judging = judges.map(model => ({ model, endpoint: OPENROUTER, eci: null, price: null, family: (model.split("/")[0] ?? model).toLowerCase() }));
              if (store) {
                const checked = await recheckCalibration({ grades: kept.grades, store, scope, bench, judges: judging, current: selectionOption(pool.baseline), pick: outcome.selection.pick, key: `${jobId}/calibration`, instructions: kept.instructions.length });
                recheck = checked.calibration; gone = checked.gone;
                stale = checked.readable < MIN_CALIBRATION_PAIRS;
              }
            } catch (error) {
              if (s.abortSignal.aborted) throw error;
              if (!(error instanceof BudgetRefused)) { console.error("Judging the kept calibration pairs again failed:", error); stale = true; }
            }
          }
          const ask = productionVersion === 3 && s.state.input.kind === "run" && (!kept.grades.length || stale) && outcome.pairs.length >= MIN_CALIBRATION_PAIRS;
          return { ...outcome, pairs: ask ? outcome.pairs : [], pool: poolFor(outcome.selection, pool), poolSize: { ranked: pool.ranked.length, unplaced: pool.unplaced.length }, catalogueVersion: catalogue.version, ask, recheck, retire: ask ? gone : [], instructions: kept.instructions.length };
        }
        if (outcome.notice) s.state.notices.push(outcome.notice);
        s.state.phase = "cases"; s.state.updatedAt = now();
        return null;
      },
    }) : null;
    if (production) {
      let calibration: Calibration | null = production.recheck ?? null;
      if (production.ask) {
        // The person grades each pair blind, one click each, as in a first run's grading; pairs they could not tell on count for nothing.
        const questions = calibrationQuestions(sent, production.pairs, jobId);
        const graded = await ctx.loop({
          name: "calibrate", state: { grades: {} as Record<string, { choice: PairChoice; note?: string }>, by: null as string | null },
          run: async (step, got) => {
            const open = questions.filter(question => !got.grades[question.id]);
            if (!open.length) return Loop.break(got);
            await step.step("ask", async s => {
              s.state.status = "needs_input"; s.state.phase = "grading"; s.state.questions = open; s.state.live = null; s.state.updatedAt = now();
              s.state.notices = [...s.state.notices.filter(notice => !notice.startsWith("Check the judge: ")), `Check the judge: grade ${questions.length} calls your application made, each answered by production's model and a cheaper one, without knowing which is which. Your grades show how often the judge agrees with you, and your notes tell it what matters in later runs.`];
              await host.account(s, s.state.input.accountId).jobUpdate({ jobId, status: "needs_input" });
            });
            const message = await step.queue.next("answer", { names: ["answers"] });
            const next = await step.step("apply", async s => {
              const grades = { ...got.grades }, problems: string[] = [];
              for (const question of open) {
                const answer = message.body.answers[question.id];
                if (answer === undefined) continue;
                const read = readPairGrade(answer);
                if (read) grades[question.id] = read;
                else problems.push(`${question.id}: answer both, only_a, only_b, neither or unsure, with an optional note after a colon, such as "only_a: B missed the refund"`);
              }
              if (questions.every(question => grades[question.id]?.choice === "unsure")) {
                for (const question of questions) delete grades[question.id];
                problems.push("every call: grade at least one; OpenMerit cannot check the judge on answers nobody could judge");
              }
              s.state.questions = []; s.state.status = "running"; s.state.phase = "ranking"; s.state.updatedAt = now();
              s.state.notices = [...s.state.notices.filter(notice => !notice.startsWith("Answer not used: ")), ...problems.map(problem => `Answer not used: ${problem}`)];
              await host.account(s, s.state.input.accountId).jobUpdate({ jobId, status: "running" });
              return { grades, by: message.body.by ?? got.by };
            });
            return Loop.continue(next);
          },
        });
        const checked = gradedCalibration({ pairs: production.pairs, grades: graded.grades, questions, seed: jobId, current: production.pool.baseline!.model, pick: production.selection.pick, by: graded.by, instructions: 0 });
        await ctx.step("calibrate-keep", async s => {
          // Earlier pairs whose calls left the store go; the others stay with their notes, beside the new ones.
          const account = host.account(s, s.state.input.accountId);
          if (production.retire?.length) await account.retireTaskGrades({ taskId, caseKeys: production.retire });
          await account.addTaskGrades({ taskId, grades: checked.keep });
          s.state.notices = s.state.notices.filter(notice => !notice.startsWith("Check the judge: "));
        });
        calibration = checked.calibration;
      }
      await ctx.step({
        name: "production-action", timeout: 60_000,
        run: async s => {
          const account = host.account(s, input.accountId);
          const spent = await account.spent({ jobId });
          const index = catalogueIndex(await host.catalogue(s));
          const { selection, read, pool } = production;
          const summary = productionSummary(selection, read, calibration);
          const { baseline, candidates, pick } = productionModels(selection, pool);
          const status = productionStatus(selection);
          const chosen = status === "picked" ? pick : null;
          const option = chosen && [...pool.ranked, ...pool.unplaced].find(item => item.endpoint === chosen.endpoint && item.model === chosen.model);
          // A refused spend stopped the run before every candidate was tried: the fix raises what refused.
          const refused = selection.stopped === "budget" ? selection.notes.at(-1) ?? null : null;
          const report: JobResult = {
            status, pick: chosen ? pickOf(chosen, baseline, spent.openmeritUsd + spent.customerUsd) : null, top: chosen ? [chosen] : [], nearMisses: [], baseline, candidates,
            search: { pool: production.poolSize.ranked, unplaced: production.poolSize.unplaced, samples: [], finalists: [], challengers: [], shortfall: null }, agentEval: null,
            edit: option ? proposeEdit(sent, option, pool.baseline!.endpoint, index.find) : { edits: [], instructions: null },
            basedOn: productionBasedOn(summary), approval: chosen ? approvalQuestion(sent.task, sent.current.model, chosen) : null,
            confidence: productionConfidence(status, baseline, calibration, selection), ...(calibration ? { agreement: calibration.agreement } : {}),
            spend: { openmeritUsd: spent.openmeritUsd, customerUsd: spent.customerUsd }, guardrails,
            notices: [...s.state.notices, ...summary.notes, ...(chosen && calibration?.missedOnPick ? [`You graded ${chosen.model}'s answer worse than production's on ${calibration.missedOnPick === 1 ? "a call" : `${calibration.missedOnPick} calls`} the judge counted as no worse: read ${calibration.missedOnPick === 1 ? "it" : "them"} on the run's page before you switch.`] : [])], fixes: [...(s.state.fixes ?? []), ...(refused ? tie(refusalFix(refused), refused) : [])],
            reportUrl: `${host.settings().config.appUrl}/r/${jobId}/`, catalogueVersion: production.catalogueVersion,
            cases: { total: summary.replayable, fromExamples: 0, written: 0 }, production: summary,
          };
          await finish(s, host, jobId, status === "stopped" ? "stopped" : "done", report, null);
        },
      });
      return;
    }
    const step = command ? { cases: [] as Case[], version: null, spec: null, source: "examples" as EvalSource, bar: "current" as EvalBar } : await ctx.step({
      name: "cases", timeout: 0, maxRetries: INTERRUPTIONS,
      run: async s => {
        const { accountId, taskId } = s.state.input;
          const task = host.task(s, accountId, taskId);
        // A task whose prompt, tools or output changed since its eval was accepted reopened it: a run a person started
        // tries cheaper models on the draft with their grades, as a first run does, and their grades accept it as the next version.
        const draft = s.state.input.kind === "run" ? await host.account(s, accountId).changedDraftFor(taskId) : null;
        if (draft) {
          s.state.notices.push(`The task changed since eval version ${draft.version} was accepted, so this run asks you to grade answers on its draft, as a first run does. Your grades accept it as version ${draft.version + 1}.`);
          return { cases: draft.cases, version: null, spec: draft.spec, source: "app" as EvalSource, bar: draft.bar, reopens: draft.version };
        }
        const current = await host.account(s, accountId).evalFor(taskId);
        if (current) {
          const known = new Set(current.cases.map(item => caseKey(item.input)));
          const added = (await writeCases({ bundle: sent, complete: async () => "", count: 0 })).cases.filter(item => item.origin === "example" && !known.has(caseKey(item.input)));
          if (added.length) s.state.notices.push(`${added.length} example${added.length === 1 ? "" : "s"} the coding agent sent ${added.length === 1 ? "is" : "are"} not in the accepted eval, so the run did not use ${added.length === 1 ? "it" : "them"}: revise the eval in the app to add ${added.length === 1 ? "it" : "them"}.`);
          const differs = JSON.stringify(specOf(sent)) !== JSON.stringify(current.spec);
          if (differs) s.state.notices.push(`The run used the criteria of accepted eval version ${current.version}, not the ones the coding agent sent: the eval in the app is the one to edit.`);
          return { cases: current.cases, version: current.version, spec: current.spec, source: "app" as EvalSource, bar: current.bar };
        }
        const [saved, approved] = await Promise.all([task.labels(), task.written()]);
        const { config, fetch } = host.settings();
        let complete: Complete = async () => "";
        let count = 0;
        // The cases may be written on the user's own plan: a member's subscription, or a self-hosted server's
        // OpenMerit Harness. When it cannot be used, the job says so and writes them on OpenMerit's key.
        const mine = approved === null ? await host.memberWriter(s, s.state.input.userId ?? null).catch((error: unknown) => {
          const selfHosted = config.mode === "self-hosted";
          const notice = `${selfHosted ? "OpenMerit Harness" : "Your subscription"} did not write the cases (${redact(error instanceof Error ? error.message : String(error)).slice(0, 300)}): ${config.openrouter.apiKey ? "OpenMerit's key wrote them" : "the job measures on the bundle's examples"}.`;
          s.state.notices.push(notice);
          s.state.fixes = [...(s.state.fixes ?? []), selfHosted
            ? { kind: "ask_agent", notice, prompt: "Ask the user to run `openmerit connect` in a terminal to fix OpenMerit Harness, then call openmerit_recommend again." }
            : { kind: "open", label: "Account settings", path: "/account/", notice }];
          return null;
        }) : null;
        let writtenBy: string | null = null;
        let source: EvalSource = approved === null ? "examples" : "openmerit";
        if (mine) {
          source = mine.source;
          const writer = await mine.open(s.abortSignal, sent.output.kind === "json");
          complete = writer.complete;
          count = WRITTEN_CASES;
          writtenBy = mine.by(writer.model);
        } else if (approved === null && config.openrouter.apiKey) {
          const index = catalogueIndex(await host.catalogue(s));
          const account = host.account(s, accountId);
          // The writer answers with several cases a call, so it gets longer than a ranking call to answer.
          const models = createClient(await keysFor(jobId, account, projectId), { fetch, model: model => index.find(model), timeoutMs: 600_000 });
          complete = completeWith(models, { endpoint: OPENROUTER, model: config.models.caseWriter }, jobLedger(account, jobId), `${jobId}/cases`, s.abortSignal);
          count = WRITTEN_CASES;
          source = "openmerit";
        }
        let made;
        try {
          made = await writeCases({ bundle: sent, complete, count });
          if (writtenBy && made.cases.some(item => item.origin === "written")) s.state.notices.push(writtenBy);
          // Fewer cases than asked for, said with why, instead of a run that seems to have measured on too few for no reason.
          const short = approved === null ? shortfallNote(made) : null;
          if (short) s.state.notices.push(short);
        } catch (error) {
          if (s.abortSignal.aborted) throw error;
          const notice = `No cases were written (${redact(error instanceof Error ? error.message : String(error)).slice(0, 300)}): the job measures on the bundle's examples only.`;
          s.state.notices.push(notice);
          s.state.fixes = [...(s.state.fixes ?? []), { kind: "rerun", notice }];
          made = await writeCases({ bundle: sent, complete, count: 0 });
          source = approved === null ? "examples" : source;
        }
        const examples = made.cases.filter(item => item.origin === "example").map(item => {
          const label = saved[caseKey(item.input)];
          return item.expected === undefined && label ? { ...item, expected: label.expected, approved: label.approved } : item;
        });
        return { cases: [...examples, ...(approved ?? made.cases.filter(item => item.origin === "written"))], version: null, spec: null, source, bar: "current" as EvalBar };
      },
    });
    // A job recorded before evals had versions returned only the cases, and one recorded before the grading loop no bar.
    const written: { cases: Case[]; version: number | null; spec: EvalSpec | null; source: EvalSource; bar?: EvalBar; reopens?: number } = Array.isArray(step) ? { cases: step as Case[], version: null, spec: null, source: "openmerit" as EvalSource, bar: "current" as EvalBar } : step;
    const bundle: TaskBundle = written.spec ? { ...sent, ...written.spec } : sent;
    // Grading first: a task's first run, a person started, on cases OpenMerit wrote, skips the label check of the written
    // cases. A person compares cheaper models' answers with the current model's instead (Try this model). Jobs past this point before it are as they began.
    const order = await ctx.getVersion("grade-first", 2);
    const gradeFirst = order === 2 && await ctx.step("grade-first-run", async s =>
      s.state.input.kind === "run" && written.version === null && written.cases.some(item => item.origin === "written" && item.expected !== undefined) && !!host.settings().config.openrouter.apiKey);
    const cases = await ctx.loop({
      name: "label-check", state: gradeFirst ? written.cases.map(item => (item.origin === "written" && item.approved === undefined ? { ...item, approved: true } : item)) : written.cases,
      run: async (loop, current) => {
        // An accepted eval was reviewed already: its unanswered cases are left out, not asked about.
        const questions = written.version === null ? labelQuestions(bundle, current) : [];
        if (!questions.length) return Loop.break(current);
        await loop.step("ask", async s => {
          s.state.status = "needs_input"; s.state.phase = "label_check"; s.state.questions = questions; s.state.live = null; s.state.updatedAt = now();
          await host.account(s, s.state.input.accountId).jobUpdate({ jobId, status: "needs_input" });
        });
        const message = await loop.queue.next("answer", { names: ["answers"] });
        const next = await loop.step("apply", async s => {
          const applied = applyAnswers(bundle, current, message.body.answers);
          s.state.questions = []; s.state.status = "running"; s.state.phase = "cases"; s.state.updatedAt = now();
          s.state.notices = [...s.state.notices.filter(notice => !notice.startsWith("Answer not used: ")), ...applied.problems.map(problem => `Answer not used: ${problem}`)];
          const labels = Object.fromEntries(applied.cases.filter(item => item.origin === "example" && (item.expected !== undefined || item.approved === false)).map(item => [caseKey(item.input), { expected: item.expected, approved: item.approved !== false }]));
          const task = host.task(s, s.state.input.accountId, s.state.input.taskId);
          await task.saveLabels(labels);
          const kept = applied.cases.filter(item => item.origin === "written" && item.approved === true);
          if (message.body.answers[LABEL_CHECK_QUESTION] !== undefined && kept.length) await task.saveWritten(kept);
          await host.account(s, s.state.input.accountId).jobUpdate({ jobId, status: "running" });
          return applied.cases;
        });
        return Loop.continue(next);
      },
    });
    // A case with no mocked result for one of the task's tools is the eval's defect, so no model runs it.
    const casesOf = (from: readonly Case[]) => {
      const invalid = invalidCases(bundle, from.filter(labeled));
      const usable = from.filter(item => labeled(item) && !invalid.some(bad => bad.caseId === item.id));
      return {
        invalid, usable, caseIds: usable.map(item => item.id), kinds: Object.fromEntries(usable.map(item => [item.id, caseKind(item)])),
        counts: { total: usable.length, fromExamples: usable.filter(item => item.origin === "example").length, written: usable.filter(item => item.origin !== "example").length },
      };
    };
    const { invalid, usable, caseIds, kinds, counts } = casesOf(cases);

    // Try this model (openmerit-core's eval/loop.ts): a task's first run that a person started, on cases OpenMerit wrote, tries
    // up to TRY_MODELS cheaper models in turn instead of the search, and a person grades pairs of each one's answers and the
    // current model's; their grades accept the eval as version 1. Jobs that had passed this point before grading existed
    // accept it here, as they began. A job that graded after its search (version 2) or in the grading loop that rewrote the
    // eval (version 3) cannot resume in this order.
    const gradingVersion = await ctx.getVersion("grading-loop", 4);
    // Its recorded step says whether it was grading.
    const gradedAfterSearch = gradingVersion === 2 && await ctx.step("grading", async () => false);
    // A job that graded in the loop (version 3) takes this path only to stop, before any step it did not record.
    const grade = gradingVersion >= 3 && gradeFirst && usable.some(item => item.origin === "written");
    /** Accepts a first run's eval as version 1, as the job measures it, and records the version the job ran on. */
    const acceptFirst = (name: string, source: EvalSource, bar: EvalBar, by: string | null) => ctx.step({
      name, timeout: 60_000,
      run: async s => {
        const account = host.account(s, s.state.input.accountId);
        const who = by ?? s.state.input.userId ?? null;
        const version = written.version ?? (written.reopens !== undefined
          ? await account.acceptReopenedEval({ taskId, spec: specOf(bundle), cases, source, by: who, bar })
          : await account.acceptFirstEval({ taskId, bundle: sent, spec: specOf(bundle), cases, source, by: who, bar }));
        await account.setJobEval({ jobId, version });
        return version;
      },
    });
    // Without grading, a first run's cases, as the label check left them, are the eval it accepts as version 1. A graded run accepts it once the person agrees.
    let evalVersion: number | null = grade || command || written.reopens !== undefined ? null : await acceptFirst("eval", written.source, written.bar ?? "current", null);
    /** The current model's failed cases and why, from its recorded measure steps, so a replay rebuilds the same. */
    const failedCases = new Map<string, { caseId: string; kind: string; reason: string }>();

    // 3. Models: the ECI-ordered pool over every allowed endpoint. A wide pool, for the criteria bar, takes every eligible model whatever its price.
    // An eval a person accepted against the criteria keeps that bar in later runs, watch jobs among them.
    const acceptedBar: EvalBar = written.bar ?? "current";
    const poolStep = (name: string, wide: boolean) => ctx.step({
      name, timeout: 60_000,
      run: async s => {
          const catalogue = await host.catalogue(s);
        const endpoints = await host.account(s, s.state.input.accountId).endpointsForJob(projectId);
        const built = buildPool({ catalogue, endpoints, bundle, guardrails: guardrails.effective, wide });
        // The catalogue entries the job's calls are priced by, by the name each endpoint calls the model, so every step prices on this version.
        const index = catalogueIndex(catalogue);
        const priced: Record<string, CatalogueModel> = {};
        for (const option of [built.baseline, ...built.ranked, ...built.unplaced]) {
          const model = option?.inCatalogue ? index.find(option.model) : null;
          if (option && model) priced[option.endpointModel] = model;
        }
        const judgeModel = index.find(host.settings().config.models.judge);
        if (judgeModel) priced[host.settings().config.models.judge] = judgeModel;
        s.state.phase = "ranking"; s.state.updatedAt = now();
        // A later round's wider pool repeats the first pool's notices; it adds none.
        if (name !== "models") return { pool: built, priced, catalogueVersion: catalogue.version };
        s.state.notices.push(...built.notices);
        if (invalid.length) {
          const notice = `${invalid.length === 1 ? "Case" : "Cases"} left out for every model, because the eval cannot run ${invalid.length === 1 ? "it" : "them"}: ${invalid.map(item => `${item.caseId} (${item.reason})`).join("; ")}`;
          s.state.notices.push(notice);
          s.state.fixes = [...(s.state.fixes ?? []), { kind: "ask_agent", notice, prompt: `OpenMerit left out cases of the task "${bundle.task}" because the eval has no mocked result for a tool they may call. Give each of the task bundle's tools a mockResult, a realistic answer taken from the code or its tests, then call openmerit_recommend again.` }];
        }
        const region = guardrails.effective.region ? regionNotice(guardrails.effective.region) : null;
        if (region && built.notices.includes(region)) s.state.fixes = [...(s.state.fixes ?? []), { kind: "open", notice: region, label: "Add an endpoint", path: "/connections/#endpoints" }];
        s.state.progress.planned = plannedSteps(built.ranked.length, built.unplaced.length, Math.max(1, guardrails.effective.repeats ?? DEFAULT_REPEATS));
        return { pool: built, priced, catalogueVersion: catalogue.version };
      },
    });
    const models = await poolStep("models", acceptedBar === "criteria");
    const pool = models.pool as Pool;

    // Old jobs that started measuring before the shared policy ran other measure steps: their recorded steps do not replay here.
    const policy = await ctx.getVersion("ranking-policy", 2);
    const repeats = Math.max(1, guardrails.effective.repeats ?? DEFAULT_REPEATS);
    const progress = newProgress<Option>();
    const minPassRate = guardrails.effective.minPassRate ?? 0;
    const maxLatency = Math.min(guardrails.effective.latencyMs ?? Infinity, bundle.constraints?.maxLatencyMs ?? Infinity);
    const bar = Math.max(minPassRate, command?.threshold ?? 0);
    const rules = { threshold: bar ? bar - 1e-9 : null, maxLatencyMs: Number.isFinite(maxLatency) ? maxLatency : null };
    const describe = (option: Option) => ({ model: option.model, endpoint: option.endpoint, endpointModel: option.endpointModel, eci: option.eci });
    const optionOf = (item: { model: string; endpoint: string }) => [...(pool.baseline ? [pool.baseline] : []), ...pool.ranked, ...pool.unplaced].find(option => option.model === item.model && option.endpoint === item.endpoint)!;
    /** openmerit/engine's result for a model, in the report's names: one case is one call, so the cost per item is the cost per call. */
    const measuredModel = (item: ModelResult): MeasuredModel => {
      const option = optionOf(item);
      return {
        model: item.model, endpoint: item.endpoint, endpointModel: item.endpointModel, role: item.role, stage: item.stage, eci: item.eci, inCatalogue: option.inCatalogue, funding: option.funding,
        status: item.status === "unmeasured" ? "screened_out" : item.status, passes: item.passes, total: item.total, costPerCallUsd: item.costPerItemUsd, costIsEstimate: item.costIsEstimate,
        latencyMs: item.latencyMs === null ? null : Math.round(item.latencyMs), qualified: item.qualified, note: item.note,
      };
    };
    // A model that passed its screen but whose full runs did not finish is left out.
    const listed = (items: readonly ModelResult[]) => items.filter(item => item.status !== "unmeasured").map(measuredModel);
    const baselineOf = () => (pool.baseline && progress.baseline.length ? measuredModel(baselineResult(score(progress.baseline), describe(pool.baseline))) : null);
    const failedOf = () => [...failedCases.values()].slice(0, 20);
    partial = (status, notices, fixes, spent) => ({
      failedCases: failedOf(), baselineByKind: byKind(progress.baseline, kinds), invalidCases: invalid,
      status, pick: null, top: [], nearMisses: [], baseline: baselineOf(), candidates: listed([...progress.tried.values()].map(item => modelResult(item, describe(item.option), score(progress.baseline), rules))),
      search: { pool: pool.ranked.length, unplaced: pool.unplaced.length, samples: [], finalists: [], challengers: [], shortfall: null }, agentEval: null, edit: { edits: [], instructions: null },
      spend: { openmeritUsd: spent.openmeritUsd, customerUsd: spent.customerUsd }, guardrails, notices, fixes,
      reportUrl: `${host.settings().config.appUrl}/r/${jobId}/`, catalogueVersion: models.catalogueVersion, cases: counts, ...(evalVersion === null ? {} : { evalVersion }),
    });
    /** The job's model client, and the grader the bundle's output calls for. */
    const grading = async (account: JobAccount) => {
      const { config, fetch } = host.settings();
      const client = createClient(await keysFor(jobId, account, projectId), { fetch, model: model => models.priced[model] ?? null });
      // Text answers go to a fixed judge on OpenMerit's key. Its calls count in the job's spend but not in the candidate's cost per call.
      // The rubric is the task's own (rubricFor), with one check per criterion and guardrail of its spec.
      const judge = needsJudge(bundle) && config.openrouter.apiKey ? { client, endpoint: OPENROUTER, model: config.models.judge } : undefined;
      return { client, grader: graderFor(bundle, judge ? { judge } : {}) };
    };
    /**
     * One run of the task's eval command for `option` on `ids` (null: every item the eval runs), through a
     * metering proxy whose calls go to the option's endpoint and are booked in the job's ledger. The eval
     * reports each item's pass or fail; a call that failed, not a wrong answer, marks its failed items errored.
     */
    const measureCommand = async (spec: EvalCommandSpec, option: Option, ids: string[] | null, key: string, account: JobAccount, signal: AbortSignal): Promise<Measured> => {
      const endpoint = (await keysFor(jobId, account, projectId)).find(item => item.id === option.endpoint);
      if (!endpoint) return { kind: "unavailable", reason: `no endpoint ${option.endpoint} with a key` };
      // The run's own cost: what the proxy settled for it, which the engine divides by its items.
      const ledger = jobLedger(account, jobId), reserved = new Map<string, number>();
      let costUsd = 0, costIsEstimate = false;
      const metered: Ledger = {
        ...ledger,
        reserve: async reservation => { const result = await ledger.reserve({ ...reservation, key: `${key}/${reservation.key}` }); if (result.ok) reserved.set(reservation.key, reservation.usd); return result; },
        settle: async (callKey, cost) => { costUsd += settledUsd(reserved.get(callKey) ?? 0, cost); costIsEstimate ||= cost.actualUsd === null; await ledger.settle(`${key}/${callKey}`, cost); },
        release: callKey => ledger.release(`${key}/${callKey}`),
      };
      const proxy = new EvalProxy(() => metered, host.settings().fetch);
      const url = await proxy.start();
      const priced = models.priced[option.endpointModel] ?? null;
      const { token, tally } = proxy.open({
        runId: jobId, unitId: key, endpointId: endpoint.id, baseUrl: endpoint.baseUrl ?? "https://openrouter.ai/api/v1", apiKey: endpoint.apiKey, funding: endpoint.funding, model: option.endpointModel,
        allowed: model => (model.toLowerCase() === option.endpointModel.toLowerCase() ? priced : undefined),
      });
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !SERVER_ENV.test(name)));
      let outcome;
      try {
        outcome = await runEval({ command: spec.command, ...(spec.cwd ? { cwd: spec.cwd } : {}), ...(spec.env ? { env: spec.env } : {}), ...(spec.timeoutMs ? { timeoutMs: spec.timeoutMs } : {}) }, { root: spec.root, model: option.endpointModel, baseUrl: url, token, items: ids, env, signal });
      } catch (error) {
        if (signal.aborted) throw error;
        return { kind: "error", reason: `the eval command could not start: ${redact(error instanceof Error ? error.message : String(error))}` };
      } finally { proxy.close(token); await proxy.stop(); }
      if (tally.budgetHit) return { kind: "refused", reason: tally.refusedReason ?? JOB_BUDGET };
      const refused = [...new Set(tally.poolViolations)];
      const refusedNote = refused.length ? ` OpenMerit's proxy refused ${tally.poolViolations.length} request(s) for ${refused.join(", ")}: the eval must send the model in $OPENMERIT_MODEL as it is.` : "";
      if (!outcome.ok) {
        const rejected = tally.upstreamErrors.find(status => [400, 401, 403, 404].includes(status) || retryable(status));
        if (rejected) return { kind: "unavailable", reason: `${option.endpoint} answered HTTP ${rejected} for ${option.endpointModel}` };
        return { kind: "error", reason: `${outcome.error ?? "the eval failed"}.${refusedNote}${outcome.log ? ` Last output: ${outcome.log.split("\n").slice(-3).join(" ")}` : ""}` };
      }
      if (!outcome.items) return { kind: "error", reason: `the eval reported no per-item results: it must write {"items":[{"id","pass"}]} to $OPENMERIT_RESULT.${refusedNote}` };
      if (!tally.requests) return { kind: "unavailable", reason: `the eval sent no model request through OpenMerit's proxy (OPENAI_BASE_URL), so ${option.endpointModel} was not what it ran.${refusedNote}` };
      const reported = new Map(outcome.items.map(item => [item.id, item.pass]));
      const wanted = ids ?? [...reported.keys()];
      const absent = wanted.filter(item => !reported.has(item));
      if (absent.length) return { kind: "error", reason: `the eval reported no result for ${absent.length} requested item(s): ${absent.slice(0, 10).join(", ")}` };
      const callsFailed = tally.upstreamErrors.length > 0 || tally.abandoned > 0;
      return {
        kind: "ok", costUsd, costIsEstimate, graderCostUsd: 0, latencyMs: wanted.length ? outcome.durationMs / wanted.length : null,
        results: wanted.map(item => reported.get(item) ? { caseId: item, pass: true } : { caseId: item, pass: false, ...(callsFailed ? { failure: "error" as const, reason: "a model call failed during this run" } : refused.length ? { reason: `the proxy refused a model outside the pool (${refused.join(", ")})` } : {}) }),
      };
    };
    let counter = 0;
    /** How many measure steps the job takes in all, once the search knows its size. Set outside steps, from the step count, so a replay sets the same. */
    let plannedTotal: number | null = null;
    /**
     * One measure call as one workflow step: each repeat and each screen is its own step. Its ledger keys
     * start with the job and the step, so a replay reuses them; a retry after an error is a deliberate
     * repeat, with its own keys. `keep` keeps the run's answers for Try this model: the step's result
     * is recorded, so they are redacted and cut short here, as the samples are. `afford` is what measuring the option
     * in full would cost at list price: an option the job's budget left cannot pay for is skipped as untested, so a
     * dear model does not end the search for the cheaper ones.
     */
    const measure = (option: Option, ids: string[] | null, keep = false, afford: number | null = null): Promise<Measured> => {
      const name = `measure-${++counter}`;
      if (command) return ctx.step({ name, timeout: 0, maxRetries: INTERRUPTIONS, run: async s => { const result = await measureCommand(command, option, ids, `${jobId}/${name}`, host.account(s, s.state.input.accountId), s.abortSignal); if (result.kind === "ok" || result.kind === "unavailable") done(s); return result; } }) as Promise<Measured>;
      if (!ids) throw new Error("measuring without an eval command needs the cases");
      // Against the current model's runs so far.
      const against = option === pool.baseline ? null : progress.baseline.length ? score(progress.baseline).score : null;
      return ctx.step({
        name, timeout: 0, maxRetries: INTERRUPTIONS,
        run: async s => {
          if (plannedTotal !== null) s.state.progress.planned = Math.max(plannedTotal, s.state.progress.measured);
          // Live progress: the steps left at the pace of the steps done so far.
          s.state.measuringSince ??= now();
          const elapsed = Date.now() - Date.parse(s.state.measuringSince), stepsDone = s.state.progress.measured;
          const left = stepsDone && s.state.progress.planned ? Math.max(1, Math.ceil(elapsed / stepsDone * (s.state.progress.planned - stepsDone) / 60_000)) : null;
          const live: LiveProgress = {
            model: option.model, endpoint: option.endpoint, baseline: against === null || !pool.baseline ? null : { model: pool.baseline.model, rate: against * 100 },
            done: 0, total: ids!.length, passes: 0, history: [], minutesLeft: left,
          };
          s.state.live = live;
          const account = host.account(s, s.state.input.accountId);
          if (afford !== null) {
            const spent = await account.spent({ jobId }), left = Math.max(0, budgetUsd - spent.openmeritUsd - spent.customerUsd);
            if (afford > left) { done(s); return { kind: "unavailable" as const, reason: `measuring it would cost about $${afford.toFixed(2)} at list price, more than the $${left.toFixed(2)} left of the $${budgetUsd.toFixed(2)} ${JOB_BUDGET}` }; }
          }
          const { client, grader } = await grading(account);
          const byId = new Map(usable.map(item => [item.id, item]));
          let answers: CaseAnswer[] = [];
          const onCase = (result: { caseId: string; pass: boolean; reason?: string; failedChecks?: string[] }, ran: { output: string | null; toolCalls?: readonly { id?: string; name: string; arguments: string }[]; transcript?: readonly { role: string; toolCallId?: string; content?: unknown }[] } | null) => {
            live.done += 1; live.passes += result.pass ? 1 : 0;
            live.history = [...live.history, { time: Date.now() / 1000, rate: live.passes / live.done * 100 }].slice(-60);
            const item = byId.get(result.caseId);
            // What each tool returned, from the transcript, so a person grading the answer sees what the model saw.
            // Only results the model saw: after the case's last prompt (a trace's recorded turns come before it) and before its last answer (a call blocked at the turn limit comes after).
            const transcript = ran?.transcript ?? [];
            const prompt = transcript.reduce((at, message, index) => (message.role === "user" ? index : at), -1), last = transcript.reduce((at, message, index) => (message.role === "assistant" ? index : at), -1);
            const returned = new Map(transcript.flatMap((message, index) => (index > prompt && index < last && message.role === "toolResult" && message.toolCallId ? [[message.toolCallId, toolText(message.content)] as const] : [])));
            if (keep && item) {
              const { id: _id, role: _role, model: _model, ...answer } = sampleOf({
                caseId: item.id, kind: caseKind(item), input: item.input, output: ran?.output ?? "",
                toolCalls: (ran?.toolCalls ?? []).map(call => ({ name: call.name, arguments: call.arguments, ...(call.id && returned.has(call.id) ? { result: returned.get(call.id)! } : {}) })),
                pass: result.pass, failedChecks: result.failedChecks ?? [], ...(result.reason ? { reason: result.reason } : {}),
              }, option.model, "current");
              answers.push(answer);
            }
          };
          const run = createMeasure({ bundle, cases: usable, client, grader, ledger: jobLedger(account, jobId), key: `${jobId}/${name}`, signal: s.abortSignal, onCase });
          for (let attempt = 1; ; attempt++) {
            live.done = 0; live.passes = 0; live.history = []; answers = [];
            try {
              const result = await run({ model: option.endpointModel, endpoint: option.endpoint }, ids!, { run: String(attempt - 1) });
              done(s);
              // A case whose call failed has no answer to show, so it is in no pair: the engine measures it again without keeping it.
              const unanswered = new Set(result.results.filter(item => item.failure === "error").map(item => item.caseId));
              return { kind: "ok" as const, ...result, ...(keep ? { answers: ids!.filter(id => !unanswered.has(id)).flatMap(id => answers.filter(answer => answer.caseId === id)) } : {}) };
            } catch (error) {
              // An actor that is stopping aborts its calls: leave the step unrecorded so it runs again.
              if (s.abortSignal.aborted) throw error;
              const reason = redact(error instanceof Error ? error.message : String(error));
              if (error instanceof CandidateUnavailable) { done(s); return { kind: "unavailable" as const, reason }; }
              if (error instanceof BudgetRefused) return { kind: "refused" as const, reason };
              if (attempt >= 3) return { kind: "error" as const, reason };
              await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
            }
          }
        },
      }) as Promise<Measured>;
    };
    /** What measuring an option in full costs at list price, with the judge's calls: a screen of `screened` cases, then every case `runs` times. Null when its price is unknown. */
    const fullCost = (option: Option, screened: number, runs = repeats): number | null => {
      const perCall = callCost(models.priced[option.endpointModel] ?? null, bundle);
      if (perCall === null) return null;
      const judge = needsJudge(bundle) ? callCost(models.priced[host.settings().config.models.judge] ?? null, bundle) ?? 0 : 0;
      return (perCall + judge) * (screened + caseIds.length * runs);
    };
    const done = (s: { state: JobState }) => {
      s.state.progress.measured += 1;
      s.state.progress.planned = Math.max(s.state.progress.planned ?? 0, s.state.progress.measured);
      s.state.updatedAt = now();
    };
    const stopFor = (result: Measured, what: string): JobStop => result.kind === "refused"
      // The report keeps what was measured before the budget ran out.
      ? new JobStop("stopped", "stopped", `Stopped while measuring ${what}: ${result.reason}. Raise the budget in the task's guardrails at ${host.settings().config.appUrl.replace(/^https?:\/\//, "")} to continue.`, refusalFix(result.reason))
      : new JobStop("failed", "failed", `Measuring ${what} failed: ${"reason" in result ? result.reason : "unknown error"}`, { kind: "rerun" });
    /** What fixes the end of the challengers, when one ended them. */
    let endedFix: FixFor | null = null;

    try {
      if (gradedAfterSearch) throw new JobStop("failed", "failed", "The run was grading its eval when a deploy changed OpenMerit to grade the eval before searching, so it cannot resume. Nothing is charged for it; run the task again to start over.", { kind: "rerun" });
      if (gradingVersion === 3 && grade) throw new JobStop("failed", "failed", "The run started before a deploy changed a task's first run to try cheaper models in turn, so it cannot resume. Run the task again.", { kind: "rerun" });
      if (policy === 1) throw new JobStop("failed", "failed", "The job started measuring before a deploy changed how OpenMerit measures, so it cannot resume. Nothing is charged for it; call openmerit_recommend again to rerun it.", { kind: "rerun" });
      if (!command && !usable.length) throw new JobStop("stopped", "no_cases", "No case has a known correct answer. Add examples with expected answers to the bundle, or answer the label check.",
        { kind: "ask_agent", prompt: `OpenMerit found no test case with a known correct answer for the task "${bundle.task}". Add examples with their expected answers to its task bundle, taken from the code's tests or fixtures, then call openmerit_recommend again.` });
      if (!pool.baseline) throw new JobStop("failed", "baseline_failed", "No endpoint can run the current model: OpenMerit's OpenRouter key is not configured, and no endpoint of yours serves it.", { kind: "open", label: "Add an endpoint", path: "/connections/#endpoints" });
      const current = pool.baseline;
      // A changed task's draft is accepted only by a person grading it.
      if (written.reopens !== undefined && !grade) throw new JobStop("stopped", null, `The task changed since eval version ${written.reopens} was accepted, and this run cannot grade its draft. Review and accept the draft in the app.`,
        { kind: "open", label: "Review eval", path: `/tasks/?task=${encodeURIComponent(taskId)}&tab=eval` });
      const caseKeyOf = (caseId: string) => { const item = usable.find(each => each.id === caseId); return item ? caseKey(item.input) : null; };
      /** How often the judge agrees with a person's grades: this run's in a first run, else the task's kept grades, graded again on the eval as it is. */
      let agreement: Agreement | null = null;
      /** The current model's answers on its first run, and each cheaper model's on its run, for the pairs and the before-and-after. */
      let currentAnswers: CaseAnswer[] = [];
      const finalAnswers = new Map<string, CaseAnswer[]>();
      /** The pairs a person graded in this run, by the cheaper model's key, each with its answers' grades (none when they could not tell). */
      const pairGrades = new Map<string, { pair: Pair; grades: { sample: Sample; grade: SampleGrade }[] }[]>();
      let acceptedBy: string | null = null;

      // A saved eval: the judge grades the answers a person graded in earlier runs again, on the eval as it is, and how
      // often it agrees with them goes into the result's confidence. A disagreement is reported; the eval is not rewritten.
      if (written.version !== null && !command) {
        const judged = await ctx.step({
          name: "regrade", timeout: 0, maxRetries: INTERRUPTIONS,
          run: async s => {
            const account = host.account(s, s.state.input.accountId);
            const byKey = new Map(usable.map(item => [caseKey(item.input), item]));
            let grader: Awaited<ReturnType<typeof grading>>["grader"] | null = null;
            const out: { caseId: string; model: string; pass: boolean; verdict: SampleGrade["verdict"] }[] = [];
            for (const [index, kept] of (await account.taskGrades(taskId)).entries()) {
              const caseItem = byKey.get(kept.caseKey);
              if (!caseItem) continue;
              try {
                grader ??= (await grading(account)).grader;
                const verdict = await grader.grade({ bundle, caseItem, output: kept.output, toolCalls: kept.toolCalls.map((call, at) => ({ id: `call_${at}`, ...call })), ledger: jobLedger(account, jobId), key: `${jobId}/regrade/${index}`, signal: s.abortSignal });
                out.push({ caseId: caseItem.id, model: kept.model, pass: verdict.pass, verdict: kept.verdict });
              } catch (error) { if (s.abortSignal.aborted) throw error; }
            }
            return out;
          },
        });
        // A later run recorded before Try this model kept another shape here, which reports no agreement, and may have
        // recorded two steps after it that this version no longer takes.
        if (!Array.isArray(judged) && gradingVersion === 3) { await ctx.removed("regrade-run", "step"); await ctx.removed("regrade-notice", "step"); }
        if (Array.isArray(judged) && judged.length) {
          agreement = agreementOf(judged.map(item => ({ sample: item, grade: item })));
          const differ = judged.filter(item => disagrees(item, item));
          if (differ.length) await ctx.step("regrade-notice", async s => {
            s.state.notices.push(`The eval grades ${differ.length} of the ${judged.length} answers you graded differently from you: ${differ.map(item => `${item.caseId} (${item.model})`).join(", ")}. Read why, and revise the eval in the app if it is wrong.`);
          });
        }
      }

      /** Adds a person's grades to the task's: later runs grade the same answers again to check the eval. */
      const keepGrades = (name: string, graded: readonly { sample: Sample; grade: SampleGrade }[], by: string | null) => {
        const kept = graded.flatMap(({ sample, grade }): EvalGrade[] => {
          const key = caseKeyOf(sample.caseId);
          return key ? [{ caseKey: key, caseId: sample.caseId, model: sample.model, role: sample.role, output: sample.output, toolCalls: sample.toolCalls.map(call => ({ name: call.name, arguments: call.arguments })), verdict: grade.verdict, ...(grade.note ? { note: grade.note } : {}), by }] : [];
        });
        return ctx.step(name, async s => host.account(s, s.state.input.accountId).addTaskGrades({ taskId, grades: kept }));
      };
      /**
       * Asks a person to grade pairs, one click each, and returns each pair with its answers' grades, and who sent them.
       * A pair they could not tell on counts for nothing; at least one must be graded.
       */
      const askPairs = async (attempt: number, pairs: readonly Pair[]) => {
        const questions = pairQuestions(bundle, pairs, attempt);
        const graded = await ctx.loop({
          name: `grade-t${attempt}`, state: { grades: {} as Record<string, { choice: PairChoice; note?: string }>, by: null as string | null },
          run: async (step, got) => {
            const open = questions.filter(question => !got.grades[question.id]);
            if (!open.length) return Loop.break(got);
            await step.step("ask", async s => {
              s.state.status = "needs_input"; s.state.phase = "grading"; s.state.questions = open; s.state.live = null; s.state.updatedAt = now();
              await host.account(s, s.state.input.accountId).jobUpdate({ jobId, status: "needs_input" });
            });
            const message = await step.queue.next("answer", { names: ["answers"] });
            const next = await step.step("apply", async s => {
              const grades = { ...got.grades }, problems: string[] = [];
              for (const question of open) {
                const answer = message.body.answers[question.id];
                if (answer === undefined) continue;
                const read = readPairGrade(answer);
                if (read) grades[question.id] = read;
                else problems.push(`${question.id}: answer both, only_a, only_b, neither or unsure, with an optional note after a colon, such as "only_a: B missed the refund"`);
              }
              // Pairs nobody could judge cannot check a model: with every one unsure, ask again.
              if (questions.every(question => grades[question.id]?.choice === "unsure")) {
                for (const question of questions) delete grades[question.id];
                problems.push("every case: grade at least one; OpenMerit cannot check a model on answers nobody could judge");
              }
              s.state.questions = []; s.state.status = "running"; s.state.phase = "ranking"; s.state.updatedAt = now();
              s.state.notices = [...s.state.notices.filter(notice => !notice.startsWith("Answer not used: ")), ...problems.map(problem => `Answer not used: ${problem}`)];
              await host.account(s, s.state.input.accountId).jobUpdate({ jobId, status: "running" });
              return { grades, by: message.body.by ?? got.by };
            });
            return Loop.continue(next);
          },
        });
        return { pairs: pairs.map((pair, index) => ({ pair, grades: gradesOf(pair, graded.grades[questions[index]!.id]!) })), by: graded.by };
      };
      let attempt = 0;
      /** Cases already shown in a pair: the current model's answer to one would be the same word for word, and give its side away. */
      const asked = new Set<string>();
      /** Pairs of the current model's answers and another's, on cases not shown yet when any are left. */
      const pairsFor = (other: { model: string; answers: readonly CaseAnswer[] }) => {
        const seed = `${jobId}/${++attempt}`, fresh = pickPairs({ model: current.model, answers: currentAnswers }, other, seed, PAIRS, caseId => asked.has(caseId));
        const pairs = fresh.length ? fresh : pickPairs({ model: current.model, answers: currentAnswers }, other, seed);
        for (const pair of pairs) asked.add(pair.caseId);
        return pairs;
      };
      /** Why models were passed over, told once grading ends: while pairs are open, a notice naming a case and both models gives the sides away. */
      const worseNotes: string[] = [];
      /**
       * Try this model's check of a cheaper model that matched the current one: a person grades pairs of its answers and the
       * current model's. It is turned down, with the reason, when they grade it wrong on a case where they graded the current model right.
       */
      const confirm = async (item: Evaluated<Option>): Promise<boolean | string> => {
        // A model no person saw is never suggested, such as one whose first calls failed and kept no answers to show.
        const answers = finalAnswers.get(item.option.key);
        const pairs = answers?.length && currentAnswers.length ? pairsFor({ model: item.option.model, answers }) : [];
        if (!pairs.length) return "its answers could not be shown to you to compare";
        const graded = await askPairs(attempt, pairs);
        pairGrades.set(item.option.key, graded.pairs);
        acceptedBy = graded.by ?? acceptedBy;
        await keepGrades(`graded-t${attempt}`, graded.pairs.flatMap(each => each.grades), graded.by);
        const verdict = (grades: readonly { sample: Sample; grade: SampleGrade }[], role: Sample["role"]) => grades.find(each => each.sample.role === role)?.grade.verdict;
        const worse = graded.pairs.filter(each => verdict(each.grades, "current") === "good" && verdict(each.grades, "candidate") === "bad").map(each => each.pair.caseId);
        if (!worse.length) return true;
        const cases = `${worse.length === 1 ? "case" : "cases"} ${worse.join(", ")}`;
        worseNotes.push(`You graded ${item.option.model}'s answers worse than ${current.model}'s on ${cases}, so OpenMerit does not suggest it.`);
        return `you graded its answers worse than the current model's on ${cases}`;
      };

      // 4. Ranking: openmerit/engine's evaluateTask, the policy the CLI runs too. Each of its measure calls is one step.
      // The agent was told the provisional pick: when no measured model beats the current one per call, it is measured before keeping the current model.
      // A task's first run a person grades tries cheaper models in turn instead (Try this model), the provisional pick first when it is among them.
      let provisional = null as Option | null;
      const rank = (bar: EvalBar) => {
        provisional = (!grade && told && [...pool.ranked, ...pool.unplaced].find(item => item.model === told.model && item.endpoint === told.endpoint)) || null;
        return evaluateTask<Option>({
          ladder: pool.ranked, unplaced: pool.unplaced, strength: item => item.eci ?? -Infinity, items: command ? null : caseIds, repeats, provisional,
          // The customer's own eval decides with its own threshold: no floor.
          rules, kinds, ...(command ? { floor: null } : {}),
          baselinePrice: current.price, progress,
          // Against the criteria, a model qualifies when it meets the eval's checks, whatever the current model scored.
          criteria: bar === "criteria" ? criteriaOf(bundle, guardrails.effective.criteriaPassRate) : null,
          ...(grade ? { trying: { order: tryOrder(pool.ranked, current.eci ?? null), max: TRY_MODELS, confirm } } : {}),
          measure: async (option, items, call) => {
            const target = option ?? current;
            if (call.provisional && call.role === "screen") plannedTotal = counter + 1 + repeats;
            const ids = items ? [...items] : command ? null : [...caseIds];
            const first = call.repeat === 1 && (call.attempt ?? 1) === 1;
            // A model the budget left cannot measure in full is skipped before it runs: on its screen, or on Try this model's one run.
            const afford = option && ids && first && (call.role === "screen" || grade) ? fullCost(option, grade ? 0 : ids.length, grade ? 1 : repeats) : null;
            // Try this model keeps the answers of the current model's first run and each cheaper model's run, for the pairs and the result.
            const keep = grade && first && call.role !== "screen";
            const result = await measure(target, ids, keep, afford);
            if (keep && result.kind === "ok" && result.answers?.length) { if (option) finalAnswers.set(option.key, result.answers); else currentAnswers = result.answers; }
            if (result.kind === "unavailable") {
              if (!option) throw new JobStop("stopped", "baseline_failed", `${current.model} could not run: ${result.reason}`, { kind: "rerun" });
              throw new CandidateUnavailable(result.reason);
            }
            // A candidate whose step kept failing, such as on a deadline, is skipped as untested: the next one still runs.
            if (result.kind === "error" && option) throw new CandidateUnavailable(`measuring it failed: ${result.reason}`);
            if (result.kind !== "ok") {
              const stop = stopFor(result, option ? target.model : `the current model ${current.model}`);
              // The finalists are measured, so a challenger the budget refuses ends the challengers only.
              if (call.stage === "challenger") { endedFix = stop.fix; throw new EndChallengers(stop.message); }
              throw stop;
            }
            if (!option) for (const item of result.results) if (!item.pass && item.failure !== "ungradable" && item.reason && !failedCases.has(item.caseId)) failedCases.set(item.caseId, { caseId: item.caseId, kind: kinds[item.caseId] ?? "case", reason: item.reason });
            // The checks a failed case missed, for the criteria bar (meetsCriteria).
            const checks = Object.fromEntries(result.results.flatMap(item => (item.failedChecks?.length ? [[item.caseId, item.failedChecks]] : [])));
            // Cases lost to a failed or timed-out call, not a wrong answer: the engine measures them once more.
            const errored = result.results.flatMap(item => (!item.pass && item.failure === "error" ? [item.caseId] : []));
            // Cases no grader could grade are left out for every model (the engine's Measurement.ungradable).
            const ungradable = result.results.flatMap(item => (item.failure === "ungradable" ? [item.caseId] : []));
            return { items: Object.fromEntries(result.results.filter(item => item.failure !== "ungradable").map(item => [item.caseId, item.pass])), checks, errored, ungradable, costUsd: result.costUsd, costIsEstimate: result.costIsEstimate, latencyMs: result.latencyMs };
          },
          // The same cases for the same eval, placed by their content (stableSample), and recorded in a step, so a replay screens on the same cases.
          sample: (reliable, count) => ctx.step("samples", async () => {
            const byId = new Map(usable.map(item => [item.id, item]));
            return stableSample(reliable, count, id => JSON.stringify([bundle.task, id, byId.get(id)?.input ?? null, byId.get(id)?.expected ?? null]));
          }),
          on: {
            // The search is done: the finalists' runs and the challengers are left.
            searched: search => { plannedTotal = counter + search.finalists.length * repeats + (Math.min(CHALLENGERS, pool.ranked.length) + pool.unplaced.length) * (1 + repeats); },
            challengers: options => { plannedTotal = counter + options.length * (1 + repeats); },
          },
        });
      };
      // Try this model runs the current model, then at most TRY_MODELS cheaper ones once each.
      if (grade) plannedTotal = repeats + TRY_MODELS;
      const evaluated = await rank(acceptedBar);
      // Try this model's before and after: the current model's answers next to the suggestion's, or the last model tried when none is suggested.
      const suggested = evaluated.top[0]?.option ?? null;
      const comparedOption = suggested ?? [...evaluated.candidates].reverse().map(item => item.option).find(option => finalAnswers.has(option.key)) ?? null;
      // A person checks every first run's eval: when no model was shown to them because none matched, they compare the last one tried.
      if (grade && !pairGrades.size && comparedOption && currentAnswers.length) {
        const pairs = pairsFor({ model: comparedOption.model, answers: finalAnswers.get(comparedOption.key)! });
        if (pairs.length) {
          const got = await askPairs(attempt, pairs);
          pairGrades.set(comparedOption.key, got.pairs); acceptedBy = got.by;
          await keepGrades(`graded-t${attempt}`, got.pairs.flatMap(each => each.grades), got.by);
        }
      }
      if (worseNotes.length) await ctx.step("worse", async s => { s.state.notices.push(...worseNotes); });
      /** Every answer a person graded in this run, with the judge's grade of it. */
      const graded = [...pairGrades.values()].flat().flatMap(each => each.grades);
      if (grade) {
        if (graded.length) agreement = agreementOf(graded);
        // The person's grades accept the eval. With nothing to grade, such as when the current model is under the floor, no person
        // checked it, so a first run accepts nothing (the next run writes its cases again) and a changed task's draft stays open.
        if (graded.length) evalVersion = await acceptFirst("accept", "grading", acceptedBar, acceptedBy);
        else if (written.reopens === undefined) await ctx.step("unchecked", async s => { s.state.notices.push("No answers came to grade, so no person checked this run's eval and it is not saved: the next run writes its cases again."); });
        else await ctx.step("draft-open", async s => { s.state.notices.push(`No answers came to grade, so the draft of eval version ${written.reopens! + 1} stays open: review and accept it in the app.`); });
        if (graded.length) {
          const accepted = { version: evalVersion!, caseKeys: cases.map(item => caseKey(item.input)) };
          await ctx.step("accepted", async s => {
            s.state.notices.push(`Your grades accepted the eval as version ${accepted.version}: later runs measure on it, and check its judge against your grades.`);
            // The grades stay with the task. Cases the eval no longer has take theirs with them; production-call grades (`call:`) are not the eval's and stay.
            const account = host.account(s, s.state.input.accountId), keep = new Set(accepted.caseKeys);
            await account.retireTaskGrades({ taskId, caseKeys: (await account.taskGrades(taskId)).map(item => item.caseKey).filter(key => !keep.has(key) && !key.startsWith("call:")) });
          });
        }
      }

      // The floor: the current model fails too much of its own eval for it to rank anything. A result, not a failure: it says why, with the failed cases.
      if (evaluated.status === "below_floor") {
        throw new JobStop("done", "below_floor", floorNote(evaluated.baseline, current.model),
          { kind: "ask_agent", prompt: `OpenMerit's eval for the task "${bundle.task}" could not tell models apart: ${current.model}, the model it uses now, failed too many of its cases. Show the user the failed cases and their reasons from openmerit_result, fix the task bundle's criteria, guardrails or examples with them, then call openmerit_recommend again.` });
      }
      if (evaluated.status === "too_few_reliable") {
        const runs = evaluated.baseline.runs.length;
        throw new JobStop("stopped", "baseline_failed", !evaluated.baseline.passes
          ? `${current.model} passed none of the ${caseIds.length} cases, so there is nothing to compare against. Check the labels.`
          : `${current.model} passed only ${evaluated.reliable.length} of the ${caseIds.length} cases in ${runs === 1 ? "its first run" : `every one of its ${runs} runs`}; OpenMerit screens candidates on ${SAMPLE_SIZE} cases it passes. Check the labels, or add examples it gets right.`,
        { kind: "ask_agent", prompt: `${current.model}, the model the task "${bundle.task}" uses now, failed most of OpenMerit's test cases, so their expected answers may be wrong. Show the user the expected answers in the task bundle's examples, correct the wrong ones with them, and add examples the current model gets right; then call openmerit_recommend again.` });
      }
      // The result, the Top 3, the near misses and the pick are openmerit/engine's, as the CLI's are.
      const result = taskResult(evaluated, describe, describe(current), rules);
      const compared = grade && comparedOption && currentAnswers.length ? beforeAndAfter({ model: current.model, answers: currentAnswers }, { model: comparedOption.model, answers: finalAnswers.get(comparedOption.key)! }, graded) : null;
      const baseline = measuredModel(result.baseline);
      const candidates = listed(result.candidates);
      const top = result.top.map(measuredModel), cheaper = result.cheaper.map(measuredModel), nearMisses = result.nearMisses.map(measuredModel);
      // Against the criteria, a current model that misses them is replaced by a model that meets them, whatever it costs.
      const switches = result.failedChecks?.length ? top : cheaper;
      const notices: string[] = [], fixes: Fix[] = [];
      const { ended } = evaluated;
      if (evaluated.ungradable.length) notices.push(ungradableNotice(evaluated.ungradable));
      if (ended && !ended.provisional) {
        const notice = `${ended.left.length === 1 ? "Challenger" : "Challengers"} not measured: ${ended.left.map(item => item.model).join(", ")}. ${ended.reason}`;
        notices.push(notice); fixes.push(...tie(endedFix, notice));
      }
      const picked = provisional;
      if (picked && evaluated.provisionalTried) {
        const tried = evaluated.candidates.find(item => item.option.key === picked.key);
        if (ended?.provisional) fixes.push(...tie(endedFix, `The provisional pick ${picked.model} was not measured. ${ended.reason}`));
        notices.push(ended?.provisional ? `The provisional pick ${picked.model} was not measured. ${ended.reason}`
          : tried?.status === "screened_out" ? `The provisional pick ${picked.model} was screened too, and missed ${tried.total - tried.passes} of its ${tried.total} screening case runs.`
          : tried?.status === "measured" ? `The provisional pick ${picked.model} was measured on every case too${tried.qualified ? "" : ", and did not qualify"}.`
          : `The provisional pick ${picked.model} could not be measured${tried?.reason ? `: ${tried.reason}` : ""}.`);
      }
      const challenging = [...evaluated.challenged, ...(picked && evaluated.provisionalTried ? [picked] : [])];

      // 5. Agent eval: when the task is an agent (it offers tools, so it can take several model calls) or belongs to one,
      // the engine's rule checks the pick, then the next cheaper models. An agent task's own cases run end to end in
      // Pi, each graded on its whole transcript; a group of tasks runs its agent cases, which no source provides yet.
      let chosen = result.pick ? measuredModel(result.pick) : null;
      let agentEval: AgentEvalSummary | null = null;
      const usesTools = !!bundle.tools?.length;
      // The customer's eval command already runs the whole task, tools and all, so it is the agent eval too.
      if (chosen && !command && (input.agent !== null || usesTools)) {
        await ctx.step("agent-eval-start", async s => { s.state.phase = "agent_eval"; s.state.live = null; s.state.updatedAt = now(); });
        const grouped = input.agent === null ? null : host.settings().agentEval({ accountId: input.accountId, environment: input.environment, agent: input.agent });
        const current = pool.baseline!;
        type AgentMeasure = (assignment: ReadonlyMap<string, { model: string; endpoint: string }>, key: string, account: JobAccount) => Promise<AgentRun>;
        const agentMeasure: AgentMeasure | null = grouped ? assignment => grouped(assignment) : usesTools ? async (assignment, key, account) => {
          const { client, grader } = await grading(account);
          const run = createMeasure({ bundle, cases: usable, client, grader: flow(grader), ledger: jobLedger(account, jobId), key });
          try {
            return await run(assignment.get(bundle.task) ?? { model: current.endpointModel, endpoint: current.endpoint }, caseIds);
          } catch (error) {
            // A refused budget leaves the option unchecked, so it is not accepted.
            if (error instanceof BudgetRefused) return { results: [], costUsd: 0 };
            throw error;
          }
        } : null;
        let agentCounter = 0;
        const checked = await checkAgent({
          tasks: [{ task: bundle.task, options: switches.map(item => ({ key: `${item.endpoint} ${item.model}`, savingUsd: (baseline.costPerCallUsd ?? 0) - (item.costPerCallUsd ?? 0), item })) }],
          measure: agentMeasure ? assignment => ctx.step({
            name: `agent-${++agentCounter}`, timeout: 0, maxRetries: INTERRUPTIONS,
            run: async s => agentMeasure(new Map([...assignment].map(([task, option]) => [task, { model: option.item.endpointModel, endpoint: option.item.endpoint }])), `${jobId}/agent-${agentCounter}`, host.account(s, input.accountId)),
          }) : null,
          ...(guardrails.effective.minAgentPassRate !== undefined ? { minPassRate: guardrails.effective.minAgentPassRate } : {}),
          ...(guardrails.effective.agentEvalRequired ? { required: guardrails.effective.agentEvalRequired } : {}),
        });
        chosen = checked.proposed[0]?.option.item ?? null;
        agentEval = {
          status: checked.status, passed: chosen !== null, warning: checked.warning ?? null, baseline: checked.baseline ? { passes: checked.baseline.passes, total: checked.baseline.total } : null,
          tried: checked.tasks.flatMap(item => item.tried.map(attempt => ({ model: attempt.option.item.model, passes: attempt.score.passes, total: attempt.score.total, passed: attempt.passed }))),
        };
        if (checked.warning) notices.push(checked.warning);
        // Without an agent eval, a required one blocks every switch; the agent's guardrail can allow switches with a warning instead.
        if (checked.warning && checked.status === "missing" && guardrails.effective.agentEvalRequired === "required") {
          fixes.push({ kind: "open", notice: checked.warning, label: "Review guardrails", path: `/guardrails/?level=agent&id=${encodeURIComponent(`${input.environment}:${input.agent}`)}` });
        }
      }

      // 6. Action: the edit and the report.
      await ctx.step({
        name: "action", timeout: 60_000,
        run: async s => {
              const account = host.account(s, input.accountId);
          const spent = await account.spent({ jobId });
          const index = catalogueIndex(await host.catalogue(s));
          const jobStatus: JobResult["status"] = chosen ? "picked" : agentEval && switches.length ? "agent_eval_failed" : !pool.ranked.length && !pool.unplaced.length ? "no_candidates" : "keep_current";
          const evidence = mergeEvidence(bundle.task, bundle.current.model, [agentBundle({ bundle, baselineEndpoint: pool.baseline!.endpoint, find: index.find }).evidence(), caseEvidence(bundle, usable), ...(command ? [evalEvidence({ command: redact(command.command) })] : [])]);
          const chosenEvidence = strongest(evidence);
          // The task's kept grades, from this run and earlier ones, keyed by case content: a person graded on the eval's cases, and
          // against the criteria, a case the current model failed is confirmed when a person graded its answer wrong; any other may be a wrong expected answer or check.
          const kept = command ? [] : await account.taskGrades(taskId);
          const measured = usable.filter(item => evaluated.items.includes(item.id) && !evaluated.ungradable.includes(item.id));
          const confirmed = new Set(kept.filter(item => item.verdict === "bad" && item.model === current.model).map(item => item.caseKey));
          // Failed in every settled run of the current model, as a wrong expected answer or check fails: one flaky miss is not one. Errored calls were retried before this.
          const failed = measured.map(item => item.id).filter(id => evaluated.baseline.runs.length > 0 && evaluated.baseline.runs.every(run => run.items[id] === false));
          const confidence = confidenceOf({
            // Try this model runs the suggestion once on every case.
            status: jobStatus, cases: evaluated.evidence.items, repeats: grade ? 1 : repeats,
            // The customer's eval command runs its own items, which are real.
            realCases: command ? evaluated.evidence.items : measured.filter(item => item.origin !== "written").length,
            grader: chosenEvidence.grader?.value.kind ?? null,
            // This run's grades in a first run, else the task's kept grades as the judge grades them again on the saved eval.
            agreement,
            unconfirmedFailures: acceptedBar === "criteria" ? failed.filter(id => !confirmed.has(caseKeyOf(id) ?? "")) : [],
          });
          const report: JobResult = {
            failedCases: failedOf(), baselineByKind: evaluated.baseline.byKind, invalidCases: invalid,
            status: jobStatus, top, nearMisses, baseline, candidates,
            pick: chosen ? pickOf(chosen, baseline, spent.openmeritUsd + spent.customerUsd) : null,
            search: { pool: pool.ranked.length, unplaced: pool.unplaced.length, samples: result.samples, finalists: result.finalists, challengers: challenging.map(item => item.model), shortfall: result.searchShortfall },
            agentEval, edit: chosen ? proposeEdit(bundle, optionOf(chosen), pool.baseline!.endpoint, index.find) : { edits: [], instructions: null },
            // The quality rule over the bundle's evidence, and the approval question both hosts ask.
            basedOn: [...basedOn(chosenEvidence), ...[checksBasedOn(bundle)].filter((line): line is string => line !== null)],
            approval: chosen ? approvalQuestion(bundle.task, bundle.current.model, chosen) : null, confidence,
            spend: { openmeritUsd: spent.openmeritUsd, customerUsd: spent.customerUsd }, guardrails, notices: [...s.state.notices, ...notices], fixes: [...(s.state.fixes ?? []), ...fixes],
            reportUrl: `${host.settings().config.appUrl}/r/${jobId}/`, catalogueVersion: models.catalogueVersion, cases: counts, ...(evalVersion === null ? {} : { evalVersion }),
            ...(acceptedBar === "criteria" ? { grading: { rounds: 0, accepted: true, bar: acceptedBar, failedChecks: result.failedChecks ?? [], summary: result.summary ?? null, barSet: null } } : {}),
            ...(grade ? { kind: "try" as const, ...(compared ? { comparison: compared } : {}) } : {}), ...(agreement ? { agreement } : {}),
          };
          await finish(s, host, jobId, "done", report, null);
        },
      });
    } catch (error) {
      if (!(error instanceof JobStop)) throw error;
      const stop = error;
      await ctx.step("stop", async s => {
          const spent = await host.account(s, s.state.input.accountId).spent({ jobId });
        const result = stop.resultStatus ? partial!(stop.resultStatus, [...s.state.notices, stop.message], [...(s.state.fixes ?? []), ...tie(stop.fix, stop.message)], spent) : null;
        await finish(s, host, jobId, stop.status, result, stop.status === "failed" ? stop.message : null, stop.message);
      });
    }
  } catch (error) {
    // A step that failed for good: record the job as failed instead of leaving it running. A later wake replays to here and changes nothing.
    if (!(error instanceof Error && (error.name === "StepExhaustedError" || error.name === "CriticalError"))) throw error;
    const message = redact(error.message).slice(0, 500);
    await ctx.step("failed", async s => {
      const spent = await host.account(s, s.state.input.accountId).spent({ jobId });
      const notice = `The job failed and stopped measuring: ${message}. Nothing is charged for it; call openmerit_recommend again to retry.`;
      await finish(s, host, jobId, "failed", partial?.("failed", [...s.state.notices, notice], [...(s.state.fixes ?? []), { kind: "rerun", notice }], spent) ?? null, message, notice);
    });
  }
}

/**
 * Records the job's end in its state, the account (which counts the evaluation) and the task, and
 * sends run_completed. It is sent only on the transition from a live status to a terminal one, after
 * every write above succeeded: a step that runs again after a failed write sends it then, and one
 * replayed after its state was saved finds the job already ended and sends nothing.
 */
async function finish<S extends JobStepContext>(s: S, host: JobHost<S>, jobId: string, status: "done" | "stopped" | "failed", result: JobResult | null, error: string | null, notice?: string): Promise<void> {
  const { input } = s.state;
  if (result) {
    const markdown = renderMarkdown({ jobId, bundle: input.bundle, result, provisional: input.provisional, createdAt: input.createdAt });
    await host.account(s, input.accountId).saveReport({ jobId, taskId: input.taskId, json: { jobId, task: input.bundle.task, createdAt: input.createdAt, ...result }, markdown });
  }
  await host.task(s, input.accountId, input.taskId).recordResult({ jobId, status, result });
  await host.account(s, input.accountId).jobUpdate({ jobId, status, measured: status === "done" });
  const ended = TERMINAL.has(s.state.status);
  s.state.status = status; s.state.phase = "done"; s.state.result = result; s.state.error = error; s.state.questions = []; s.state.live = null; s.state.updatedAt = now();
  if (notice && !result) s.state.notices.push(notice);
  forgetJob(jobId);
  if (!ended) host.completed(s, status);
}

const TERMINAL: ReadonlySet<JobStatus> = new Set(["done", "stopped", "failed"]);

/**
 * Ends a job whose recorded steps this version of the job cannot replay, as when a deploy changed the steps of a job in
 * flight: the host calls it outside the workflow, which can take no further step. A later wake that diverges again changes nothing.
 */
export async function failDiverged<S extends JobStepContext>(s: S, host: JobHost<S>, jobId: string): Promise<void> {
  if (TERMINAL.has(s.state.status)) return;
  const notice = "OpenMerit cannot resume this job, as when a deploy changes its steps while it runs. Nothing is charged for it; call openmerit_recommend again to rerun it.";
  // A wake whose writes failed tried before: its fix is already there.
  if (!s.state.fixes?.some(fix => fix.notice === notice)) s.state.fixes = [...(s.state.fixes ?? []), { kind: "rerun", notice }];
  await finish(s, host, jobId, "failed", null, notice, notice);
}
