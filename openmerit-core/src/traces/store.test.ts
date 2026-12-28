// The trace store on both of its databases: PGlite as the local server opens it, and the `pg` driver
// a self-hosted Postgres is reached with, here talking to a PGlite behind a socket. No network.
// With OPENMERIT_TEST_POSTGRES_URL set, the same tests also run on that Postgres server.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { createClient } from "../ranking/index.ts";
import { GENAI_CONVENTIONS, pglite, postgres, replayRequest, traceStore, type CallAttributes, type Database, type Feedback, type Scope, type StoredCall, type StoredToolExecution } from "./index.ts";

const TODAY = "2026-12-21";
const clock = (day: string) => () => new Date(`${day}T12:00:00.000Z`);
const INSTRUCTIONS = [{ type: "text", content: "Route tickets." }];
const TOOLS = [{ type: "function", name: "lookup_order", description: "Looks an order up", parameters: { type: "object", properties: { id: { type: "string" } } } }];

const call = (id: string, startTime: string, attributes: Partial<CallAttributes> = {}, raw?: StoredCall["raw"]): StoredCall => ({
  id, traceId: `trace-${id}`, startTime, endTime: Number.isNaN(Date.parse(startTime)) ? startTime : new Date(Date.parse(startTime) + 1200).toISOString(), conventions: GENAI_CONVENTIONS,
  attributes: {
    "gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai", "gen_ai.request.model": "gpt-5", "openmerit.task": "support/triage",
    "gen_ai.usage.input_tokens": 1200, "gen_ai.usage.output_tokens": 40, "openmerit.cost.usd": 0.003,
    "gen_ai.system_instructions": INSTRUCTIONS, "gen_ai.tool.definitions": TOOLS,
    "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: `Where is order ${id}?` }] }],
    "gen_ai.output.messages": [{ role: "assistant", finish_reason: "stop", parts: [{ type: "text", content: "On its way." }] }],
    ...attributes,
  },
  ...(raw ? { raw } : {}),
});
/** A call kept as metadata only: no messages, instructions or tools. */
const bare = (id: string, startTime: string, attributes: Partial<CallAttributes> = {}): StoredCall => {
  const { "gen_ai.system_instructions": _instructions, "gen_ai.tool.definitions": _tools, "gen_ai.input.messages": _input, "gen_ai.output.messages": _output, ...rest } = call(id, startTime, attributes).attributes;
  return { ...call(id, startTime), attributes: rest };
};
const lookup: StoredToolExecution = {
  id: "tool-1", traceId: "trace-a", parentId: "a", startTime: `${TODAY}T09:00:02.000Z`, endTime: `${TODAY}T09:00:02.300Z`, conventions: GENAI_CONVENTIONS,
  attributes: { "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order", "gen_ai.tool.call.id": "call_1", "gen_ai.tool.call.arguments": { id: "42" }, "gen_ai.tool.call.result": { status: "shipped" } },
};

/** Each test writes under its own account, new in every run, so the tests of one database do not see each other's spans. */
let accounts = 0;
const run = randomUUID().slice(0, 8);
const scope = (): Scope => ({ accountId: `account-${run}-${accounts++}`, projectId: "default" });

