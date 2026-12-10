// Scout's task evaluation: the one policy the local CLI and the cloud app both run, so a task gets the
// same verdict from either. The caller supplies `measure`, its only side effect, and `sample`, so a
// replay draws the same samples; everything else is decided here.
// 1. The current model runs every item `repeats` times. When it passes less than `floor` of its own
//    eval (80% by default), the eval cannot tell models apart, and nothing is screened or recommended. Once fewer than `sampleSize` items have passed
//    in every run so far, it stops early: another run cannot add any, and the search cannot screen.
// 2. The screen runs on the items it passed in every run, or on SMALL_EVAL of them that `sample` draws
//    when there are more: an option that misses exactly one is screened once more on that item, since
//    one miss can be chance. The caller should draw the same items for the same eval (`stableSample`),
//    so runs of one eval search the same way.
// 3. Scout Model Binary Search over the ladder (`binarySearch`), then the finalists run every item
//    `repeats` times. The leader is the finalist with the best score, then the lowest measured cost.
// 4. Challengers (`challengers`), capped at the leader's list price, or at the current model's when no
//    qualified finalist costs less per item than it does. Each is screened first, and one that passes
//    runs every item `repeats` times. Then a provisional pick, such as the model the task's last run
//    picked, gets the same treatment when no qualified model is cheaper than the current one yet, or
//    when its list price is under the cheapest qualified model's: a caller that showed it never keeps
//    the current model, or recommends a dearer model, without measuring it.
// 5. A model qualifies when it scores at least what the current model scores, meets the threshold and
//    is within the latency limit. The Top 3 are the qualified ones, cheapest per item first.
// With `trying` (Try this model, a task's first run), steps 2 to 4 are replaced: the caller's options run
// every item once, in its order, until one qualifies, costs at least MIN_SAVING less per item and the
// caller's `confirm` accepts it, such as a person comparing its answers with the current model's.
import { binarySearch, CandidateUnavailable, challengers, CHALLENGERS, FINALISTS, SAMPLE_SIZE, type Rung, type SearchResult, type Stage } from "./search.ts";

export const DEFAULT_REPEATS = 3;
export const TOP = 3;
/** The least share of its own eval the current model must pass for the eval to rank other models. */
export const EVAL_FLOOR = 0.8;
/** A switch must cost at least this much less per item than the current model; a smaller saving is within measurement noise, so the current model stays. */
export const MIN_SAVING = 0.1;
/** The most items a screen runs on: every item the current model passed in every run, or this many drawn from them. */
export const SMALL_EVAL = 20;

/** Passes over item runs for one kind of item, such as typical, edge or guardrail cases. */
export interface KindRate { kind: string; passes: number; total: number }

/**
 * One measured run: pass or fail per item, and what the candidate's calls cost (null when unknown).
 * `checks` names the spec's checks (C…, G…, S…) each failed item failed, when its grader named them.
 */
export interface Measurement {
  items: Readonly<Record<string, boolean>>; costUsd: number | null; costIsEstimate?: boolean; latencyMs?: number | null; checks?: Readonly<Record<string, readonly string[]>>;
  /**
   * Failed items whose model call failed or timed out, rather than answered wrongly. They are measured
   * once more before they count; when they fail again, the option is unavailable, not failed.
   */
  errored?: readonly string[];
  /**
   * Items no grader could grade, such as a case the judge's provider refuses to read (a content filter):
   * they are left out of the evaluation for every model, the current one included, from then on.
   */
  ungradable?: readonly string[];
}

/** The share of cases a model must pass each criterion on, unless the task sets `criteriaPassRate`. */
export const CRITERIA_PASS_RATE = 0.9;

/** A task's criteria (C…) and the checks every case must pass: its guardrails (G…) and step checks (S…). */
export interface Criteria { criteria: readonly string[]; guardrails: readonly string[]; passRate?: number }

/**
 * Whether runs meet the task's criteria: every guardrail and step check passes on every item run, and
 * each criterion on at least `passRate` of them. A failed item run whose grader named no check, such
 * as a wrong label or a failed call, counts against every criterion. `failed` lists the checks missed.
 */
