// The grading loop (eval/loop.ts): revision changes only the disputed cases, one dispute is tolerated, and graded answers are not asked again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { advanceLoop, answerKey, disputedCases, gradeQuestions, IF_WRONG, pickSamples, readGrade, recheckQuestions, reviseEval, startLoop, type LoopState, type RunArtifact, type SampleGrade } from "../src/eval/loop.ts";
import type { Harness } from "../src/harness/harness.ts";
import type { Case, TaskBundle } from "../src/ranking/index.ts";

test("revising the eval from one disputed case keeps every other case word for word, and gives the new one a new ID", async () => {
  const bundle: TaskBundle = {
    task: "ticket classifier", current: { model: "openai/gpt-5.4" }, output: { kind: "label", labels: ["billing", "technical"] },
    prompt: { messages: [{ role: "user", content: "Which queue? {{ticket}}" }] }, criteria: ["The queue fits the ticket."],
  };
  const cases: Case[] = [
    { id: "example-1", input: { ticket: "Refund my invoice" }, expected: "billing", origin: "example" },
    ...Array.from({ length: 18 }, (_, index): Case => ({ id: `written-${index + 1}`, input: { ticket: `Ticket number ${index + 1}` }, expected: index % 2 ? "billing" : "technical", origin: "written", kind: "typical", approved: true })),
  ];
  const writes: string[] = [], revisions: string[] = [];
  const harness: Harness = {
    kind: "api", label: "fake", usage: { calls: 0, costUsd: 0, unknownCost: 0, inputTokens: 0, outputTokens: 0 },
    async json<T>(request: { system: string; prompt: string }): Promise<T> {
      if (request.system.includes("revising")) { revisions.push(request.prompt); return { criteria: ["C1. The queue is the one the ticket's main problem belongs to."], guardrails: ["C50.9 is never routed to billing."] } as T; }
      writes.push(request.prompt);
      // The writer also offers a case that repeats a kept one, which must not come back as new.
      return { cases: [
        { kind: "edge", input: [{ name: "ticket", value: "Ticket number 2" }], expected: "billing", toolResults: [] },
        { kind: "edge", input: [{ name: "ticket", value: "My card was charged twice and the app crashed" }], expected: "billing", toolResults: [] },
      ] } as T;
    },
  };
  // The person disputed only written-7: the eval passed an answer they marked bad.
  const artifact: RunArtifact = { round: 1, evalVersion: 1, samples: [
    { id: "current:written-7", caseId: "written-7", kind: "typical", model: "openai/gpt-5.4", role: "current", input: "", output: "technical", toolCalls: [], pass: true, failedChecks: [] },
    { id: "current:written-3", caseId: "written-3", kind: "typical", model: "openai/gpt-5.4", role: "current", input: "", output: "technical", toolCalls: [], pass: true, failedChecks: [] },
  ] };
  const grades: SampleGrade[] = [{ sampleId: "current:written-7", verdict: "bad", note: "it is billing" }, { sampleId: "current:written-3", verdict: "good" }];
  const disputed = disputedCases(artifact, grades);
  assert.deepEqual(disputed, ["written-7"]);

  const revised = await reviseEval({ bundle, cases }, "feedback", harness, undefined, disputed);
  assert.equal(writes.length, 1);
  assert.match(writes[0]!, /Write 1 cases?/, "only one case is written, in place of the disputed one");
  const kept = cases.filter(item => item.id !== "written-7");
  assert.deepEqual(revised.cases.slice(0, kept.length), kept, "the other 18 cases are unchanged, IDs and all");
  const added = revised.cases.slice(kept.length);
  assert.equal(added.length, 1);
  assert.equal(added[0]!.input.ticket, "My card was charged twice and the app crashed");
  assert.ok(!cases.some(item => item.id === added[0]!.id), `a new ID, not ${added[0]!.id}`);
  // The reviser sees the checks numbered as the person's notes name them, and its numbers do not end up in the criteria.
  assert.match(revisions[0]!, /Criteria:\nC1\. The queue fits the ticket\.\n\nGuardrails:\n\(none\)/);
  assert.deepEqual(revised.bundle.criteria, ["The queue is the one the ticket's main problem belongs to."]);
  // A rule that starts with a code such as an ICD-10 one keeps it.
  assert.deepEqual(revised.bundle.guardrails, ["C50.9 is never routed to billing."]);
});

test("one disputed case is tolerated and left out, unless the person graded the current model's answer wrong where the eval passed it, or another case is disputed too, kept grades included", () => {
  const sample = (role: "current" | "trial", caseId: string, pass: boolean) => ({ id: `${role}:${caseId}`, caseId, kind: "typical", model: role === "current" ? "m/current" : "m/cheap", role, input: "", output: "", toolCalls: [], pass, failedChecks: [] });
  const graded = (samples: ReturnType<typeof sample>[], kept: { caseId: string; current: boolean; verdict: "good" | "bad" }[] = []) => {
    const tried = advanceLoop(startLoop(1, "current", true), { type: "tried", artifact: { samples } });
    // The person grades every answer right: an answer the eval failed is a disagreement.
    return advanceLoop(tried, { type: "graded", grades: samples.map(item => ({ sampleId: item.id, verdict: "good" })), kept });
  };
  const one = graded([sample("current", "w1", true), sample("trial", "w2", false)]);
  assert.deepEqual([one.status, one.disputed], ["accepted", ["w2"]]);
  // The person grades every answer right, so a current-model answer the eval failed is a strict eval: tolerated, and left out.
  const strict = graded([sample("current", "w1", false), sample("trial", "w2", true)]);
  assert.deepEqual([strict.status, strict.disputed, strict.bar], ["accepted", ["w1"], "current"]);
  // A current-model answer the person graded wrong where the eval passed it moves the bar, so it is never tolerated.
  const tried = advanceLoop(startLoop(1, "current", true), { type: "tried", artifact: { samples: [sample("current", "w1", true)] } });
  assert.equal(advanceLoop(tried, { type: "graded", grades: [{ sampleId: "current:w1", verdict: "bad" }] }).status, "regenerating");
  assert.equal(graded([], [{ caseId: "w4", current: true, verdict: "bad" }]).status, "regenerating", "nor as a kept grade");
  assert.deepEqual(graded([], [{ caseId: "w4", current: true, verdict: "good" }]).disputed, ["w4"]);
  assert.equal(graded([sample("trial", "w2", false), sample("trial", "w3", false)]).status, "regenerating");
  assert.equal(graded([sample("trial", "w2", false)], [{ caseId: "w4", current: false, verdict: "good" }]).status, "regenerating", "a kept grade's dispute counts");
  assert.deepEqual(graded([], [{ caseId: "w4", current: false, verdict: "good" }]).disputed, ["w4"]);
  assert.deepEqual(graded([sample("trial", "w2", true)]).disputed, []);
});

