// The OTLP endpoint and project ingest keys on a self-hosted server, end to end: keys made with the
// CLI's tool and the web app's API, exports encoded by the OpenTelemetry SDK's own serializers, and
// the server's trace store read back once it stopped. cloud.test.ts checks a hosted server without a
// trace database.
import assert from "node:assert/strict";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { test } from "node:test";
import { SpanStatusCode } from "@opentelemetry/api";
import { JsonTraceSerializer, ProtobufTraceSerializer } from "@opentelemetry/otlp-transformer";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider, type ReadableSpan } from "@opentelemetry/sdk-trace";
import { createIngestKey, handleOtlp, opener } from "../../src/server/ingest.ts";
import { pglite, traceStore, type StoredCall } from "../../src/traces/index.ts";
import { caller, crash, fakeModels, LOCAL_TOKEN, startApp, stop, type App } from "./helpers.ts";

/** Two model calls of the support/triage task, recorded by the SDK: one today, and one with `startTime`. */
async function calls(question: string, startTime = new Date()): Promise<ReadableSpan[]> {
  const exporter = new InMemorySpanExporter(), provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  for (const at of [new Date(), startTime]) {
    const span = provider.getTracer("app").startSpan("chat gpt-5", { startTime: at, attributes: {
      "gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai", "gen_ai.request.model": "gpt-5", "openmerit.task": "support/triage",
      "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: question }] }]),
    } });
    span.setStatus({ code: SpanStatusCode.OK });
    span.end(at);
  }
  await provider.forceFlush();
  return exporter.getFinishedSpans();
}

const otlp = (app: App, key: string | null, body: Uint8Array, headers: Record<string, string>) =>
  fetch(`${app.url}/api/otlp/v1/traces`, { method: "POST", headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers }, body: Buffer.from(body) });
const PROTOBUF = { "content-type": "application/x-protobuf" };

