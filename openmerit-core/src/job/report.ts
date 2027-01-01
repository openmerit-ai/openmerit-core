// A job's result and its report: scores and picks. The same result goes to the coding agent through
// openmerit_result, to /api/runs/:id as JSON, and to /api/r/:id.md as Markdown. Model outputs appear only in
// a first run's before and after (`comparison`), redacted, for the account's own members: the Markdown report,
// which a public link can share, leaves them out.
import type { CatalogueModel, GraderKind, ResolvedGuardrails } from "../engine/index.ts";
import { agreementLine, type Agreement, type Comparison } from "../eval/loop.ts";
import { agentBundle } from "../connectors/agent-bundle.ts";
import { OPENROUTER, type Option, type Provisional } from "./pool.ts";
import type { TaskBundle } from "../ranking/index.ts";
import type { ProductionSummary } from "./production.ts";

export interface MeasuredModel {
  model: string;
  endpoint: string;
  endpointModel: string;
  role: "baseline" | "candidate";
  /** How the search reached it. */
  stage: "baseline" | "search" | "neighbour" | "challenger";
  eci: number | null;
  /** False for a model outside the catalogue, placed by measurement only. */
  inCatalogue: boolean;
  funding: "openmerit" | "customer";
  status: "measured" | "screened_out" | "unavailable";
  passes: number;
  total: number;
  costPerCallUsd: number | null;
  costIsEstimate: boolean;
  latencyMs: number | null;
  qualified: boolean;
  note: string;
}

export interface Edit { file: string; line: number; before: string; after: string }

export interface AgentEvalSummary { status: "checked" | "missing"; passed: boolean; warning: string | null; baseline: { passes: number; total: number } | null; tried: { model: string; passes: number; total: number; passed: boolean }[] }

/**
 * What fixes one of a result's notices, which it names by its exact text. raise_budget sets the task's
 * budget per job and runs again; rerun runs again; open is a page at app.openmerit.ai, such as
 * Connections; ask_agent is an instruction for the coding agent, which only it can carry out.
 */
export type Fix =
  | { kind: "raise_budget"; notice: string; budgetUsd: number }
  | { kind: "rerun"; notice: string }
  | { kind: "open"; notice: string; label: string; path: string }
  | { kind: "ask_agent"; notice: string; prompt: string };

export interface JobResult {
  /** `stopped`: the budget ran out before the finalists were measured; `failed`: a step failed for good. The report has what was measured until then. */
  /** `below_floor`: the current model passed under 80% of its own eval, which therefore cannot tell models apart. */
  /** `not_accepted`: after the last round of the grading loop, which Try this model replaced, the eval still disagreed with a person's grades; only older reports have it. */
  status: "picked" | "keep_current" | "baseline_failed" | "below_floor" | "no_cases" | "no_candidates" | "agent_eval_failed" | "not_accepted" | "stopped" | "failed";
  /** Up to 20 cases the current model failed, each with the grader's one redacted sentence. Absent from reports saved before it was added. */
  failedCases?: { caseId: string; kind: string; reason: string }[];
  /** Cases no model was measured on, because the eval has no mocked result for one of the task's tools; the case writer fixes them. Absent from older reports. */
  invalidCases?: { caseId: string; reason: string }[];
  /** The current model's passes per kind of case: typical, edge, guardrail, example. Absent from older reports. */
  baselineByKind?: { kind: string; passes: number; total: number }[];
  /** `paybackCalls`: how many calls of the task the saving takes to repay what this run cost, or null when either is unknown or nothing is saved. */
  pick: { model: string; endpoint: string; endpointModel: string; passes: number; total: number; costPerCallUsd: number | null; savingPerCallUsd: number | null; paybackCalls: number | null } | null;
  /** Up to three qualified models, cheapest measured cost first. */
  top: MeasuredModel[];
  /** Measured models that missed the current model's pass rate by at most one case per run. Absent from reports saved before it was added. */
  nearMisses?: MeasuredModel[];
  baseline: MeasuredModel | null;
  candidates: MeasuredModel[];
  search: { pool: number; unplaced: number; samples: string[]; finalists: string[]; challengers: string[]; shortfall: string | null };
  agentEval: AgentEvalSummary | null;
  edit: { edits: Edit[]; instructions: string | null };
  spend: { openmeritUsd: number; customerUsd: number };
  guardrails: ResolvedGuardrails;
  notices: string[];
  /** Fixes for some of the notices. Absent from reports saved before they were added. */
  fixes?: Fix[];
  reportUrl: string;
  catalogueVersion: string;
  cases: { total: number; fromExamples: number; written: number };
  /** The eval version the run measured on; runs on different versions are not comparable. Absent from reports saved before evals had versions. */
  evalVersion?: number;
  /** The evidence each decision used, by openmerit/engine's quality rule, such as "Grader: the expected labels of your examples, from agent-bundle". Absent from reports saved before it was added. */
  basedOn?: string[];
  /**
   * The bar the result was measured against, for an eval a person accepted against the criteria; older reports from
   * the grading loop also give its rounds and whether they accepted the eval (new runs give 0 rounds). With the `criteria` bar the pick is
   * the cheapest model that meets the eval's checks, even when it costs more, and `summary` says so in
   * one sentence. `barSet` names the cases whose current-model answer a person graded as wrong, which set that bar. Absent when nobody graded, as for watch jobs and evals OpenMerit wrote no case of.
   */
  grading?: { rounds: number; accepted: boolean; bar: "current" | "criteria"; failedChecks: string[]; summary: string | null; barSet?: { round: number; cases: string[] } | null };
  /** The question that asks a person to approve the switch, as the CLI asks it; null with no pick. Absent from older reports. */
  approval?: { id: string; kind: "confirm"; default: false; prompt: string; detail: string } | null;
  /** How far the verdict can be trusted (`confidenceOf`); null without a verdict, such as a stopped run. Absent from older reports. */
  confidence?: Confidence | null;
  /** `try`: a task's first run, which tried cheaper models in turn instead of searching (Try this model). Absent from a search. */
  kind?: "try";
  /** How often the judge agreed with a person's grades: this run's, or the task's kept grades graded again. Absent when nobody graded. */
  agreement?: Agreement;
  /** Try this model's before and after: the current model's answers next to the suggestion's (or the last model tried), with their grades. */
  comparison?: Comparison;
  /** A run on the task's stored production calls instead of an eval: what it read, each candidate's rounds and the verdicts a person may want to read. Absent from a run on an eval. */
  production?: ProductionSummary;
}