export function meetsCriteria(runs: readonly Measurement[], spec: Criteria): { meets: boolean; failed: string[] } {
  const rate = spec.passRate ?? CRITERIA_PASS_RATE;
  let total = 0;
  const misses = new Map<string, number>();
  for (const run of runs) for (const [item, pass] of Object.entries(run.items)) {
    total++;
    if (pass) continue;
    const named = run.checks?.[item]?.length ? run.checks[item]! : spec.criteria;
    for (const check of new Set(named)) misses.set(check, (misses.get(check) ?? 0) + 1);
  }
  const failed = [
    ...spec.guardrails.filter(check => misses.has(check)),
    ...spec.criteria.filter(check => total && (total - (misses.get(check) ?? 0)) / total < rate - 1e-9),
  ];
  return { meets: total > 0 && !failed.length, failed };
}

/** What a measure call runs: the current model, a screen on the samples, or a full run of every item. */
export interface MeasureCall {
  role: "baseline" | "screen" | "final";
  /** How the option was reached; `baseline` for the current model. */
  stage: Stage | "baseline";
  /** 1-based; a screen is 1, and 2 for its retry on the item it missed. */
  repeat: number;
  /** 2 when this call measures again the items an earlier call with the same role, stage and repeat lost to failed calls. */
  attempt?: 2;
  /** The provisional pick's screen and runs. */
  provisional?: true;
}

/**
 * Thrown by `measure` while it measures a challenger or the provisional pick, such as when the budget
 * refuses it: the challengers end there, and the result still ranks what was measured.
 */
export class EndChallengers extends Error {
  override readonly name = "EndChallengers";
}

// By name, as search.ts does, since a caller may load its own copy of the engine.
const unavailable = (error: unknown): error is Error => error instanceof Error && error.name === "CandidateUnavailable";
const ends = (error: unknown): error is Error => error instanceof Error && error.name === "EndChallengers";

/** Totals over some runs. `score` is passes over total item runs; `costPerItemUsd` is null when any run's cost is unknown. */
export interface Score { passes: number; total: number; score: number | null; costPerItemUsd: number | null; costIsEstimate: boolean; latencyMs: number | null }

/** Why a measured model did not qualify, or null when it did. `criteria`: it missed the task's criteria. */
/** `regressed`: it failed, in most of its runs, an item the current model passed in every run. `graded`: it qualified, but `trying`'s confirm turned it down. */
export type Shortfall = "unmeasured" | "score" | "regressed" | "criteria" | "threshold" | "latency" | "graded" | null;

export interface Rules {
  /** The lowest pass rate (0 to 1) that qualifies, such as an eval's own threshold. */
  threshold?: number | null;
  maxLatencyMs?: number | null;
}

/** An option the evaluation tried. Its score is the full runs' once measured, else its screen's. */
export interface Evaluated<T> extends Score {
  option: T;
  stage: Stage;
  provisional: boolean;
  /** `unmeasured`: it passed its screen, but its full runs did not finish (measure returned null). */
  status: "measured" | "screened_out" | "unavailable" | "unmeasured";
  screen: Measurement | null;
  runs: Measurement[];
  reason: string | null;
  qualified: boolean;
  shortfall: Shortfall;
  /** Items the current model passed in every run that this option failed in most of its runs. */
  regressed: string[];
}

/** What an evaluation has measured so far; pass one in to read it when `measure` throws part-way. */
export interface Progress<T> { baseline: Measurement[]; tried: Map<string, Evaluated<T>> }
export const newProgress = <T>(): Progress<T> => ({ baseline: [], tried: new Map() });