test("answers are the same for the kept grades when their JSON is, whatever the key order and spacing; text must match exactly", () => {
  const key = (output: string) => answerKey({ output, toolCalls: [] });
  assert.equal(key('{"b": 1, "a": {"y": [1, 2], "x": null}}'), key('{"a":{"x":null,"y":[1,2]},"b":1}'));
  assert.notEqual(key('{"a":[1,2]}'), key('{"a":[2,1]}'));
  assert.notEqual(key("billing"), key("billing "));
  assert.notEqual(answerKey({ output: "", toolCalls: [{ name: "f", arguments: '{"a":1}' }] }), answerKey({ output: "", toolCalls: [{ name: "f", arguments: '{"a":2}' }] }));
});

test("sampling skips graded answers and asks about rewritten cases first", () => {
  const answer = (caseId: string, pass: boolean) => ({ caseId, kind: "typical", input: { q: caseId }, output: caseId, toolCalls: [], pass, failedChecks: [] });
  const answers = ["w1", "w2", "w3", "w4", "w5"].map((id, index) => answer(id, index % 2 === 0));
  const picked = pickSamples([{ model: "m", role: "trial", answers }], 2, { skip: item => item.caseId === "w1", first: item => item.caseId === "w5" });
  assert.equal(picked.length, 2);
  assert.equal(picked[0]!.caseId, "w5");
  assert.ok(!picked.some(item => item.caseId === "w1"));
});

test("a grade question shows what the model saw and what a right answer must do, never which model answered", () => {
  const bundle = { task: "Coding reviewer", description: "Reviews a claim's billing codes and records each problem it finds.", criteria: ["Flags every code not valid for the service date."], guardrails: ["Record a finding for a code not on the claim."] };
  const answers = [{ caseId: "written-1", kind: "typical", input: { claim_id: "FICT-CLM-1101" }, output: "No problems found.", pass: true, failedChecks: [],
    toolCalls: [{ name: "get_claim", arguments: "{}", result: "{\"codes\":[\"J06.9\",\"85025\",\"85027\"]}" }] }];
  const samples = pickSamples([{ model: "anthropic/claude-sonnet-5.5", role: "current", answers }, { model: "google/gemini-4-carbon", role: "trial", answers }], 1);
  const loop = (bar: LoopState["bar"]): LoopState => ({ ...startLoop(1, bar, true), status: "grading", artifact: { round: 1, evalVersion: 1, samples } });
  const [current, trial] = gradeQuestions(bundle, loop("current"));
  // Blind: the same answer from two models reads the same but for its label.
  assert.equal(current!.detail.replace(/^Answer [A-Z]{2}/, ""), trial!.detail.replace(/^Answer [A-Z]{2}/, ""));
  assert.notEqual(current!.card.label, trial!.card.label);
  assert.doesNotMatch(current!.detail, /claude|gemini|current model|passed|failed/);
  // The tool's result is shown, and the checks are numbered as the judge numbers them.
  assert.match(current!.detail, /1\. Called get_claim\(\{\}\), which returned: \{"codes":\["J06\.9","85025","85027"\]\}/);
  assert.deepEqual(current!.card.checks.map(check => check.id + " " + check.text), ["C1 Flags every code not valid for the service date.", "G1 Never: Record a finding for a code not on the claim."]);
  assert.equal(current!.card.writtenBy, "OpenMerit");
  // A Wrong grade on the current model's answer changes the bar, so that answer says so; once the criteria are the bar, nothing changes.
  assert.deepEqual([current!.ifWrong, trial!.ifWrong], [IF_WRONG, undefined]);
  assert.equal(gradeQuestions(bundle, loop("criteria"))[0]!.ifWrong, undefined);
  assert.deepEqual(current!.options.map(option => option.value), ["good", "bad", "unsure"]);
  // A recheck shows the person's grade and the eval's reason, and takes only Right or Wrong.
  const [again] = recheckQuestions(bundle, 1, [{ sample: { ...samples[0]!, pass: false, reason: "It missed that 85027 is included in 85025." }, grade: { verdict: "good" } }]);
  assert.deepEqual(again!.recheck, { youSaid: "Right answer.", evalSays: "Wrong answer. It missed that 85027 is included in 85025." });
  assert.deepEqual(again!.options.map(option => option.value), ["good", "bad"]);
  assert.equal(again!.card.label, current!.card.label, "the same label as the blind question");
  assert.deepEqual([readGrade("can't tell"), readGrade("bad: C1: missed R50.9"), readGrade("maybe")], [{ verdict: "unsure" }, { verdict: "bad", note: "C1: missed R50.9" }, null]);
});
