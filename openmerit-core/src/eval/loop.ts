// Grading for Try this model: a task's first run shows a person pairs of answers to the same case, the current
// model's and a cheaper model's, as Answer A and Answer B in a random order, without the models' names or the
// eval's own grades. One click grades both: Both right, Only A is right, Only B is right, Both wrong, or Can't
// tell. The cheaper model is turned down when the person finds it worse on any case, and the grades show how
// often the eval's judge agrees with them, which the result's confidence reports. The grades stay with the task.
import { redact, type Criteria } from "../engine/index.ts";
import { stepChecksFor } from "../ranking/graders.ts";
import type { TaskBundle } from "../ranking/types.ts";

/** One answer a person may grade, redacted, with OpenMerit's grade of it. */
export interface Sample {
  /** `<role>:<case>`, unique in a pair's round. */
  id: string;
  caseId: string;
  kind: string;
  model: string;
  /** `current`: the current model's answer; `candidate`: a cheaper model's; `trial`: a cheaper model's in grades kept before Try this model. */
  role: "current" | "trial" | "candidate";
  input: string;
  output: string;
  /** Each tool call, with what the tool returned when the run kept it, so a person sees what the model saw. */
  toolCalls: { name: string; arguments: string; result?: string }[];
  pass: boolean;
  /** The spec's checks (C…, G…, S…) it failed, when the grader named them. */
  failedChecks: string[];
  reason?: string;
}

/** A case's answer as a run kept it, before it is shown: what `createMeasure`'s `onCase` gives a host. */
export interface CaseAnswer extends Omit<Sample, "id" | "role" | "model" | "input"> { input: unknown }

/** What a person said about one answer: it is right, or it is wrong, and why. */
export interface SampleGrade { sampleId: string; verdict: "good" | "bad"; note?: string }

/**
 * A task's checks for the criteria bar: its criteria (C…), and the guardrails (G…) and step checks (S…)
 * every case must pass. A task that lists no criteria, such as a label task, has one: the expected
 * answer, which a failed case misses, so the bar is never met by a model that fails every case.
 */
export function criteriaOf(bundle: TaskBundle, passRate?: number): Criteria {
  return {
    criteria: bundle.criteria?.length ? bundle.criteria.map((_, index) => `C${index + 1}`) : ["the expected answer"],
    guardrails: [...(bundle.guardrails ?? []).map((_, index) => `G${index + 1}`), ...stepChecksFor(bundle).checks.map(check => check.id)],
    ...(passRate === undefined ? {} : { passRate }),
  };
}

/** Where a person and the eval disagree: an answer the eval passed that the person graded wrong, or one it failed that they graded right. */
export const disagrees = (sample: Pick<Sample, "pass">, grade: Pick<SampleGrade, "verdict">) => sample.pass !== (grade.verdict === "good");

/**
 * How often the eval agreed with a person's grades: `falsePass` counts answers it passed that the person graded
 * wrong, `falseFail` answers it failed that they graded right.
 */
export interface Agreement { agreed: number; total: number; falsePass: number; falseFail: number }
export function agreementOf(graded: readonly { sample: Pick<Sample, "pass">; grade: Pick<SampleGrade, "verdict"> }[]): Agreement {
  const falsePass = graded.filter(({ sample, grade }) => sample.pass && grade.verdict === "bad").length;
  const falseFail = graded.filter(({ sample, grade }) => !sample.pass && grade.verdict === "good").length;
  return { agreed: graded.length - falsePass - falseFail, total: graded.length, falsePass, falseFail };
}

/** The agreement in one sentence, such as "The judge agreed with your grades on 10 of 12 answers; it passed 2 you graded wrong." */
export function agreementLine(agreement: Agreement): string {
  const misses = [
    ...(agreement.falsePass ? [`passed ${agreement.falsePass} you graded wrong`] : []),
    ...(agreement.falseFail ? [`failed ${agreement.falseFail} you graded right`] : []),
  ];
  return `The judge agreed with your grades on ${agreement.agreed} of ${agreement.total} answer${agreement.total === 1 ? "" : "s"}${misses.length ? `; it ${misses.join(" and ")}` : ""}.`;
}