export interface EvaluateInput<T extends Rung> {
  /** The candidates, weakest first. */
  ladder: readonly T[];
  /** Options the ladder cannot place, such as fine-tunes without an ECI: always challengers. */
  unplaced?: readonly T[];
  /** How strong an option is, such as its ECI: challengers must be stronger than the leader. */
  strength: (option: T) => number;
  /** Every item, or null when the current model's first run says which there are. */
  items: readonly string[] | null;
  repeats: number;
  rules?: Rules;
  /** The current model's list price, the challengers' ceiling when no finalist is cheaper in use. */
  baselinePrice: number | null;
  provisional?: T | null;
  sampleSize?: number;
  /** The floor (default EVAL_FLOOR); null when the eval is the customer's own, whose threshold decides. */
  floor?: number | null;
  /** Each item's kind, for the current model's pass rate per kind. */
  kinds?: Readonly<Record<string, string>>;
  /**
   * The bar once a person has marked the current model's own answers wrong: a model qualifies when it
   * meets these criteria, not the current model's score, and the current model is one candidate among
   * the others. No floor applies, screens sample every item, and challengers have no price ceiling, so
   * the cheapest model that meets them is found even when it costs more than the current one. The
   * caller's ladder must not be limited to models cheaper than the current one.
   */
  criteria?: Criteria | null;
  /**
   * Runs `option` (null: the current model) on `items` (null: the items the caller's eval runs). Throws
   * CandidateUnavailable when the option cannot run, and EndChallengers to end the challengers. Returns
   * null when a full run will not be measured, which leaves the option unmeasured; any other throw stops
   * the evaluation.
   */
  measure: (option: T | null, items: readonly string[] | null, call: MeasureCall) => Promise<Measurement | null>;
  /** Picks `count` screening items from `reliable`, the same ones on a replay. */
  sample: (reliable: readonly string[], count: number) => readonly string[] | Promise<readonly string[]>;
  progress?: Progress<T>;
  /**
   * Try this model, in place of the search, the challengers and the provisional pick: the options of `order` run
   * every item once, in turn, until one qualifies, costs at least MIN_SAVING less per item than the current
   * model, and `confirm` accepts it. Its `reason` says why when it does not, and the next option runs. At most
   * `max` options run; one that cannot run does not count.
   */
  trying?: { order: readonly T[]; max: number; confirm: (item: Evaluated<T>) => Promise<boolean | string> } | null;
  /** Called as the evaluation goes, such as to show the search path while it runs. */
  on?: {
    trial?: (trial: { stage: Stage; option: T; measurement: Measurement; accepted: boolean }) => void;
    skipped?: (skipped: { option: T; stage: Stage | "final"; reason: string }) => void;
    searched?: (search: SearchResult<T>) => void;
    /** The challengers about to be tried, before any of them is screened. */
    challengers?: (options: readonly T[]) => void;
    /** A challenger that passed its screen, before its full runs. */
    challenger?: (option: T) => void;
  };
}

export interface EvaluateResult<T extends Rung> {
  /**
   * `too_few_reliable`: the current model passed fewer than `sampleSize` items in every run, so nothing was screened.
   * `below_floor`: it passed less than the floor of its own eval, so the eval cannot tell models apart.
   */
  status: "ranked" | "no_qualified" | "no_passing_model" | "too_few_reliable" | "below_floor";
  /** With `criteria`, `failedChecks` lists the checks the current model misses. */
  baseline: Score & { runs: Measurement[]; byKind: KindRate[]; failedChecks?: string[] };
  items: string[];
  reliable: string[];
  samples: string[];
  search: SearchResult<T> | null;
  /** Every option tried, in the order it was first tried. */
  candidates: Evaluated<T>[];
  /** Up to TOP qualified models, cheapest per item first. */
  top: Evaluated<T>[];
  /** The Top 3 that cost less per item than the current model. */
  cheaper: Evaluated<T>[];
  /** Measured models that missed the current model's score by at most one item. */
  nearMisses: Evaluated<T>[];
  /** How much the result rests on: the eval's items, the runs per model, the items the current model passed in every run, and how many a screen ran. */
  evidence: { items: number; repeats: number; reliable: number; screened: number };
  /** The challengers chosen, and those that passed their screen. */
  challenged: T[];
  challengers: T[];
  provisionalTried: boolean;
  /** Items left out for every model because no grader could grade them (Measurement.ungradable). */
  ungradable: string[];
  /** Set when `measure` threw EndChallengers: what was left untried. */
  ended: { reason: string; left: T[]; provisional: boolean } | null;
}

