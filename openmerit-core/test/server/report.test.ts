// The edit a job proposes: only the model ID string literal in a code ref changes, written as the
// pick's endpoint calls the model, and a ref without one gets an instruction instead.
import assert from "node:assert/strict";
import { test } from "node:test";
import { catalogueIndex } from "../../src/server/engine.ts";
import type { Option } from "../../src/job/pool.ts";
import { confidenceOf, proposeEdit, reasonFor, type JobResult } from "../../src/job/report.ts";
import type { TaskBundle } from "../../src/ranking/index.ts";
import { catalogue } from "./helpers.ts";

const { find } = catalogueIndex(catalogue);
const pick: Option = { key: "inclusionai/ling-3.0-flash", model: "inclusionai/ling-3.0-flash", endpoint: "openrouter", endpointModel: "inclusionai/ling-3.0-flash", eci: 148.16, price: 0.084, funding: "openmerit", inCatalogue: true };
const task = (spelling: string, current = "anthropic/claude-sonnet-5.5"): TaskBundle => ({
  task: "ticket classifier", current: { model: current }, prompt: { messages: [{ role: "user", content: "{{ticket}}" }] }, output: { kind: "label", labels: ["billing"] },
  codeRefs: [{ file: "src/classify.ts", line: 3, spelling }],
});

test("an edit replaces only the model ID literal, with the full ID on OpenRouter, and says when the literal is a fallback", () => {
  const fallback = proposeEdit(task('process.env.CLASSIFIER_MODEL ?? "gpt-4.1-mini"'), pick, "openrouter", find);
  assert.deepEqual(fallback.edits.map(edit => edit.after), ['process.env.CLASSIFIER_MODEL ?? "inclusionai/ling-3.0-flash"']);
  assert.match(fallback.instructions ?? "", /The code's literal is a fallback; production's model comes from elsewhere \(for example an environment variable\)\. Set it to `inclusionai\/ling-3\.0-flash`\./);

  const plain = proposeEdit(task('"anthropic/claude-sonnet-5.5"'), pick, "openrouter", find);
  assert.deepEqual(plain.edits.map(edit => [edit.before, edit.after]), [['"anthropic/claude-sonnet-5.5"', '"inclusionai/ling-3.0-flash"']]);
  assert.equal(plain.instructions, null);
  // A bare literal of the current model still gets the full ID, since OpenRouter needs it.
  assert.deepEqual(proposeEdit(task("model: 'claude-sonnet-5.5',"), pick, "openrouter", find).edits.map(edit => edit.after), ["model: 'inclusionai/ling-3.0-flash',"]);

  const none = proposeEdit(task("process.env.CLASSIFIER_MODEL"), pick, "openrouter", find);
  assert.deepEqual(none.edits, []);
  assert.match(none.instructions ?? "", /`src\/classify\.ts:3` \(`process\.env\.CLASSIFIER_MODEL`\) holds no model ID string, so it is not edited: set the model it gives ticket classifier to `inclusionai\/ling-3\.0-flash`/);

  // On the customer's own endpoint, the edit uses the name that endpoint calls the model by.
  const own: Option = { ...pick, key: "acme/fine-tune-1", model: "acme/fine-tune-1", endpoint: "acme", endpointModel: "fine-tune-1", eci: null, inCatalogue: false };
  const moved = proposeEdit(task('"claude-sonnet-5.5"'), own, "openrouter", find);
  assert.deepEqual(moved.edits.map(edit => edit.after), ['"fine-tune-1"']);
  assert.match(moved.instructions ?? "", /Call it on your endpoint acme instead of openrouter\./);
});

