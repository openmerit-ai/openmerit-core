// Langfuse imports: observations and scores as Langfuse's API returned them (test/fixtures/langfuse, read
// from a real Langfuse Cloud project after its JS SDK 6.2 recorded an agent run: a generation that calls
// a tool, the tool, and the generation that answers) converted to stored spans and feedback, and the
// rules that give imported calls their tasks.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createClient } from "../ranking/index.ts";
import { braintrustFeedback, braintrustSpans, langfuseFeedback, langfuseSpans, rulesProblem, type BraintrustEvent, type TaskRule } from "./imports.ts";
import { replayRequest, type StoredCall, type StoredToolExecution } from "./index.ts";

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

// Braintrust: two agent runs its JS SDK 4.4 logged to a real project through wrapOpenAI (against a fake
// OpenAI server), read back with POST /btql, with feedback logged on each run's root span and, on the
// second run's answer, the application's score and a review as Braintrust's app records one.
const braintrust = (JSON.parse(readFileSync(new URL("../../test/fixtures/braintrust/logs.json", import.meta.url), "utf8")) as { data: BraintrustEvent[] }).data;
const btRoots = new Map(braintrust.filter(event => event.is_root === true).map(event => [String(event.root_span_id), event]));
const ANSWER = "f33742fafdee6779", ASKED = "851e9d416b60046f", RUN = "01a29c868b8a720fbd3f0a923878ff1f";

test("Braintrust's llm spans become calls with their run's name, tags and metadata, and its tool spans tool executions", () => {
  const spans = braintrustSpans(braintrust, btRoots, [{ traceName: "support-agent", tag: "support", metadata: { feature: "support" }, task: "support/answer" }]);
  assert.deepEqual(spans.map(span => span.attributes["gen_ai.operation.name"]).sort(), ["chat", "chat", "chat", "chat", "execute_tool", "execute_tool"]);
  const asked = spans.find(span => span.id === ASKED) as StoredCall;
  assert.equal(asked.traceId, RUN);
  assert.deepEqual([asked.attributes["openmerit.task"], asked.attributes["gen_ai.request.model"], asked.attributes["gen_ai.provider.name"], asked.attributes["gen_ai.usage.input_tokens"], asked.attributes["gen_ai.usage.output_tokens"], asked.attributes["gen_ai.request.temperature"], asked.attributes["user.id"]],
    ["support/answer", "gpt-4o-mini", "openai", 121, 9, 0.2, "user-7"]);
  assert.ok(Math.abs((asked.attributes["openmerit.cost.usd"] ?? 0) - 0.00002355) < 1e-12);
  assert.equal(asked.startTime, "2026-12-22T06:53:12.973Z", "from metrics.start, not when Braintrust stored it");
  const replay = replayRequest(asked, model);
  assert.ok(replay.ok, replay.ok ? "" : replay.reason);
  assert.equal(replay.context.systemPrompt, "You answer questions about orders.");
  assert.deepEqual(replay.context.tools?.map(tool => tool.name), ["lookup_order"]);
  assert.deepEqual(replay.production.toolCalls.map(call => [call.name, JSON.parse(call.arguments)]), [["lookup_order", { id: "42" }]]);
  const answer = spans.find(span => span.id === ANSWER) as StoredCall;
  assert.equal(replayRequest(answer, model).ok, true, "the tool's result is in the answer's input");
  const tool = spans.find((span): span is StoredToolExecution => span.attributes["gen_ai.operation.name"] === "execute_tool" && span.traceId === RUN)!;
  assert.deepEqual([tool.attributes["gen_ai.tool.name"], tool.attributes["gen_ai.tool.call.arguments"], tool.attributes["gen_ai.tool.call.result"]], ["lookup_order", { id: "42" }, { id: "42", status: "shipped" }]);
  // Without its root span, a call has only its own name and metadata to match.
  assert.equal((braintrustSpans(braintrust, new Map(), [{ traceName: "support-agent", task: "support/answer" }]).find(span => span.id === ASKED)!.attributes as unknown as Record<string, unknown>)["openmerit.task"], undefined);
});