/** Passes per kind of item over some runs, in the order kinds first appear; items without a kind are left out. */
export function byKind(runs: readonly Measurement[], kinds: Readonly<Record<string, string>> = {}): KindRate[] {
  const rates = new Map<string, KindRate>();
  for (const run of runs) for (const [item, pass] of Object.entries(run.items)) {
    const kind = kinds[item];
    if (!kind) continue;
    const rate = rates.get(kind) ?? { kind, passes: 0, total: 0 };
    rate.total++; if (pass) rate.passes++;
    rates.set(kind, rate);
  }
  return [...rates.values()];
}

/** Why some cases count for no model: the judge's provider refused to grade them. */
export const ungradableNotice = (cases: readonly string[]) =>
  `Left out for every model, the current one included: ${cases.join(", ")}. The judge's provider refused to grade ${cases.length === 1 ? "this case" : "these cases"} (a content filter), which asking again does not change. Reword ${cases.length === 1 ? "it" : "them"} in the eval if ${cases.length === 1 ? "it matters" : "they matter"}.`;

/** The floor's verdict in words, for a result that recommends nothing. */
export function floorNote(baseline: { passes: number; total: number; byKind: readonly KindRate[] }, current: string, floor = EVAL_FLOOR): string {
  const kinds = baseline.byKind.length > 1 ? ` (${baseline.byKind.map(rate => `${rate.kind} ${rate.passes}/${rate.total}`).join(", ")})` : "";
  return `${current} passed ${baseline.passes} of ${baseline.total} case runs of its own eval${kinds}, under the ${Math.round(floor * 100)}% OpenMerit needs before the eval can tell models apart, so no model is recommended. Read why its cases failed: the expected answers or the checks may be wrong.`;
}

/** A screen and its retry as one measurement: every item either ran, and what both cost. */
function merge(runs: readonly Measurement[]): Measurement {
  if (runs.length === 1) return runs[0]!;
  const latencies = runs.flatMap(run => (run.latencyMs === undefined || run.latencyMs === null ? [] : [run.latencyMs]));
  return {
    items: Object.assign({}, ...runs.map(run => run.items)), checks: Object.assign({}, ...runs.map(run => run.checks ?? {})),
    costUsd: runs.some(run => run.costUsd === null) ? null : runs.reduce((sum, run) => sum + run.costUsd!, 0),
    costIsEstimate: runs.some(run => run.costIsEstimate === true), latencyMs: latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : null,
  };
}

/**
 * Up to `count` items of `pool`, the same ones for the same items, whatever the pool's order: each
 * item's place is a hash of `keyOf(item)`, such as its content, so an eval screens on the same cases in
 * every run until its cases change, and an item leaving the pool moves no other item.
 */
export function stableSample(pool: readonly string[], count: number, keyOf: (item: string) => string = item => item): string[] {
  const place = (text: string) => {
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193) >>> 0;
    return hash;
  };
  const placed = pool.map(item => ({ item, at: place(keyOf(item)) }));
  return placed.sort((a, b) => a.at - b.at || (a.item < b.item ? -1 : a.item > b.item ? 1 : 0)).slice(0, count).map(entry => entry.item);
}

export function score(runs: readonly Measurement[]): Score {
  let passes = 0, total = 0, cost: number | null = 0;
  const latencies: number[] = [];
  for (const run of runs) {
    for (const pass of Object.values(run.items)) { total++; if (pass) passes++; }
    cost = cost === null || run.costUsd === null ? null : cost + run.costUsd;
    if (run.latencyMs !== undefined && run.latencyMs !== null) latencies.push(run.latencyMs);
  }
  return {
    passes, total, score: total ? passes / total : null, costPerItemUsd: total && cost !== null ? cost / total : null,
    costIsEstimate: runs.some(run => run.costIsEstimate === true), latencyMs: latencies.length ? latencies.reduce((a, b) => a + b, 0) / latencies.length : null,
  };
}