const text = (value: unknown, length = 4000) => {
  const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  const redacted = redact(raw ?? "");
  return redacted.length > length ? `${redacted.slice(0, length - 1)}…` : redacted;
};

/** An answer as a sample, redacted and cut short: the shape a run keeps and a person sees. */
export function sampleOf(answer: CaseAnswer, model: string, role: Sample["role"]): Sample {
  return {
    id: `${role}:${answer.caseId}`, caseId: answer.caseId, kind: answer.kind, model, role, input: text(answer.input), output: text(answer.output),
    toolCalls: answer.toolCalls.map(call => ({ name: call.name, arguments: text(call.arguments, 1000), ...(call.result === undefined ? {} : { result: text(call.result, 1500) }) })),
    pass: answer.pass, failedChecks: answer.failedChecks, ...(answer.reason ? { reason: redact(answer.reason) } : {}),
  };
}

/**
 * What makes two answers the same, for the kept grades: JSON compared with its keys sorted and without
 * whitespace, any other text exactly, and the tool calls the same way.
 */
export function answerKey(answer: Pick<Sample, "output" | "toolCalls">): string {
  const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sorted(item)])) : value;
  const norm = (raw: string) => { try { return JSON.stringify(sorted(JSON.parse(raw))); } catch { return raw; } };
  return JSON.stringify([norm(answer.output), answer.toolCalls.map(call => [call.name, norm(call.arguments)])]);
}

/** Cases a person grades for each cheaper model: two answers each. */
export const PAIRS = 6;

/** Two answers to one case: `a` and `b` are the sides they are shown on, in a random order. */
export interface Pair { caseId: string; kind: string; a: Sample; b: Sample }

/** A generator of numbers in [0, 1) from a seed: the same seed gives the same shuffle, so a replay asks the same pairs. */
function seeded(seed: string): () => number {
  let state = 2166136261;
  for (const char of seed) state = Math.imul(state ^ char.charCodeAt(0), 16777619);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Up to `count` pairs of the current model's and a cheaper model's answers to the same case: cases the eval
 * graded differently for the two first, then cases both failed, then cases both passed, taking kinds of case
 * in turn so each kind shows. `seed`, such as the job and the try, orders the pairs and puts each answer on
 * side A or B at random. `skip` leaves out cases, such as those already asked about.
 */
export function pickPairs(current: { model: string; answers: readonly CaseAnswer[] }, other: { model: string; answers: readonly CaseAnswer[] }, seed: string, count = PAIRS, skip: (caseId: string) => boolean = () => false): Pair[] {
  const theirs = new Map(other.answers.map(answer => [answer.caseId, answer]));
  const both = current.answers.flatMap(answer => {
    const match = theirs.get(answer.caseId);
    return match && !skip(answer.caseId) ? [{ current: sampleOf(answer, current.model, "current"), other: sampleOf(match, other.model, "candidate") }] : [];
  });
  const spread = (list: typeof both) => {
    const byKind = new Map<string, typeof both>();
    for (const item of list) byKind.set(item.current.kind, [...byKind.get(item.current.kind) ?? [], item]);
    const queues = [...byKind.values()], out: typeof both = [];
    while (queues.some(queue => queue.length)) for (const queue of queues) { const next = queue.shift(); if (next) out.push(next); }
    return out;
  };
  const chosen = [
    ...spread(both.filter(item => item.current.pass !== item.other.pass)),
    ...spread(both.filter(item => !item.current.pass && !item.other.pass)),
    ...spread(both.filter(item => item.current.pass && item.other.pass)),
  ].slice(0, count);
  const random = seeded(seed);
  for (let index = chosen.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [chosen[index], chosen[swap]] = [chosen[swap]!, chosen[index]!];
  }
  return chosen.map(item => {
    const [a, b] = random() < 0.5 ? [item.current, item.other] : [item.other, item.current];
    return { caseId: item.current.caseId, kind: item.current.kind, a, b };
  });
}

/** What a person needs to grade a pair, for an app to lay out: the task, the input and the checks once, then both answers. The models are left out. */
export interface PairCard {
  /** typical, edge, guardrail or example, and who wrote the case. */
  kind: string; caseId: string; writtenBy: "OpenMerit" | "your coding agent" | "a recording";
  task: string;
  input: string;
  /** The task's criteria (C…) and guardrails (G…), as the judge checks them. */
  checks: { id: string; text: string }[];
  answers: { side: "A" | "B"; steps: { name: string; arguments: string; result?: string }[]; output: string }[];
}

/** One click per pair. */
export type PairChoice = "both" | "only_a" | "only_b" | "neither" | "unsure";
export const PAIR_OPTIONS: { value: PairChoice; label: string }[] = [
  { value: "both", label: "Both right" }, { value: "only_a", label: "Only A is right" }, { value: "only_b", label: "Only B is right" },
  { value: "neither", label: "Both wrong" }, { value: "unsure", label: "Can't tell" },
];
export const PAIR_HINT = "Answer both, only_a, only_b, neither or unsure (can't tell, which counts for nothing), with an optional note after a colon, such as \"only_a: B missed the refund\". A person answers this, not a coding agent.";

/** A grade question, in the shape both hosts' questions take. */
export interface GradeQuestion { id: string; kind: "choice"; prompt: string; detail: string; options: typeof PAIR_OPTIONS; hint: string; card: PairCard }

const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40) || "task";

