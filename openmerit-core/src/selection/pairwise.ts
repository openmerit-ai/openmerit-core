// pairwise-judge-v1: a judge compares each candidate's answer with production's on the task's stored
// inputs. From the spot-check design (Rethinking OpenMerit), with its later findings:
// - Candidates cheaper than the current model are tried one at a time in `tryOrder` (the cheapest the
//   catalogue rates as capable first), at most MAX_TRIES, and the first that holds up is the pick.
//   Binary search is not used: it assumes a stronger model passes wherever a weaker one does, which
//   does not hold task by task.
// - The judge sees every pair in both orders, against position bias. An input counts as lost only when
//   the candidate loses in both orders; a verdict that flips with the order is contested, left out of
//   the pass rule and reported for a person. A judge that contests more than MAX_CONTESTED of a round,
//   or gives no usable verdict on any input, decides nothing, and the candidate does not pass.
// - Judges rarely say "same", so "no input lost" would fail almost everything. The bar is a noise floor:
//   the current model is run again on the same inputs and the same judge compares the rerun with its
//   own production answer; a candidate passes when it loses no more inputs than that rerun did. An input
//   the current model cannot answer again is left out of both counts.
// - Answers that match (the same label, equal JSON, the same tool calls) are "same" without a judge.
// - A judge from another family than the models it compares, when there is one.
// - A candidate that passes its screen (SCREEN_INPUTS) runs a confirm round on up to CONFIRM_INPUTS
//   inputs it has not seen, and at least MIN_CONFIRM: a task with fewer inputs measures nothing.
// The job's ledger bounds the spend: when it refuses a call, the method stops and returns its finished rounds.
import { isDeepStrictEqual } from "node:util";
import { tryOrder } from "../engine/provisional.ts";
import type { Answer, Bench, Input, Option, SelectionInput, SelectionMethod, SelectionResult, Trial, Verdict } from "./index.ts";

export const SCREEN_INPUTS = 15;
export const CONFIRM_INPUTS = 30;
export const MAX_TRIES = 8;
/** The largest share of a round the judge may contest before the round decides nothing. */
export const MAX_CONTESTED = 1 / 3;
/** The fewest unseen inputs a confirm round may have; a task with fewer than SCREEN_INPUTS + MIN_CONFIRM inputs measures nothing. */
export const MIN_CONFIRM = 10;
/** Inputs a round measures at once. */
const PARALLEL = 5;
/** The reason on a verdict whose answer matched production's word for word, which no judge was asked about. */
export const MATCHES = "Matches production's answer.";
const clip = (text: string) => (text.length > 500 ? `${text.slice(0, 499)}…` : text);
/** An answer as a run shows it to a person: its text, then each tool call, cut to 500 characters. */
export const shownAnswer = (answer: Answer): string => clip([answer.text, ...answer.toolCalls.map(call => `[${call.name} ${call.arguments}]`)].join("\n"));

/** Thrown out of a round: the job's ledger refused a call, or the current model cannot run these inputs. */
class Stop extends Error { override readonly name = "Stop"; }

/** `work` on every item, at most `limit` at a time; results in the items' order. After a throw, no worker starts another item, and the first error is rethrown once all have stopped. */
async function each<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0, failure: { error: unknown } | null = null;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (let at = next++; at < items.length && !failure; at = next++) {
      try { results[at] = await work(items[at]!); } catch (error) { failure ??= { error }; }
    }
  }));
  if (failure) throw (failure as { error: unknown }).error;
  return results;
}

const parse = (text: string): { ok: true; value: unknown } | { ok: false } => {
  try { return { ok: true, value: JSON.parse(text) }; } catch { return { ok: false }; }
};
const args = (text: string) => { const read = parse(text || "{}"); return read.ok ? read.value : text.trim(); };

/** Two answers that say the same thing without a judge: the same tool calls with equal arguments, and equal JSON or the same text (a short label in any case). */
export function sameAnswer(a: Answer, b: Answer): boolean {
  if (a.toolCalls.length !== b.toolCalls.length) return false;
  if (!a.toolCalls.every((call, index) => call.name === b.toolCalls[index]!.name && isDeepStrictEqual(args(call.arguments), args(b.toolCalls[index]!.arguments)))) return false;
  const x = a.text.trim(), y = b.text.trim();
  const jx = parse(x), jy = parse(y);
  if (jx.ok && jy.ok && typeof jx.value === "object" && jx.value !== null) return isDeepStrictEqual(jx.value, jy.value);
  const flat = (text: string) => text.replace(/\s+/g, " ");
  return x.length <= 40 && y.length <= 40 ? flat(x).toLowerCase() === flat(y).toLowerCase() : flat(x) === flat(y);
}

