// The capture package, through the real OpenAI and Anthropic clients against a fake provider, read by
// the server's own OTLP reader: a call streamed and the same call not streamed store the same, and each
// replays as it was made.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { createClient } from "../../src/ranking/index.ts";
import { replayRequest, type StoredCall } from "../../src/traces/index.ts";
import { readOtlp, storedSpans } from "../../src/traces/otlp.ts";
import { createCapture, type CaptureOptions } from "./index.ts";

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null => (value && typeof value === "object" && !Array.isArray(value) ? value as Json : null);
const ORDER = "{\"id\":\"42\",\"status\":\"shipped\"}";

// The fake provider: the first turn calls lookup_order, the turn after its result answers. "overloaded" is refused with a 429.
const openAIAnswer = (request: Json): Json => {
  const done = (request.messages as Json[]).some(message => message.role === "tool");
  return {
    id: "chatcmpl-1", object: "chat.completion", created: 1797800000, model: "gpt-5-mini-2025-08-07",
    choices: [{ index: 0, message: done ? { role: "assistant", content: "Order 42 has shipped.", refusal: null } : { role: "assistant", content: null, refusal: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup_order", arguments: "{\"id\":\"42\"}" } }] }, finish_reason: done ? "stop" : "tool_calls" }],
    usage: { prompt_tokens: done ? 160 : 121, completion_tokens: 9, total_tokens: done ? 169 : 130, prompt_tokens_details: { cached_tokens: 100 }, completion_tokens_details: { reasoning_tokens: 4 } },
  };
};
const openAIChunks = (request: Json): Json[] => {
  const whole = openAIAnswer(request), choice = (whole.choices as Json[])[0]!, message = choice.message as Json;
  const base = { id: whole.id, object: "chat.completion.chunk", created: whole.created, model: whole.model };
  const deltas: Json[] = [{ role: "assistant", content: null, refusal: null }];
  if (typeof message.content === "string") deltas.push({ content: "Order 42 " }, { content: "has shipped." });
  else deltas.push({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "lookup_order", arguments: "" } }] }, { tool_calls: [{ index: 0, function: { arguments: "{\"id\":" } }] }, { tool_calls: [{ index: 0, function: { name: "lookup_order", arguments: "\"42\"}" } }] });
  return [...deltas.map(delta => ({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })), { ...base, choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }] }, { ...base, choices: [], usage: whole.usage }];
};
const anthropicAnswer = (request: Json): Json => {
  const done = (request.messages as Json[]).length > 1;
  return {
    id: "msg_1", type: "message", role: "assistant", model: "claude-sonnet-5-20261001", stop_sequence: null,
    content: done ? [{ type: "text", text: "Order 42 has shipped." }] : [{ type: "thinking", thinking: "Look it up.", signature: "sig-1" }, { type: "tool_use", id: "toolu_1", name: "lookup_order", input: { id: "42" } }],
    stop_reason: done ? "end_turn" : "tool_use", usage: { input_tokens: 21, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 9 },
  };
};
const anthropicEvents = (request: Json): Json[] => {
  const whole = anthropicAnswer(request), content = whole.content as Json[];
  const events: Json[] = [{ type: "message_start", message: { ...whole, content: [], stop_reason: null, usage: { ...(whole.usage as Json), output_tokens: 1 } } }];
  content.forEach((block, index) => {
    if (block.type === "text") events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index, delta: { type: "text_delta", text: "Order 42 " } }, { type: "content_block_delta", index, delta: { type: "text_delta", text: "has shipped." } });
    if (block.type === "thinking") events.push({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } }, { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: "Look it up." } }, { type: "content_block_delta", index, delta: { type: "signature_delta", signature: "sig-1" } });
    if (block.type === "tool_use") events.push({ type: "content_block_start", index, content_block: { type: "tool_use", id: "toolu_1", name: "lookup_order", input: {} } }, { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: "{\"id\":" } }, { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: "\"42\"}" } });
    events.push({ type: "content_block_stop", index });
  });
  return [...events, { type: "message_delta", delta: { stop_reason: whole.stop_reason, stop_sequence: null }, usage: { input_tokens: null, cache_read_input_tokens: null, output_tokens: 9 } }, { type: "message_stop" }];
};