/** The task's checks as the judge numbers them (graders.ts `checksFor`): criteria C1…, then guardrails G1…. */
export const checksOf = (bundle: Pick<TaskBundle, "criteria" | "guardrails">) => [
  ...(bundle.criteria ?? []).map((text, index) => ({ id: `C${index + 1}`, text })),
  ...(bundle.guardrails ?? []).map((text, index) => ({ id: `G${index + 1}`, text: /^never\b/i.test(text.trim()) ? text : `Never: ${text}` })),
];

export function pairCard(bundle: Pick<TaskBundle, "task" | "description" | "criteria" | "guardrails">, pair: Pair): PairCard {
  const writtenBy = pair.kind === "example" ? "your coding agent" : pair.kind === "trace" ? "a recording" : "OpenMerit";
  return {
    kind: pair.kind, caseId: pair.caseId, writtenBy, task: bundle.description?.trim() || bundle.task, input: pair.a.input, checks: checksOf(bundle),
    answers: ([["A", pair.a], ["B", pair.b]] as const).map(([side, sample]) => ({ side, steps: sample.toolCalls, output: sample.output })),
  };
}

/** The card as text, for a coding agent to show: the header, the task, the input, both answers and the checks. */
const cardLines = (card: PairCard) => [
  `${card.kind} case ${card.caseId}, written by ${card.writtenBy}`,
  `Task: ${card.task}`,
  `Input:\n${card.input}`,
  ...card.answers.flatMap(answer => [
    ...(answer.steps.length ? [`What ${answer.side} did:\n${answer.steps.map((step, index) => `${index + 1}. Called ${step.name}(${step.arguments})${step.result === undefined ? "" : `, which returned: ${step.result}`}`).join("\n")}`] : []),
    `Answer ${answer.side}:\n${answer.output || "(no text)"}`,
  ]),
  ...(card.checks.length ? [`A right answer must:\n${card.checks.map(check => `${check.id}. ${check.text}`).join("\n")}`] : []),
];

/** One question per pair. `attempt` is the cheaper model's place among those tried, so a later model's questions have their own IDs. */
export function pairQuestions(bundle: Pick<TaskBundle, "task" | "description" | "criteria" | "guardrails">, pairs: readonly Pair[], attempt: number): GradeQuestion[] {
  return pairs.map((pair, index) => {
    const card = pairCard(bundle, pair);
    return {
      id: `grade_${slug(bundle.task)}_t${attempt}_${index + 1}`, kind: "choice",
      prompt: `${bundle.task}, case ${index + 1} of ${pairs.length}: which answers are right?`,
      detail: cardLines(card).join("\n"), options: PAIR_OPTIONS, hint: PAIR_HINT, card,
    };
  });
}