/** The strongest judge from none of the families, else one not from `avoid[0]`'s (the candidate's), else the strongest. */
export function judgeFor(judges: readonly Option[], avoid: readonly Option[]): Option {
  if (!judges.length) throw new Error("pairwise-judge-v1 needs at least one judge model");
  const families = new Set(avoid.map(item => item.family));
  return judges.find(item => !families.has(item.family)) ?? judges.find(item => item.family !== avoid[0]?.family) ?? judges[0]!;
}

/**
 * A candidate's answer against production's on one input, judged in both orders: lost only when it loses in both,
 * contested when the verdict follows the order. Matching answers are "same" without a judge.
 */
export async function judgeAnswer(bench: Bench, item: Input, answer: Answer, judge: Option, tag: string): Promise<{ verdict: Verdict; reason?: string; costUsd: number }> {
  if (sameAnswer(item.production, answer)) return { verdict: "same", reason: MATCHES, costUsd: 0 };
  const first = await bench.compare(item, item.production, answer, judge, `${tag}/judge-1`);
  const second = await bench.compare(item, answer, item.production, judge, `${tag}/judge-2`);
  const costUsd = first.costUsd + second.costUsd;
  if (first.preference === null || second.preference === null) return { verdict: "unjudged", reason: `The judge ${judge.model} gave no usable verdict.`, costUsd };
  const lost = first.preference === "a" && second.preference === "b", won = first.preference === "b" && second.preference === "a";
  const flipped = first.preference !== "same" && first.preference === second.preference;
  return lost ? { verdict: "worse", costUsd } : won ? { verdict: "better", costUsd } : flipped ? { verdict: "contested", reason: "The verdict followed the order the answers were shown in.", costUsd } : { verdict: "same", costUsd };
}

const budgetRefused = (error: unknown) => error instanceof Error && error.name === "BudgetRefused";

const ID = "pairwise-judge-v1";