/** How far a verdict can be trusted: `reasons` are what limits it, worst first; `next` is the step that would raise it most. */
export interface Confidence { level: "high" | "medium" | "low"; reasons: string[]; next: string | null }

/** Distinct cases below which one case can decide a verdict. */
export const ENOUGH_CASES = 20;
/** The share of a person's grades the judge must agree with before its grades of the other answers are trusted. */
export const AGREEMENT = 0.9;

/**
 * The verdict's confidence, from what it rests on: real or written cases, how many, whether a person checked the
 * grader and how often it agreed with them, and, against the criteria, cases the current model failed that no person graded wrong. Each limit is one
 * reason; one makes it medium, two or more, or any unconfirmed failure, low. Mostly written cases count as one limit.
 */
export function confidenceOf(input: {
  status: JobResult["status"];
  /** Distinct cases measured, and how many of them are real (examples, recorded traces, the customer's eval items). */
  cases: number; realCases: number; repeats: number;
  grader: GraderKind | null;
  /** How often the judge agreed with a person's grades of the eval's answers, in this run or earlier ones; null when nobody graded. */
  agreement: Agreement | null;
  /** Cases the current model failed that no person graded wrong, measured against the criteria. */
  unconfirmedFailures: readonly string[];
}): Confidence | null {
  if (input.status !== "picked" && input.status !== "keep_current") return null;
  const limits: { reason: string; next: string }[] = [];
  if (input.unconfirmedFailures.length) {
    const count = input.unconfirmedFailures.length;
    limits.push({ reason: `The current model failed ${count === 1 ? "a case" : `${count} cases`} no person graded as wrong (${input.unconfirmedFailures.join(", ")}), so ${count === 1 ? "its" : "their"} expected answers or the checks may be wrong.`, next: "read why those cases failed and fix the eval if they are wrong" });
  }
  const realNext = "send real inputs with known answers as examples, such as from your tests or production logs, or use your own eval";
  if (!input.realCases) limits.push({ reason: "Every case was written by OpenMerit; none comes from your code, tests or production.", next: realNext });
  else if (input.realCases * 2 < input.cases) limits.push({ reason: `Only ${input.realCases} of the ${input.cases} cases are real; OpenMerit wrote the rest.`, next: realNext });
  if (input.cases < ENOUGH_CASES) limits.push({ reason: `It rests on ${input.cases} distinct case${input.cases === 1 ? "" : "s"}${input.repeats > 1 ? `, each run ${input.repeats} times` : ""}, so one case can change the verdict.`, next: `add examples until the eval has at least ${ENOUGH_CASES} cases` });
  const checked = input.agreement?.total ?? 0;
  if (!checked && (input.grader === "judge" || input.grader === "written_answer")) {
    limits.push(input.grader === "judge"
      ? { reason: "A model judged the answers against criteria inferred from your code, and no person has checked its grades.", next: "grade a run's answers so a person checks the judge" }
      : { reason: "OpenMerit wrote the expected answers, and no person has checked them.", next: "confirm the written cases' answers when the run asks" });
  }
  if (checked && input.agreement!.agreed < checked * AGREEMENT) {
    limits.push({ reason: `${agreementLine(input.agreement!)} Its grades of the other answers may be off as often.`, next: "read the answers it graded differently from you and fix the eval's checks in the app" });
  }
  const level = input.unconfirmedFailures.length || limits.length >= 2 ? "low" : limits.length ? "medium" : "high";
  return { level, reasons: limits.map(limit => limit.reason), next: limits[0] ? `To raise it, ${limits[0].next}.` : null };
}

