// The limits on the traces an account keeps, on a trace store in PGlite: the plan the hosted server needs,
// recorded by the app's server and read by the ingest routes and import syncs, and the daily cap on calls.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { createIngestKey, handleFeedback, handleOtlp, opener } from "./ingest.ts";
import { addImport, syncImport } from "./imports.ts";
import { planRefused, refreshPlans, type TraceLimits } from "./trace-limits.ts";
import { pglite } from "../traces/store.ts";

const HOSTED: TraceLimits = { plan: "https://app.openmerit.test/plan/", callsPerDay: 3 };
let next = 0;
/** An OTLP JSON export of `count` model calls, each with a span ID of its own. */
const calls = (count: number) => JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: Array.from({ length: count }, () => ({
  traceId: "0af7651916cd43dd8448eb211c80319c", spanId: (++next).toString(16).padStart(16, "0"), name: "chat gpt-5",
  startTimeUnixNano: `${Date.now()}000000`, endTimeUnixNano: `${Date.now() + 1000}000000`,
  attributes: [{ key: "gen_ai.operation.name", value: { stringValue: "chat" } }, { key: "gen_ai.request.model", value: { stringValue: "gpt-5" } }],
})) }] }] });
const otlp = (key: string, body: string) => new Request("http://localhost/api/otlp/v1/traces", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body });
const feedback = (key: string) => new Request("http://localhost/api/feedback", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify({ kind: "explicit", name: "thumbs", callId: "1" }) });

test("hosted, the trace routes take an account only while its plan is recorded active, and cap its calls per day", async () => {
  const traces = opener(() => pglite()), open = await traces();
  try {
    const paid = (await createIngestKey(open, { accountId: "paid", projectId: "default" }, "app", "user")).key;
    const other = (await createIngestKey(open, { accountId: "other", projectId: "default" }, "app", "user")).key;

    // Without a record, both routes refuse with the plan page, before anything is stored.
    const refused = await handleOtlp(otlp(paid, calls(1)), traces, HOSTED);
    assert.equal(refused.status, 403);
    assert.match((await refused.json() as { error: string }).error, /no active OpenMerit plan.*app\.openmerit\.test\/plan\//);
    assert.equal((await handleFeedback(feedback(paid), traces, HOSTED)).status, 403);
    // A self-hosted server needs no plan.
    assert.equal((await handleOtlp(otlp(other, calls(1)), traces, { plan: null, callsPerDay: 100 })).status, 200);

    assert.equal(await planRefused(open.database, "paid", HOSTED, { status: "trialing" }), null);
    assert.equal((await handleFeedback(feedback(paid), traces, HOSTED)).status, 200);
    // Under the cap, a request is stored whole even when it crosses it; the next is refused until midnight UTC.
    assert.equal((await handleOtlp(otlp(paid, calls(2)), traces, HOSTED)).status, 200);
    assert.equal((await handleOtlp(otlp(paid, calls(2)), traces, HOSTED)).status, 200);
    const capped = await handleOtlp(otlp(paid, calls(1)), traces, HOSTED);
    assert.equal(capped.status, 429);
    const retry = Number(capped.headers.get("retry-after"));
    assert.ok(retry >= 1 && retry <= 86_400, `Retry-After is the seconds left today: ${retry}`);
    assert.equal((await open.store.calls({ accountId: "paid", projectId: "default" }, { limit: 100 })).length, 4);

    // The cap is the account's own: another paid account still sends.
    await refreshPlans(open.database, async accountId => accountId === "other");
    assert.equal((await handleOtlp(otlp(other, calls(1)), traces, HOSTED)).status, 200);
    // An account whose actor does not answer keeps its record: one failed lookup does not cut it off.
    const logged = console.error;
    console.error = () => {};
    try { await refreshPlans(open.database, async accountId => { if (accountId === "other") throw new Error("actor timed out"); return false; }); }
    finally { console.error = logged; }
    assert.equal((await handleOtlp(otlp(other, calls(1)), traces, HOSTED)).status, 200);
    // The hourly refresh found the first account's plan lapsed, and so did a key made later.
    assert.equal((await handleFeedback(feedback(paid), traces, HOSTED)).status, 403);
    assert.match(await planRefused(open.database, "other", HOSTED, { status: "past_due" }) ?? "", /no active OpenMerit plan/);
    assert.equal((await handleOtlp(otlp(other, calls(1)), traces, HOSTED)).status, 403);
  } finally { await open.store.close(); }
});

test("hosted, an import of an account without an active plan syncs nothing, says why, and syncs once the plan is recorded", async () => {
  const open = await opener(() => pglite())();
  try {
    const requests: string[] = [];
    const langfuse: typeof fetch = async input => { requests.push(String(input)); return Response.json({ data: [{ id: "lf-project" }] }); };
    const options = { key: () => KEY, allowPrivate: false, fetch: langfuse, plan: HOSTED.plan };
    const made = await addImport(open, { accountId: "unpaid", projectId: "default" }, { source: "langfuse", baseUrl: "https://cloud.langfuse.com/", publicKey: "pk-lf-1", secretKey: "sk-lf-2" }, "user", options);
    assert.ok(!("error" in made), JSON.stringify(made));
    const checked = requests.length;
    const synced = await syncImport(open, made.id, options);
    assert.match(synced?.lastError ?? "", /no active OpenMerit plan/);
    assert.equal(requests.length, checked, "nothing was read from Langfuse");
    assert.equal(synced?.lastSyncAt, null, "it stays due");
    await planRefused(open.database, "unpaid", HOSTED, { status: "active" });
    const paid = await syncImport(open, made.id, options);
    assert.ok(requests.length > checked, "the next sync reads Langfuse");
    assert.doesNotMatch(paid?.lastError ?? "", /no active OpenMerit plan/);
  } finally { await open.store.close(); }
});
const KEY = randomBytes(32);