export const pairwiseJudge: SelectionMethod = {
  id: ID,
  async select(input: SelectionInput): Promise<SelectionResult> {
    const { bench, current, key } = input;
    const result: SelectionResult = { method: ID, outcome: "keep_current", pick: null, trials: [], unavailable: [], evidence: { inputs: input.inputs.length, screened: 0, confirmed: 0 }, currentCostPerInputUsd: null, stopped: null, spentUsd: 0, notes: [] };
    if (input.inputs.length < SCREEN_INPUTS + MIN_CONFIRM) {
      result.outcome = "too_few_inputs";
      result.notes.push(`Only ${input.inputs.length} stored inputs can be replayed; a screen and its confirm round need ${SCREEN_INPUTS + MIN_CONFIRM}.`);
      return result;
    }
    if (current.price === null) {
      result.notes.push(`${current.model} has no known price, so no candidate can be shown to cost less.`);
      return result;
    }
    const screen = input.inputs.slice(0, SCREEN_INPUTS), confirm = input.inputs.slice(SCREEN_INPUTS, SCREEN_INPUTS + CONFIRM_INPUTS);

    /** An answer against production's on one input, judged in both orders. */
    const judged = async (item: Input, answer: Answer, judge: Option, tag: string): Promise<{ verdict: Verdict; reason?: string }> => {
      const { costUsd, ...outcome } = await judgeAnswer(bench, item, answer, judge, tag);
      result.spentUsd += costUsd;
      return outcome;
    };

    // The current model's rerun of each input, sent once, and its verdict against production per judge.
    // Both are kept as promises, so inputs measured at once never send or judge the same thing twice.
    const reruns = new Map<string, Promise<Answer | null>>(), floor = new Map<string, Promise<Verdict | null>>();
    let rerunUsd = 0, rerunCount = 0;
    const rerun = (item: Input): Promise<Answer | null> => {
      let known = reruns.get(item.id);
      if (!known) {
        known = bench.answer(item, current, `${key}/self/${item.id}`).then(attempt => {
          result.spentUsd += attempt.costUsd;
          rerunUsd += attempt.costUsd; rerunCount += 1;
          result.currentCostPerInputUsd = rerunUsd / rerunCount;
          if (!attempt.ok && attempt.unavailable) throw new Stop(`${current.model} cannot run these inputs again: ${attempt.reason}`);
          return attempt.ok ? attempt.answer : null;
        });
        reruns.set(item.id, known);
      }
      return known;
    };
    /** The rerun's verdict against production, by `judge`; null when the current model gave no answer this time. */
    const selfVerdict = (item: Input, judge: Option): Promise<Verdict | null> => {
      const at = `${judge.endpoint}/${judge.model}|${item.id}`;
      let known = floor.get(at);
      if (!known) {
        known = rerun(item).then(async answer => (answer ? (await judged(item, answer, judge, `${key}/self/${item.id}/${judge.endpoint}/${judge.model}`)).verdict : null));
        floor.set(at, known);
      }
      return known;
    };

    const round = async (candidate: Option, items: readonly Input[], stage: Trial["stage"]): Promise<Trial | { unavailable: string }> => {
      const judge = judgeFor(input.judges, [candidate, current]);
      const trial: Trial = { candidate, stage, judge, passed: false, losses: 0, floor: 0, counted: 0, costPerInputUsd: null, verdicts: [] };
      let unavailable: string | null = null, answerUsd = 0, sent = 0;
      const measured = await each(items, PARALLEL, async item => {
        if (unavailable !== null) return null;
        const tag = `${key}/${candidate.endpoint}/${candidate.model}/${stage}/${item.id}`;
        const attempt = await bench.answer(item, candidate, tag);
        result.spentUsd += attempt.costUsd;
        answerUsd += attempt.costUsd; sent += 1;
        if (!attempt.ok && attempt.unavailable) { unavailable = attempt.reason; return null; }
        const outcome = attempt.ok ? await judged(item, attempt.answer, judge, tag) : { verdict: "failed" as const, reason: attempt.reason };
        const shown = attempt.ok && outcome.reason !== MATCHES ? { answer: shownAnswer(attempt.answer) } : {};
        return { item, outcome: { ...outcome, ...shown }, self: await selfVerdict(item, judge) };
      });
      if (unavailable !== null) return { unavailable };
      trial.costPerInputUsd = sent ? answerUsd / sent : null;
      let contested = 0, unjudged = 0, counted = 0;
      for (const done of measured) {
        if (!done) continue;
        trial.verdicts.push({ inputId: done.item.id, ...done.outcome });
        // The current model gave no answer this time, so this input says nothing about either.
        if (done.self === null) continue;
        counted += 1;
        if (done.outcome.verdict === "worse" || done.outcome.verdict === "failed") trial.losses += 1;
        if (done.self === "worse") trial.floor += 1;
        if (done.outcome.verdict === "contested") contested += 1;
        if (done.outcome.verdict === "unjudged" || done.self === "unjudged") unjudged += 1;
      }
      trial.counted = counted;
      trial.passed = counted > 0 && unjudged === 0 && contested <= counted * MAX_CONTESTED && trial.losses <= trial.floor;
      return trial;
    };

    const seen = new Set<string>();
    const cheaper = input.candidates.filter(item => {
      const at = `${item.endpoint}/${item.model}`;
      if (seen.has(at) || (item.model === current.model && item.endpoint === current.endpoint) || item.price === null || item.price >= current.price!) return false;
      seen.add(at);
      return true;
    });
    if (!cheaper.length) result.notes.push(`No allowed model with a known price is cheaper than ${current.model}.`);
    try {
      for (const candidate of tryOrder(cheaper, current.eci).slice(0, MAX_TRIES)) {
        const screened = await round(candidate, screen, "screen");
        if ("unavailable" in screened) { result.unavailable.push({ candidate, reason: screened.unavailable }); continue; }
        result.trials.push(screened);
        result.evidence.screened = screen.length;
        if (!screened.passed) continue;
        const confirmed = await round(candidate, confirm, "confirm");
        if ("unavailable" in confirmed) { result.unavailable.push({ candidate, reason: `It passed its screen, then could not run a confirm input: ${confirmed.unavailable}` }); continue; }
        result.trials.push(confirmed);
        result.evidence.confirmed = confirm.length;
        if (confirmed.passed) { result.outcome = "switch"; result.pick = candidate; break; }
      }
    } catch (error) {
      if (error instanceof Stop) { result.stopped = "current_unavailable"; result.notes.push(error.message); }
      else if (budgetRefused(error)) { result.stopped = "budget"; result.notes.push(`Stopped before every candidate was tried: ${error instanceof Error ? error.message : String(error)}`); }
      else throw error;
    }
    return result;
  },
};