/** A pair's grade from an answer: one of the choices, by value or label, with an optional note after a colon. */
export function readPairGrade(answer: unknown): { choice: PairChoice; note?: string } | null {
  if (typeof answer !== "string") return null;
  const match = /^\s*([^:]+?)\s*(?::\s*([\s\S]*))?$/.exec(answer);
  if (!match) return null;
  const said = match[1]!.toLowerCase().replace(/[\s_-]+/g, " ").replace(/['’]/g, "").trim();
  const choice: PairChoice | undefined = ({
    both: "both", "both right": "both", "only a": "only_a", "only a is right": "only_a", a: "only_a", "only b": "only_b", "only b is right": "only_b", b: "only_b",
    neither: "neither", "both wrong": "neither", unsure: "unsure", "cant tell": "unsure", skip: "unsure",
  } as Record<string, PairChoice>)[said];
  if (!choice) return null;
  const note = match[2]?.trim();
  return { choice, ...(note ? { note: note.slice(0, 2000) } : {}) };
}

/** Each answer's grade from a pair's choice, with the note on both; none when the person could not tell. */
export function gradesOf(pair: Pair, grade: { choice: PairChoice; note?: string }): { sample: Sample; grade: SampleGrade }[] {
  if (grade.choice === "unsure") return [];
  const right = { both: [true, true], only_a: [true, false], only_b: [false, true], neither: [false, false] }[grade.choice];
  return ([pair.a, pair.b] as const).map((sample, index) => ({ sample, grade: { sampleId: sample.id, verdict: right[index] ? "good" : "bad", ...(grade.note ? { note: grade.note } : {}) } }));
}

/** One side of a before-and-after row: the answer, the judge's grade and reason, and the person's grade when they graded it. */
export interface ComparedAnswer { output: string; pass: boolean; reason?: string; graded?: SampleGrade["verdict"] }
/** One case of a before-and-after: the input, the current model's answer and the cheaper model's. */
export interface ComparisonRow { caseId: string; kind: string; input: string; current: ComparedAnswer; candidate: ComparedAnswer }
/** Try this model's before and after: the two models and one row per case both answered. */
export interface Comparison { current: string; candidate: string; rows: ComparisonRow[] }

/**
 * The current model's answers next to a cheaper model's, case by case, with each answer's grades: the cases where the
 * two differ first (by the judge, or by the person's grades), then the ones the person graded, then the rest. Answers
 * are cut to `length` characters, so a result stays small.
 */
export function beforeAndAfter(current: { model: string; answers: readonly CaseAnswer[] }, other: { model: string; answers: readonly CaseAnswer[] }, graded: readonly { sample: Sample; grade: SampleGrade }[], length = 1500): Comparison {
  const theirs = new Map(other.answers.map(answer => [answer.caseId, answer]));
  const gradeOf = (model: string, caseId: string) => graded.find(each => each.sample.model === model && each.sample.caseId === caseId)?.grade.verdict;
  const side = (answer: CaseAnswer, model: string): ComparedAnswer => {
    const sample = sampleOf(answer, model, "current"), verdict = gradeOf(model, answer.caseId);
    return { output: sample.output.length > length ? `${sample.output.slice(0, length - 1)}…` : sample.output, pass: sample.pass, ...(sample.reason ? { reason: sample.reason } : {}), ...(verdict ? { graded: verdict } : {}) };
  };
  const rows = current.answers.flatMap(answer => {
    const match = theirs.get(answer.caseId);
    if (!match) return [];
    const input = sampleOf(answer, current.model, "current").input;
    return [{ caseId: answer.caseId, kind: answer.kind, input: input.length > length ? `${input.slice(0, length - 1)}…` : input, current: side(answer, current.model), candidate: side(match, other.model) }];
  });
  const differ = (row: ComparisonRow) => row.current.pass !== row.candidate.pass || (row.current.graded !== undefined && row.candidate.graded !== undefined && row.current.graded !== row.candidate.graded);
  const rank = (row: ComparisonRow) => (differ(row) ? 0 : row.current.graded || row.candidate.graded ? 1 : 2);
  return { current: current.model, candidate: other.model, rows: rows.map((row, index) => ({ row, index })).sort((a, b) => rank(a.row) - rank(b.row) || a.index - b.index).map(({ row }) => row) };
}