test("Braintrust's Anthropic wrapper's calls, with the system prompt first among the messages, convert too", () => {
  const event: BraintrustEvent = {
    span_id: "a1", root_span_id: "r1", span_attributes: { type: "llm", name: "anthropic.messages.create" }, created: "2026-12-22T06:00:00.000Z",
    input: [{ role: "system", content: [{ type: "text", text: "Route tickets." }] }, { role: "user", content: "Refund please" }],
    output: { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "route", input: { queue: "billing" } }] },
    metadata: { model: "claude-sonnet-4-5", provider: "anthropic", max_tokens: 512, stop_reason: "tool_use", tools: [{ name: "route", description: "Route a ticket", input_schema: { type: "object", properties: { queue: { type: "string" } } } }] },
    metrics: { start: 1797915600, end: 1797915601, prompt_tokens: 300, completion_tokens: 20, prompt_cached_tokens: 200 },
  };
  const [call] = braintrustSpans([event], new Map(), []) as StoredCall[];
  assert.deepEqual(call!.attributes["gen_ai.system_instructions"], [{ type: "text", content: "Route tickets." }]);
  assert.deepEqual(call!.attributes["gen_ai.output.messages"], [{ role: "assistant", finish_reason: "tool_call", parts: [{ type: "tool_call", id: "tu_1", name: "route", arguments: { queue: "billing" } }] }]);
  assert.deepEqual([call!.attributes["gen_ai.provider.name"], call!.attributes["gen_ai.request.max_tokens"], call!.attributes["gen_ai.usage.input_tokens"], call!.attributes["gen_ai.usage.cache_read.input_tokens"]], ["anthropic", 512, 300, 200]);
  assert.equal(replayRequest(call!, model).ok, true);
});

test("Braintrust scores, comments and expected output become feedback on the call or run, a review when a person gave them in Braintrust's app", () => {
  const items = braintrustFeedback(braintrust).filter(item => item.callId === ANSWER || item.traceId === RUN).map(({ id: _id, time: _time, ...item }) => item);
  assert.deepEqual(items, [
    { traceId: RUN, kind: "explicit", name: "rating", value: 0.8 },
    { traceId: RUN, kind: "explicit", name: "thumbs", value: 1 },
    { traceId: RUN, kind: "explicit", name: "comment", comment: "Right answer" },
    // Braintrust merged the application's score and the review into one change, made in its app.
    { callId: ANSWER, kind: "review", name: "accepted", value: 1, by: "bt-user" },
    { callId: ANSWER, kind: "review", name: "correct", value: 0, by: "bt-user" },
    // Sent with the scores, the expected output takes the kind of their change.
    { callId: ANSWER, kind: "review", name: "expected", editedText: "Order 42 shipped on Monday.", by: "bt-user" },
    { callId: ANSWER, kind: "review", name: "comment", comment: "Missing the ship date", by: "bt-user" },
  ]);
  // The first run's comment was logged with source "app", as Braintrust's app logs a person's.
  assert.deepEqual(braintrustFeedback(braintrust).filter(item => item.traceId === "01a29c8375f675a8a95d4a511f66ceda" && item.name === "comment").map(item => item.kind), ["review"]);
  // Each score is a review or explicit by the change that last set it, in either order.
  const merge = (source: string, to: Record<string, number>, user = "reviewer-3") => ({ audit_data: { action: "merge", path: ["scores"], to }, metadata: { user_id: user }, source });
  const answerEvent = braintrust.find(event => event.span_id === ANSWER)!;
  const kinds = (audit: unknown[]) => braintrustFeedback([{ ...answerEvent, comments: null, expected: null, audit_data: audit }]).map(item => [item.name, item.kind, item.by ?? null]);
  assert.deepEqual(kinds([merge("external", { accepted: 1 }, "key-owner"), merge("app", { correct: 0 })]), [["accepted", "explicit", null], ["correct", "review", "reviewer-3"]]);
  assert.deepEqual(kinds([merge("app", { correct: 0, accepted: 0 }), merge("external", { accepted: 1 }, "key-owner")]), [["accepted", "explicit", null], ["correct", "review", "reviewer-3"]]);
  // An expected output logged with the span, or sent through the API, is the application's.
  const expectedKind = (audit: unknown[]) => braintrustFeedback([{ ...answerEvent, comments: null, scores: null, audit_data: audit }]).map(item => [item.name, item.kind]);
  assert.deepEqual(expectedKind([{ audit_data: { action: "upsert" }, source: "api" }]), [["expected", "implicit"]]);
  assert.deepEqual(expectedKind([merge("external", { accepted: 1 }, "key-owner")]), [["expected", "implicit"]]);
  // One feedback item per score of a span, so a changed score replaces it on the next sync.
  assert.deepEqual(braintrustFeedback(braintrust).filter(item => item.callId === ANSWER && item.name === "correct").map(item => item.id), [`braintrust:${ANSWER}:score:correct`]);
  // A Braintrust scorer's judge logs its own llm span, with its verdict as scores: a model's, not the application's call.
  const scorer = { ...braintrust.find(event => event.span_id === ANSWER)!, span_attributes: { type: "llm", purpose: "scorer", name: "Factuality" } };
  assert.deepEqual(braintrustFeedback([scorer]), []);
  assert.deepEqual(braintrustSpans([scorer], btRoots, []), []);
});