/** Why a confidence with no limits is high. */
export const CONFIDENT = "It rests on real cases, graded by your own eval, expected answers or a judge a person checked.";

/** The confidence in one sentence, for the report and the coding agent; null without one. */
export function confidenceLine(confidence: Confidence | null | undefined): string | null {
  if (!confidence) return null;
  const level = { high: "High", medium: "Medium", low: "Low" }[confidence.level];
  return confidence.reasons.length ? `Confidence: ${level}. ${confidence.reasons.join(" ")}${confidence.next ? ` ${confidence.next}` : ""}` : `Confidence: ${level}. ${CONFIDENT}`;
}

/** The change that applies the pick: the agent bundle connector's Change port, openmerit/engine's `proposeEdit` on the bundle's code refs, which the CLI's Configure step uses too. */
export function proposeEdit(bundle: TaskBundle, pick: Option, baselineEndpoint: string | null, find: (id: string) => CatalogueModel | null): JobResult["edit"] {
  const change = agentBundle({ bundle, baselineEndpoint, find }).change.propose(bundle.task, { model: pick.model, endpoint: pick.endpoint, endpointModel: pick.endpointModel, onOpenRouter: pick.endpoint === OPENROUTER });
  return { edits: change.edits.map(({ file, line, before, after }) => ({ file, line, before, after })), instructions: change.instructions };
}

/** What the coding agent and the app read beside a result: the one-line reason, and whether each top model is cheaper per call than the current one. */
export function explain(result: JobResult): { reason: string; top: (MeasuredModel & { cheaperThanCurrent: boolean | null })[]; nearMisses: (MeasuredModel & { cheaperThanCurrent: boolean | null })[] } {
  const baseline = result.baseline;
  const cheaper = (item: MeasuredModel) => ({ ...item, cheaperThanCurrent: baseline?.costPerCallUsd == null || item.costPerCallUsd === null ? null : item.costPerCallUsd < baseline.costPerCallUsd });
  return { reason: reasonFor(result, baseline?.model ?? null), top: result.top.map(cheaper), nearMisses: (result.nearMisses ?? []).map(cheaper) };
}

