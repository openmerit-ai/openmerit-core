// OTLP requests as the OpenTelemetry SDK's own exporters encode them, read into stored spans.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SpanStatusCode, context, trace, type Attributes } from "@opentelemetry/api";
import { JsonTraceSerializer, ProtobufTraceSerializer } from "@opentelemetry/otlp-transformer";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { GENAI_CONVENTIONS, pglite, traceStore, type StoredCall, type StoredToolExecution } from "./index.ts";
import { otlpResponse, readOtlp, storedSpans, type OtlpRequest } from "./otlp.ts";

const START = new Date("2026-12-21T09:00:00.123Z"), END = new Date("2026-12-21T09:00:01.456Z");
const INPUT = [{ role: "user", parts: [{ type: "text", content: "Where is order 42?" }] }];
const OUTPUT = [{ role: "assistant", finish_reason: "tool_call", parts: [{ type: "tool_call", id: "call_1", name: "lookup_order", arguments: { id: "42" } }] }];
const RAW_REQUEST = { model: "gpt-5", messages: [{ role: "user", content: "Where is order 42?" }] };
const SCHEMA = { type: "object", properties: { id: { type: "string" }, strict: true, weight: 2.5 } };

/** An agent span holding a model call that failed after asking for a tool, the tool's execution, and an HTTP span, recorded by the SDK. */
async function recorded() {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  const tracer = provider.getTracer("app");
  const agent = tracer.startSpan("invoke_agent support", { startTime: START, attributes: { "gen_ai.operation.name": "invoke_agent" } });
  const inside = trace.setSpan(context.active(), agent);
  const call = tracer.startSpan("chat gpt-5", {
    startTime: START,
    attributes: {
      "gen_ai.operation.name": "chat", "gen_ai.system": "openai", "gen_ai.request.model": "gpt-5", "gen_ai.request.temperature": 0.25,
      "gen_ai.usage.input_tokens": 1200, "gen_ai.response.finish_reasons": ["tool_call"], "gen_ai.request.stream": true, "gen_ai.request.seed": -7,
      "gen_ai.input.messages": JSON.stringify(INPUT), "gen_ai.output.messages": JSON.stringify(OUTPUT),
      "openmerit.task": "support/triage", "openmerit.raw.request": JSON.stringify(RAW_REQUEST),
      // The API's types allow no maps or bytes, but the SDK records them as OTLP's kvlist and bytes values.
      ...{ "openmerit.output.schema": SCHEMA, "app.thumbnail": new Uint8Array([1, 2, 3]) } as unknown as Attributes,
    },
  }, inside);
  call.setStatus({ code: SpanStatusCode.ERROR, message: "rate limited" });
  call.end(END);
  const tool = tracer.startSpan("execute_tool lookup_order", {
    startTime: END,
    attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.id": "call_1", "gen_ai.tool.call.arguments": "{\"id\":\"42\"}", "gen_ai.tool.call.result": "42" },
  }, inside);
  tool.setStatus({ code: SpanStatusCode.OK });
  tool.end(END);
  tracer.startSpan("GET /orders/42", { startTime: END, attributes: { "http.request.method": "GET" } }, inside).end(END);
  agent.end(END);
  await provider.forceFlush();
  return { spans: exporter.getFinishedSpans(), agent: agent.spanContext(), call: call.spanContext(), tool: tool.spanContext() };
}

test("the SDK's protobuf and JSON exports read into the same stored call and tool execution, and other spans are left out", async () => {
  const { spans, agent, call, tool } = await recorded();
  const expectedCall: StoredCall = {
    id: call.spanId, traceId: agent.traceId, parentId: agent.spanId, startTime: START.toISOString(), endTime: END.toISOString(), conventions: GENAI_CONVENTIONS,
    attributes: {
      "gen_ai.operation.name": "chat", "gen_ai.system": "openai", "gen_ai.provider.name": "openai", "gen_ai.request.model": "gpt-5", "gen_ai.request.temperature": 0.25,
      "gen_ai.usage.input_tokens": 1200, "gen_ai.response.finish_reasons": ["tool_call"], "gen_ai.request.stream": true, "gen_ai.request.seed": -7,
      "gen_ai.input.messages": INPUT, "gen_ai.output.messages": OUTPUT, "openmerit.task": "support/triage", "error.type": "_OTHER",
      "openmerit.output.schema": SCHEMA, "app.thumbnail": "AQID",
    } as StoredCall["attributes"],
    raw: { request: RAW_REQUEST, response: null },
  };
  const expectedTool: StoredToolExecution = {
    id: tool.spanId, traceId: agent.traceId, parentId: agent.spanId, startTime: END.toISOString(), endTime: END.toISOString(), conventions: GENAI_CONVENTIONS,
    attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.id": "call_1", "gen_ai.tool.call.arguments": { id: "42" }, "gen_ai.tool.call.result": "42" },
  };
  for (const [encoding, body, type] of [["protobuf", ProtobufTraceSerializer.serializeRequest(spans)!, "application/x-protobuf"], ["JSON", JsonTraceSerializer.serializeRequest(spans)!, "application/json; charset=utf-8"]] as const) {
    const read = storedSpans(readOtlp(body, type));
    assert.deepEqual(read, { spans: [expectedCall, expectedTool], ignored: 2 }, encoding);
  }
});