let provider: Server, base = "";
before(async () => {
  provider = createServer((incoming, outgoing) => {
    let body = "";
    incoming.on("data", chunk => { body += chunk; }).on("end", () => {
      const request = JSON.parse(body) as Json;
      if (request.model === "overloaded") { outgoing.writeHead(429, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Overloaded", type: "rate_limit_error" } })); return; }
      const anthropic = incoming.url!.endsWith("/messages");
      if (!request.stream) { outgoing.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(anthropic ? anthropicAnswer(request) : openAIAnswer(request))); return; }
      outgoing.writeHead(200, { "content-type": "text/event-stream" });
      if (anthropic) for (const event of anthropicEvents(request)) outgoing.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      else outgoing.write([...openAIChunks(request).map(chunk => `data: ${JSON.stringify(chunk)}\n\n`), "data: [DONE]\n\n"].join(""));
      outgoing.end();
    });
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
});
after(() => new Promise<void>(resolve => provider.close(() => resolve())));

/** A capture whose sends are read here, by the server's OTLP reader, instead of a server. */
function recorder(options: CaptureOptions = {}) {
  const calls: StoredCall[] = [], feedback: unknown[] = [], errors: unknown[] = [], sent: { url: string; authorization: string | null }[] = [];
  const capture = createCapture({
    url: "https://openmerit.test/", key: "omi_test", onError: error => errors.push(error), ...options,
    fetch: async (url, init) => {
      sent.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") });
      if (String(url).endsWith("/api/feedback")) feedback.push(JSON.parse(String(init?.body)));
      else calls.push(...storedSpans(readOtlp(new TextEncoder().encode(String(init?.body)), "application/json")).spans as StoredCall[]);
      return new Response("{}", { status: 200 });
    },
  });
  return { capture, calls, feedback, errors, sent };
}

const TOOLS_OPENAI = [{ type: "function" as const, function: { name: "lookup_order", description: "Looks an order up", parameters: { type: "object", properties: { id: { type: "string" } } } } }];
const QUESTION = [{ role: "system" as const, content: "You answer questions about orders." }, { role: "user" as const, content: "Where is order 42?" }];
const AFTER_TOOL = [...QUESTION, { role: "assistant" as const, content: null, tool_calls: [{ id: "call_1", type: "function" as const, function: { name: "lookup_order", arguments: "{\"id\":\"42\"}" } }] }, { role: "tool" as const, tool_call_id: "call_1", content: ORDER }];

const candidate = createClient([{ id: "acme", kind: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-fake", funding: "customer" }], { model: () => null }).model("acme", "candidate");
/** What a replay of the call sends and compares, as dialects.test.ts reads it. */
function replayed(call: StoredCall) {
  const request = replayRequest(call, candidate);
  if (!request.ok) return request.reason;
  return {
    system: request.context.systemPrompt,
    turns: request.context.messages.map(message => message.role === "user" ? ["user", message.content]
      : message.role === "assistant" ? ["assistant", ...message.content.filter(part => part.type === "toolCall").map(part => (part.type === "toolCall" ? [part.name, part.arguments] : part))]
        : message.role === "toolResult" ? ["tool", ...message.content.map(part => (part.type === "text" ? part.text : part))] : [message.role]),
    tools: request.context.tools?.map(tool => [tool.name, tool.description]),
    production: { text: request.production.text, toolCalls: request.production.toolCalls.map(call => [call.name, JSON.parse(call.arguments)]) },
  };
}
const EXPECTED = [
  { system: "You answer questions about orders.", turns: [["user", "Where is order 42?"]], tools: [["lookup_order", "Looks an order up"]], production: { text: "", toolCalls: [["lookup_order", { id: "42" }]] } },
  { system: "You answer questions about orders.", turns: [["user", "Where is order 42?"], ["assistant", ["lookup_order", { id: "42" }]], ["tool", ORDER]], tools: [["lookup_order", "Looks an order up"]], production: { text: "Order 42 has shipped.", toolCalls: [] } },
];
/** The call as stored, without what differs between two captures of it: its IDs, times and the stream setting. */
const comparable = (call: StoredCall) => { const { "gen_ai.request.stream": _stream, ...attributes } = call.attributes as unknown as Json; return attributes; };

test("OpenAI calls, streamed or not, are stored whole with their task, and replay as they were made", async () => {
  const { capture, calls, errors } = recorder();
  const openai = capture.wrapOpenAI(new OpenAI({ apiKey: "sk-fake", baseURL: `${base}/v1`, maxRetries: 0 }), { task: "support/triage" });
  for (const stream of [false, true]) {
    for (const messages of [QUESTION, AFTER_TOOL]) {
      if (!stream) { await openai.chat.completions.create({ model: "gpt-5-mini", messages, tools: TOOLS_OPENAI, temperature: 0.2 }); continue; }
      const chunks = await openai.chat.completions.create({ model: "gpt-5-mini", messages, tools: TOOLS_OPENAI, temperature: 0.2, stream: true, stream_options: { include_usage: true } });
      for await (const _chunk of chunks) { /* the application reads every chunk */ }
    }
  }
  await capture.flush();
  assert.deepEqual(errors, []);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map(replayed), [...EXPECTED, ...EXPECTED]);
  assert.deepEqual(calls.slice(2).map(comparable), calls.slice(0, 2).map(comparable), "a streamed call is stored as the same call not streamed");
  const [first] = calls as [StoredCall];
  assert.deepEqual([first.attributes["openmerit.task"], first.attributes["gen_ai.provider.name"], first.attributes["gen_ai.request.model"], first.attributes["gen_ai.response.model"], first.attributes["gen_ai.request.temperature"],
    first.attributes["gen_ai.usage.input_tokens"], first.attributes["gen_ai.usage.output_tokens"], first.attributes["gen_ai.usage.cache_read.input_tokens"], first.attributes["gen_ai.usage.reasoning.output_tokens"], first.attributes["gen_ai.response.finish_reasons"]],
  ["support/triage", "127.0.0.1", "gpt-5-mini", "gpt-5-mini-2025-08-07", 0.2, 121, 9, 100, 4, ["tool_call"]], "a provider the server does not know is named by its host");
  assert.deepEqual((first.raw?.request as Json).messages, QUESTION, "and the request is kept as it was sent");
});

test("Anthropic calls, streamed or not and through messages.stream(), are stored whole", async () => {
  const { capture, calls, errors } = recorder();
  const anthropic = capture.wrapAnthropic(new Anthropic({ apiKey: "sk-fake", baseURL: base, maxRetries: 0 }), { task: "support/triage" });
  const tools = [{ name: "lookup_order", description: "Looks an order up", input_schema: { type: "object" as const, properties: { id: { type: "string" } } } }];
  const history = [{ role: "user" as const, content: "Where is order 42?" }];
  const later = [...history, { role: "assistant" as const, content: [{ type: "thinking" as const, thinking: "Look it up.", signature: "sig-1" }, { type: "tool_use" as const, id: "toolu_1", name: "lookup_order", input: { id: "42" } }] },
    { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: "toolu_1", content: ORDER }] }];
  const params = (messages: typeof history | typeof later) => ({ model: "claude-sonnet-5", max_tokens: 1024, system: "You answer questions about orders.", tools, messages });
  for (const messages of [history, later]) await anthropic.messages.create(params(messages));
  for (const messages of [history, later]) { const events = await anthropic.messages.create({ ...params(messages), stream: true }); for await (const _event of events) { /* read */ } }
  const helper = anthropic.messages.stream(params(later));
  const final = await helper.finalMessage();
  await capture.flush();
  assert.deepEqual(errors, []);
  assert.equal(final.content[0]?.type, "text", "the helper's result is the application's as it came");
  assert.equal(capture.callId(helper), calls[4]?.id);
  assert.deepEqual(calls.map(replayed), [...EXPECTED, ...EXPECTED, EXPECTED[1]]);
  assert.deepEqual(calls.slice(2, 4).map(comparable), calls.slice(0, 2).map(comparable));
  assert.deepEqual(comparable(calls[4]!), comparable(calls[1]!));
  const [first] = calls as [StoredCall];
  assert.deepEqual([first.attributes["gen_ai.provider.name"], first.attributes["gen_ai.usage.input_tokens"], first.attributes["gen_ai.usage.cache_read.input_tokens"], first.attributes["gen_ai.usage.cache_write.input_tokens"], first.attributes["gen_ai.response.finish_reasons"], first.attributes["gen_ai.request.max_tokens"]],
    ["anthropic", 126, 100, 5, ["tool_call"], 1024], "cache reads and writes count as input");
  assert.deepEqual(first.attributes["gen_ai.output.messages"]?.[0]?.parts.map(part => part.type), ["reasoning", "tool_call"]);
});

test("the client works as it did: its promise's methods, failures, and feedback by the call's ID", async () => {
  const { capture, calls, feedback, errors, sent } = recorder({ mask: ({ request, response }) => ({ request: { ...(request as Json), messages: "[masked]" }, response }) });
  const openai = capture.wrapOpenAI(new OpenAI({ apiKey: "sk-fake", baseURL: `${base}/v1`, maxRetries: 0 }), { task: "support/triage" });
  const { data, response } = await openai.chat.completions.create({ model: "gpt-5-mini", messages: QUESTION }).withResponse();
  assert.equal(response.status, 200);
  assert.equal(data.choices[0]?.finish_reason, "tool_calls");
  await assert.rejects(openai.chat.completions.create({ model: "overloaded", messages: QUESTION }), { status: 429 }, "a failure reaches the application as it was");
  // An application that stops reading a stream early: what it read is stored, once.
  const partial = await openai.chat.completions.create({ model: "gpt-5-mini", messages: AFTER_TOOL, stream: true });
  for await (const chunk of partial) if (chunk.choices[0]?.delta.content) break;
  const id = capture.callId(data);
  assert.ok(id);
  await capture.feedback({ callId: id, kind: "explicit", name: "thumbs", value: false, comment: "Wrong order" });
  await capture.flush();
  assert.deepEqual(errors, []);
  assert.deepEqual(calls.map(call => [call.id === id, call.attributes["error.type"], (call.raw?.request as Json).messages, call.attributes["gen_ai.input.messages"]]), [[true, undefined, "[masked]", undefined], [false, "429", "[masked]", undefined], [false, "cancelled", "[masked]", undefined]], "mask changes what is sent");
  assert.equal(replayed(calls[2]!), "The call failed in production (cancelled), so it has no answer to compare with.", "a stream read only in part is not a finished answer");
  assert.equal(calls[2]?.attributes["gen_ai.output.messages"]?.[0]?.parts[0]?.type === "text" && (calls[2].attributes["gen_ai.output.messages"][0].parts[0] as { content: string }).content, "Order 42 ");
  assert.deepEqual(feedback, [[{ callId: id, kind: "explicit", name: "thumbs", value: false, comment: "Wrong order" }]]);
  assert.deepEqual(new Set(sent.map(item => [new URL(item.url).pathname, item.authorization].join(" "))), new Set(["/api/otlp/v1/traces Bearer omi_test", "/api/feedback Bearer omi_test"]));
});

test("without a url or key it captures nothing and says so once, and a server that fails never reaches the application", async () => {
  const quiet = recorder({ url: "", key: "" });
  const openai = quiet.capture.wrapOpenAI(new OpenAI({ apiKey: "sk-fake", baseURL: `${base}/v1`, maxRetries: 0 }), { task: "support/triage" });
  await openai.chat.completions.create({ model: "gpt-5-mini", messages: QUESTION });
  await quiet.capture.flush();
  assert.deepEqual([quiet.sent.length, quiet.errors.length], [0, 1]);
  assert.match(String(quiet.errors[0]), /Nothing is captured/);

  const errors: unknown[] = [];
  const failing = createCapture({ url: "https://openmerit.test", key: "omi_test", onError: error => errors.push(error), fetch: async () => { throw new TypeError("fetch failed"); } });
  const wrapped = failing.wrapOpenAI(new OpenAI({ apiKey: "sk-fake", baseURL: `${base}/v1`, maxRetries: 0 }), { task: "support/triage" });
  assert.equal((await wrapped.chat.completions.create({ model: "gpt-5-mini", messages: QUESTION })).id, "chatcmpl-1");
  await failing.feedback({ callId: "x", kind: "implicit", name: "retried" });
  await failing.flush();
  assert.equal(errors.length, 2);
});

test("asResponse(), withOptions(), tee(), the OpenAI stream helper, and a mask that edits in place", async () => {
  const { capture, calls, errors } = recorder({ mask: call => { const response = record(call.response); const choice = (response?.choices as Json[] | undefined)?.[0]; if (choice) (choice.message as Json).content = "[masked]"; return call; } });
  const openai = capture.wrapOpenAI(new OpenAI({ apiKey: "sk-fake", baseURL: `${base}/v1`, maxRetries: 0 }), { task: "support/triage" });
  // asResponse() hands the application the raw response to read itself: it still can, and such a call is not captured.
  const raw = await openai.chat.completions.create({ model: "gpt-5-mini", messages: AFTER_TOOL }).asResponse();
  assert.equal(((await raw.json()) as Json).id, "chatcmpl-1");
  const answer = await openai.chat.completions.create({ model: "gpt-5-mini", messages: AFTER_TOOL });
  assert.equal(answer.choices[0]?.message.content, "Order 42 has shipped.", "mask gets copies");
  const other = openai.withOptions({ timeout: 5000 });
  await other.chat.completions.create({ model: "gpt-5-mini", messages: AFTER_TOOL });
  const [left, right] = (await openai.chat.completions.create({ model: "gpt-5-mini", messages: AFTER_TOOL, stream: true })).tee();
  for await (const _chunk of left) { /* read */ }
  for await (const _chunk of right) { /* read */ }
  const helper = openai.chat.completions.stream({ model: "gpt-5-mini", messages: AFTER_TOOL, stream_options: { include_usage: true } });
  for await (const _chunk of helper) { /* read */ }
  await capture.flush();
  assert.deepEqual(errors, []);
  assert.equal(calls.length, 4, "the plain call, withOptions()'s, the tee()'d stream once, and the helper");
  assert.deepEqual(calls.map(call => [(call.raw?.response as { choices: { message: Json }[] }).choices[0]?.message.content, call.attributes["gen_ai.usage.input_tokens"], call.attributes["gen_ai.response.finish_reasons"]]),
    Array(4).fill(["[masked]", 160, ["stop"]]));
  assert.equal(capture.callId(helper), calls[3]?.id);
});

test("flush() sends a stream helper's call read just before it, and a slow server holds at most two sends", async () => {
  const alone = recorder();
  const openai = alone.capture.wrapOpenAI(new OpenAI({ apiKey: "sk-fake", baseURL: `${base}/v1`, maxRetries: 0 }), { task: "support/triage" });
  const helper = openai.chat.completions.stream({ model: "gpt-5-mini", messages: AFTER_TOOL });
  for await (const _chunk of helper) { /* read */ }
  await alone.capture.flush();
  assert.equal(alone.calls.length, 1);

  // Each call holds about 1 MB, so every second one fills a batch; the server answers only when released.
  let open = 0, most = 0, release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const slow = createCapture({ url: "https://openmerit.test", key: "omi_test", fetch: async () => { open++; most = Math.max(most, open); await held; open--; return new Response("{}"); } });
  const big = slow.wrapOpenAI(new OpenAI({ apiKey: "sk-fake", baseURL: `${base}/v1`, maxRetries: 0 }), { task: "support/triage" });
  for (let index = 0; index < 8; index++) await big.chat.completions.create({ model: "gpt-5-mini", messages: [{ role: "user", content: "x".repeat(1024 * 1024) }] });
  const flushed = slow.flush();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(most, 2);
  release();
  await flushed;
});

test("a stream helper's error still reaches the application, flush() waits for a stream being read, and one left after it finished is a finished answer", async () => {
  const { capture, calls, errors } = recorder();
  const anthropic = capture.wrapAnthropic(new Anthropic({ apiKey: "sk-fake", baseURL: base, maxRetries: 0 }), { task: "support/triage" });
  // An application that only listens for text: unwrapped, the SDK raises the failure as an unhandled rejection, which ends
  // the process. Wrapped, it still does; this runs in its own process, since the test runner fails on one too.
  const script = `import Anthropic from "@anthropic-ai/sdk"; import { createCapture } from ${JSON.stringify(new URL("./index.ts", import.meta.url).href)};
    const capture = createCapture({ url: "https://openmerit.test", key: "omi_test", fetch: async () => new Response("{}") });
    const client = capture.wrapAnthropic(new Anthropic({ apiKey: "sk-fake", baseURL: ${JSON.stringify(base)}, maxRetries: 0 }), { task: "t" });
    client.messages.stream({ model: "overloaded", max_tokens: 10, messages: [{ role: "user", content: "Hi" }] }).on("text", () => {});`;
  // The fake provider runs in this process, so the child runs without blocking it.
  const child = await new Promise<{ code: number | null; stderr: string }>(resolve => {
    execFile(process.execPath, ["--input-type=module", "-e", script], { cwd: new URL(".", import.meta.url), timeout: 20_000 }, (error, _stdout, stderr) => resolve({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, stderr }));
  });
  assert.notEqual(child.code, 0);
  assert.match(child.stderr, /Overloaded/);
  const failing = anthropic.messages.stream({ model: "overloaded", max_tokens: 10, messages: [{ role: "user", content: "Hi" }] });
  await failing.finalMessage().catch(() => {});

  const openai = capture.wrapOpenAI(new OpenAI({ apiKey: "sk-fake", baseURL: `${base}/v1`, maxRetries: 0 }), { task: "support/triage" });
  const stream = await openai.chat.completions.create({ model: "gpt-5-mini", messages: AFTER_TOOL, stream: true, stream_options: { include_usage: true } });
  const iterator = stream[Symbol.asyncIterator]();
  await iterator.next();
  // flush() starts while the stream is read, as in a Worker that returns it as its response.
  const flushed = capture.flush();
  await new Promise(resolve => setTimeout(resolve, 50));
  for (let step = await iterator.next(); !step.done; step = await iterator.next()) { /* the response body is still being sent */ }
  await flushed;
  assert.equal(calls.length, 2, "the failed helper and the stream, sent by the flush that started before it ended");
  assert.equal(calls[0]?.attributes["error.type"], "429");
  assert.equal(calls[1]?.attributes["gen_ai.usage.input_tokens"], 160);

  const early = await openai.chat.completions.create({ model: "gpt-5-mini", messages: AFTER_TOOL, stream: true, stream_options: { include_usage: true } });
  for await (const chunk of early) if (chunk.choices[0]?.finish_reason) break;
  await capture.flush();
  assert.deepEqual([calls[2]?.attributes["error.type"], calls[2]?.attributes["gen_ai.response.finish_reasons"]], [undefined, ["stop"]], "left after its finish chunk, before usage: a finished answer");
  assert.deepEqual(errors, []);
});