/** `concurrent`: the database takes several connections at once, which PGlite behind a socket does not. */
function suite(driver: string, open: () => Promise<Database>, concurrent = true) {
  let shared: Database;
  before(async () => { shared = await open(); });
  after(() => shared.close());
  const store = (day = TODAY) => traceStore(shared, { now: clock(day) });

  test(`${driver}: forgetting a project deletes only its spans, content and feedback, and forgetting the account the rest`, async () => {
    const traces = await store(), mine = scope(), other = { ...mine, projectId: "other" }, someoneElse = scope();
    const feedback = (id: string) => [{ id, callId: "a", kind: "explicit" as const, name: "thumbs", value: true, time: `${TODAY}T09:01:00.000Z` }];
    for (const where of [mine, other, someoneElse]) {
      await traces.write(where, [call("a", `${TODAY}T09:00:00.000Z`), lookup]);
      await traces.addFeedback(where, feedback(`f-${where.projectId}`));
    }
    const left = async (where: Scope) => [(await traces.calls(where)).length, (await traces.span(where, "tool-1")) ? 1 : 0, (await traces.feedback(where, { calls: ["a"] })).length];
    assert.deepEqual([await traces.count(mine), await traces.count(other)], [2, 2], "a count holds the project's calls and tool executions");
    await traces.forget(other);
    assert.deepEqual([await left(mine), await left(other), await left(someoneElse)], [[1, 1, 1], [0, 0, 0], [1, 1, 1]]);
    assert.deepEqual([await traces.count(mine), await traces.count(other)], [2, 0]);
    await traces.forget({ accountId: mine.accountId });
    assert.deepEqual([await left(mine), await left(someoneElse)], [[0, 0, 0], [1, 1, 1]]);
    const counts = await shared.query<{ n: string | number }>("SELECT (SELECT count(*) FROM openmerit.content WHERE account_id = $1) + (SELECT count(*) FROM openmerit.shared WHERE account_id = $1) AS n", [mine.accountId]);
    assert.equal(Number(counts[0]!.n), 0, "no content or shared content is left behind");
  });

  test(`${driver}: a span is read back as it was written, and a stored call can be replayed`, async () => {
    const traces = await store(), mine = scope();
    const schema = { type: "object", properties: { zipcode: { type: "string" }, city: { type: "string" }, a: { type: "number" } } };
    const full = {
      ...call("a", `${TODAY}T09:00:00.000Z`, { "user.id": "user-7", "gen_ai.conversation.id": "conv-1", "openmerit.output.schema": schema, "gen_ai.request.stop_sequences": ["\\n\\n"], "input.value": "Where is order a?" } as Partial<CallAttributes>,
        { request: { model: "gpt-5", messages: [{ role: "user", content: "Where is order a?" }] }, response: { id: "chatcmpl-1", choices: [] } }),
      events: [{ name: "retry", time: `${TODAY}T09:00:00.500Z` }],
    };
    const failed = bare("b", `${TODAY}T10:00:00.000Z`, { "error.type": "rate_limit_exceeded" });
    assert.deepEqual(await traces.write(mine, [full, lookup, failed]), { stored: 3, rejected: [] });
    assert.deepEqual(await traces.span(mine, "a"), full);
    assert.deepEqual(await traces.span(mine, "tool-1"), lookup);
    assert.deepEqual(await traces.span(mine, "b"), failed, "a call kept as metadata only has no content to read back");
    assert.equal(await traces.span(mine, "missing"), null);
    assert.equal(await traces.span(scope(), "a"), null, "another account does not see it");
    const read = (await traces.span(mine, "a")) as StoredCall;
    assert.deepEqual(Object.keys((read.attributes["openmerit.output.schema"] as typeof schema).properties), ["zipcode", "city", "a"], "content keeps its keys in their order");
    const project = { ...mine, projectId: "other" };
    const theirs = call("a", `${TODAY}T09:00:00.000Z`, { "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: "Another project's question" }] }] });
    await traces.write(project, [call("p", `${TODAY}T09:00:00.000Z`), theirs]);
    await traces.addFeedback(project, [{ id: "f-p", callId: "a", kind: "explicit", name: "thumbs", value: true, time: `${TODAY}T09:01:00.000Z` }]);
    assert.deepEqual([await traces.span(project, "a"), await traces.span(mine, "a"), await traces.span(mine, "p"), (await traces.calls(project)).map(item => item.id), (await traces.feedback(mine, { calls: ["a"] })).length],
      [theirs, full, null, ["a", "p"], 0], "another project of the account sees only its own, under the same call ID too");
    assert.deepEqual((await traces.usage(project, { from: `${TODAY}T00:00:00Z`, to: "2026-12-22T00:00:00Z" })).map(row => row.calls), [2]);
    assert.deepEqual((await traces.span(project, "p") as StoredCall).attributes["gen_ai.tool.definitions"], TOOLS, "shared content is found in its own project");
    assert.equal((await traces.calls(mine, { limit: Number.NaN })).length, 2, "a limit that is not a number is the default");
    const empty = call("n", `${TODAY}T11:00:00.000Z`, { "gen_ai.system_instructions": null, "gen_ai.tool.definitions": null } as unknown as Partial<CallAttributes>);
    await traces.write(mine, [empty]);
    assert.deepEqual(await traces.span(mine, "n"), empty, "instructions and tools recorded as null read back as null");

    const model = createClient([{ id: "acme", kind: "openai-compatible", baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-fake", funding: "customer" }], { model: () => null }).model("acme", "candidate");
    const request = replayRequest((await traces.span(mine, "a")) as StoredCall, model);
    assert.ok(request.ok);
    assert.deepEqual([request.context.systemPrompt, request.production.text], ["Route tickets.", "On its way."]);
  });

  test(`${driver}: calls are listed newest first by task, model and time, and usage adds them up`, async () => {
    const traces = await store(), mine = scope();
    await traces.write(mine, [
      call("early", "2026-12-19T23:59:59.999Z"), call("noon", "2026-12-20T12:00:00.000Z", { "gen_ai.request.model": "gpt-5-mini", "openmerit.cost.usd": 0.001 }),
      call("late", `${TODAY}T08:00:00.000Z`), lookup,
      bare("other", `${TODAY}T08:30:00.000Z`, { "openmerit.task": "billing/refund", "error.type": "timeout", "gen_ai.usage.input_tokens": 10, "gen_ai.usage.output_tokens": 0 }),
      (() => { const { "openmerit.task": _task, "openmerit.cost.usd": _cost, ...rest } = bare("unassigned", `${TODAY}T07:00:00.000Z`).attributes; return { ...bare("unassigned", `${TODAY}T07:00:00.000Z`), attributes: rest }; })(),
    ]);
    const ids = async (query?: Parameters<typeof traces.calls>[1]) => (await traces.calls(mine, query)).map(item => item.id);
    assert.deepEqual(await ids(), ["other", "late", "unassigned", "noon", "early"], "every model call, and no tool execution");
    assert.deepEqual(await ids({ task: "support/triage" }), ["late", "noon", "early"]);
    assert.deepEqual(await ids({ task: "support/triage", model: "gpt-5" }), ["late", "early"]);
    assert.deepEqual(await ids({ task: "support/triage", limit: 2 }), ["late", "noon"]);
    assert.deepEqual(await ids({ from: "2026-12-20T00:00:00.000Z", to: "2026-12-20T12:00:00.000Z" }), [], "to is exclusive");
    assert.deepEqual(await ids({ from: "2026-12-20T12:00:00.000Z", to: `${TODAY}T08:00:00.000Z` }), ["unassigned", "noon"], "from is inclusive");
    assert.deepEqual((await traces.calls(mine, { task: "support/triage", limit: 1 }))[0], call("late", `${TODAY}T08:00:00.000Z`), "with their content");

    assert.deepEqual(await traces.usage(mine, { from: "2026-12-20T00:00:00.000Z", to: "2026-12-22T00:00:00.000Z" }), [
      { task: "billing/refund", model: "gpt-5", calls: 1, errors: 1, inputTokens: 10, outputTokens: 0, costUsd: 0.003 },
      { task: "support/triage", model: "gpt-5", calls: 1, errors: 0, inputTokens: 1200, outputTokens: 40, costUsd: 0.003 },
      { task: "support/triage", model: "gpt-5-mini", calls: 1, errors: 0, inputTokens: 1200, outputTokens: 40, costUsd: 0.001 },
      { task: null, model: "gpt-5", calls: 1, errors: 0, inputTokens: 1200, outputTokens: 40, costUsd: null },
    ], "by task and model within the range; a cost no call reported is null, not zero");
  });

  test(`${driver}: secrets and NUL characters are removed from content, and IDs and task names are kept`, async () => {
    const traces = await store(), mine = scope();
    const leaky = call("pk-lookup-service-1", `${TODAY}T09:00:00.000Z`, {
      "openmerit.task": "billing/pk-lookup-service",
      "gen_ai.system_instructions": [{ type: "text", content: "Use the key sk-proj-abcdefghijklmnop." }],
      "gen_ai.input.messages": [
        { role: "user", parts: [{ type: "text", content: "My token is ghp_abcdefghijklmnopqrstuvwx\u0000, help" }, { type: "blob", modality: "image", mime_type: "image/png", content: "iVBORw0KGgo-sk-AAAAAAAAAAAA" }] },
        { role: "assistant", parts: [{ type: "tool_call", id: "call_1", name: "pk-lookup-service", arguments: { order: "42" } }] },
        { role: "tool", parts: [{ type: "tool_call_response", id: "call_1", response: {
          password: "hunter2-correct-horse", accessToken: "eyJhbGciOiJIUzI1NiJ9.e30.abc", clientSecret: "plain-words", private_key: "-----BEGIN KEY-----", sessionid: "4f2a", id: "sk-proj-abcdefghijklmnop", status: "shipped",
        } }] },
      ],
      "input.value": "Authorization: Bearer abcdefghijklmnop",
    } as Partial<CallAttributes>, { request: { headers: { authorization: "Basic dXNlcjpwYXNz", "x-api-key": "0123456789abcdef" } }, response: {} });
    await traces.write(mine, [leaky]);
    const read = (await traces.span(mine, "pk-lookup-service-1")) as StoredCall;
    assert.deepEqual(read.attributes["gen_ai.system_instructions"], [{ type: "text", content: "Use the key [redacted]." }]);
    assert.deepEqual(read.attributes["gen_ai.input.messages"], [
      { role: "user", parts: [{ type: "text", content: "My token is [redacted], help" }, { type: "blob", modality: "image", mime_type: "image/png", content: "iVBORw0KGgo-sk-AAAAAAAAAAAA" }] },
      { role: "assistant", parts: [{ type: "tool_call", id: "call_1", name: "pk-lookup-service", arguments: { order: "42" } }] },
      { role: "tool", parts: [{ type: "tool_call_response", id: "call_1", response: {
        password: "[redacted]", accessToken: "[redacted]", clientSecret: "[redacted]", private_key: "[redacted]", sessionid: "[redacted]", id: "[redacted]", status: "shipped",
      } }] },
    ], "a secret under a secret's name is removed whatever it looks like; inline data and tool names are kept");
    assert.equal(read.attributes["input.value" as keyof typeof read.attributes], "Authorization: Bearer [redacted]", "an attribute the store does not know is content");
    assert.deepEqual(read.raw, { request: { headers: { authorization: "[redacted]", "x-api-key": "[redacted]" } }, response: {} });
    assert.deepEqual([read.id, read.attributes["openmerit.task"]], ["pk-lookup-service-1", "billing/pk-lookup-service"]);
    const kept = await shared.query<{ span: string }>("SELECT span::text AS span FROM openmerit.spans WHERE account_id = $1", [mine.accountId]);
    assert.deepEqual(kept.map(row => /authorization|My token|Use the key|hunter2|input\.value|iVBOR|api-key/i.test(row.span)), [false], "the metadata table holds no content, and no raw request");
    assert.deepEqual((await traces.calls(mine, { task: "billing/pk-lookup-service" })).map(item => item.id), ["pk-lookup-service-1"]);
  });

  test(`${driver}: a span written again replaces the first, and one the store cannot keep is rejected alone`, async () => {
    const traces = await store(), mine = scope(), at = `${TODAY}T09:00:00.000Z`;
    await traces.write(mine, [call("a", at)]);
    const scored = call("a", at, { "openmerit.cost.usd": 0.01, "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content: "Delivered." }] }] });
    assert.deepEqual(await traces.write(mine, [call("a", at, { "openmerit.cost.usd": 0.005 }), scored]), { stored: 1, rejected: [] }, "within one write, the last one sent");
    assert.deepEqual(await traces.span(mine, "a"), scored);
    assert.equal((await traces.calls(mine)).length, 1);
    await traces.write(mine, [bare("a", at, { "openmerit.task": "support/refund" })]);
    assert.deepEqual(await traces.span(mine, "a"), { ...scored, attributes: { ...scored.attributes, "openmerit.task": "support/refund", "openmerit.cost.usd": 0.003 } }, "sent again without content, it keeps the content it had");

    let deep: unknown = "bottom";
    for (let level = 0; level < 100_000; level++) deep = [deep];
    const long = "x".repeat(600), time = "Its start time is not an ISO 8601 time with a time zone.";
    const result = await traces.write(mine, [
      call("ok", at), { ...call("", at) }, { ...call("no-trace", at), traceId: "" }, call("no-time", "yesterday"), call("no-zone", `${TODAY}T09:00:00`), { ...call("dated", at), startTime: new Date(at) as unknown as string },
      call("future", "2026-12-23T00:00:00.000Z"), call("tomorrow", "2026-12-22T23:59:59.000Z"), call("ancient", "2025-11-19T23:59:59.000Z"), call("oldest", "2025-11-20T00:00:00.000Z"),
      null as unknown as StoredCall, call(long, at), call("deep", at, { "input.value": deep } as Partial<CallAttributes>), call("nul\u0000id", at, { "openmerit.task": "support/\u0000triage" }),
      call("broken", at, { "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: "cut \ud83d" }] }] }),
      call("big", at, { "gen_ai.request.seed": 12345678901234567890n as unknown as number }),
    ]);
    assert.deepEqual(result, { stored: 5, rejected: [
      { id: "", reason: "It has no ID." }, { id: "no-trace", reason: "It has no trace ID." }, { id: "no-time", reason: time }, { id: "no-zone", reason: time }, { id: "dated", reason: time },
      { id: "future", reason: "It starts more than a day from now." }, { id: "ancient", reason: "It started before 2025-11-20, the oldest day the store keeps." },
      { id: "", reason: "It is not a span." }, { id: long, reason: "Its ID, trace ID, task, model or error type is longer than 512 bytes." }, { id: "deep", reason: "It is nested too deeply to store." },
      { id: "big", reason: "It holds a value JSON cannot hold." },
    ] }, "each is rejected alone, and the others are stored");
    assert.deepEqual((await traces.calls(mine)).map(item => item.id), ["tomorrow", "a", "broken", "nulid", "ok", "oldest"]);
    assert.equal((await traces.span(mine, "nulid") as StoredCall).attributes["openmerit.task"], "support/triage", "NUL characters are removed from metadata too");
    assert.deepEqual((await traces.span(mine, "broken") as StoredCall).attributes["gen_ai.input.messages"], [{ role: "user", parts: [{ type: "text", content: "cut \uFFFD" }] }], "half of a surrogate pair becomes the replacement character");
    assert.deepEqual(await traces.span(mine, "oldest"), bare("oldest", "2025-11-20T00:00:00.000Z"), "a span older than content is kept is stored without its content");

    // What an exporter may send that Postgres would refuse: token counts that are not whole numbers, and times in other forms.
    const other = scope(), odd = { ...call("odd", `${TODAY}T10:00:00+01:00`, { "gen_ai.usage.input_tokens": 1e30, "gen_ai.usage.output_tokens": 1.5, "openmerit.cost.usd": 0.25 }), endTime: "later" };
    assert.deepEqual(await traces.write(other, [odd, call("even", `${TODAY}T09:30:00.000+01:00`)]), { stored: 2, rejected: [] });
    assert.deepEqual(await traces.span(other, "odd"), odd, "the span keeps what was recorded");
    assert.deepEqual((await traces.calls(other, { from: `${TODAY}T08:30:00.000Z`, to: `${TODAY}T09:00:00.001Z` })).map(item => item.id), ["odd", "even"], "each at its own instant");
    assert.deepEqual(await traces.usage(other, { from: `${TODAY}T00:00:00.000Z`, to: "2026-12-22T00:00:00.000Z" }), [{ task: "support/triage", model: "gpt-5", calls: 2, errors: 0, inputTokens: 1200, outputTokens: 40, costUsd: 0.253 }], "token counts that are not whole numbers are not added up");
  });

  test(`${driver}: a span sent again on another day is still one span, and its content follows it`, async () => {
    const traces = await store(), mine = scope(), contentDays = async () => (await shared.query<{ day: string }>("SELECT day::text AS day FROM openmerit.content WHERE account_id = $1", [mine.accountId])).map(row => row.day);
    await traces.write(mine, [call("m", "2026-12-20T23:59:59.900Z")]);
    await traces.write(mine, [bare("m", `${TODAY}T00:00:00.100Z`)]);
    assert.deepEqual(await traces.span(mine, "m"), call("m", `${TODAY}T00:00:00.100Z`), "sent without content, it keeps the content it had");
    assert.deepEqual([(await traces.calls(mine)).length, (await traces.usage(mine, { from: "2026-12-01T00:00:00Z", to: "2026-12-22T00:00:00Z" }))[0]!.calls, await contentDays()], [1, 1, [TODAY]]);
    const fixed = call("m", "2026-12-19T10:00:00.000Z", { "gen_ai.output.messages": [{ role: "assistant", parts: [{ type: "text", content: "Delivered." }] }] });
    await traces.write(mine, [fixed]);
    assert.deepEqual([await traces.span(mine, "m"), await contentDays()], [fixed, ["2026-12-19"]], "sent with content, its new content replaces the old");
    await traces.write(mine, [bare("m", "2025-12-01T10:00:00.000Z")]);
    assert.deepEqual([await traces.span(mine, "m"), await contentDays()], [bare("m", "2025-12-01T10:00:00.000Z"), []], "moved past content's retention, its content is dropped");
  });

  if (concurrent) test(`${driver}: two writes of the same spans at once, in opposite orders, both store them`, async () => {
    const one = await store(), two = await store(), mine = scope();
    const spans = Array.from({ length: 100 }, (_, index) => call(`c${String(index).padStart(3, "0")}`, `2026-12-${index % 2 ? "20" : "21"}T09:00:00.000Z`, { "gen_ai.system_instructions": [{ type: "text", content: `Rule ${index % 7}` }] }));
    for (let round = 0; round < 5; round++) {
      const results = await Promise.all([one.write(mine, spans), two.write(mine, [...spans].reverse())]);
      assert.deepEqual(results.map(item => item.stored), [100, 100]);
    }
    assert.equal((await one.calls(mine, { limit: 1000 })).length, 100);
    // The same ID on two days at the same moment, as a sync and its retry with a corrected time.
    for (let round = 0; round < 20; round++) {
      await Promise.all([one.write(mine, [call(`race-${round}`, "2026-12-20T23:59:59.900Z")]), two.write(mine, [bare(`race-${round}`, `${TODAY}T00:00:00.100Z`)])]);
      assert.equal((await one.calls(mine, { from: "2026-12-20T00:00:00Z", to: "2026-12-22T00:00:00Z", limit: 1000 })).filter(item => item.id === `race-${round}`).length, 1, `round ${round}: one span`);
    }
  });

  test(`${driver}: a transaction that fails keeps none of its writes`, async () => {
    const traces = await store(), mine = scope();
    const insert = "INSERT INTO openmerit.feedback (account_id, project_id, id, call_id, time, feedback) VALUES ($1, 'default', $2, 'a', now(), '{}')";
    await assert.rejects(shared.transaction(async tx => { await tx.query(insert, [mine.accountId, "f1"]); throw new Error("stop"); }), /stop/);
    assert.deepEqual(await traces.feedback(mine, { calls: ["a"] }), []);
    await shared.transaction(async tx => { await tx.query(insert, [mine.accountId, "f2"]); });
    assert.equal((await traces.feedback(mine, { calls: ["a"] })).length, 1, "and one that succeeds keeps them");
  });

  test(`${driver}: system instructions and tool definitions are stored once for the calls that share them`, async () => {
    const traces = await store(), mine = scope();
    const rows = () => shared.query<{ body: unknown; last_day: string }>("SELECT body, last_day::text AS last_day FROM openmerit.shared WHERE account_id = $1 ORDER BY body::text", [mine.accountId]);
    await traces.write(mine, [call("a", "2026-12-20T09:00:00.000Z"), call("b", "2026-12-20T10:00:00.000Z"), call("c", `${TODAY}T09:00:00.000Z`)]);
    const once = await rows();
    assert.deepEqual(once.map(row => row.last_day), [TODAY, TODAY], "one row each, last used on the latest day");
    assert.deepEqual(once.map(row => JSON.stringify(row.body)), [JSON.stringify(TOOLS), JSON.stringify(INSTRUCTIONS)], "kept as written, keys in their order");
    await traces.write(mine, [call("d", "2026-12-19T09:00:00.000Z"), call("e", `${TODAY}T10:00:00.000Z`, { "gen_ai.system_instructions": [{ type: "text", content: "Route tickets. Be brief." }] })]);
    assert.deepEqual((await rows()).map(row => row.last_day), [TODAY, TODAY, TODAY], "an earlier day does not move the last day back, and other instructions are another row");
    assert.deepEqual((await traces.span(mine, "d") as StoredCall).attributes["gen_ai.tool.definitions"], TOOLS);
  });

  test(`${driver}: feedback is kept by the call it is about`, async () => {
    const traces = await store(), mine = scope();
    const thumbs: Feedback = { id: "f1", callId: "a", kind: "explicit", name: "thumbs", value: false, comment: "Wrong order. My key is sk-proj-abcdefghijklmnop", by: "user-7", time: `${TODAY}T09:05:00.000Z` };
    const edit: Feedback = { id: "f2", callId: "a", kind: "implicit", name: "edited", editedText: "It ships Monday.", time: `${TODAY}T09:04:00.000Z` };
    const review: Feedback = { id: "f3", callId: "b", kind: "review", name: "verdict", value: "right", time: `${TODAY}T11:00:00.000Z` };
    assert.deepEqual(await traces.addFeedback(mine, [thumbs, edit, review]), { stored: 3, rejected: [] });
    assert.deepEqual(await traces.feedback(mine, { calls: ["a"] }), [edit, { ...thumbs, comment: "Wrong order. My key is [redacted]" }], "oldest first, before its call is stored, with secrets removed");
    await traces.addFeedback(mine, [{ ...review, value: "wrong" }]);
    assert.deepEqual(await traces.feedback(mine, { calls: ["b", "a"] }), [edit, { ...thumbs, comment: "Wrong order. My key is [redacted]" }, { ...review, value: "wrong" }], "sent again, it replaces the first");
    assert.deepEqual([await traces.feedback(mine, { calls: [] }), await traces.feedback(mine, { calls: ["c"] }), await traces.feedback(scope(), { calls: ["a"] })], [[], [], []]);
    const keyShaped: Feedback = { id: "pk-feedback-000001", callId: "pk-lookup-service-1", kind: "explicit", name: "label", value: "sk-label-00000001", by: "sk-user-12345678", time: `${TODAY}T12:00:00.000Z` };
    assert.deepEqual(await traces.addFeedback(mine, [{ ...review, id: "f4", callId: "" }, { ...review, id: "f5", time: `${TODAY} 11:00` }, keyShaped]),
      { stored: 1, rejected: [{ id: "f4", reason: "It names no call or run: send callId or traceId." }, { id: "f5", reason: "Its time is not an ISO 8601 time with a time zone." }] }, "each is rejected alone");
    assert.deepEqual(await traces.feedback(mine, { calls: ["pk-lookup-service-1"] }), [keyShaped], "IDs and values are kept as they were sent");
    // Feedback on a whole run, by its trace ID, as an app behind an OpenTelemetry exporter knows it.
    const run: Feedback = { id: "f7", traceId: "0af7651916cd43dd8448eb211c80319c", kind: "explicit", name: "thumbs", value: true, time: `${TODAY}T08:00:00.000Z` };
    assert.deepEqual(await traces.addFeedback(mine, [run, { ...run, id: "f8", callId: "a" }]), { stored: 1, rejected: [{ id: "f8", reason: "It names both a call and a run: send callId or traceId, not both." }] });
    assert.deepEqual([await traces.feedback(mine, { runs: [run.traceId!] }), (await traces.feedback(mine, { calls: ["b"], runs: [run.traceId!] })).map(item => item.id), await traces.feedback(mine, { runs: ["a"] })],
      [[run], ["f7", "f3"], []], "read by its run, beside a call's, and a call's ID is not a run's");
    await traces.addFeedback(mine, [{ ...edit, id: "f6", "source\u0000": "app" } as Feedback]);
    assert.deepEqual((await traces.feedback(mine, { calls: ["a"] })).find(item => item.id === "f6"), { ...edit, id: "f6", source: "app" }, "NUL characters are removed from keys too");
  });

  test(`${driver}: a task's runs are read back whole with their feedback, newest first, by feedback, or as a seeded random sample`, async () => {
    const traces = await store(), mine = scope();
    const at = (id: string, trace: string, time: string, attributes: Partial<CallAttributes> = {}) => ({ ...call(id, `${TODAY}T${time}.000Z`, attributes), traceId: trace });
    // Written out of order: a run's calls come back in the order they started.
    await traces.write(mine, [
      at("r1-late", "r1", "11:00:00", { "gen_ai.request.model": "gpt-5-mini" }), at("r1-early", "r1", "10:00:00"), at("r1-other", "r1", "10:30:00", { "openmerit.task": "support/reply" }), { ...lookup, traceId: "r1" },
      at("r2", "r2", "09:00:00"),
      { ...bare("r3", `${TODAY}T12:00:00.000Z`), traceId: "r3" },
      { ...call("r4", "2026-09-01T09:00:00.000Z"), traceId: "r4" },
      at("r5", "r5", "13:00:00", { "openmerit.task": "support/reply" }),
      at("r6", "r6", "08:00:00"), at("r6-other", "r6", "08:00:05", { "openmerit.task": "support/reply" }),
    ]);
    const time = `${TODAY}T14:00:00.000Z`;
    await traces.addFeedback(mine, [
      { id: "on-r2", callId: "r2", kind: "explicit", name: "thumbs", value: false, time }, { id: "on-r1", traceId: "r1", kind: "explicit", name: "rating", value: 4, time },
      { id: "on-r1-other", callId: "r1-other", kind: "explicit", name: "thumbs", value: true, time }, { id: "on-r6-other", callId: "r6-other", kind: "explicit", name: "thumbs", value: true, time },
    ]);
    const shape = (runs: Awaited<ReturnType<typeof traces.runs>>) => runs.map(run => [run.traceId, run.calls.map(item => item.id), run.feedback.map(item => item.id)]);
    const task = "support/triage";

    // r3 kept no content and r4 started before content's retention, so neither has an input to replay; r5 is another task's.
    assert.deepEqual(shape(await traces.runs(mine, { task })), [["r1", ["r1-early", "r1-late"], ["on-r1"]], ["r2", ["r2"], ["on-r2"]], ["r6", ["r6"], []]]);
    assert.deepEqual((await traces.runs(mine, { task }))[0]!.calls[0], at("r1-early", "r1", "10:00:00"), "calls come back with their content");
    assert.deepEqual(shape(await traces.runs(mine, { task, feedback: true })), [["r1", ["r1-early", "r1-late"], ["on-r1"]], ["r2", ["r2"], ["on-r2"]]], "feedback on another task's call does not count");
    assert.deepEqual(shape(await traces.runs(mine, { task, model: "gpt-5-mini" })), [["r1", ["r1-late"], ["on-r1"]]]);
    assert.deepEqual(shape(await traces.runs(mine, { task, from: `${TODAY}T08:30:00Z`, to: `${TODAY}T10:30:00Z` })), [["r1", ["r1-early"], ["on-r1"]], ["r2", ["r2"], ["on-r2"]]]);
    assert.deepEqual(shape(await traces.runs(mine, { task, limit: 1 })), [["r1", ["r1-early", "r1-late"], ["on-r1"]]]);
    assert.deepEqual(await traces.runs(scope(), { task }), [], "another account sees none");

    // A seeded sample is in the order of md5(trace ID:seed), so it is the same every time, and a later run does not move the others.
    const seeded = (seed: string, ids: string[]) => [...ids].sort((a, b) => createHash("md5").update(`${a}:${seed}`).digest("hex").localeCompare(createHash("md5").update(`${b}:${seed}`).digest("hex")));
    for (const seed of ["a", "b", "c"]) assert.deepEqual((await traces.runs(mine, { task, seed })).map(run => run.traceId), seeded(seed, ["r1", "r2", "r6"]), seed);
    await traces.write(mine, [at("r7", "r7", "15:00:00")]);
    assert.deepEqual((await traces.runs(mine, { task, seed: "a" })).map(run => run.traceId), seeded("a", ["r1", "r2", "r6", "r7"]));
    assert.deepEqual((await traces.runs(mine, { task, seed: "a", limit: 2 })).map(run => run.traceId), seeded("a", ["r1", "r2", "r6", "r7"]).slice(0, 2));
    await assert.rejects(traces.runs(mine, { task, from: "yesterday" }), /from must be an ISO 8601 time/);

    // A read holds at most 1,000 calls: a run that would pass that is left out whole, not cut short.
    const many = scope(), long = (trace: string, count: number, hour: string) => Array.from({ length: count }, (_, i) => at(`${trace}-${i}`, trace, `${hour}:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`));
    await traces.write(many, [...long("big", 600, "12"), ...long("mid", 500, "11"), ...long("small", 3, "10")]);
    assert.deepEqual((await traces.runs(many, { task })).map(run => [run.traceId, run.calls.length]), [["big", 600]]);
  });
}

test("a store made before feedback could name a run opens, and takes feedback on a run", async () => {
  const database = await pglite();
  try {
    await database.query("CREATE SCHEMA openmerit");
    await database.query(`CREATE TABLE openmerit.feedback (account_id text NOT NULL, project_id text NOT NULL, id text NOT NULL, call_id text NOT NULL, time timestamptz NOT NULL, feedback jsonb NOT NULL,
      PRIMARY KEY (account_id, project_id, id))`);
    const traces = await traceStore(database), mine = { accountId: "a", projectId: "p" };
    const run: Feedback = { id: "f", traceId: "0af7651916cd43dd8448eb211c80319c", kind: "explicit", name: "thumbs", value: true, time: new Date().toISOString() };
    assert.deepEqual(await traces.addFeedback(mine, [run]), { stored: 1, rejected: [] });
    assert.deepEqual(await traces.feedback(mine, { runs: [run.traceId!] }), [run]);
  } finally { await database.close(); }
});

suite("PGlite", () => pglite());

// The `pg` driver parses dates, numbers and JSON its own way, so the same tests run through it too.
let behind: PGlite, socket: PGLiteSocketServer;
after(async () => { await socket?.stop(); await behind?.close(); });
suite("pg", async () => {
  behind = await PGlite.create();
  socket = new PGLiteSocketServer({ db: behind, port: 0, host: "127.0.0.1" });
  await socket.start();
  return postgres(`postgres://postgres@${socket.getServerConn()}/postgres`);
}, false);

const server = process.env.OPENMERIT_TEST_POSTGRES_URL;
if (server) suite("Postgres", () => postgres(server));

test("content expires after its days, metadata after its own, and what they point at with them", async () => {
  let today = "2026-01-10";
  const database = await pglite(), traces = await traceStore(database, { now: () => clock(today)() }), mine = scope();
  // Fourteen hours ahead of UTC: retention counts days at UTC whatever the server's time zone.
  await database.query("SET TIME ZONE 'Pacific/Kiritimati'");
  // And it reads days back whatever the server's date style.
  await database.query("SET DateStyle = 'SQL, DMY'");
  const first = call("first", "2026-01-10T09:00:00.000Z", {}, { request: { model: "gpt-5" }, response: { id: "chatcmpl-1" } }), second = call("second", "2026-03-01T09:00:00.000Z", { "gen_ai.tool.definitions": [] });
  const sharedRows = async () => (await database.query<{ n: number }>("SELECT count(*)::int AS n FROM openmerit.shared"))[0]!.n;
  await traces.write(mine, [first]);
  await traces.addFeedback(mine, [
    { id: "f0", callId: "first", kind: "explicit", name: "thumbs", value: true, time: "2026-01-10T20:00:00.000Z" },
    { id: "f1", callId: "first", kind: "explicit", name: "thumbs", value: false, comment: "Late again.", time: "2026-01-11T08:00:00.000Z" },
  ]);
  const comments = async () => (await traces.feedback(mine, { calls: ["first"] })).map(item => [item.id, item.comment ?? null]);
  today = "2026-03-01";
  await traces.write(mine, [second]);
  assert.equal(await sharedRows(), 3, "the instructions both calls share, and each call's tools");

  assert.deepEqual(await traces.expire(clock("2026-04-10")()), { content: [], metadata: [] }, "90 days after its day, content is still kept");
  assert.deepEqual(await traces.span(mine, "first"), first);
  assert.deepEqual(await traces.expire(clock("2026-04-11")()), { content: ["2026-01-10"], metadata: [] });
  assert.deepEqual(await traces.span(mine, "first"), bare("first", "2026-01-10T09:00:00.000Z"), "its metadata is left, without its messages or its raw request");
  assert.deepEqual(await traces.span(mine, "second"), second, "a later call keeps the instructions it shared with the expired one");
  assert.equal(await sharedRows(), 2, "the tools only the expired call used are gone");
  assert.deepEqual(await comments(), [["f0", null], ["f1", "Late again."]], "feedback of a day whose content is kept keeps its comment");
  assert.deepEqual(await traces.usage(mine, { from: "2026-01-01T00:00:00.000Z", to: "2026-02-01T00:00:00.000Z" }), [{ task: "support/triage", model: "gpt-5", calls: 1, errors: 0, inputTokens: 1200, outputTokens: 40, costUsd: 0.003 }]);

  assert.deepEqual(await traces.expire(clock("2026-05-31")()), { content: ["2026-03-01"], metadata: [] });
  assert.equal(await sharedRows(), 0);
  assert.deepEqual(await comments(), [["f0", null], ["f1", null]], "a comment is content, and goes with content of its time");
  assert.deepEqual(await traces.expire(clock("2027-02-10")()), { content: [], metadata: [] }, "396 days after its day, metadata is still kept");
  assert.deepEqual(await traces.span(mine, "first"), bare("first", "2026-01-10T09:00:00.000Z"));
  assert.deepEqual(await traces.expire(clock("2027-02-11")()), { content: [], metadata: [] }, "a month only partly past its retention keeps its partition");
  assert.equal(await traces.span(mine, "first"), null, "and loses the days past it");
  assert.deepEqual(await comments(), [["f1", null]], "feedback goes with the metadata of its time");
  await traces.expire(clock("2027-02-12")());
  assert.deepEqual(await comments(), []);
  assert.deepEqual(await traces.expire(clock("2027-03-05")()), { content: [], metadata: ["2026-01"] }, "a month wholly past its retention is dropped");
  assert.deepEqual((await traces.calls(mine)).map(item => item.id), ["second"]);

  // A day that was dropped can be written again while the clock still allows it, such as by an import's backfill.
  today = "2026-06-01";
  assert.deepEqual(await traces.write(mine, [call("backfilled", "2026-03-01T10:00:00.000Z"), call("fresh", "2026-06-01T10:00:00.000Z"), call("again", "2026-01-10T10:00:00.000Z")]), { stored: 3, rejected: [] });
  assert.deepEqual(await traces.span(mine, "again"), bare("again", "2026-01-10T10:00:00.000Z"));
  assert.deepEqual(await traces.span(mine, "backfilled"), bare("backfilled", "2026-03-01T10:00:00.000Z"), "past its content's days, only its metadata is stored");
  assert.deepEqual(await traces.span(mine, "fresh"), call("fresh", "2026-06-01T10:00:00.000Z"));

  // Another store dropped a day this one created, as one whose clock is ahead would: this one creates it again.
  const behind = await traceStore(database, { now: clock("2026-06-01") });
  await behind.write(mine, [call("late-a", "2026-05-20T09:00:00.000Z")]);
  assert.deepEqual((await traces.expire(clock("2026-08-19")())).content, ["2026-05-20"]);
  assert.deepEqual(await behind.write(mine, [call("late-b", "2026-05-20T10:00:00.000Z"), call("late-c", "2026-06-01T11:00:00.000Z")]), { stored: 2, rejected: [] });
  assert.deepEqual(await traces.span(mine, "late-b"), call("late-b", "2026-05-20T10:00:00.000Z"));
  await traces.close();
});

test("content that moves to a later day keeps the instructions it points at until that day expires", async () => {
  const database = await pglite(), traces = await traceStore(database, { now: clock(TODAY) }), mine = scope();
  const own = call("m", "2026-12-19T10:00:00.000Z", { "gen_ai.system_instructions": [{ type: "text", content: "Only this call's rules." }] });
  await traces.write(mine, [own]);
  await traces.write(mine, [bare("m", `${TODAY}T10:00:00.000Z`)]);
  assert.deepEqual((await traces.expire(clock("2027-03-20")())).content, ["2026-12-19"], "the day it left expires");
  assert.deepEqual(await traces.span(mine, "m"), call("m", `${TODAY}T10:00:00.000Z`, { "gen_ai.system_instructions": [{ type: "text", content: "Only this call's rules." }] }));
  await traces.close();
});

test("a store in a directory keeps its spans when it is opened again, and refuses a retention that keeps content longer than metadata", async () => {
  const directory = await mkdtemp(join(tmpdir(), "openmerit-captures-"));
  try {
    const mine = scope(), kept = call("a", `${TODAY}T09:00:00.000Z`);
    const first = await traceStore(await pglite(directory), { now: clock(TODAY) });
    await first.write(mine, [kept]);
    await first.close();
    const again = await traceStore(await pglite(directory), { now: clock(TODAY) });
    assert.deepEqual(await again.span(mine, "a"), kept);
    await again.close();
    const database = await pglite();
    await assert.rejects(traceStore(database, { retention: { contentDays: 90, metadataDays: 30 } }), /Metadata must be kept at least as long as content/);
    await database.close();
  } finally { await rm(directory, { recursive: true, force: true }); }
});
