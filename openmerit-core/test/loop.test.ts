// Try this model's grading (eval/loop.ts): blind, shuffled pairs graded with one click, the judge's agreement with them, and the before and after.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agreementOf, answerKey, beforeAndAfter, gradesOf, pairQuestions, pickPairs, readPairGrade, type CaseAnswer } from "../src/eval/loop.ts";

const answer = (caseId: string, output: string, pass: boolean, kind = "typical"): CaseAnswer => ({ caseId, kind, input: { ticket: `Ticket ${caseId}` }, output, toolCalls: [], pass, failedChecks: [] });

test("answers are the same for the kept grades when their JSON is, whatever the key order and spacing; text must match exactly", () => {
  const key = (output: string) => answerKey({ output, toolCalls: [] });
  assert.equal(key('{"b": 1, "a": {"y": [1, 2], "x": null}}'), key('{"a":{"x":null,"y":[1,2]},"b":1}'));
  assert.notEqual(key('{"a":[1,2]}'), key('{"a":[2,1]}'));
  assert.notEqual(key("billing"), key("billing "));
  assert.notEqual(answerKey({ output: "", toolCalls: [{ name: "f", arguments: '{"a":1}' }] }), answerKey({ output: "", toolCalls: [{ name: "f", arguments: '{"a":2}' }] }));
});

test("pairs show first the cases the judge graded differently for the two models, then those both failed, then the rest; the seed orders them and picks each side", () => {
  const current = { model: "m/current", answers: ["w1", "w2", "w3", "w4", "w5", "w6", "w7", "w8"].map(id => answer(id, `current ${id}`, id !== "w8")) };
  // w2 and w7: the cheaper model fails where the current passes; w8: both fail; the rest both pass.
  const other = { model: "m/cheap", answers: current.answers.map(item => ({ ...item, output: `cheap ${item.caseId}`, pass: !["w2", "w7", "w8"].includes(item.caseId) })) };
  const pairs = pickPairs(current, other, "job-1/1", 3);
  assert.deepEqual(pairs.map(pair => pair.caseId).sort(), ["w2", "w7", "w8"]);
  for (const pair of pairs) assert.deepEqual([pair.a.caseId, pair.b.caseId, new Set([pair.a.model, pair.b.model]).size], [pair.caseId, pair.caseId, 2]);
  // The same seed asks the same pairs in the same order, so a replay matches the recorded grades.
  assert.deepEqual(pickPairs(current, other, "job-1/1", 3), pairs);
  // Across seeds the current model's answer lands on both sides, and the order changes.
  const sides = new Set(), orders = new Set();
  for (let seed = 0; seed < 20; seed++) {
    const picked = pickPairs(current, other, `job-${seed}/1`, 6);
    for (const pair of picked) sides.add(pair.a.role);
    orders.add(picked.map(pair => pair.caseId).join());
  }
  assert.deepEqual([...sides].sort(), ["candidate", "current"]);
  assert.ok(orders.size > 1);
  assert.deepEqual(pickPairs(current, other, "s", 6, caseId => caseId !== "w1").map(pair => pair.caseId), ["w1"], "skip leaves cases out");
});

test("a pair question shows the input and the checks once and both answers, never which model gave which", () => {
  const bundle = { task: "Coding reviewer", description: "Reviews a claim's billing codes.", criteria: ["Flags every code not valid for the service date."], guardrails: ["Record a finding for a code not on the claim."] };
  const current = { model: "anthropic/claude-sonnet-5.5", answers: [{ ...answer("written-1", "No problems found.", true), toolCalls: [{ name: "get_claim", arguments: "{}", result: "{\"codes\":[\"J06.9\"]}" }] }] };
  const other = { model: "google/gemini-4-carbon", answers: [answer("written-1", "J06.9 is not valid.", false)] };
  const [question] = pairQuestions(bundle, pickPairs(current, other, "x"), 2);
  assert.match(question!.id, /^grade_coding_reviewer_t2_1$/);
  assert.doesNotMatch(question!.detail, /claude|gemini|current|cheap|passed|failed/i);
  assert.match(question!.detail, /Input:\n\{\n {2}"ticket": "Ticket written-1"\n\}/);
  assert.match(question!.detail, /Answer A:\n/);
  assert.match(question!.detail, /Answer B:\n/);
  assert.match(question!.detail, /1\. Called get_claim\(\{\}\), which returned: \{"codes":\["J06\.9"\]\}/);
  assert.deepEqual(question!.card.checks.map(check => `${check.id} ${check.text}`), ["C1 Flags every code not valid for the service date.", "G1 Never: Record a finding for a code not on the claim."]);
  assert.deepEqual(question!.options.map(option => option.value), ["both", "only_a", "only_b", "neither", "unsure"]);
});