/** The items of `reliable` an option failed in more than half of its runs. */
export function regressions(runs: readonly Measurement[], reliable: readonly string[]): string[] {
  return reliable.filter(item => {
    const ran = runs.filter(run => item in run.items);
    return ran.length > 0 && ran.filter(run => run.items[item] !== true).length * 2 > ran.length;
  });
}

/**
 * Why a model does not qualify, or null when it qualifies. Against the current model: it must score at
 * least what the current model scores and, paired case by case, fail none of the items the current
 * model passed in every run (`reliable`) in most of its runs. Against `criteria` when given: it meets them.
 */
export function shortfall(item: { measured: boolean; score: number | null; latencyMs: number | null; runs?: readonly Measurement[] }, baselineScore: number, rules: Rules = {}, criteria: Criteria | null = null, reliable: readonly string[] = []): Shortfall {
  if (!item.measured || item.score === null) return "unmeasured";
  if (criteria ? !meetsCriteria(item.runs ?? [], criteria).meets : item.score < baselineScore) return criteria ? "criteria" : "score";
  if (!criteria && regressions(item.runs ?? [], reliable).length) return "regressed";
  if (rules.threshold !== undefined && rules.threshold !== null && item.score < rules.threshold) return "threshold";
  if (rules.maxLatencyMs !== undefined && rules.maxLatencyMs !== null && item.latencyMs !== null && item.latencyMs > rules.maxLatencyMs) return "latency";
  return null;
}

/** The TOP qualified models: cheapest per item first (unknown cost last), then the higher score, then the weaker. */
export function rankTop<M extends { costPerItemUsd: number | null; score: number | null }>(qualified: readonly M[], strength: (item: M) => number): M[] {
  return [...qualified].sort((a, b) => (a.costPerItemUsd ?? Infinity) - (b.costPerItemUsd ?? Infinity) || b.score! - a.score! || strength(a) - strength(b)).slice(0, TOP);
}