test("values the SDK cannot record read as the protocol defines them", () => {
  const request: OtlpRequest = { resourceSpans: [{ scopeSpans: [{ spans: [{
    traceId: "0AF7651916CD43DD8448EB211C80319C", spanId: "B7AD6B7169203331", parentSpanId: "AAECAwQFBgc=", startTimeUnixNano: 1797843600000000000, endTimeUnixNano: "0",
    attributes: [
      { key: "gen_ai.operation.name", value: { stringValue: "chat" } },
      { key: "gen_ai.provider.name", value: { stringValue: "anthropic" } },
      { key: "gen_ai.system", value: { stringValue: "openai" } },
      { key: "gen_ai.usage.input_tokens", value: { intValue: "9007199254740993" } },
      { key: "gen_ai.usage.output_tokens", value: { intValue: 40 } },
      { key: "openmerit.cost.usd", value: { doubleValue: "Infinity" } },
      { key: "gen_ai.tool.definitions", value: { kvlistValue: { values: [{ key: "type", value: { stringValue: "function" } }, { key: "strict", value: { boolValue: true } }] } } },
      { key: "image", value: { bytesValue: "iVBORw0=" } },
      { key: "error.type", value: { stringValue: "timeout" } },
      { key: "__proto__", value: { kvlistValue: { values: [{ key: "gen_ai.request.model", value: { stringValue: "proto-model" } }] } } },
      { key: "gen_ai.request.model", value: { stringValue: { nested: [1] } as unknown as string } },
    ],
    status: { code: 2 },
  }] }] }] };
  const [span] = storedSpans(request).spans;
  assert.deepEqual(span, {
    id: "b7ad6b7169203331", traceId: "0af7651916cd43dd8448eb211c80319c", startTime: "2026-12-21T09:00:00.000Z", endTime: "2026-12-21T09:00:00.000Z", conventions: GENAI_CONVENTIONS,
    attributes: {
      "gen_ai.operation.name": "chat", "gen_ai.provider.name": "anthropic", "gen_ai.system": "openai",
      "gen_ai.usage.input_tokens": "9007199254740993", "gen_ai.usage.output_tokens": 40, "openmerit.cost.usd": "Infinity",
      "gen_ai.tool.definitions": { type: "function", strict: true }, image: "iVBORw0=", "error.type": "timeout", "gen_ai.request.model": null,
      // A computed key is an own property, as the reader must keep it, where a literal __proto__ key would set the prototype.
      ["__proto__"]: { "gen_ai.request.model": "proto-model" },
    },
  }, "IDs read as lowercase hex, and a parent that is not hex is left out; a provider name and an error type the span set are kept; an int64 past 2^53 keeps its digits; a span with no end ends at its start");
  assert.equal(Object.getPrototypeOf(span!.attributes), Object.prototype);
});

test("a body that is not an OTLP request is refused, and nesting is bounded", async () => {
  const { spans } = await recorded();
  const protobuf = ProtobufTraceSerializer.serializeRequest(spans)!;
  assert.throws(() => readOtlp(protobuf.subarray(0, protobuf.length - 3), "application/x-protobuf"), /cut short or malformed/);
  assert.throws(() => readOtlp(new TextEncoder().encode("[1]"), "application/json"), /not an OTLP export request/);
  assert.throws(() => readOtlp(protobuf, "text/plain"), /not text\/plain/);
  let deep: object = { stringValue: "x" };
  for (let level = 0; level < 100; level++) deep = { arrayValue: { values: [deep] } };
  const request = { resourceSpans: [{ scopeSpans: [{ spans: [{ spanId: "a", attributes: [{ key: "gen_ai.operation.name", value: { stringValue: "chat" } }, { key: "x", value: deep }] }] }] }] } as OtlpRequest;
  assert.throws(() => storedSpans(request), /deeper than 64/);
  // The SDK stops nesting at 64 levels, so the deeper protobuf body is written by hand: a value that is an array holding the next value.
  const delimited = (field: number, bytes: number[]): number[] => {
    const length: number[] = [];
    for (let rest = bytes.length; ; rest >>= 7) { if (rest < 0x80) { length.push(rest); break; } length.push((rest & 0x7f) | 0x80); }
    return [(field << 3) | 2, ...length, ...bytes];
  };
  let value = delimited(1, [...new TextEncoder().encode("x")]);
  for (let level = 0; level < 100; level++) value = delimited(5, delimited(1, value));
  const body = delimited(1, delimited(2, delimited(2, delimited(9, [...delimited(1, [...new TextEncoder().encode("deep")]), ...delimited(2, value)]))));
  assert.throws(() => readOtlp(new Uint8Array(body), "application/x-protobuf"), /deeper than 64/);
});

test("the response reports refused spans as the SDK's exporter reads them", () => {
  const partial = otlpResponse(true, 2, "b7ad6b7169203331: older than metadata retention");
  assert.deepEqual(ProtobufTraceSerializer.deserializeResponse(partial.body), { partialSuccess: { rejectedSpans: 2, errorMessage: "b7ad6b7169203331: older than metadata retention" } });
  assert.deepEqual(JSON.parse(new TextDecoder().decode(otlpResponse(false, 2, "too old").body)), { partialSuccess: { rejectedSpans: "2", errorMessage: "too old" } });
  assert.equal(otlpResponse(true, 0, "").body.length, 0);
});

test("the spans read from an export are what the store keeps", async () => {
  const { spans } = await recorded();
  const read = storedSpans(readOtlp(ProtobufTraceSerializer.serializeRequest(spans)!, "application/x-protobuf")).spans;
  // An application's own attribute may be named __proto__; it is stored as data like any other.
  Object.defineProperty(read[0]!.attributes, "__proto__", { value: { note: "kept" }, enumerable: true, writable: true, configurable: true });
  const database = await pglite();
  try {
    const store = await traceStore(database, { now: () => new Date("2026-12-21T12:00:00Z") });
    const scope = { accountId: "account", projectId: "default" };
    assert.deepEqual(await store.write(scope, read), { stored: 2, rejected: [] });
    assert.deepEqual(await Promise.all(read.map(span => store.span(scope, span.id))), read);
  } finally { await database.close(); }
});