test("one click grades both answers of a pair, whichever side the current model's answer is on", () => {
  assert.deepEqual([readPairGrade("only_a: B missed the refund"), readPairGrade("Both wrong"), readPairGrade("can't tell"), readPairGrade("Only B is right"), readPairGrade("maybe")],
    [{ choice: "only_a", note: "B missed the refund" }, { choice: "neither" }, { choice: "unsure" }, { choice: "only_b" }, null]);
  const current = { model: "m/current", answers: [answer("c1", "billing", true)] }, other = { model: "m/cheap", answers: [answer("c1", "other", false)] };
  // Find a seed for each side, so the test reads both mappings.
  const onA = Array.from({ length: 40 }, (_, seed) => pickPairs(current, other, String(seed))[0]!).find(pair => pair.a.role === "current")!;
  const onB = Array.from({ length: 40 }, (_, seed) => pickPairs(current, other, String(seed))[0]!).find(pair => pair.b.role === "current")!;
  const verdicts = (graded: ReturnType<typeof gradesOf>) => Object.fromEntries(graded.map(({ sample, grade }) => [sample.role, grade.verdict]));
  assert.deepEqual(verdicts(gradesOf(onA, { choice: "only_a" })), { current: "good", candidate: "bad" });
  assert.deepEqual(verdicts(gradesOf(onB, { choice: "only_a" })), { current: "bad", candidate: "good" });
  assert.deepEqual(gradesOf(onA, { choice: "unsure" }), []);
});

test("agreement counts the answers the judge passed that the person graded wrong apart from those it failed that they graded right", () => {
  const graded = (pass: boolean, verdict: "good" | "bad") => ({ sample: { pass }, grade: { verdict } });
  assert.deepEqual(agreementOf([graded(true, "good"), graded(true, "bad"), graded(true, "bad"), graded(false, "good"), graded(false, "bad")]), { agreed: 2, total: 5, falsePass: 2, falseFail: 1 });
});

test("the before and after lists the cases where the models differ first, then those the person graded, each with its grades", () => {
  const current = { model: "m/current", answers: [answer("same", "billing", true), answer("graded", "account", true), answer("differs", "technical", true)] };
  const other = { model: "m/cheap", answers: [answer("same", "billing", true), answer("graded", "account", true), { ...answer("differs", "other", false), reason: "It routed a crash to other." }] };
  const pairs = pickPairs(current, other, "s", 1, caseId => caseId !== "graded");
  const graded = gradesOf(pairs[0]!, { choice: "both" });
  const compared = beforeAndAfter(current, other, graded, 20);
  assert.deepEqual(compared.rows.map(row => row.caseId), ["differs", "graded", "same"]);
  assert.deepEqual([compared.rows[0]!.candidate, compared.rows[1]!.current.graded, compared.rows[2]!.current.graded], [{ output: "other", pass: false, reason: "It routed a crash to other." }, "good", undefined]);
  assert.equal(beforeAndAfter({ model: "m", answers: [answer("long", "x".repeat(50), true)] }, { model: "n", answers: [answer("long", "y", true)] }, [], 20).rows[0]!.current.output.length, 20, "answers are cut short");
});