/** The near misses in one sentence, or null when there are none. */
export function nearMissLine(result: JobResult): string | null {
  const misses = result.nearMisses ?? [];
  if (!misses.length || !result.baseline) return null;
  return `Near misses, within one case per run of the current model's ${result.baseline.passes}/${result.baseline.total}: ${misses.map(item => `\`${item.model}\` passed ${item.passes}/${item.total} at ${usd(item.costPerCallUsd)} a call`).join("; ")}.`;
}

const usd = (value: number | null) => (value === null ? "unknown" : value < 0.01 ? `$${value.toFixed(5)}` : `$${value.toFixed(4)}`);
/** Calls to repay a run: the run's cost over the saving per call. */
export const paybackCalls = (runUsd: number, savingPerCallUsd: number | null) => savingPerCallUsd !== null && savingPerCallUsd > 0 && runUsd > 0 ? Math.ceil(runUsd / savingPerCallUsd) : null;
/** What the run cost against the pick's saving, in one sentence; null without a saving. */
export function paybackLine(result: Pick<JobResult, "pick" | "spend">): string | null {
  const calls = result.pick?.paybackCalls;
  return calls ? `This run cost ${usd(result.spend.openmeritUsd + result.spend.customerUsd)}, which the saving repays after about ${paybackText(calls)} calls.` : null;
}
const paybackText = (calls: number) => calls >= 1e6 ? `${(calls / 1e6).toPrecision(2)} million` : calls >= 1e4 ? `${Math.round(calls / 1e3).toLocaleString("en-US")} thousand` : calls.toLocaleString("en-US");
const rate = (passes: number, total: number) => (total ? `${passes}/${total} (${Math.round((passes / total) * 100)}%)` : "none");

/** One line saying what the run concluded and why, for the report and for the coding agent. */
export function reasonFor(result: JobResult, current: string | null): string {
  // Without a measured baseline the caller may not know the model's ID.
  const named = current ? `\`${current}\`` : "the current model", Named = named[0]!.toUpperCase() + named.slice(1);
  const pick = result.pick;
  const production = result.production;
  if (production && (pick || result.status === "keep_current")) {
    if (pick) return `Switch from ${named} to \`${pick.model}\` on ${pick.endpoint}: sent ${pick.total} of your stored production calls, it lost ${pick.total - pick.passes} to production's answers, no more than ${named} lost when sent them again, at ${usd(pick.costPerCallUsd)} a call${pick.savingPerCallUsd !== null ? pick.savingPerCallUsd < 0 ? `, ${usd(-pick.savingPerCallUsd)} more than now` : `, ${usd(pick.savingPerCallUsd)} less than now` : ""}.${paybackLine(result) ? ` ${paybackLine(result)}` : ""}`;
    const tried = result.candidates.filter(item => item.status !== "unavailable").length;
    return `Keep ${named}: none of the ${tried} cheaper model${tried === 1 ? "" : "s"} OpenMerit tried on your stored production calls lost as few of them to production's answers as ${named} did when sent them again; each model's note says how many.`;
  }
  if (pick) return `Switch from ${named} to \`${pick.model}\` on ${pick.endpoint}: it passed ${rate(pick.passes, pick.total)} of the cases at ${usd(pick.costPerCallUsd)} a call${pick.savingPerCallUsd !== null ? pick.savingPerCallUsd < 0 ? `, ${usd(-pick.savingPerCallUsd)} more than now` : `, ${usd(pick.savingPerCallUsd)} less than now` : ""}.${paybackLine(result) ? ` ${paybackLine(result)}` : ""}${result.grading?.summary ? ` ${result.grading.summary}` : ""}`;
  if (result.status === "keep_current") {
    if (result.grading?.bar === "criteria" && result.grading.summary) {
      // A current model that misses the checks too is no endorsement: nothing met them, so there is nothing to switch to.
      return result.grading.failedChecks.length
        ? `No model OpenMerit tried meets your checks, ${named} included, so there is nothing to switch to: ${result.grading.summary}`
        : `Keep ${named}: ${result.grading.summary}`;
    }
    // Try this model tried a few cheaper models, not every one: say so, and that a search may still find one.
    if (result.kind === "try") {
      const tried = result.candidates.filter(item => item.status !== "unavailable").length;
      return `Keep ${named} for now: none of the ${tried} cheaper model${tried === 1 ? "" : "s"} OpenMerit tried did as well, or you graded ${tried === 1 ? "it" : "them"} worse; the notes say which.${result.evalVersion === undefined ? "" : " Run the task again to search every model on the eval your grades accepted."}`;
    }
    const best = result.top[0];
    const baseline = result.baseline;
    return best && baseline
      ? `Keep ${named}: ${best.model} passed ${best.passes}/${best.total} but costs ${usd(best.costPerCallUsd)} per call against ${usd(baseline.costPerCallUsd)}, and no measured model was both as accurate and cheaper.`
      : `Keep ${named}: no cheaper model passed as many cases${baseline ? ` as its ${baseline.passes}/${baseline.total}` : ""}.`;
  }
  return {
    baseline_failed: `${Named} could not be measured, or passed too few cases to compare against; the notes say which.`,
    below_floor: `${Named} passed under 80% of its own eval, so the eval cannot tell models apart and no model is recommended. Its failed cases say why.`,
    no_cases: "No case has a known correct answer, so nothing was measured.",
    no_candidates: "No allowed model is cheaper than the current one.",
    agent_eval_failed: "Every qualified switch failed the agent's eval, so none is proposed.",
    not_accepted: "After the last round of grading, the eval still disagreed with your grades, so no model is recommended. Run the task again to start over.",
    stopped: "The run stopped at its budget before the finalists were measured, so it proposes no switch. The models below are what it measured until then.",
    failed: "The run failed before it finished, so it proposes no switch. The models below are what it measured until then.",
    picked: "",
  }[result.status];
}

