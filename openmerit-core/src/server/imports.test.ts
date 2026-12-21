// Langfuse imports synced into a trace store on PGlite, from a fake Langfuse that answers the two
// endpoints the sync reads as Langfuse's API does: newest first, a page at a time by cursor, within
// the time range asked. Its calls and scores are the real ones in test/fixtures/langfuse, moved in time.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { opener, type Traces } from "./ingest.ts";
import { addImport, importsOf, importTool, removeImports, setImportRules, syncImport, type ImportOptions } from "./imports.ts";
import { pglite } from "../traces/store.ts";

const fixture = (name: string) => (JSON.parse(readFileSync(new URL(`../../test/fixtures/langfuse/${name}.json`, import.meta.url), "utf8")) as { data: Record<string, unknown>[] }).data;
const NOW = Date.parse("2026-12-21T12:00:00.000Z"), DAY = 86_400_000;
const scope = { accountId: "acct", projectId: "proj" };
const PUBLIC = "pk-lf-1234", SECRET = "sk-lf-secret-5678";

/** The fixture's agent run as one recorded `ago` before NOW, under IDs of its own. */
function run(tag: string, ago: number) {
  const at = new Date(NOW - ago).toISOString(), id = (old: unknown) => `${tag}-${String(old)}`;
  return fixture("observations").map(item => ({ ...item, id: id(item.id), traceId: id(item.traceId), parentObservationId: item.parentObservationId ? id(item.parentObservationId) : null, startTime: at, endTime: at }));
}

/** A fake Langfuse: `observations` and `scores` it holds, the requests it took, and keys it refuses when `refuse` is set. */
function fakeLangfuse(observations: Record<string, unknown>[], scores: Record<string, unknown>[] = []) {
  const requests: URL[] = [];
  /** refuse: answer 401. refuseWhen: answer 401 to the reads it picks. onRead: runs before each read is answered. */
  const state: { refuse: boolean; refuseWhen?: (url: URL) => boolean; onRead?: (url: URL) => Promise<void> } = { refuse: false };
  // Each list starts with an empty page that has a cursor, as Langfuse's may.
  const page = (rows: Record<string, unknown>[], url: URL, size: number) => {
    const at = url.searchParams.get("cursor");
    if (at === null) return { data: [], meta: { cursor: "0" } };
    const offset = Number(at), data = rows.slice(offset, offset + size);
    return { data, meta: offset + size < rows.length ? { cursor: String(offset + size) } : {} };
  };
  const fake: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push(url);
    const auth = new Headers(init?.headers).get("authorization");
    if (state.refuse || auth !== `Basic ${Buffer.from(`${PUBLIC}:${SECRET}`).toString("base64")}`) return new Response(JSON.stringify({ message: "Invalid credentials" }), { status: 401 });
    if (url.pathname === "/api/public/projects") return Response.json({ data: [{ id: "lf-project" }] });
    if (state.refuseWhen?.(url)) return new Response(JSON.stringify({ message: "Invalid credentials" }), { status: 401 });
    await state.onRead?.(url);
    const within = (time: unknown, from: string | null, to: string | null) => (!from || String(time) >= from) && (!to || String(time) < to);
    if (url.pathname === "/api/public/v2/observations") {
      const types = (JSON.parse(url.searchParams.get("filter") ?? "[]") as { value: string[] }[])[0]?.value ?? [];
      const rows = observations.filter(item => types.includes(String(item.type)) && within(item.startTime, url.searchParams.get("fromStartTime"), url.searchParams.get("toStartTime")));
      return Response.json(page(rows.sort((a, b) => String(b.startTime).localeCompare(String(a.startTime))), url, 2));
    }
    if (url.pathname === "/api/public/v3/scores") return Response.json(page(scores.filter(item => within(item.timestamp, url.searchParams.get("fromTimestamp"), url.searchParams.get("toTimestamp"))), url, 2));
    return new Response("not found", { status: 404 });
  };
  return { fetch: fake, requests, state };
}

async function setup(langfuse: ReturnType<typeof fakeLangfuse>, now = NOW) {
  const traces: Traces = await opener(() => pglite())();
  const clock = { now };
  const options: ImportOptions = { key: () => KEY, allowPrivate: false, fetch: langfuse.fetch, now: () => new Date(clock.now) };
  return { traces, clock, options };
}
const KEY = randomBytes(32);
const add = (traces: Traces, options: ImportOptions, fields: Record<string, unknown> = {}) =>
  addImport(traces, scope, { source: "langfuse", baseUrl: "https://cloud.langfuse.com/", publicKey: PUBLIC, secretKey: SECRET, ...fields }, "user-1", options);