test("a verdict's confidence names what limits it: written, few or unchecked cases, a judge that disagrees with the person, and failures no person confirmed", () => {
  const verdict = { status: "keep_current" as const, repeats: 3, unconfirmedFailures: [] as string[] };
  const all = (total: number) => ({ agreed: total, total, falsePass: 0, falseFail: 0 });
  // GKS's run: 7 cases OpenMerit wrote, judged, with a person's grades the judge agreed with.
  const written = confidenceOf({ ...verdict, cases: 7, realCases: 0, grader: "judge", agreement: all(12) })!;
  assert.equal(written.level, "low");
  assert.deepEqual(written.reasons, [
    "Every case was written by OpenMerit; none comes from your code, tests or production.",
    "It rests on 7 distinct cases, each run 3 times, so one case can change the verdict.",
  ]);
  assert.match(written.next ?? "", /^To raise it, send real inputs with known answers as examples/);

  // Real cases with expected answers, enough of them: nothing limits it.
  assert.deepEqual(confidenceOf({ ...verdict, cases: 30, realCases: 30, grader: "expected_output", agreement: null }), { level: "high", reasons: [], next: null });
  // Both sides of each boundary: 20 cases are enough and 19 are not; half real is enough and under half is not.
  assert.equal(confidenceOf({ ...verdict, cases: 20, realCases: 10, grader: "expected_output", agreement: null })!.level, "high");
  assert.deepEqual(confidenceOf({ ...verdict, cases: 19, realCases: 19, grader: "expected_output", agreement: null })!.reasons, ["It rests on 19 distinct cases, each run 3 times, so one case can change the verdict."]);
  const mostlyWritten = confidenceOf({ ...verdict, cases: 20, realCases: 9, grader: "expected_output", agreement: null })!;
  assert.deepEqual([mostlyWritten.level, mostlyWritten.reasons], ["medium", ["Only 9 of the 20 cases are real; OpenMerit wrote the rest."]]);
  // A judge counts against it only until a person checks it.
  assert.equal(confidenceOf({ ...verdict, cases: 30, realCases: 30, grader: "judge", agreement: null })!.level, "medium");
  assert.equal(confidenceOf({ ...verdict, cases: 30, realCases: 30, grader: "judge", agreement: all(12) })!.level, "high");
  // A judge that agrees with the person on under 90% of their grades counts against it, whichever way it errs: 9 of 10 is enough, 8 of 9 is not.
  assert.equal(confidenceOf({ ...verdict, cases: 30, realCases: 30, grader: "judge", agreement: { agreed: 9, total: 10, falsePass: 1, falseFail: 0 } })!.level, "high");
  const disagreeing = confidenceOf({ ...verdict, cases: 30, realCases: 30, grader: "judge", agreement: { agreed: 8, total: 9, falsePass: 0, falseFail: 1 } })!;
  assert.deepEqual([disagreeing.level, disagreeing.reasons], ["medium", ["The judge agreed with your grades on 8 of 9 answers; it failed 1 you graded right. Its grades of the other answers may be off as often."]]);
  // One failure nobody confirmed is enough for low, and comes first.
  const unconfirmed = confidenceOf({ ...verdict, cases: 30, realCases: 30, grader: "expected_output", agreement: null, unconfirmedFailures: ["written-4"] })!;
  assert.deepEqual([unconfirmed.level, unconfirmed.reasons[0]], ["low", "The current model failed a case no person graded as wrong (written-4), so its expected answers or the checks may be wrong."]);
  // No verdict, no confidence.
  assert.equal(confidenceOf({ ...verdict, status: "stopped", cases: 30, realCases: 30, grader: "expected_output", agreement: null }), null);
});

test("keeping the current model is no endorsement when it misses the checks too", () => {
  const result = (failedChecks: string[], summary: string): Pick<JobResult, "status" | "pick" | "grading" | "top" | "baseline" | "spend"> => ({
    status: "keep_current", pick: null, top: [], baseline: null, spend: { openmeritUsd: 0, customerUsd: 0 },
    grading: { rounds: 1, accepted: true, bar: "criteria", failedChecks, summary },
  });
  assert.equal(reasonFor(result(["G1"], "Your current model fails 1 of your checks (G1), and no model OpenMerit tried passes them.") as JobResult, "openai/gpt-4o-mini"),
    "No model OpenMerit tried meets your checks, `openai/gpt-4o-mini` included, so there is nothing to switch to: Your current model fails 1 of your checks (G1), and no model OpenMerit tried passes them.");
  assert.match(reasonFor(result([], "Your current model meets your checks, and no cheaper model OpenMerit tried does.") as JobResult, "openai/gpt-4o-mini"), /^Keep `openai\/gpt-4o-mini`: Your current model meets/);
});

test("a Try this model run that suggests nothing says it tried a few models, not that none is cheaper, and offers a search only on a saved eval", () => {
  const model = (status: "measured" | "unavailable") => ({ status }) as JobResult["candidates"][number];
  const tried = { status: "keep_current", kind: "try", pick: null, top: [], baseline: null, spend: { openmeritUsd: 0, customerUsd: 0 }, candidates: [model("measured"), model("unavailable"), model("measured")] } as unknown as JobResult;
  assert.equal(reasonFor(tried, "openai/gpt-5.4"), "Keep `openai/gpt-5.4` for now: none of the 2 cheaper models OpenMerit tried did as well, or you graded them worse; the notes say which.");
  assert.match(reasonFor({ ...tried, evalVersion: 1 }, "openai/gpt-5.4"), /the notes say which\. Run the task again to search every model on the eval your grades accepted\.$/);
});