export function renderMarkdown(input: { jobId: string; bundle: TaskBundle; result: JobResult; provisional: Provisional | null; createdAt: string }): string {
  const { result, bundle } = input;
  const lines = [
    `# OpenMerit report: ${bundle.task}`, "",
    `Job \`${input.jobId}\`, ${input.createdAt}. Catalogue ${result.catalogueVersion}.`, "",
    "## Result", "",
  ];
  lines.push(reasonFor(result, bundle.current.model));
  const confidence = confidenceLine(result.confidence);
  if (confidence) lines.push("", confidence);
  if (result.edit.edits.length) lines.push("", "Edits:", ...result.edit.edits.map(edit => `- \`${edit.file}:${edit.line}\`: \`${edit.before}\` → \`${edit.after}\``));
  if (result.edit.instructions) lines.push("", result.edit.instructions);
  if (result.failedCases?.length) lines.push("", `## Cases \`${bundle.current.model}\` failed`, "", ...result.failedCases.map(item => `- \`${item.caseId}\` (${item.kind}): ${item.reason}`));
  if (result.invalidCases?.length) lines.push("", "## Cases left out", "", "The eval cannot run these cases for any model, so they count in no pass rate:", "", ...result.invalidCases.map(item => `- \`${item.caseId}\`: ${item.reason}`));
  lines.push("", "## Models", "", "| Model | Endpoint | Paid by | Stage | Passed | Cost per call | Latency | Qualified |", "| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const item of [result.baseline, ...result.candidates].filter((value): value is MeasuredModel => value !== null)) {
    lines.push(`| \`${item.model}\`${item.inCatalogue ? "" : " (measured only)"} | ${item.endpoint} | ${item.funding === "openmerit" ? "OpenMerit" : "you"} | ${item.stage} | ${item.status === "unavailable" ? "unavailable" : rate(item.passes, item.total)} | ${usd(item.costPerCallUsd)}${item.costIsEstimate ? " (estimate)" : ""} | ${item.latencyMs === null ? "–" : `${item.latencyMs} ms`} | ${item.role === "baseline" ? "current" : item.qualified ? "yes" : "no"} |`);
  }
  if (result.kind === "try") lines.push("", `Tried ${result.candidates.length} cheaper model${result.candidates.length === 1 ? "" : "s"} in turn, once each on all ${result.cases.total} cases (${result.cases.fromExamples} from your examples, ${result.cases.written} written), instead of searching every model.`);
  else if (result.production) {
    const tried = new Set(result.production.trials.map(trial => `${trial.endpoint}/${trial.model}`)).size;
    lines.push("", `Tried ${tried} of the ${result.search.pool + result.search.unplaced} models in the pool on ${result.production.replayable} of the task's stored production calls (${result.production.method}), each answer compared with production's by a judge.`);
  } else lines.push("", `Searched ${result.search.pool} ranked models${result.search.unplaced ? ` and ${result.search.unplaced} placed by measurement only` : ""} on ${result.search.samples.length} sample cases, then finalists and challengers on all ${result.cases.total} cases (${result.cases.fromExamples} from your examples, ${result.cases.written} written).`);
  const misses = nearMissLine(result);
  if (misses) lines.push("", misses);
  if (result.search.shortfall) lines.push("", result.search.shortfall);
  if (result.basedOn?.length) lines.push("", "Based on:", ...result.basedOn.map(line => `- ${line}`));
  if (result.agentEval) lines.push("", "## Agent eval", "", result.agentEval.status === "missing" ? result.agentEval.warning ?? "The agent has no eval." : `${result.agentEval.passed ? "Passed" : "Failed"}: the agent passed ${result.agentEval.baseline ? rate(result.agentEval.baseline.passes, result.agentEval.baseline.total) : "?"} with its current models.`);
  lines.push("", "## Spend", "", `OpenMerit-paid ${usd(result.spend.openmeritUsd)}, paid on your endpoints ${usd(result.spend.customerUsd)}.`);
  const from = Object.entries(result.guardrails.from);
  if (from.length) lines.push("", "## Guardrails", "", ...from.map(([key, level]) => `- ${key}: ${JSON.stringify((result.guardrails.effective as Record<string, unknown>)[key])}, from the ${level} level`));
  if (result.guardrails.rejected.length) lines.push("", "Not applied:", ...result.guardrails.rejected.map(item => `- ${item.key} at the ${item.level} level: ${item.reason}`));
  if (result.notices.length) lines.push("", "## Notes", "", ...result.notices.map(notice => `- ${notice}`));
  return `${lines.join("\n")}\n`;
}
