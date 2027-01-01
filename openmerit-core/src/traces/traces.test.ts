// The stored format's replay: a stored call converted to Pi's context, then sent to another model
// on a local fake that speaks OpenAI's chat completions and, as OpenAI does, rejects a request whose
// tool calls and results do not pair up. No paid calls.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import type { Message as PiMessage } from "@earendil-works/pi-ai";
import { loadCatalogue } from "../catalogue/catalogue.ts";
import { createClient, MemoryLedger } from "../ranking/index.ts";
import { GENAI_CONVENTIONS, replay, replayRequest, type CallAttributes, type ChatMessage, type StoredCall } from "./index.ts";

const stored = (id: string, attributes: Partial<CallAttributes>): StoredCall => ({
  id, traceId: "trace-1", startTime: "2026-12-21T09:00:00.000Z", endTime: "2026-12-21T09:00:01.200Z", conventions: GENAI_CONVENTIONS,
  attributes: { "gen_ai.operation.name": "chat", "gen_ai.provider.name": "anthropic", "gen_ai.request.model": "claude-sonnet-5", "openmerit.task": "support/triage", ...attributes },
});

const LOOKUP = { type: "function", name: "lookup_order", description: "Looks an order up", parameters: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } };
const PNG = "iVBORw0KGgo=";

// An agent's second call as Anthropic's instrumentation records it: the model's reasoning, a tool call
// and its result without IDs, and the result in the same user message as the user's next words.
const refund = stored("call-refund", {
  "gen_ai.system_instructions": [{ type: "text", content: "Route tickets." }, { type: "text", content: "Refund damaged orders." }],
  "gen_ai.input.messages": [
    { role: "user", parts: [{ type: "text", content: "Refund order 42" }] },
    { role: "assistant", parts: [{ type: "reasoning", content: "They want a refund." }, { type: "text", content: "Let me check." }, { type: "tool_call", name: "lookup_order", arguments: { id: "42" } }] },
    { role: "user", parts: [{ type: "text", content: "It arrived broken." }, { type: "tool_call_response", response: { status: "damaged" } }] },
  ],
  "gen_ai.output.messages": [{ role: "assistant", finish_reason: "tool_call", parts: [{ type: "reasoning", content: "Damaged, so refund." }, { type: "tool_call", id: "toolu_1", name: "refund_order", arguments: { id: "42", reason: "damaged" } }] }],
  "gen_ai.tool.definitions": [LOOKUP, { type: "function", name: "refund_order", description: null, parameters: {} }],
});

// Two tool turns whose calls were recorded under one ID, as an ID that restarts every turn; the second
// turn has two calls, one without an ID or arguments. Arguments and results are JSON text and objects,
// the user's last message has two text parts, and the answer two choices.
const parallel = stored("call-parallel", {
  "gen_ai.system_instructions": [{ type: "text", content: "Route tickets." }],
  "gen_ai.input.messages": [
    { role: "system", parts: [{ type: "text", content: "Be brief." }] },
    { role: "user", parts: [{ type: "text", content: "Compare orders 1 and 2" }] },
    { role: "assistant", parts: [{ type: "tool_call", id: "functions.lookup:0", name: "lookup_order", arguments: "{\"id\":\"1\"}" }] },
    { role: "tool", parts: [{ type: "tool_call_response", id: "functions.lookup:0", response: "found 1" }] },
    { role: "assistant", parts: [{ type: "tool_call", id: "functions.lookup:0", name: "lookup_order", arguments: { id: "2" } }, { type: "tool_call", id: null, name: "lookup_order" }] },
    { role: "tool", parts: [{ type: "tool_call_response", id: "functions.lookup:0", response: { n: 2 } }, { type: "tool_call_response", response: "none" }] },
    { role: "user", parts: [{ type: "text", content: "Order 2 came with a note:" }, { type: "text", content: "Fragile." }] },
  ],
  "gen_ai.output.messages": [{ role: "assistant", finish_reason: "stop", parts: [{ type: "text", content: "The second." }] }, { role: "assistant", finish_reason: "stop", parts: [{ type: "text", content: "The first." }] }],
  "gen_ai.response.finish_reasons": ["stop", "stop"],
  "gen_ai.tool.definitions": [LOOKUP],
});