export async function evaluateTask<T extends Rung>(input: EvaluateInput<T>): Promise<EvaluateResult<T>> {
  const { measure, strength, on = {} } = input;
  const repeats = Math.max(1, input.repeats);
  // Try this model runs every option on every item and screens nothing, so one item the current model passes is enough.
  const sampleSize = input.trying ? 1 : input.sampleSize ?? SAMPLE_SIZE;
  const rules = input.rules ?? {};
  const progress = input.progress ?? newProgress<T>();
  const { tried } = progress;

  /**
   * A measure call, then once more on the items it lost to failed or timed-out calls: those are not
   * answers. An option whose calls fail again is unavailable (a timeout must not screen a model out
   * and turn the search); the current model's count as failures.
   */
  // Items no grader could grade: out of the evaluation for every model (Measurement.ungradable).
  const excluded = new Set<string>();
  const keep = <V>(record: Readonly<Record<string, V>>) => Object.fromEntries(Object.entries(record).filter(([item]) => !excluded.has(item)));
  const strip = (run: Measurement): Measurement => (excluded.size ? { ...run, items: keep(run.items), ...(run.checks ? { checks: keep(run.checks) } : {}), ...(run.errored ? { errored: run.errored.filter(item => !excluded.has(item)) } : {}) } : run);
  const live = (list: readonly string[]) => list.filter(item => !excluded.has(item));
  const settled = async (option: T | null, items: readonly string[] | null, call: MeasureCall): Promise<Measurement | null> => {
    const found = await measure(option, items, call);
    for (const item of found?.ungradable ?? []) excluded.add(item);
    const first = found && strip(found);
    const errored = first ? (first.errored ?? []).filter(item => first.items[item] !== true) : [];
    if (!first || !errored.length) return first;
    const answered = await measure(option, errored, { ...call, attempt: 2 });
    if (!answered) return null;
    for (const item of answered.ungradable ?? []) excluded.add(item);
    const again = strip(answered);
    const still = (again.errored ?? []).filter(item => again.items[item] !== true);
    if (option && still.length) throw new CandidateUnavailable(`${still.length} of its model call${still.length === 1 ? "" : "s"} failed or timed out twice, so it was not measured`);
    return strip({
      ...first, items: { ...first.items, ...again.items }, checks: { ...first.checks, ...again.checks }, errored: still,
      costUsd: first.costUsd === null || again.costUsd === null ? null : first.costUsd + again.costUsd, costIsEstimate: first.costIsEstimate === true || again.costIsEstimate === true,
    });
  };

  // 1. The current model, with the early stop.
  const reliableOf = () => live(Object.keys(progress.baseline[0]!.items)).filter(item => progress.baseline.every(run => run.items[item] === true));
  for (let repeat = 1; repeat <= repeats; repeat++) {
    const run = await settled(null, repeat === 1 ? input.items : live(input.items ?? Object.keys(progress.baseline[0]!.items)), { role: "baseline", stage: "baseline", repeat });
    if (!run) throw new Error("The current model's run returned no measurement.");
    progress.baseline.push(run);
    if (reliableOf().length < sampleSize) break;
  }
  const items = input.items ? [...input.items] : Object.keys(progress.baseline[0]!.items);
  let reliable = reliableOf();
  const criteria = input.criteria ?? null;
  const baselineOf = () => ({ ...score(progress.baseline), runs: progress.baseline, byKind: byKind(progress.baseline, input.kinds), ...(criteria ? { failedChecks: meetsCriteria(progress.baseline, criteria).failed } : {}) });
  let baseline = baselineOf();
  const result = (status: EvaluateResult<T>["status"], rest: Partial<EvaluateResult<T>> = {}): EvaluateResult<T> => ({
    status, baseline, items, reliable, samples: [], search: null, evidence: { items: live(items).length, repeats, reliable: reliable.length, screened: 0 }, candidates: [...tried.values()], top: [], cheaper: [], nearMisses: [], challenged: [], challengers: [], provisionalTried: false, ended: null, ungradable: [...excluded], ...rest,
  });
  const floor = criteria ? null : input.floor === undefined ? EVAL_FLOOR : input.floor;
  if (floor !== null && baseline.score !== null && baseline.score < floor - 1e-9) return result("below_floor");
  // Against the criteria, a screen may use items the current model fails: it is not the bar.
  const pool = criteria ? live(items) : reliable;
  if (pool.length < sampleSize) return result("too_few_reliable");

  // 2. The samples: the whole pool, or SMALL_EVAL items drawn from a larger one. Five items decided too
  // much by chance, and evals with written cases are rarely under twenty; a single miss is retried on itself.
  const samples = input.trying ? [] : pool.length <= SMALL_EVAL ? [...pool] : [...await input.sample(pool, SMALL_EVAL)];
  const entry = (option: T, stage: Stage, provisional: boolean): Evaluated<T> => {
    let found = tried.get(option.key);
    if (!found) {
      found = { option, stage, provisional, status: "unmeasured", screen: null, runs: [], reason: null, qualified: false, shortfall: "unmeasured", regressed: [], ...score([]) };
      tried.set(option.key, found);
    }
    return found;
  };
  const screen = async (option: T, stage: Stage, provisional = false): Promise<boolean> => {
    const tracked = entry(option, stage, provisional);
    const flag = provisional ? { provisional: true as const } : {};
    // Against the criteria a screen passes when the samples meet them, as the full runs must.
    const passes = (run: Measurement, items: readonly string[]) => criteria ? meetsCriteria([run], criteria).meets : live(items).every(item => run.items[item] === true);
    const runs: Measurement[] = [];
    let accepted: boolean;
    try {
      const first = await settled(option, live(samples), { role: "screen", stage, repeat: 1, ...flag });
      if (!first) throw new Error(`The screen of ${option.key} returned no measurement.`);
      runs.push(first);
      accepted = passes(first, samples);
      // One miss, and not of a guardrail or step check, which every case must pass: screen once more on the item it missed.
      const missed = live(samples).filter(item => first.items[item] !== true);
      const broke = criteria ? meetsCriteria([first], criteria).failed.some(check => criteria.guardrails.includes(check)) : false;
      if (!accepted && missed.length === 1 && !broke) {
        const second = await settled(option, missed, { role: "screen", stage, repeat: 2, ...flag });
        if (!second) throw new Error(`The screen of ${option.key} returned no measurement.`);
        runs.push(second);
        accepted = passes(second, missed);
      }
    } catch (error) {
      if (unavailable(error)) {
        Object.assign(tracked, { status: "unavailable", reason: error.message });
        on.skipped?.({ option, stage, reason: error.message });
      }
      throw error;
    }
    const measurement = merge(runs);
    Object.assign(tracked, { screen: measurement, status: accepted ? "unmeasured" : "screened_out", ...score(runs) });
    on.trial?.({ stage, option, measurement, accepted });
    return accepted;
  };
  const full = async (option: T, stage: Stage, provisional = false, count = repeats): Promise<void> => {
    const tracked = entry(option, stage, provisional);
    for (let repeat = 1; repeat <= count; repeat++) {
      let run: Measurement | null;
      try {
        run = await settled(option, live(items), { role: "final", stage, repeat, ...(provisional ? { provisional: true as const } : {}) });
      } catch (error) {
        if (!unavailable(error)) throw error;
        Object.assign(tracked, { status: "unavailable", reason: error.message });
        on.skipped?.({ option, stage: "final", reason: error.message });
        return;
      }
      if (!run) return;
      tracked.runs.push(run);
    }
    Object.assign(tracked, { status: "measured", ...score(tracked.runs) });
  };

  /** Leaves out of every run kept so far the items found ungradable since, so every model is scored on the same items. */
  const restrip = () => {
    if (!excluded.size) return;
    progress.baseline.splice(0, progress.baseline.length, ...progress.baseline.map(strip));
    for (const item of tried.values()) {
      item.runs = item.runs.map(strip);
      if (item.screen) item.screen = strip(item.screen);
      Object.assign(item, score(item.status === "measured" ? item.runs : item.screen ? [item.screen] : []));
    }
    reliable = reliableOf(); baseline = baselineOf();
  };
  const cheaperThanBaseline = (item: Evaluated<T>) => item.costPerItemUsd !== null && (baseline.costPerItemUsd === null || item.costPerItemUsd <= baseline.costPerItemUsd * (1 - MIN_SAVING));
  const judged = (item: Evaluated<T>) => {
    item.shortfall = shortfall({ measured: item.status === "measured", score: item.score, latencyMs: item.latencyMs, runs: item.runs }, baseline.score!, rules, criteria, reliable);
    item.regressed = criteria || item.status !== "measured" ? [] : regressions(item.runs, reliable);
    item.qualified = item.shortfall === null;
  };

  // Try this model: each option in turn, once on every item, until one is good enough and cheaper, and the caller confirms it.
  if (input.trying) {
    const { order, max, confirm } = input.trying;
    let ran = 0, confirmed: Evaluated<T> | null = null;
    for (const option of order) {
      if (ran >= max) break;
      if (tried.has(option.key)) continue;
      await full(option, "search", false, 1);
      const tracked = tried.get(option.key)!;
      if (tracked.status === "unavailable") continue;
      ran++;
      restrip(); judged(tracked);
      // Against the criteria a model that meets them may cost more, as the search allows.
      if (!tracked.qualified || (!criteria && !cheaperThanBaseline(tracked))) continue;
      const answer = await confirm(tracked);
      if (answer === true) { confirmed = tracked; break; }
      Object.assign(tracked, { qualified: false, shortfall: "graded", reason: typeof answer === "string" ? answer : null });
    }
    restrip();
    const candidates = [...tried.values()];
    for (const item of candidates) if (item.shortfall !== "graded") judged(item);
    // Only the model a person confirmed is suggested: another that qualifies, such as one that saves too little, is listed but not picked.
    const top = confirmed?.qualified ? [confirmed] : [];
    const nearMisses = candidates.filter(item => item.shortfall === "score" && item.score !== null && (baseline.score! - item.score) * live(items).length <= 1 + 1e-9);
    return result(top.length ? "ranked" : "no_qualified", { candidates, top, cheaper: top.filter(cheaperThanBaseline), nearMisses });
  }

  // 3. The search and the finalists.
  const search = await binarySearch(input.ladder, (option, stage) => screen(option, stage), FINALISTS);
  on.searched?.(search);
  // With no model passing the search, only unplaced options and the provisional pick are left to try.
  for (const finalist of search.finalists) await full(finalist, tried.get(finalist.key)?.stage ?? "search");

  restrip();
  const qualifies = (item: Evaluated<T>) => shortfall({ measured: item.status === "measured", score: item.score, latencyMs: item.latencyMs, runs: item.runs }, baseline.score!, rules, criteria, reliable) === null;
  const finals = search.finalists.map(option => tried.get(option.key)!).filter(item => item.status === "measured");
  const leader = [...finals].sort((a, b) => b.score! - a.score! || (a.costPerItemUsd ?? Infinity) - (b.costPerItemUsd ?? Infinity) || strength(a.option) - strength(b.option))[0]?.option ?? null;

  // 4. The challengers, then the provisional pick.
  const finalCheaper = baseline.costPerItemUsd === null || finals.some(item => qualifies(item) && cheaperThanBaseline(item));
  const ceiling = finalCheaper || criteria || input.baselinePrice === null ? {} : { maxPrice: input.baselinePrice };
  const unplaced = input.unplaced ?? [];
  const keys = new Set(tried.keys());
  const challenged = leader ? challengers(input.ladder, leader, keys, { count: CHALLENGERS, strength, unplaced, ...ceiling }) : unplaced.filter(item => !keys.has(item.key));
  on.challengers?.(challenged);
  const passed: T[] = [];
  let ended: EvaluateResult<T>["ended"] = null;
  const challenge = async (option: T, provisional: boolean): Promise<void> => {
    try {
      if (await screen(option, "challenger", provisional)) { if (!provisional) { passed.push(option); on.challenger?.(option); } await full(option, "challenger", provisional); }
    } catch (error) {
      if (!unavailable(error)) throw error;
    }
  };
  for (const [index, option] of challenged.entries()) {
    try { await challenge(option, false); } catch (error) {
      if (!ends(error)) throw error;
      ended = { reason: error.message, left: challenged.slice(index), provisional: false };
      break;
    }
  }
  const rank = () => {
    restrip();
    const candidates = [...tried.values()];
    for (const item of candidates) judged(item);
    const top = rankTop(candidates.filter(item => item.qualified), item => strength(item.option));
    return { candidates, top, cheaper: top.filter(cheaperThanBaseline) };
  };
  let ranked = rank();
  const provisional = input.provisional ?? null;
  let provisionalTried = false;
  const underCheapest = provisional?.price != null && ranked.top[0]?.option.price != null && provisional.price < ranked.top[0].option.price;
  if (provisional && !ended && (!ranked.cheaper.length || underCheapest) && !tried.has(provisional.key)) {
    provisionalTried = true;
    try { await challenge(provisional, true); } catch (error) {
      if (!ends(error)) throw error;
      ended = { reason: error.message, left: [provisional], provisional: true };
    }
    ranked = rank();
  }

  // 5. Qualification and the Top 3.
  const nearMisses = ranked.candidates.filter(item => item.shortfall === "score" && item.score !== null && (baseline.score! - item.score) * live(items).length <= 1 + 1e-9);
  return result(ranked.top.length ? "ranked" : search.selected ? "no_qualified" : "no_passing_model", {
    samples, search, evidence: { items: live(items).length, repeats, reliable: reliable.length, screened: live(samples).length }, candidates: ranked.candidates, top: ranked.top, cheaper: ranked.cheaper, nearMisses, challenged, challengers: passed, provisionalTried, ended,
  });
}
