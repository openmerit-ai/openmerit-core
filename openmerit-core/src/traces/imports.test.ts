// Langfuse imports: observations and scores as Langfuse's API returned them (test/fixtures/langfuse, read
// from a real Langfuse Cloud project after its JS SDK 6.2 recorded an agent run: a generation that calls
// a tool, the tool, and the generation that answers) converted to stored spans and feedback, and the
// rules that give imported calls their tasks.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createClient } from "../ranking/index.ts";
import { langfuseFeedback, langfuseSpans, rulesProblem, type TaskRule } from "./imports.ts";
import { replayRequest, type StoredCall } from "./index.ts";

const fixture = (name: string) => (JSON.parse(readFileSync(new URL(`../../test/fixtures/langfuse/${name}.json`, import.meta.url), "utf8")) as { data: Record<string, unknown>[] }).data;
const observations = fixture("observations"), scores = fixture("scores");
const model = createClient([{ id: "acme", kind: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-fake", funding: "customer" }], { model: () => null }).model("acme", "candidate");
const FIRST = "c8aaeb44d5cfa58b", SECOND = "77c1c67414da11c1", TOOL = "ce5ee1a683f78d30", TRACE = "286b8558516bf60bb2011f96d8eb0a77";
const tasks = (rules: TaskRule[], from = observations) => Object.fromEntries(langfuseSpans(from, rules).map(span => [span.id, (span.attributes as unknown as Record<string, unknown>)["openmerit.task"] ?? null]));

test("Langfuse's generations become calls and its tools tool executions, and the spans around them are left out", () => {
  const spans = langfuseSpans(observations, []);
  assert.deepEqual(spans.map(span => [span.id, span.attributes["gen_ai.operation.name"]]).sort(), [[SECOND, "chat"], [FIRST, "chat"], [TOOL, "execute_tool"]].sort());
  const first = spans.find(span => span.id === FIRST) as StoredCall;
  assert.equal(first.traceId, TRACE);
  assert.equal(first.parentId, "f8bd81117cc8f9cf", "the agent observation, which is not stored");
  assert.deepEqual([first.attributes["gen_ai.request.model"], first.attributes["gen_ai.usage.input_tokens"], first.attributes["gen_ai.usage.output_tokens"], first.attributes["openmerit.cost.usd"], first.attributes["gen_ai.request.temperature"]],
    ["gpt-4o-mini", 121, 9, 0.00002355, 0.2]);
  assert.deepEqual([first.attributes["user.id"], first.attributes["gen_ai.conversation.id"]], ["user-7", "conv-1"]);
  // Recorded as { messages, tools }, the first call has its tools, so it replays as production sent it.
  const replay = replayRequest(first, model);
  assert.ok(replay.ok, replay.ok ? "" : replay.reason);
  assert.equal(replay.context.systemPrompt, "You answer questions about orders.");
  assert.deepEqual(replay.context.tools?.map(tool => tool.name), ["lookup_order"]);
  assert.deepEqual(replay.production.toolCalls.map(call => call.name), ["lookup_order"]);
  // What Langfuse recorded about each call is kept for rules written later, without the SDK's own metadata.
  const kept = first.attributes as unknown as Record<string, unknown>;
  assert.deepEqual([kept["langfuse.observation.name"], kept["langfuse.trace.name"], kept["langfuse.trace.tags"], kept["langfuse.observation.metadata"]],
    ["support-generate", "support-triage", ["openmerit-import-test", "support"], { task: "support/answer" }]);
});

test("rules give imported calls their tasks: every condition must hold, the first rule wins, and a call's own openmerit.task wins over both", () => {
  assert.deepEqual(tasks([]), { [FIRST]: null, [SECOND]: null, [TOOL]: null });
  assert.deepEqual(tasks([{ traceName: "support-triage", task: "support/triage" }]), { [FIRST]: "support/triage", [SECOND]: "support/triage", [TOOL]: null }, "a tool execution is not a task's call");
  // Both conditions must hold: the metadata matches only the first call.
  assert.deepEqual(tasks([{ name: "support-generate", metadata: { task: "support/answer" }, task: "support/answer" }, { tag: "support", task: "support/other" }]),
    { [FIRST]: "support/answer", [SECOND]: "support/other", [TOOL]: null });
  assert.deepEqual(tasks([{ name: "support-generate", traceName: "elsewhere", task: "support/answer" }]), { [FIRST]: null, [SECOND]: null, [TOOL]: null });
  const own = observations.map(item => (item.id === SECOND ? { ...item, metadata: { "openmerit.task": "support/reply" } } : item));
  assert.deepEqual(tasks([{ traceName: "support-triage", task: "support/triage" }], own), { [FIRST]: "support/triage", [SECOND]: "support/reply", [TOOL]: null });
});

test("rules that would match every call, name no agent/task or have unknown fields are refused", () => {
  assert.equal(rulesProblem([{ traceName: "support-triage", task: "support/triage" }, { metadata: { feature: "triage" }, task: "support/triage" }]), null);
  assert.match(rulesProblem([{ task: "support/triage" }]) ?? "", /matches every call/);
  assert.match(rulesProblem([{ traceName: "x", task: "triage" }]) ?? "", /agent\/task/);
  assert.match(rulesProblem([{ trace: "x", task: "support/triage" }]) ?? "", /has trace/);
  assert.match(rulesProblem([{ metadata: { retries: 3 }, task: "support/triage" }]) ?? "", /text values/);
  assert.match(rulesProblem({ traceName: "x", task: "support/triage" }) ?? "", /list/);
});

test("Langfuse scores become feedback on the call or run they were given on, by who gave them", () => {
  assert.deepEqual(langfuseFeedback(scores).sort((a, b) => a.name.localeCompare(b.name)).map(({ id, ...item }) => [id.startsWith("langfuse:"), item]), [
    [true, { traceId: TRACE, kind: "explicit", name: "rating", time: "2026-12-21T18:14:01.511Z", value: 4 }],
    [true, { callId: SECOND, kind: "explicit", name: "thumbs", time: "2026-12-21T18:14:01.408Z", value: true, comment: "Right answer" }],
    [true, { callId: FIRST, kind: "explicit", name: "verdict", time: "2026-12-21T18:14:01.578Z", value: "correct" }],
  ]);
  const base = scores[0]!;
  const as = (fields: Record<string, unknown>) => langfuseFeedback([{ ...base, ...fields }]);
  assert.deepEqual(as({ id: "a1", source: "ANNOTATION", authorUserId: "reviewer-3", dataType: "NUMERIC", value: 2 }).map(item => [item.kind, item.by, item.value]), [["review", "reviewer-3", 2]]);
  assert.deepEqual(as({ id: "c1", source: "API", dataType: "CORRECTION", value: "Order 42 shipped on Monday." }).map(item => [item.kind, item.editedText, item.value]), [["implicit", "Order 42 shipped on Monday.", undefined]]);
  assert.deepEqual(as({ id: "e1", source: "EVAL" }), [], "a Langfuse evaluator's score is a model's verdict");
  assert.deepEqual(as({ id: "s1", subject: { kind: "session", id: "conv-1" } }), []);
});