const stored = async (traces: Traces) => Object.fromEntries((await traces.store.calls(scope, { limit: 1000 })).map(call => [call.id, call.attributes["openmerit.task"] ?? null]));

test("an import checks its keys, keeps the secret key sealed, and its first sync copies 90 days of calls and scores", async () => {
  const old = run("old", 80 * DAY), recent = run("new", 2 * 60_000), expired = run("gone", 91 * DAY);
  const scores = fixture("scores").map(item => ({ ...item, timestamp: new Date(NOW - 60_000).toISOString(), subject: { ...(item.subject as object), id: `new-${String((item.subject as { id: string }).id)}` } }));
  const langfuse = fakeLangfuse([...old, ...recent, ...expired], scores);
  const { traces, options } = await setup(langfuse);
  try {
    assert.match(JSON.stringify(await add(traces, options, { secretKey: "sk-lf-wrong" })), /refused the keys/);
    assert.match(JSON.stringify(await add(traces, options, { secretKey: "the-secret" })), /sk-lf-/);
    assert.match(JSON.stringify(await add(traces, options, { baseUrl: "http://10.0.0.8" })), /https/);
    const added = await add(traces, options, { rules: [{ traceName: "support-triage", task: "support/triage" }] });
    assert.ok(!("error" in added));
    assert.equal(added.baseUrl, "https://cloud.langfuse.com");
    const [row] = await traces.database.query<{ sealed_secret: string }>("SELECT sealed_secret FROM openmerit.imports");
    assert.ok(!row!.sealed_secret.includes(SECRET) && !row!.sealed_secret.includes(Buffer.from(SECRET).toString("base64")), "only ciphertext is kept");

    const synced = await syncImport(traces, added.id, options);
    assert.equal(synced?.lastError, null);
    // Two runs in retention, two calls each, the second page of each week's read included; the run 91 days ago is past it.
    assert.deepEqual(await stored(traces), { "new-77c1c67414da11c1": "support/triage", "new-c8aaeb44d5cfa58b": "support/triage", "old-77c1c67414da11c1": "support/triage", "old-c8aaeb44d5cfa58b": "support/triage" });
    assert.equal(synced?.calls, 4);
    assert.deepEqual((await traces.store.feedback(scope, { calls: ["new-77c1c67414da11c1", "new-c8aaeb44d5cfa58b"], runs: ["new-286b8558516bf60bb2011f96d8eb0a77"] })).map(item => item.name).sort(), ["rating", "thumbs", "verdict"]);
    assert.equal(synced?.syncedTo, new Date(NOW).toISOString());
    const reads = langfuse.requests.filter(url => url.pathname.endsWith("/observations"));
    assert.equal(reads[0]?.searchParams.get("fromStartTime"), new Date(NOW - 90 * DAY).toISOString());
    assert.ok(reads.length <= 30, `${reads.length} reads for 90 days: a week at a time, plus the pages`);
  } finally { await traces.store.close(); }
});

test("a later sync reads from an hour before the last one stopped, and new rules read every call again with its task", async () => {
  const held = run("old", 30 * DAY), langfuse = fakeLangfuse(held);
  const { traces, clock, options } = await setup(langfuse, NOW - 20 * 60_000);
  try {
    const added = await add(traces, options);
    assert.ok(!("error" in added));
    await syncImport(traces, added.id, options);
    // The late run started before the first sync ended, but Langfuse made it readable only after.
    assert.deepEqual(Object.keys(await stored(traces)).sort(), ["old-77c1c67414da11c1", "old-c8aaeb44d5cfa58b"]);

    held.push(...run("late", 30 * 60_000));
    clock.now = NOW + 60 * 60_000;
    langfuse.requests.length = 0;
    const second = await syncImport(traces, added.id, options);
    assert.equal(langfuse.requests.find(url => url.pathname.endsWith("/observations"))?.searchParams.get("fromStartTime"), new Date(NOW - 20 * 60_000 - 60 * 60_000).toISOString());
    assert.equal(second?.calls, 2);
    assert.deepEqual(await stored(traces), { "late-77c1c67414da11c1": null, "late-c8aaeb44d5cfa58b": null, "old-77c1c67414da11c1": null, "old-c8aaeb44d5cfa58b": null });

    const ruled = await setImportRules(traces, scope, added.id, [{ name: "support-generate", task: "support/answer" }], options);
    assert.ok(ruled && !("error" in ruled) && ruled.syncedTo === null, "new rules start the reading over");
    await syncImport(traces, added.id, options);
    assert.deepEqual(new Set(Object.values(await stored(traces))), new Set(["support/answer"]));
  } finally { await traces.store.close(); }
});

