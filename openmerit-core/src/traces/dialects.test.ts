// Spans from older instrumentations, as the instrumentations themselves recorded them, converted to the
// GenAI conventions. The fixtures in test/fixtures/otlp are real exports, made against a fake OpenAI
// server with: the Vercel AI SDK 4.3 and 5.0 (experimental_telemetry, the legacy ai.* spans),
// OpenLLMetry's OpenAI instrumentation 0.40 (gen_ai.prompt.N.*) and 0.64 (the conventions, for
// comparison), the Langfuse JS SDK 6.2, and the playground's own Langfuse exporter (playground/src/tracing.ts)
// given a Pi transcript. Each made the same two calls: a question that leads to a
// tool call, then the answer after the tool's result.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createClient } from "../ranking/index.ts";
import { replayRequest, type StoredCall, type StoredSpan } from "./index.ts";
import { readOtlp, storedSpans, type OtlpRequest } from "./otlp.ts";

const FIXTURES = {
  "AI SDK 5": "aisdk5.json", "AI SDK 4": "aisdk4.json", "OpenLLMetry 0.40": "openllmetry-0.40.pb", "OpenLLMetry 0.64": "openllmetry-0.64.pb", Langfuse: "langfuse.json", Playground: "playground.json",
} as const;
type Source = keyof typeof FIXTURES;
const read = (source: Source) => {
  const file = FIXTURES[source], body = readFileSync(new URL(`../../test/fixtures/otlp/${file}`, import.meta.url));
  return storedSpans(readOtlp(body, file.endsWith(".pb") ? "application/x-protobuf" : "application/json"));
};
const calls = (spans: StoredSpan[]) => spans.filter((span): span is StoredCall => span.attributes["gen_ai.operation.name"] === "chat");
const model = createClient([{ id: "acme", kind: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-fake", funding: "customer" }], { model: () => null }).model("acme", "candidate");
/** An attribute of a span by any name, as the conventions or a dialect name it. */
const attribute = (span: StoredSpan | undefined, key: string): unknown => (span?.attributes as Record<string, unknown> | undefined)?.[key];
const parsed = (text: string): unknown => { try { return JSON.parse(text); } catch { return text; } };

/** What a replay of the call would send and compare, with tool results parsed so their JSON spacing does not matter. */
function replayed(call: StoredCall) {
  const request = replayRequest(call, model);
  if (!request.ok) return request.reason;
  return {
    system: request.context.systemPrompt,
    // A replay numbers tool calls itself, so their IDs are left out.
    turns: request.context.messages.map(message => message.role === "user" ? ["user", message.content]
      : message.role === "assistant" ? ["assistant", ...message.content.map(part => (part.type === "toolCall" ? [part.name, part.arguments] : part))]
        : message.role === "toolResult" ? ["tool", ...message.content.map(part => (part.type === "text" ? parsed(part.text) : part))] : [message.role]),
    tools: request.context.tools?.map(tool => [tool.name, tool.description]),
    production: { text: request.production.text, toolCalls: request.production.toolCalls.map(call => [call.name, JSON.parse(call.arguments)]) },
  };
}

test("the same two calls recorded by five instrumentations replay the same", () => {
  const tools = [["lookup_order", "Looks an order up"]];
  const expected = [
    { system: "You answer questions about orders.", turns: [["user", "Where is order 42?"]], tools, production: { text: "", toolCalls: [["lookup_order", { id: "42" }]] } },
    {
      system: "You answer questions about orders.",
      turns: [["user", "Where is order 42?"], ["assistant", ["lookup_order", { id: "42" }]], ["tool", { id: "42", status: "shipped" }]],
      tools, production: { text: "Order 42 has shipped.", toolCalls: [] },
    },
  ];
  for (const source of ["AI SDK 5", "AI SDK 4", "OpenLLMetry 0.40", "OpenLLMetry 0.64"] as const) assert.deepEqual(calls(read(source).spans).slice(0, 2).map(replayed), expected, source);
  // A Langfuse generation records its messages but not the tools it offered, so a call that used a tool cannot be sent as it was.
  for (const source of ["Langfuse", "Playground"] as const) assert.deepEqual(calls(read(source).spans).slice(0, 2).map(replayed), Array(2).fill("It calls lookup_order, which its recorded tools do not list."), source);
});

test("usage, cost, settings and tool executions convert too, and the attributes they came from are removed", () => {
  const usage = (call: StoredCall) => [call.attributes["gen_ai.provider.name"], call.attributes["gen_ai.usage.input_tokens"], call.attributes["gen_ai.usage.output_tokens"], call.attributes["gen_ai.response.finish_reasons"]];
  const tools = (spans: StoredSpan[]) => spans.filter(span => span.attributes["gen_ai.operation.name"] === "execute_tool").map(span => span.attributes);
  const lookup = { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.arguments": { id: "42" }, "gen_ai.tool.call.result": { id: "42", status: "shipped" } };

  for (const source of ["AI SDK 5", "AI SDK 4"] as const) {
    const { spans, ignored } = read(source);
    assert.equal(ignored, 2, `${source}: ai.generateText and ai.generateObject, which wrap the provider calls, are not calls themselves`);
    assert.deepEqual(calls(spans).map(usage), [["openai", 121, 9, ["tool_call"]], ["openai", 122, 9, ["stop"]], ["openai", 123, 9, ["stop"]]], source);
    assert.deepEqual(tools(spans).map(attributes => ({ ...attributes, "operation.name": undefined, "resource.name": undefined, "ai.operationId": undefined, "ai.telemetry.functionId": undefined })),
      [{ ...lookup, "gen_ai.tool.call.id": "call_1", "operation.name": undefined, "resource.name": undefined, "ai.operationId": undefined, "ai.telemetry.functionId": undefined }], source);
    const [first] = calls(spans);
    assert.equal(attribute(first, "ai.telemetry.functionId"), "support-triage", `${source}: attributes no conversion reads are kept`);
    assert.deepEqual(Object.keys(first!.attributes).filter(key => /^ai\.(prompt\.messages|prompt\.tools|response\.(text|toolCalls|finishReason)|usage\.)/.test(key)), [], `${source}: converted attributes are not kept twice`);
  }

  const old = read("OpenLLMetry 0.40");
  assert.deepEqual(calls(old.spans).map(usage), [["openai", 121, 9, ["tool_call"]], ["openai", 122, 9, ["stop"]]], "a provider capitalized as OpenAI is lowercase");
  assert.deepEqual(Object.keys(calls(old.spans)[1]!.attributes).filter(key => /^(gen_ai\.(prompt|completion)\.\d|llm\.request\.functions|llm\.request\.type)/.test(key)), []);

  const langfuse = read("Langfuse");
  assert.equal(langfuse.ignored, 1, "the agent observation");
  const [first, second, triage] = calls(langfuse.spans);
  assert.deepEqual([first!.attributes["gen_ai.request.model"], first!.attributes["openmerit.cost.usd"], first!.attributes["gen_ai.request.temperature"], first!.attributes["gen_ai.request.max_tokens"], usage(second!)],
    ["gpt-4o-mini", 0.00002355, 0.2, 200, [undefined, 122, 9, undefined]], "Langfuse names no provider");
  assert.deepEqual(tools(langfuse.spans), [lookup]);
  const playground = read("Playground");
  assert.deepEqual(calls(playground.spans).map(call => [call.attributes["gen_ai.request.model"], ...usage(call).slice(1, 3), call.attributes["openmerit.cost.usd"], call.attributes["user.id"], call.attributes["gen_ai.conversation.id"]]),
    [["openai/gpt-4o-mini", 121, 9, 0.000025, "member-7", "claim-1"], ["openai/gpt-4o-mini", 122, 9, 0.000025, "member-7", "claim-1"]]);
  assert.deepEqual(tools(playground.spans).map(attributes => [attributes["gen_ai.tool.call.arguments" as keyof typeof attributes], attributes["user.id" as keyof typeof attributes]]), [[{ id: "42" }, "member-7"]]);
  // A generation whose input is not a conversation keeps it as it came, and gets no messages to replay.
  assert.deepEqual([triage!.attributes["gen_ai.input.messages"], JSON.parse(attribute(triage, "langfuse.observation.input") as string), triage!.attributes["error.type"]],
    [undefined, { questions: { needs_review: "Does this claim need review?" }, state: { amount: 120 } }, "_OTHER"]);
});

// Real OpenInference exports from small apps run against gpt-4o-mini through OpenRouter: an Agno agent
// (openinference-instrumentation-agno 1.2), a LangGraph tool loop (openinference-instrumentation-langchain
// 0.1) and DSPy's Predict and ReAct (openinference-instrumentation-dspy 0.1), each asked about order 42
// with an order_status tool, the task in using_attributes(metadata=...).
test("OpenInference's calls from Agno, LangGraph and DSPy replay as they were made", () => {
  const recorded = (app: string) => storedSpans(readOtlp(readFileSync(new URL(`../../test/fixtures/otlp/openinference-${app}.pb`, import.meta.url)), "application/x-protobuf"));
  const byStart = (spans: StoredSpan[]) => [...spans].sort((a, b) => a.startTime.localeCompare(b.startTime));
  const tools = [["order_status", "Look up the shipping status of an order by its ID."]], system = "You answer customer questions about orders in one short sentence.";
  const loop = (answer: string) => [
    { system, turns: [["user", "Where is order 42?"]], tools, production: { text: "", toolCalls: [["order_status", { order_id: "42" }]] } },
    { system, turns: [["user", "Where is order 42?"], ["assistant", ["order_status", { order_id: "42" }]], ["tool", "Order 42 shipped on Monday and arrives Thursday."]], tools, production: { text: answer, toolCalls: [] } },
  ];
  const facts = (call: StoredCall) => ["gen_ai.request.model", "gen_ai.provider.name", "openmerit.task", "user.id", "gen_ai.conversation.id", "gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens"].map(key => attribute(call, key));
  const leftovers = (call: StoredCall) => Object.keys(call.attributes).filter(key => /^(llm\.(input_messages|output_messages|tools|model_name|token_count\.(prompt|completion)$)|input\.value|output\.value|openinference\.)/.test(key));

  const agno = recorded("agno");
  assert.equal(agno.ignored, 1, "the agent's run, which is not a model call");
  assert.deepEqual(calls(byStart(agno.spans)).map(replayed), loop("Order 42 shipped on Monday and will arrive on Thursday."));
  assert.deepEqual(calls(byStart(agno.spans)).map(facts), [["openai/gpt-4o-mini", "openai", "support/answer", "user-7", "conv-1", 67, 15], ["openai/gpt-4o-mini", "openai", "support/answer", "user-7", "conv-1", 100, 13]]);
  assert.deepEqual(calls(agno.spans).map(call => attribute(call, "openmerit.cost.usd")).sort(), [0.00001905, 0.0000228]);
  assert.deepEqual(calls(agno.spans).flatMap(leftovers), [], "converted attributes are not kept twice");

  const graph = recorded("langgraph");
  assert.equal(graph.ignored, 6, "LangGraph's graph, node and routing spans also record the conversation, but are not model calls");
  const graphCalls = calls(byStart(graph.spans));
  assert.deepEqual(graphCalls.map(replayed), loop("Order 42 shipped on Monday and is expected to arrive on Thursday."));
  assert.deepEqual(graphCalls.map(call => [...facts(call).slice(2, 5), attribute(call, "gen_ai.request.temperature"), attribute(call, "gen_ai.request.max_tokens"), attribute(call, "gen_ai.response.finish_reasons")]),
    [["support/answer", "user-7", "conv-2", 0.2, 200, ["tool_call"]], ["support/answer", "user-7", "conv-2", 0.2, 200, ["stop"]]]);
  assert.equal((JSON.parse(attribute(graphCalls[0], "metadata") as string) as Record<string, unknown>).langgraph_node, "agent", "the rest of the metadata is kept, without the task");
  assert.deepEqual(graphCalls.flatMap(leftovers), []);

  const dspy = byStart(recorded("dspy").spans);
  const [classify, firstTurn, laterTurn] = calls(dspy);
  assert.deepEqual([facts(classify!), facts(firstTurn!).slice(1, 3)], [["openai/gpt-4o-mini", "openrouter", "support/classify", "user-7", undefined, 165, 17], ["openrouter", "support/answer"]]);
  const sent = (call: StoredCall) => { const request = replayed(call) as Exclude<ReturnType<typeof replayed>, string>; return [request.system?.split("\n")[0], request.turns.map(turn => turn[0]), String(request.turns[0]![1]).split("\n")[0], request.tools, request.production]; };
  assert.deepEqual(sent(classify!), ["Your input fields are:", ["user"], "<ticket>", undefined, { text: "<category>\nOrder Inquiry\n</category>\n\n<urgent>\nTrue\n</urgent>", toolCalls: [] }]);
  assert.deepEqual(sent(firstTurn!).slice(0, 4), ["Your input fields are:", ["user"], "<question>", undefined], "ReAct's first turn names its tools in the prompt, not as definitions");
  // DSPy describes its tools in the prompt and sends no definitions, yet passes earlier turns' tool calls as messages.
  assert.equal(replayed(laterTurn!), "It calls order_status, which its recorded tools do not list.");
  assert.deepEqual(dspy.filter(span => span.attributes["gen_ai.operation.name"] === "execute_tool").map(span => [attribute(span, "gen_ai.tool.name"), attribute(span, "gen_ai.tool.call.arguments"), attribute(span, "gen_ai.tool.call.result")]),
    [["order_status", { order_id: "42" }, "Order 42 shipped on Monday and arrives Thursday."], ["submit", { answer: "Order 42 shipped on Monday and will arrive on Thursday." }, { answer: "Order 42 shipped on Monday and will arrive on Thursday." }]],
    "DSPy's span names a tool by its __call__ and its arguments as { kwargs }");
});

test("OpenInference's multimodal contents, structured output and settings convert", () => {
  const [call] = storedSpans(export_("ChatAnthropic", {
    "openinference.span.kind": "LLM", "llm.model_name": "claude-sonnet-5", "llm.provider": "anthropic",
    "llm.input_messages.0.message.role": "user",
    "llm.input_messages.0.message.contents.0.message_content.type": "text", "llm.input_messages.0.message.contents.0.message_content.text": "What is on this receipt?",
    "llm.input_messages.0.message.contents.1.message_content.type": "image", "llm.input_messages.0.message.contents.1.message_content.image.image.url": "data:image/png;base64,iVBORw0=",
    "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": "{\"total\":12}",
    "llm.invocation_parameters": JSON.stringify({ model: "claude-sonnet-5", max_tokens: 300, response_format: { type: "json_schema", json_schema: { name: "receipt", schema: { type: "object" } } }, logit_bias: { 1: 2 } }),
  })).spans;
  assert.deepEqual(["gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.request.max_tokens", "gen_ai.output.type", "openmerit.output.schema", "llm.invocation_parameters"].map(key => attribute(call, key)), [
    [{ role: "user", parts: [{ type: "text", content: "What is on this receipt?" }, { type: "blob", modality: "image", mime_type: "image/png", content: "iVBORw0=" }] }],
    [{ role: "assistant", parts: [{ type: "text", content: "{\"total\":12}" }] }], 300, "json", { type: "object" }, JSON.stringify({ logit_bias: { 1: 2 } }),
  ]);
  assert.deepEqual([attribute(call, "gen_ai.request.model"), attribute(call, "gen_ai.response.model")], ["claude-sonnet-5", "claude-sonnet-5"]);
  const { spans, ignored } = storedSpans(export_("retrieve", { "openinference.span.kind": "RETRIEVER", "input.value": "order 42" }));
  assert.deepEqual([spans.length, ignored], [0, 1], "a retrieval is not a call");

  const llm = (attributes: Record<string, string>) => storedSpans(export_("llm", { "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o-mini-2024-07-18", "llm.provider": "openai", ...attributes })).spans[0];
  const asked = { "llm.input_messages.0.message.role": "user", "llm.input_messages.0.message.content": "Hi" };
  // A field named __proto__ is data: converting it must not change every object in the server.
  llm({ ...asked, "llm.input_messages.0.message.__proto__.polluted": "yes", "llm.output_messages.0.message.__proto__.polluted": "yes" });
  assert.equal((({}) as Record<string, unknown>).polluted, undefined);

  const reasoned = llm({ ...asked, "llm.output_messages.0.message.role": "assistant",
    "llm.output_messages.0.message.contents.0.message_content.type": "reasoning", "llm.output_messages.0.message.contents.0.message_content.text": "They said hi.",
    "llm.output_messages.0.message.contents.1.message_content.type": "text", "llm.output_messages.0.message.contents.1.message_content.text": "Hello!" });
  assert.deepEqual(attribute(reasoned, "gen_ai.output.messages"), [{ role: "assistant", parts: [{ type: "reasoning", content: "They said hi." }, { type: "text", content: "Hello!" }] }], "reasoning is not shown as the answer's text");
  // Parts this does not convert, and a gap in a list, leave the messages unconverted, so a replay refuses the call rather than send it without them.
  for (const [what, extra] of [
    ["audio", { "llm.input_messages.1.message.role": "user", "llm.input_messages.1.message.contents.0.message_content.type": "audio", "llm.input_messages.1.message.contents.0.message_content.audio.audio.url": "https://example.com/a.wav" }],
    ["a tool call among the contents", { "llm.input_messages.1.message.role": "assistant", "llm.input_messages.1.message.contents.0.message_content.type": "tool_use" }],
    ["a gap in the contents", { "llm.input_messages.1.message.role": "user", "llm.input_messages.1.message.contents.1.message_content.type": "text", "llm.input_messages.1.message.contents.1.message_content.text": "x" }],
    ["a gap between messages", { "llm.input_messages.2.message.role": "user", "llm.input_messages.2.message.content": "x" }],
    ["an index no message reaches", { "llm.input_messages.4294967294.message.role": "user" }],
    ["an index written as 01", { "llm.input_messages.01.message.role": "user", "llm.input_messages.01.message.content": "x" }],
    ["a value under a value", { "llm.input_messages.0.message.content.x": "y" }],
  ] as const) {
    const refused = llm({ ...asked, ...extra });
    assert.deepEqual([attribute(refused, "gen_ai.input.messages"), attribute(refused, "llm.input_messages.0.message.content")], [undefined, "Hi"], what);
    assert.equal(typeof replayed(refused as StoredCall), "string", what);
  }

  const legacy = llm({ ...asked, "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.function_call_name": "lookup_order", "llm.output_messages.0.message.function_call_arguments_json": "{\"id\":\"42\"}" });
  assert.deepEqual(attribute(legacy, "gen_ai.output.messages"), [{ role: "assistant", parts: [{ type: "tool_call", name: "lookup_order", arguments: { id: "42" } }] }], "a legacy function call is the answer");
  // llm.model_name is the model that answered; the request names the one asked for.
  const dated = llm({ ...asked, "llm.invocation_parameters": JSON.stringify({ model: "gpt-4o-mini" }), "llm.tools.0.tool.name": "lookup_order", "llm.tools.0.tool.description": "Looks an order up",
    "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": "Hello" });
  assert.deepEqual([attribute(dated, "gen_ai.request.model"), attribute(dated, "gen_ai.response.model")], ["gpt-4o-mini", "gpt-4o-mini-2024-07-18"]);
  assert.equal(replayed(dated as StoredCall), "It recorded lookup_order without parameters, so a replay cannot offer what production offered.", "a tool recorded by name alone is not left out of the replay");

  // The request's own tools win over ones recorded by name alone, and a schema that is not JSON still names a tool, so a replay refuses rather than offer none.
  const answered = { ...asked, "llm.output_messages.0.message.role": "assistant", "llm.output_messages.0.message.content": "Hello" };
  const listed = llm({ ...answered, "llm.tools.0.tool.name": "lookup_order", "llm.invocation_parameters": JSON.stringify({ model: "gpt-4o-mini", tools: [{ type: "function", function: { name: "lookup_order", description: "Looks an order up", parameters: { type: "object" } } }] }) });
  assert.deepEqual((replayed(listed as StoredCall) as { tools: unknown }).tools, [["lookup_order", "Looks an order up"]]);
  assert.equal(typeof replayed(llm({ ...answered, "llm.tools.0.tool.json_schema": "{'type': 'function'}" }) as StoredCall), "string");

  const tool = (attributes: Record<string, string>) => storedSpans(export_("lookup_order", { "openinference.span.kind": "TOOL", "tool.name": "lookup_order", ...attributes })).spans[0];
  assert.deepEqual(["gen_ai.tool.call.arguments", "gen_ai.tool.call.result", "gen_ai.tool.call.id", "tool.parameters"].map(key => attribute(tool({ "input.value": "42", "output.value": "true", "tool.id": "call_1", "tool.parameters": "{\"type\":\"object\"}" }), key)),
    ["42", "true", "call_1", "{\"type\":\"object\"}"], "values are text unless their MIME type is JSON, and a tool's schema is kept");
});

test("a call a replay cannot send as production did is refused with the reason", () => {
  const object = calls(read("AI SDK 5").spans)[2]!;
  assert.match(String(replayed(object)), /asked for JSON without a recorded schema, and its request does not say JSON/, "generateObject records its answer but not its schema");
  const triage = calls(read("Langfuse").spans)[2]!;
  const { "error.type": _failed, ...succeeded } = triage.attributes;
  assert.equal(typeof replayed({ ...triage, attributes: succeeded }), "string", "a generation with no conversation has nothing to send");
});

/** One span with these attributes, all strings, as an OTLP/JSON export. */
const export_ = (name: string, attributes: Record<string, string>): OtlpRequest => ({ resourceSpans: [{ scopeSpans: [{ spans: [{
  traceId: "0af7651916cd43dd8448eb211c80319c", spanId: "b7ad6b7169203331", name, startTimeUnixNano: "1797843600000000000", endTimeUnixNano: "1797843601000000000",
  attributes: Object.entries(attributes).map(([key, value]) => ({ key, value: { stringValue: value } })),
}] }] }] });

test("content the recordings did not hold converts: images, Anthropic's blocks, and a span already in the conventions is left as it is", () => {
  const [anthropic] = storedSpans(export_("anthropic.chat", {
    "llm.request.type": "chat", "gen_ai.system": "Anthropic", "gen_ai.request.model": "claude-sonnet-5",
    "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": JSON.stringify([{ type: "text", text: "What is in this photo?" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0=" } }]),
    "gen_ai.prompt.1.role": "assistant", "gen_ai.prompt.1.content": JSON.stringify([{ type: "tool_use", id: "toolu_1", name: "zoom", input: { x: 1 } }]),
    "gen_ai.prompt.2.role": "user", "gen_ai.prompt.2.content": JSON.stringify([{ type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "A cat." }] }]),
    // As the instrumentation writes them: the finish reason on the first completion, the thinking.
    "gen_ai.completion.0.role": "thinking", "gen_ai.completion.0.content": "Fur, whiskers.", "gen_ai.completion.0.finish_reason": "end_turn",
    "gen_ai.completion.1.role": "assistant", "gen_ai.completion.1.content": "A cat on a mat.",
  })).spans;
  assert.deepEqual([attribute(anthropic, "gen_ai.provider.name"), attribute(anthropic, "gen_ai.input.messages"), attribute(anthropic, "gen_ai.output.messages")], ["anthropic", [
    { role: "user", parts: [{ type: "text", content: "What is in this photo?" }, { type: "blob", modality: "image", mime_type: "image/png", content: "iVBORw0=" }] },
    { role: "assistant", parts: [{ type: "tool_call", id: "toolu_1", name: "zoom", arguments: { x: 1 } }] },
    { role: "user", parts: [{ type: "tool_call_response", id: "toolu_1", response: "A cat." }] },
  ], [{ role: "assistant", parts: [{ type: "reasoning", content: "Fur, whiskers." }, { type: "text", content: "A cat on a mat." }], finish_reason: "stop" }]], "extended thinking is the answer's reasoning, and end_turn is a stop");

  const [openai] = storedSpans(export_("support-generate", {
    "langfuse.observation.type": "generation", "langfuse.observation.model.name": "gpt-5",
    "langfuse.observation.input": JSON.stringify({ messages: [{ role: "developer", content: "Be brief." }, { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/jpeg;base64,/9j/4AAQ" } }, { type: "image_url", image_url: { url: "https://example.com/a.png" } }] }],
      tools: [{ type: "function", function: { name: "lookup_order", description: "Looks an order up", parameters: { type: "object" } } }] }),
    "langfuse.observation.output": "A receipt.", "langfuse.user.id": "user-7", "langfuse.session.id": "conv-1",
  })).spans;
  assert.deepEqual([attribute(openai, "gen_ai.system_instructions"), attribute(openai, "gen_ai.input.messages"), attribute(openai, "gen_ai.output.messages"), attribute(openai, "user.id"), attribute(openai, "gen_ai.conversation.id"), attribute(openai, "gen_ai.tool.definitions"), attribute(openai, "langfuse.observation.input")], [
    [{ type: "text", content: "Be brief." }],
    [{ role: "user", parts: [{ type: "blob", modality: "image", mime_type: "image/jpeg", content: "/9j/4AAQ" }, { type: "uri", modality: "image", mime_type: null, uri: "https://example.com/a.png" }] }],
    [{ role: "assistant", parts: [{ type: "text", content: "A receipt." }] }], "user-7", "conv-1",
    [{ type: "function", name: "lookup_order", description: "Looks an order up", parameters: { type: "object" } }], undefined,
  ]);

  const [tagged] = storedSpans(export_("ai.generateText.doGenerate", { "ai.operationId": "ai.generateText.doGenerate", "ai.model.id": "gpt-5", "ai.model.provider": "openai.chat", "ai.telemetry.metadata.openmerit.task": "support/triage" })).spans;
  assert.deepEqual([attribute(tagged, "openmerit.task"), attribute(tagged, "ai.telemetry.metadata.openmerit.task")], ["support/triage", undefined], "the AI SDK's telemetry metadata names the task");

  // The capture package's raw requests: Anthropic's output_config and redacted thinking, and an OpenAI function without parameters.
  const [claude] = storedSpans(export_("chat claude-sonnet-5", {
    "openmerit.capture.api": "anthropic.messages", "server.address": "api.anthropic.com",
    "openmerit.raw.request": JSON.stringify({ model: "claude-sonnet-5", max_tokens: 400, output_config: { effort: "low", format: { type: "json_schema", schema: { type: "object" } } },
      messages: [{ role: "user", content: "Classify" }, { role: "assistant", content: [{ type: "redacted_thinking", data: "x" }, { type: "text", text: "{}" }] }, { role: "user", content: "Again" }] }),
    "openmerit.raw.response": JSON.stringify({ content: [{ type: "text", text: "{\"ok\":true}" }], stop_reason: "end_turn" }),
  })).spans;
  assert.deepEqual([attribute(claude, "gen_ai.output.type"), attribute(claude, "openmerit.output.schema"), attribute(claude, "gen_ai.request.reasoning.level"), attribute(claude, "server.address"), typeof replayed(claude as StoredCall)],
    ["json", { type: "object" }, "low", "api.anthropic.com", "object"]);
  const [noParameters] = storedSpans(export_("chat gpt-5", {
    "openmerit.capture.api": "openai.chat.completions", "openmerit.raw.request": JSON.stringify({ model: "gpt-5", messages: [{ role: "user", content: "Now?" }], tools: [{ type: "function", function: { name: "now" } }] }),
    "openmerit.raw.response": JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{ id: "c", type: "function", function: { name: "now", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }),
  })).spans;
  assert.deepEqual([attribute(noParameters, "gen_ai.provider.name"), (replayed(noParameters as StoredCall) as { tools: unknown }).tools], ["openai", [["now", ""]]]);
  // Tools the provider runs, and OpenAI's custom tools, keep their own fields; Anthropic's custom tools are functions.
  const tools = (api: string, list: unknown[]) => attribute(storedSpans(export_("chat", { "openmerit.capture.api": api, "openmerit.raw.request": JSON.stringify({ model: "m", messages: [{ role: "user", content: "Hi" }], tools: list }) })).spans[0], "gen_ai.tool.definitions");
  const custom = { type: "custom", custom: { name: "sql", description: "Runs SQL", format: { type: "grammar" } } };
  assert.deepEqual(tools("openai.chat.completions", [custom]), [{ ...custom, name: "" }]);
  assert.deepEqual(tools("anthropic.messages", [{ type: "custom", name: "route", input_schema: { type: "object" } }, { type: "web_search_20250305", name: "web_search" }]),
    [{ type: "function", name: "route", description: null, parameters: { type: "object" } }, { type: "web_search_20250305", name: "web_search" }]);

  const [current] = storedSpans(export_("chat gpt-5", { "gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai", "gen_ai.request.model": "gpt-5", "ai.operationId": "ai.generateText.doGenerate", "ai.response.text": "Hi" })).spans;
  assert.deepEqual([attribute(current, "gen_ai.output.messages"), attribute(current, "ai.response.text")], [undefined, "Hi"]);
});

test("Langfuse counts cached and reasoning tokens apart, and its model parameters convert", () => {
  const [call] = storedSpans(export_("support-generate", {
    "langfuse.observation.type": "generation", "langfuse.observation.model.name": "gpt-5",
    "langfuse.observation.input": JSON.stringify([{ role: "user", content: "Classify this claim." }]), "langfuse.observation.output": "{\"needs_review\":true}",
    "langfuse.observation.usage_details": JSON.stringify({ input: 100, input_cached_tokens: 900, output: 20, output_reasoning_tokens: 30, total: 1050 }),
    "langfuse.observation.model.parameters": JSON.stringify({ temperature: 0, stop: "END", response_format: { type: "json_schema", json_schema: { name: "claim", schema: { type: "object" } } }, logit_bias: { 50256: -100 } }),
  })).spans;
  assert.deepEqual([1000, 50, 900, 30, "json", { type: "object" }, ["END"], 0], ["input_tokens", "output_tokens", "cache_read.input_tokens", "reasoning.output_tokens"].map(key => attribute(call, `gen_ai.usage.${key}`))
    .concat([attribute(call, "gen_ai.output.type"), attribute(call, "openmerit.output.schema"), attribute(call, "gen_ai.request.stop_sequences"), attribute(call, "gen_ai.request.temperature")]));
  const [anthropic] = storedSpans(export_("claude-generate", {
    "langfuse.observation.type": "generation", "langfuse.observation.usage_details": JSON.stringify({ input: 10, cache_read_input_tokens: 90, cache_creation_input_tokens: 5, output: 3 }),
  })).spans;
  assert.deepEqual([attribute(anthropic, "gen_ai.usage.input_tokens"), attribute(anthropic, "gen_ai.usage.cache_write.input_tokens")], [105, 5], "Anthropic's cache reads and writes are input tokens too");
  // The Responses API's tool call, and a list of output items, as @langfuse/openai records them.
  for (const output of [{ type: "function_call", call_id: "call_1", name: "lookup_order", arguments: "{}" }, [{ type: "reasoning", summary: [] }, { type: "function_call", call_id: "call_1", name: "lookup_order", arguments: "{}" }]]) {
    const [responses] = storedSpans(export_("support-generate", { "langfuse.observation.type": "generation", "langfuse.observation.output": JSON.stringify(output) })).spans;
    assert.deepEqual([attribute(responses, "gen_ai.output.messages"), typeof attribute(responses, "langfuse.observation.output")], [undefined, "string"], "an output in a shape it does not read is not taken for text");
  }
  assert.deepEqual(JSON.parse(attribute(call, "langfuse.observation.model.parameters") as string), { logit_bias: { 50256: -100 } }, "a parameter no attribute holds is kept");
  assert.deepEqual(attribute(call, "gen_ai.output.messages"), [{ role: "assistant", parts: [{ type: "text", content: "{\"needs_review\":true}" }] }], "a JSON answer is the text the model answered with");
});

test("OpenLLMetry's other spans, its completion prompts and malformed spans", () => {
  const { spans, ignored } = storedSpans(export_("openai.embeddings", { "llm.request.type": "embedding", "gen_ai.system": "OpenAI", "gen_ai.prompt.0.content": "order 42" }));
  assert.deepEqual([spans.length, ignored], [0, 1], "an embedding is not a chat call");

  const [legacy] = storedSpans(export_("openai.completion", {
    "llm.request.type": "completion", "gen_ai.system": "MistralAI", "gen_ai.prompt.0.user": "Say hi", "gen_ai.completion.0.content": "Hi", "gen_ai.completion.0.finish_reason": "length",
  })).spans;
  assert.deepEqual([attribute(legacy, "gen_ai.operation.name"), attribute(legacy, "gen_ai.provider.name"), attribute(legacy, "gen_ai.input.messages"), attribute(legacy, "gen_ai.output.messages")],
    ["text_completion", "mistral_ai", [{ role: "user", parts: [{ type: "text", content: "Say hi" }] }], [{ role: "assistant", parts: [{ type: "text", content: "Hi" }], finish_reason: "length" }]]);

  // tool_calls recorded whole as text, beside tool_calls.N fields; a message with no role; content that only looks like a list of parts.
  const [odd] = storedSpans(export_("openai.chat", {
    "llm.request.type": "chat", "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": "[1, 2] is a list", "gen_ai.prompt.1.content": "who said this?",
    "gen_ai.completion.0.role": "assistant", "gen_ai.completion.0.tool_calls": "oops", "gen_ai.completion.0.tool_calls.0.name": "lookup_order", "gen_ai.completion.0.content": "Done.",
  })).spans;
  assert.deepEqual([attribute(odd, "gen_ai.input.messages"), attribute(odd, "gen_ai.prompt.0.content"), attribute(odd, "gen_ai.output.messages")],
    [undefined, "[1, 2] is a list", [{ role: "assistant", parts: [{ type: "text", content: "Done." }] }]], "prompts that do not convert are kept as they came");

  const [list] = storedSpans(export_("openai.chat", { "llm.request.type": "chat", "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": "[1, 2]", "gen_ai.completion.0.content": "3" })).spans;
  assert.deepEqual(attribute(list, "gen_ai.input.messages"), [{ role: "user", parts: [{ type: "text", content: "[1, 2]" }] }], "text that is a JSON list but not of parts stays text");

  const [huge] = storedSpans(export_("openai.chat", {
    "llm.request.type": "chat", "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": "Hi", "gen_ai.prompt.4294967294.role": "user",
    "gen_ai.completion.0.content": "Hello", "gen_ai.completion.0.tool_calls.4294967294.name": "x",
  })).spans;
  assert.deepEqual([attribute(huge, "gen_ai.input.messages"), attribute(huge, "gen_ai.prompt.4294967294.role")], [[{ role: "user", parts: [{ type: "text", content: "Hi" }] }], "user"], "an index no message reaches is kept as it came, without building an array that long");

  // A span that breaks the conversion is left out; the rest of the export is still read.
  const deep = `${'[{"type":"tool_result","tool_use_id":"t","content":'.repeat(5000)}[{"type":"text","text":"x"}]${"}]".repeat(5000)}`;
  const exported = export_("anthropic.chat", { "llm.request.type": "chat", "gen_ai.prompt.0.role": "user", "gen_ai.prompt.0.content": deep, "gen_ai.completion.0.content": "ok" });
  const read = storedSpans(exported);
  assert.equal(read.spans.length, 1, "a deeply nested tool result does not overflow the stack");
  const [current] = storedSpans(export_("chat", { "gen_ai.operation.name": "chat", "gen_ai.input.messages": `${"[".repeat(5000)}1${"]".repeat(5000)}` })).spans;
  assert.equal(typeof JSON.parse(JSON.stringify(current)).attributes["gen_ai.input.messages"], "string", "JSON too deep to write back out is kept as text, so the store can write it");
});