test("a self-hosted server stores OTLP exports in the project of the ingest key they carry, and refuses other requests", async () => {
  const models = await fakeModels();
  const app = await startApp({ models, env: { OPENMERIT_MODE: "self-hosted" } });
  let stopped = false;
  try {
    const local = caller(app, LOCAL_TOKEN);
    // A key for the default project from `openmerit ingest-key`, which is the MCP tool, and one for another project from the web app's API.
    const made = await local.tool("openmerit_ingest_key", { name: "support-bot production" });
    assert.equal(made.data.otlpEndpoint, "https://openmerit.test/api/otlp/v1/traces");
    const key = made.data.key as string;
    assert.match(key, /^omi_[\w-]{43}$/);
    const listed = await local.tool("openmerit_ingest_key", {});
    assert.deepEqual((listed.data.keys as { name: string; last4: string }[]).map(item => [item.name, item.last4]), [["support-bot production", key.slice(-4)]]);
    assert.ok(!listed.text.includes(key), "a listing never shows a key");
    const claims = (await local.api<{ id: string }>("/api/projects", { method: "POST", body: JSON.stringify({ name: "Claims" }) })).body;
    const inClaims = { "x-openmerit-project": claims.id };
    const created = await local.api<{ id: string; key: string }>("/api/ingest-keys", { method: "POST", headers: inClaims, body: JSON.stringify({ name: "claims worker" }) });
    assert.equal(created.status, 201);
    assert.deepEqual((await local.api<{ name: string }[]>("/api/ingest-keys", { headers: inClaims })).body.map(item => item.name), ["claims worker"]);

    // Protobuf, gzipped, as most SDKs send it: both calls are stored, and the answer is an empty success.
    const mine = await otlp(app, key, gzipSync(ProtobufTraceSerializer.serializeRequest(await calls("Where is order 42?"))!), { ...PROTOBUF, "content-encoding": "gzip" });
    assert.equal(mine.status, 200);
    assert.equal(mine.headers.get("content-type"), "application/x-protobuf");
    assert.equal((await mine.arrayBuffer()).byteLength, 0);
    // JSON with the other project's key: the call from two years ago is past retention, so the answer is a partial success.
    const old = await otlp(app, created.body.key, JsonTraceSerializer.serializeRequest(await calls("Is my claim paid?", new Date(Date.now() - 730 * 86_400_000)))!, { "content-type": "application/json" });
    const partial = await old.json() as { partialSuccess: { rejectedSpans: string; errorMessage: string } };
    assert.equal(partial.partialSuccess.rejectedSpans, "1");
    assert.match(partial.partialSuccess.errorMessage, /^[0-9a-f]{16}: It started before /);

    // `openmerit captures` reads them back: newest first, with what each arrived without.
    type Row = { id: string; traceId: string; task: string | null; model: string | null; prompt: string; answer: string; missing: string[]; feedback: { id: string; name: string; value?: unknown }[] };
    const read = async (args: Record<string, unknown> = {}) => (await local.tool("openmerit_captures", args)).data as { calls: Row[]; problems: string[] };
    const triage = await read({ task: "support/triage" });
    assert.deepEqual(triage.calls.map(row => [row.task, row.model, row.prompt, row.answer, row.missing]), Array(2).fill(["support/triage", "gpt-5", "Where is order 42?", "", ["answer"]]));
    assert.equal(triage.problems.length, 1);
    assert.match(triage.problems[0]!, /^2 of 2 calls arrived without an answer\. Most instrumentations record prompts and answers only when asked/);
    const [newest, first] = triage.calls as [Row, Row];
    const full = await local.tool("openmerit_captures", { call_id: first.id });
    assert.equal((full.data.call as { attributes: Record<string, unknown> }).attributes["gen_ai.request.model"], "gpt-5");
    assert.equal((await local.tool("openmerit_captures", { from: "yesterday" })).isError, true);

    // Feedback on a call, and on a whole run by its trace ID, with the same ingest key.
    const feedback = (key: string | null, payload: unknown, headers: Record<string, string> = { "content-type": "application/json" }) =>
      fetch(`${app.url}/api/feedback`, { method: "POST", headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers }, body: typeof payload === "string" ? payload : JSON.stringify(payload) });
    const sent = await feedback(key, [
      { id: "thumbs-1", callId: first.id, kind: "explicit", name: "thumbs", value: false, comment: "Wrong order" },
      { traceId: newest.traceId, kind: "implicit", name: "edited", editedText: "Order 42 shipped Monday." },
      { callId: first.id, traceId: newest.traceId, kind: "explicit", name: "thumbs" }, { callId: first.id, kind: "review", name: "verdict" }, { callId: first.id, kind: "explicit" },
    ]);
    assert.deepEqual([sent.status, await sent.json()], [200, { stored: 2, rejected: [
      { index: 2, id: "", reason: "It names both a call and a run: send callId or traceId, not both." },
      { index: 3, id: "", reason: "Its kind is not explicit (a rating, thumbs or comment from a user) or implicit (an edit, regeneration, retry or acceptance)." },
      { index: 4, id: "", reason: "It has no name, such as \"thumbs\", \"rating\", \"edited\" or \"accepted\"." },
    ] }]);
    assert.equal((await feedback(key, { id: "thumbs-1", callId: first.id, kind: "explicit", name: "thumbs", value: true })).status, 200, "sent again by its id, it replaces the first");
    const withFeedback = await read({ task: "support/triage" });
    assert.notEqual(newest.traceId, first.traceId);
    assert.deepEqual(withFeedback.calls.map(row => row.feedback.map(item => [item.name, item.value])), [[["edited", undefined]], [["thumbs", true]]], "each call shows its own and its run's");
    assert.match((await local.tool("openmerit_captures", { task: "support/triage" })).text, /Feedback: edited \(on the run\)\n[^]*Feedback: thumbs true\n/);
    assert.deepEqual(((await local.tool("openmerit_captures", { call_id: newest.id })).data.feedback as { name: string }[]).map(item => item.name), ["edited"]);
    assert.equal((await feedback(LOCAL_TOKEN, { callId: first.id, kind: "explicit", name: "thumbs" })).status, 401, "the server's own token is not an ingest key");
    assert.equal((await feedback(key, { callId: first.id, kind: "explicit", name: "thumbs" }, { "content-type": "text/plain" })).status, 415);
    assert.equal((await feedback(key, "{not json")).status, 400);
    assert.equal((await feedback(key, [{ kind: "explicit", name: "thumbs" }])).status, 400, "nothing stored: every item was refused");
    const odd = await feedback(key, [
      { id: "extra", callId: first.id, kind: "explicit", name: "thumbs", notes: "sk-not-a-field" }, { callId: first.id, kind: "explicit", name: "thumbs", comment: { length: 100 } },
      { callId: first.id, kind: "explicit", name: "thumbs", time: "9999-01-01T00:00:00Z" },
    ]);
    assert.deepEqual((await odd.json() as { rejected: { index: number; reason: string }[] }).rejected.map(item => [item.index, item.reason]),
      [[1, "Its callId, traceId, comment, editedText and by are text where given."], [2, "Its time is in the future."]]);
    const extra = ((await local.tool("openmerit_captures", { call_id: first.id })).data.feedback as Record<string, unknown>[]).find(item => item.id === "extra");
    assert.equal(extra && "notes" in extra, false, "fields feedback does not have are not kept");
    // The key is checked before the body is read, and a body sent without its length is still capped.
    const stream = (bytes: number) => new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(bytes).fill(32)); controller.close(); } });
    const chunked = (bearerKey: string) => fetch(`${app.url}/api/feedback`, { method: "POST", headers: { authorization: `Bearer ${bearerKey}`, "content-type": "application/json" }, body: stream(2 * 1024 * 1024), duplex: "half" } as RequestInit);
    assert.deepEqual([(await chunked(key)).status, (await chunked("omi_wrong")).status], [413, 401]);

    // A call from an exporter that records no content and no task: setup is not done, and the listing says what to change.
    const bare = (await local.api<{ id: string }>("/api/projects", { method: "POST", body: JSON.stringify({ name: "Bare" }) })).body;
    const bareKey = (await local.api<{ key: string }>("/api/ingest-keys", { method: "POST", headers: { "x-openmerit-project": bare.id }, body: JSON.stringify({ name: "bare" }) })).body.key;
    const exporter = new InMemorySpanExporter(), provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    // And one from 100 days ago, whose content is past retention: that is not a setup problem.
    const bareAttributes = { "gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai", "gen_ai.request.model": "gpt-5" };
    const longAgo = new Date(Date.now() - 100 * 86_400_000);
    provider.getTracer("app").startSpan("chat gpt-5", { startTime: longAgo, attributes: { ...bareAttributes, "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: "Hi" }] }]) } }).end(longAgo);
    provider.getTracer("app").startSpan("chat gpt-5", { attributes: bareAttributes }).end();
    await provider.forceFlush();
    assert.equal((await otlp(app, bareKey, ProtobufTraceSerializer.serializeRequest(exporter.getFinishedSpans())!, PROTOBUF)).status, 200);
    const unset = await local.tool("openmerit_captures", { project: "Bare" });
    assert.deepEqual((unset.data.calls as Row[]).map(row => row.missing), [["prompt", "answer", "task"], ["task"]]);
    assert.match(unset.text, /1 of 2 calls arrived without a prompt\. .*OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=span_only/);
    assert.match(unset.text, /2 of 2 calls arrived without a task\. Set the attribute openmerit\.task/);

    // Requests the endpoint refuses, with statuses OTLP clients do not retry.
    const body = ProtobufTraceSerializer.serializeRequest(await calls("Hello"))!;
    assert.equal((await otlp(app, null, body, PROTOBUF)).status, 401);
    assert.equal((await otlp(app, LOCAL_TOKEN, body, PROTOBUF)).status, 401, "the server's own token is not an ingest key");
    assert.equal((await otlp(app, key, body, { "content-type": "text/plain" })).status, 415);
    assert.equal((await otlp(app, key, body.subarray(0, body.length - 3), PROTOBUF)).status, 400);
    assert.equal((await otlp(app, key, gzipSync(new Uint8Array(9 * 1024 * 1024)), { ...PROTOBUF, "content-encoding": "gzip" })).status, 413, "a body that unzips past 8 MB");
    assert.equal((await otlp(app, key, new Uint8Array(9 * 1024 * 1024), PROTOBUF)).status, 413, "a plain body past 8 MB");
    assert.equal((await fetch(`${app.url}/api/otlp/v1/traces`, { headers: { authorization: `Bearer ${key}` } })).status, 405);

    // A revoked key, and the key of a deleted project, are refused from then on.
    const revoked = await local.api<{ id: string; key: string }>("/api/ingest-keys", { method: "POST", body: JSON.stringify({ name: "old laptop" }) });
    assert.equal((await local.api(`/api/ingest-keys/${revoked.body.id}`, { method: "DELETE", headers: inClaims })).status, 404, "another project cannot revoke it");
    assert.equal((await otlp(app, revoked.body.key, body, PROTOBUF)).status, 200);
    assert.equal((await local.api(`/api/ingest-keys/${revoked.body.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await otlp(app, revoked.body.key, body, PROTOBUF)).status, 401);
    const temporary = (await local.api<{ id: string }>("/api/projects", { method: "POST", body: JSON.stringify({ name: "Temporary" }) })).body;
    const doomed = await local.api<{ key: string }>("/api/ingest-keys", { method: "POST", headers: { "x-openmerit-project": temporary.id }, body: JSON.stringify({ name: "spike" }) });
    assert.equal((await local.api(`/api/projects/${temporary.id}`, { method: "DELETE" })).status, 200);
    assert.equal((await otlp(app, doomed.body.key, body, PROTOBUF)).status, 401);

    // Stopped, the server's PGlite opens here: each project holds only its own calls.
    await crash(app);
    stopped = true;
    const database = await pglite(join(app.storage, "server", "traces"));
    try {
      const store = await traceStore(database);
      const questions = async (projectId: string) => (await store.calls({ accountId: "local", projectId })).map(call => (call as StoredCall).attributes["gen_ai.input.messages"]?.[0]?.parts[0]);
      const asked = (content: string) => ({ type: "text", content });
      assert.deepEqual(await questions("default"), [asked("Hello"), asked("Hello"), asked("Where is order 42?"), asked("Where is order 42?")], "newest first: the export sent before its key was revoked, then the first");
      assert.deepEqual(await questions(claims.id), [{ type: "text", content: "Is my claim paid?" }]);
    } finally { await database.close(); }
  } finally {
    if (!stopped) await crash(app);
    await stop(app);
    await models.close();
  }
});

test("a trace database that fails after it opened answers 503, which OTLP clients retry, not 500, which they drop", async () => {
  const traces = opener(() => pglite());
  const open = await traces();
  const { key } = await createIngestKey(open, { accountId: "account", projectId: "default" }, "app", "user");
  await open.database.close();
  const response = await handleOtlp(new Request("http://localhost/api/otlp/v1/traces", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/x-protobuf" }, body: new Uint8Array() }), traces, { plan: null, callsPerDay: 100_000 });
  assert.equal(response.status, 503);
});