const structured = stored("call-json", {
  "gen_ai.input.messages": [{ role: "developer", parts: [{ type: "text", content: "Answer in JSON." }] }, { role: "user", parts: [{ type: "text", content: "I was charged twice" }] }],
  "gen_ai.output.messages": [{ role: "assistant", finish_reason: "stop", parts: [{ type: "text", content: "{\"queue\":\"billing\"}" }] }],
  "gen_ai.output.type": "json", "gen_ai.request.max_tokens": 256, "openmerit.output.schema": { type: "object", properties: { queue: { type: "string" } } },
});

const receipt = stored("call-image", {
  "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: "What is this?" }, { type: "blob", modality: "image", mime_type: "image/png", content: PNG }] }],
  "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content: "A receipt." }] }],
});

// What each fake model answers: a tool call, or text. `seer` is the one model the catalogue says takes images.
const SCRIPT: Record<string, { tool?: { name: string; args: object }; text?: string }> = {
  "same-refund": { tool: { name: "refund_order", args: { reason: "damaged", id: "42" } } },
  talker: { text: "I have refunded order 42." },
  seer: { text: "A receipt." },
};
interface Sent { role: string; content: unknown; tool_calls?: { id: string; function: { name: string; arguments: string } }[]; tool_call_id?: string }
const seen: Record<string, unknown>[] = [];

/** Why a provider would reject these messages: a tool call ID used twice, a tool result that answers no call of the turn before it, or a call left unanswered. */
function unpaired(messages: Sent[]): string | null {
  const ids = messages.flatMap(message => (message.tool_calls ?? []).map(call => call.id));
  if (new Set(ids).size < ids.length) return "a tool call ID is used twice";
  let open = new Set<string>();
  for (const message of messages) {
    if (message.role === "tool") { if (!open.delete(message.tool_call_id ?? "")) return `tool result ${message.tool_call_id} answers no call`; continue; }
    if (open.size) return `tool calls ${[...open].join(", ")} have no result`;
    if (message.role === "assistant") open = new Set((message.tool_calls ?? []).map(call => call.id));
  }
  return open.size ? `tool calls ${[...open].join(", ")} have no result` : null;
}