test("a sync another process holds is skipped, and one the source refuses says why and keeps how far it got", async () => {
  const langfuse = fakeLangfuse(run("old", 3 * DAY));
  const { traces, clock, options } = await setup(langfuse);
  try {
    const added = await add(traces, options);
    assert.ok(!("error" in added));
    await traces.database.query("UPDATE openmerit.imports SET lease_until = now() + interval '5 minutes'");
    assert.equal(await syncImport(traces, added.id, options), null);
    assert.equal(langfuse.requests.filter(url => url.pathname.endsWith("/observations")).length, 0);
    await traces.database.query("UPDATE openmerit.imports SET lease_until = NULL");
    await syncImport(traces, added.id, options);

    langfuse.state.refuse = true;
    clock.now = NOW + DAY;
    const refused = await syncImport(traces, added.id, options);
    assert.match(refused?.lastError ?? "", /refused the keys/);
    assert.equal(refused?.syncedTo, new Date(NOW).toISOString());
    assert.equal(refused?.syncing, false);
    // The tool shows it, and the import goes with its project; the calls it imported stay.
    const listed = await importTool(traces, scope, "Default", {}, "user-1", options);
    assert.match(listed.text, /Last sync failed: Langfuse refused the keys/);
    // Calls no rule matched are grouped by their system prompt, with what a rule could match them on.
    assert.deepEqual((listed.data.unassigned as Record<string, unknown>[]).map(group => [group.calls, group.system, group.name, group.traceName]),
      [[2, "You answer questions about orders.", "support-generate", "support-triage"]]);
    assert.equal(await removeImports(traces, { accountId: scope.accountId, projectId: scope.projectId }), 1);
    assert.deepEqual(await importsOf(traces, scope), []);
    assert.equal(Object.keys(await stored(traces)).length, 2);
  } finally { await traces.store.close(); }
});

test("a sync stops at the next page once its import's rules change or it is removed, and new rules sync at once", async () => {
  const langfuse = fakeLangfuse([...run("a", 20 * DAY), ...run("b", 2 * DAY)]);
  const { traces, options } = await setup(langfuse);
  try {
    const added = await add(traces, options, { rules: [{ name: "support-generate", task: "support/old" }] });
    assert.ok(!("error" in added));
    // The rules change while the sync reads its first page of calls.
    let changed = false;
    langfuse.state.onRead = async url => {
      if (changed || !url.searchParams.get("cursor") || !url.pathname.endsWith("/observations")) return;
      changed = true;
      await setImportRules(traces, scope, added.id, [{ name: "support-generate", task: "support/new" }], options);
    };
    const stopped = await syncImport(traces, added.id, options);
    assert.equal(stopped?.syncedTo, null, "the stopped sync does not record a cursor the new rules would skip");
    assert.equal(stopped?.lastSyncAt, null, "and leaves the import due");
    assert.ok(!Object.values(await stored(traces)).includes("support/old"), "nothing more was written under the old rules");
    await syncImport(traces, added.id, options);
    assert.deepEqual(new Set(Object.values(await stored(traces))), new Set(["support/new"]));
    assert.equal(Object.keys(await stored(traces)).length, 4);

    // Removed while it reads: the sync writes nothing more.
    await setImportRules(traces, scope, added.id, [{ name: "support-generate", task: "support/again" }], options);
    langfuse.state.onRead = async url => { if (url.searchParams.get("cursor")) await removeImports(traces, scope, added.id); };
    await traces.database.query("DELETE FROM openmerit.spans");
    assert.equal(await syncImport(traces, added.id, options), null);
    assert.deepEqual(await stored(traces), {});
  } finally { await traces.store.close(); }
});

test("a sync the source fails partway through a week keeps what it read and starts that week again next time", async () => {
  // Two runs in the same week: six observations, two to a page.
  const langfuse = fakeLangfuse([...run("a", 2 * DAY), ...run("b", 2 * DAY + 60_000)]);
  const { traces, options } = await setup(langfuse);
  try {
    const added = await add(traces, options);
    assert.ok(!("error" in added));
    langfuse.state.refuseWhen = url => url.pathname.endsWith("/observations") && url.searchParams.get("cursor") === "2";
    const failed = await syncImport(traces, added.id, options);
    assert.match(failed?.lastError ?? "", /refused the keys/);
    assert.ok(failed?.syncedTo && Date.parse(failed.syncedTo) < NOW - 2 * DAY, `${failed?.syncedTo}: not past the week it failed in`);
    const kept = Object.keys(await stored(traces)).length;
    assert.ok(kept >= 1 && kept < 4, `${kept} calls: the first page's are kept`);
    delete langfuse.state.refuseWhen;
    await syncImport(traces, added.id, options);
    assert.equal(Object.keys(await stored(traces)).length, 4);
  } finally { await traces.store.close(); }
});