let server: Server;
let base = "";
before(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      seen.push(body);
      const json = (status: number, message: string) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { message } })); };
      const invalid = unpaired(body.messages as Sent[]);
      if (invalid) return json(400, invalid);
      const answer = SCRIPT[String(body.model)];
      if (!answer) return json(404, `The model ${String(body.model)} does not exist`);
      const delta = answer.tool
        ? { role: "assistant", content: null, tool_calls: [{ index: 0, id: "call_new", type: "function", function: { name: answer.tool.name, arguments: JSON.stringify(answer.tool.args) } }] }
        : { role: "assistant", content: answer.text };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const item of [{ choices: [{ index: 0, delta, finish_reason: answer.tool ? "tool_calls" : "stop" }] }, { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100 } }]) res.write(`data: ${JSON.stringify(item)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { seen.length = 0; });

// $1 per million input tokens and $10 per million output: 1000 in and 100 out is $0.002.
// The catalogue does not know `stranger`.
const priced = (name: string) => (name === "stranger" ? null : { ...loadCatalogue().models[0]!, inputPerM: 1, outputPerM: 10, vision: name === "seer" });
const client = () => createClient([{ id: "acme", kind: "openai-compatible", baseUrl: `${base}/v1`, apiKey: "sk-fake", funding: "customer" }], { model: priced });
const on = (model: string) => ({ client: client(), candidate: { model, endpoint: "acme" }, ledger: new MemoryLedger(), key: `replay-${model}` });

/** Pi's messages without what Pi adds to them: timestamps, and the model and usage of an assistant turn. */
const shape = (messages: PiMessage[]) => messages.map(message => (message.role === "toolResult"
  ? { role: message.role, toolCallId: message.toolCallId, toolName: message.toolName, content: message.content, isError: message.isError } : { role: message.role, content: message.content }));

test("a stored call becomes Pi's context, with production's answer beside it", () => {
  const model = client().model("acme", "talker");
  const request = replayRequest(refund, model);
  assert.ok(request.ok);
  assert.equal(request.context.systemPrompt, "Route tickets.\n\nRefund damaged orders.");
  assert.deepEqual(shape(request.context.messages), [
    { role: "user", content: "Refund order 42" },
    { role: "assistant", content: [{ type: "text", text: "Let me check." }, { type: "toolCall", id: "call_0", name: "lookup_order", arguments: { id: "42" } }] },
    { role: "toolResult", toolCallId: "call_0", toolName: "lookup_order", content: [{ type: "text", text: "{\"status\":\"damaged\"}" }], isError: false },
    { role: "user", content: "It arrived broken." },
  ], "reasoning is left out, the tool call gets an ID its result answers, and the result comes before the user's words");
  assert.deepEqual(request.context.tools, [
    { name: "lookup_order", description: "Looks an order up", parameters: LOOKUP.parameters }, { name: "refund_order", description: "", parameters: { type: "object", properties: {} } },
  ]);
  assert.deepEqual(request.production, { text: "", toolCalls: [{ id: "toolu_1", name: "refund_order", arguments: "{\"id\":\"42\",\"reason\":\"damaged\"}" }] });
  assert.deepEqual([request.images, "schema" in request, "maxTokens" in request], [false, false, false]);

  const two = replayRequest(parallel, model);
  assert.ok(two.ok);
  assert.equal(two.context.systemPrompt, "Route tickets.\n\nBe brief.", "a system message that opens the request joins the instructions");
  assert.deepEqual(shape(two.context.messages), [
    { role: "user", content: "Compare orders 1 and 2" },
    { role: "assistant", content: [{ type: "toolCall", id: "call_0", name: "lookup_order", arguments: { id: "1" } }] },
    { role: "toolResult", toolCallId: "call_0", toolName: "lookup_order", content: [{ type: "text", text: "found 1" }], isError: false },
    { role: "assistant", content: [{ type: "toolCall", id: "call_1", name: "lookup_order", arguments: { id: "2" } }, { type: "toolCall", id: "call_2", name: "lookup_order", arguments: {} }] },
    { role: "toolResult", toolCallId: "call_1", toolName: "lookup_order", content: [{ type: "text", text: "{\"n\":2}" }], isError: false },
    { role: "toolResult", toolCallId: "call_2", toolName: "lookup_order", content: [{ type: "text", text: "none" }], isError: false },
    { role: "user", content: [{ type: "text", text: "Order 2 came with a note:" }, { type: "text", text: "Fragile." }] },
  ], "every call is sent under a new ID, arguments recorded as JSON text are read once, a result without an ID answers the call still open, and text parts stay apart");
  assert.deepEqual(two.production, { text: "The second.", toolCalls: [] }, "the first choice is production's answer");

  const json = replayRequest(structured, model);
  assert.ok(json.ok);
  assert.deepEqual([json.context.systemPrompt, shape(json.context.messages), json.context.tools], ["Answer in JSON.", [{ role: "user", content: "I was charged twice" }], undefined]);
  assert.deepEqual([json.schema, json.maxTokens], [{ type: "object", properties: { queue: { type: "string" } } }, 256]);
  assert.deepEqual(json.production, { text: "{\"queue\":\"billing\"}", toolCalls: [] });

  const image = replayRequest(receipt, model);
  assert.ok(image.ok);
  assert.deepEqual(shape(image.context.messages), [{ role: "user", content: [{ type: "text", text: "What is this?" }, { type: "image", data: PNG, mimeType: "image/png" }] }]);
  assert.equal(image.images, true);
});

test("a call that cannot be sent as production sent it is refused with the reason", () => {
  const model = client().model("acme", "talker");
  const user: ChatMessage = { role: "user", parts: [{ type: "text", content: "What is this?" }] };
  const says = (content: string): ChatMessage => ({ role: "assistant", parts: [{ type: "text", content }] });
  const calls = (...ids: (string | undefined)[]): ChatMessage => ({ role: "assistant", parts: ids.map(id => ({ type: "tool_call", ...(id ? { id } : {}), name: "lookup_order", arguments: { id: "1" } })) });
  const results = (...ids: (string | undefined)[]): ChatMessage => ({ role: "tool", parts: ids.map(id => ({ type: "tool_call_response", ...(id ? { id } : {}), response: "ok" })) });
  const reason = (attributes: Partial<CallAttributes>) => {
    const request = replayRequest(stored("call-x", { "gen_ai.output.messages": [says("A receipt.")], "gen_ai.tool.definitions": [LOOKUP], ...attributes }), model);
    return request.ok ? null : request.reason;
  };
  const input = (...messages: ChatMessage[]) => reason({ "gen_ai.input.messages": messages });

  assert.equal(input(user), null, "the same call with nothing unsendable is replayed");
  assert.equal(input(user, calls("a", "b"), results("b", "a"), user), null, "results may answer a turn's calls in any order");
  assert.equal(input(user, calls("a", "a"), results("a", "a"), user), null, "two calls recorded under one ID each get a result");

  // What the call kept, and how production's answer ended.
  assert.equal(reason({ "gen_ai.usage.input_tokens": 1200, "gen_ai.usage.output_tokens": 40 }), "It recorded no messages, as a call kept as metadata only.");
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.output.messages": [] }), "It recorded no answer to compare with.");
  assert.equal(reason({ "gen_ai.input.messages": [user], "error.type": "rate_limit_exceeded" }), "The call failed in production (rate_limit_exceeded), so it has no answer to compare with.");
  for (const ended of ["length", "content_filter", "error", "interrupted", "max_tokens", "constructor"]) {
    assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.output.messages": [{ ...says("A rec"), finish_reason: ended }] }), `Production's answer did not finish (${ended}), so it is not one to compare with.`);
  }
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.output.messages": [says("A rec")], "gen_ai.response.finish_reasons": ["length"] }), "Production's answer did not finish (length), so it is not one to compare with.", "the span's finish reason, when the answer has none");
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.output.messages": [{ ...says("A receipt."), finish_reason: "stop" }], "gen_ai.response.finish_reasons": ["length"] }), null, "the answer's own finish reason comes first");
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "reasoning", content: "Hm." }] }] }), "Its answer is empty, so there is nothing to compare with.");
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.output.messages": [says(" \n")] }), "Its answer is empty, so there is nothing to compare with.");
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.output.type": "json" }), "It asked for JSON without a recorded schema, and its request does not say JSON, so its schema was likely sent but not recorded.");
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.system_instructions": [{ type: "text", content: "Reply in json." }], "gen_ai.output.type": "json" }), null, "a request that says JSON, as json_object mode requires, is replayed in that mode");
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.output.type": "speech" }), "It asked for speech output, which a replay cannot ask for.");
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "blob", modality: "image", mime_type: "image/png", content: PNG }] }] }), "Its answer holds image, which a replay cannot compare.");

  // Parts a replay cannot send.
  assert.equal(input({ role: "user", parts: [...user.parts, { type: "uri", modality: "image", uri: "https://example.com/a.png" }, { type: "blob", modality: "audio", mime_type: "audio/wav", content: "UklGRg==" }] }),
    "Its request holds a linked image, audio, which a replay cannot send.");
  assert.equal(input({ role: "user", parts: [{ type: "blob", modality: "image", mime_type: "image/png" }] }), "Its request holds an image without its data, which a replay cannot send.");
  assert.equal(input({ role: "user", parts: [{ type: "blob", modality: "image", content: PNG }] }), "Its request holds an image without its data, which a replay cannot send.", "its MIME type is part of what is sent");
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.system_instructions": [{ type: "text", content: "Be brief." }, { type: "blob", modality: "image", mime_type: "image/png", content: PNG }] }), "Its request holds image, which a replay cannot send.");
  assert.equal(input(user, calls("a"), { role: "tool", parts: [{ type: "tool_call_response", id: "a", response: "ok" }, { type: "text", content: "Done." }] }, user), "Its request holds text, which a replay cannot send.", "a tool message holds results only");
  assert.equal(input(user, { role: "assistant", parts: [{ type: "tool_call", id: "a", arguments: {} }] }, results("a"), user), "Its request holds a tool call without a name, which a replay cannot send.");
  assert.equal(input(user, { role: "assistant", parts: [{ type: "server_tool_call", id: "s1", name: "web_search", server_tool_call: { type: "web_search" } }] }, user), "Its request holds server_tool_call, which a replay cannot send.");
  assert.equal(input({ role: "user", parts: [{ type: "text", text: "What is this?" }] }), "Its request holds a text part without its text, which a replay cannot send.");
  assert.equal(input(user, { role: "assistant", parts: [{ type: "tool_call", id: "a", name: "lookup_order", arguments: "{\"id\":" }] }, results("a"), user), "Its request holds a tool call whose arguments are not a JSON object, which a replay cannot send.");
  assert.equal(input(user, { role: "constructor", parts: user.parts }), "Its request holds a constructor message, which a replay cannot send.");

  // The shape of the conversation.
  assert.equal(input(user, says("A receipt."), { role: "system", parts: [{ type: "text", content: "The user is now verified." }] }, user), "Its request holds a system message after the conversation began, which a replay would move to the start.");
  assert.equal(input(user, says("A receipt."), { role: "developer", parts: [{ type: "text", content: "The user is now verified." }] }, user), "Its request holds a system message after the conversation began, which a replay would move to the start.");
  assert.equal(input(user, says("{")), "Its request ends with the model's own words for it to continue, which a replay cannot compare.");
  const empty = "Its request holds an empty message, which a replay cannot send.";
  assert.equal(input(user, says("{"), { role: "user", parts: [] }), empty, "Pi would leave the empty turn out, and the request would end with the model's words");
  assert.equal(input(user, says("Yes?"), { role: "user", parts: [{ type: "text", content: " " }] }), empty);
  assert.equal(input(user, { role: "assistant", parts: [{ type: "reasoning", content: "Hm." }] }, user), empty, "a turn that recorded only reasoning");
  assert.equal(input({ role: "system", parts: [{ type: "text", content: "Be brief." }] }), "It recorded no messages to send.");

  // Tools, and tool calls and results that do not pair up.
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.tool.definitions": [LOOKUP, { type: "anthropic.web_search_20250305", name: "web_search" }] }), "It offers web_search, which only its provider runs.");
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.tool.definitions": [{ type: "function" }] }), "It offers function, which only its provider runs.", "a tool without a name cannot be offered");
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.tool.definitions": [LOOKUP, { type: "function", name: "refund_order" }] }), "It recorded refund_order without parameters, so a replay cannot offer what production offered.");
  assert.equal(reason({ "gen_ai.input.messages": [user, calls("a"), results("a"), user], "gen_ai.tool.definitions": [] }), "It calls lookup_order, which its recorded tools do not list.");
  assert.equal(reason({ "gen_ai.input.messages": [user], "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "tool_call", id: "t", name: "refund_order", arguments: {} }] }] }), "It calls refund_order, which its recorded tools do not list.");
  const orphan = "Its request holds a tool result that answers no recorded tool call.", unanswered = "Its request holds a tool call with no recorded result.";
  assert.equal(input(results("toolu_9"), user), orphan, "a result whose call was trimmed from the history");
  assert.equal(input(results(undefined), user), orphan);
  assert.equal(input(user, calls("a"), results("b"), user), orphan, "a result with another ID than its call's");
  assert.equal(input(user, calls("a", "b"), results(undefined, "a"), user), orphan, "the result without an ID took call a, so a has two");
  assert.equal(input(user, calls("a", "b"), results("a"), user), unanswered);
  assert.equal(input(user, calls("a", "b"), results("a")), unanswered);
  assert.equal(input(user, calls("a"), user, results(undefined)), unanswered, "the user spoke before the call was answered");
  assert.equal(input(user, calls("a"), says("One moment."), results("a"), user), unanswered);
});

test("a replay sends the stored call to another model once and returns its answer beside production's", async () => {
  const same = await replay({ call: refund, ...on("same-refund") });
  assert.equal(same.outcome, "answered");
  assert.deepEqual(same.production.toolCalls, [{ id: "toolu_1", name: "refund_order", arguments: "{\"id\":\"42\",\"reason\":\"damaged\"}" }], "production's call keeps its recorded ID");
  assert.deepEqual([same.candidate.ok, same.candidate.text, same.candidate.toolCalls], [true, "", [{ id: "call_new", name: "refund_order", arguments: "{\"reason\":\"damaged\",\"id\":\"42\"}" }]]);
  assert.ok(Math.abs(same.candidate.costUsd - 0.002) < 1e-9, "1000 tokens in and 100 out at list price");
  assert.equal(same.candidate.costIsEstimate, true);
  assert.equal(seen.length, 1, "one call: the candidate's tool call is its answer, and no tool runs");
  const sent = seen[0]!.messages as Sent[];
  assert.deepEqual(sent.map(message => message.role), ["system", "user", "assistant", "tool", "user"]);
  assert.equal(sent[0]!.content, "Route tickets.\n\nRefund damaged orders.");
  assert.deepEqual(sent[2]!.tool_calls!.map(call => [call.id, call.function.name, JSON.parse(call.function.arguments)]), [["call_0", "lookup_order", { id: "42" }]]);
  assert.deepEqual([sent[3]!.tool_call_id, sent[3]!.content], ["call_0", "{\"status\":\"damaged\"}"]);
  assert.equal(JSON.stringify(sent).includes("They want a refund."), false, "production's reasoning is not sent to the candidate");
  assert.deepEqual((seen[0]!.tools as { function: { name: string; parameters: object } }[]).map(tool => [tool.function.name, tool.function.parameters]),
    [["lookup_order", LOOKUP.parameters], ["refund_order", { type: "object", properties: {} }]]);
  assert.equal(seen[0]!.max_tokens, 4096, "the client's limit when the call set none");

  seen.length = 0;
  const text = await replay({ call: parallel, ...on("talker") });
  assert.ok(text.outcome !== "refused");
  assert.deepEqual([text.outcome, text.production.text, text.candidate.text], ["answered", "The second.", "I have refunded order 42."], "two tool turns recorded under one ID are a request the endpoint takes");
  assert.deepEqual((seen[0]!.messages as Sent[]).at(-1)!.content, [{ type: "text", text: "Order 2 came with a note:" }, { type: "text", text: "Fragile." }]);

  seen.length = 0;
  const json = await replay({ call: structured, ...on("talker") });
  assert.equal(json.outcome, "answered");
  assert.deepEqual(seen[0]!.response_format, { type: "json_schema", json_schema: { name: "answer", strict: false, schema: { type: "object", properties: { queue: { type: "string" } } } } }, "the schema production asked its answer in");
  assert.equal(seen[0]!.max_tokens, 256, "the token limit production set");

  seen.length = 0;
  const { "openmerit.output.schema": _schema, ...jsonMode } = structured.attributes;
  const object = await replay({ call: { ...structured, attributes: jsonMode }, ...on("talker") });
  assert.equal(object.outcome, "answered");
  assert.deepEqual(seen[0]!.response_format, { type: "json_object" }, "JSON asked for without a schema, as OpenAI's json_object mode, is asked for the same way");
});

test("a replay says whether the candidate answered, its endpoint failed, or nothing was sent", async () => {
  const failed = await replay({ call: structured, ...on("missing") });
  assert.ok(failed.outcome !== "refused");
  assert.deepEqual([failed.outcome, failed.candidate.ok, failed.candidate.status, failed.candidate.error, failed.production.text], ["failed", false, 404, "The model missing does not exist", "{\"queue\":\"billing\"}"]);

  seen.length = 0;
  const cut = stored("call-cut", { "gen_ai.input.messages": structured.attributes["gen_ai.input.messages"]!, "gen_ai.output.messages": [{ role: "assistant", finish_reason: "length", parts: [{ type: "text", content: "{\"queue\":" }] }] });
  assert.deepEqual(await replay({ call: cut, ...on("talker") }), { outcome: "refused", reason: "Production's answer did not finish (length), so it is not one to compare with." });
  assert.equal(seen.length, 0, "nothing is sent");

  // The call is metered under the caller's key and stops on the caller's signal.
  const keys: string[] = [], inner = new MemoryLedger();
  const ledger = { reserve: (input: Parameters<MemoryLedger["reserve"]>[0]) => { keys.push(input.key); return inner.reserve(input); }, settle: inner.settle.bind(inner), release: inner.release.bind(inner), spent: inner.spent.bind(inner) };
  await replay({ call: structured, ...on("talker"), ledger, key: "job-7/replay-3" });
  assert.deepEqual(keys, ["job-7/replay-3"]);
  await assert.rejects(replay({ call: structured, ...on("talker"), signal: AbortSignal.abort() }));
});

test("a call with an image is sent to a model that takes images, and to no other", async () => {
  const seer = await replay({ call: receipt, ...on("seer") });
  assert.ok(seer.outcome !== "refused");
  assert.equal(seer.candidate.text, "A receipt.");
  assert.deepEqual((seen[0]!.messages as Sent[])[0]!.content, [{ type: "text", text: "What is this?" }, { type: "image_url", image_url: { url: `data:image/png;base64,${PNG}` } }]);

  seen.length = 0;
  assert.deepEqual(await replay({ call: receipt, ...on("talker") }), { outcome: "refused", reason: "Its request holds images, which talker is not known to take." });
  assert.deepEqual(await replay({ call: receipt, ...on("stranger") }), { outcome: "refused", reason: "Its request holds images, which stranger is not known to take." }, "a model the catalogue does not know");
  assert.equal(seen.length, 0, "nothing is sent");
});
