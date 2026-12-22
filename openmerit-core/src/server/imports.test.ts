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

async function setup(langfuse: Pick<ReturnType<typeof fakeLangfuse>, "fetch">, now = NOW) {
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
    const [reset] = await traces.database.query<{ cursor: Record<string, unknown> }>("SELECT cursor FROM openmerit.imports WHERE id = $1", [added.id]);
    assert.deepEqual(Object.keys(reset?.cursor ?? {}), ["scores"], "scores do not depend on rules, so they are not read again");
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

/**
 * A fake Braintrust: it answers the project lookup, and runs the sync's queries against `rows` as
 * Braintrust would: the created and _xact_id filters, the root lookup, pages of `size` by cursor in
 * _xact_id order. With `redirect`, each result comes as a redirect to a stored copy with its cursor in a header.
 */
function fakeBraintrust(rows: Record<string, unknown>[], options: { size?: number; redirect?: boolean } = {}) {
  const queries: string[] = [];
  const fake: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.hostname === "stored.example.com") return new Response(decodeURIComponent(url.searchParams.get("body")!), { headers: { "x-amz-meta-bt_cursor": url.searchParams.get("cursor") ?? "" } });
    if (headers.get("authorization") !== "Bearer sk-bt-test-key-1234") return new Response("Unauthorized", { status: 401 });
    if (url.pathname === "/v1/project") return Response.json({ objects: url.searchParams.get("project_name") === "test" ? [{ id: BT_PROJECT, name: "test" }] : [] });
    if (url.pathname !== "/btql") return new Response("not found", { status: 404 });
    const query = String((JSON.parse(String(init?.body)) as { query: string }).query);
    queries.push(query);
    const value = (pattern: RegExp) => pattern.exec(query)?.[1];
    const oldest = value(/WHERE created >= '([^']+)'/)!, xact = value(/_xact_id > '(\d+)'/), recent = value(/OR created >= '([^']+)'/);
    // A row marked hidden is committed but not yet visible to queries.
    let found = rows.filter(row => String(row.created) >= oldest && row.hidden !== true);
    if (/is_root = true/.test(query)) {
      const ids = [...query.matchAll(/'([^']+)'/g)].map(match => match[1]);
      found = found.filter(row => row.is_root === true && ids.includes(String(row.root_span_id)));
      return Response.json({ data: found, cursor: null });
    }
    if (xact) found = found.filter(row => BigInt(String(row._xact_id)) > BigInt(xact) || (recent !== undefined && String(row.created) >= recent));
    found.sort((a, b) => (BigInt(String(a._xact_id)) < BigInt(String(b._xact_id)) ? -1 : 1));
    const offset = Number(value(/OFFSET '(\d+)'/) ?? 0), size = options.size ?? 3, page = found.slice(offset, offset + size);
    const cursor = offset + size < found.length ? String(offset + size) : null;
    if (options.redirect) {
      const stored = new URL("https://stored.example.com/result");
      stored.searchParams.set("body", encodeURIComponent(JSON.stringify({ data: page })));
      if (cursor) stored.searchParams.set("cursor", cursor);
      return new Response(null, { status: 302, headers: { location: stored.toString() } });
    }
    return Response.json({ data: page, cursor });
  };
  return { fetch: fake, queries };
}
const BT_PROJECT = "0e1fba48-ff41-4671-91b7-e41b665717ad";
/** The fixture's two runs, as stored `ago` before NOW, with their transaction IDs from `xact` up. */
function braintrustRuns(ago: number, xact = 100n) {
  const rows = (JSON.parse(readFileSync(new URL("../../test/fixtures/braintrust/logs.json", import.meta.url), "utf8")) as { data: Record<string, unknown>[] }).data;
  const first = Math.min(...rows.map(row => Date.parse(String(row.created))));
  const shift = (time: number) => NOW - ago + (time - first);
  return rows.map((row, index): Record<string, unknown> => {
    const metrics = row.metrics as Record<string, number>;
    return { ...row, _xact_id: String(xact + BigInt(index)), created: new Date(shift(Date.parse(String(row.created)))).toISOString(), metrics: { ...metrics, start: shift(metrics.start! * 1000) / 1000, end: shift(metrics.end! * 1000) / 1000 } };
  });
}

test("a Braintrust import finds its project by name, reads 90 days of logs by transaction, and later only what changed and the last hour", async () => {
  const rows = braintrustRuns(5 * DAY);
  const braintrust = fakeBraintrust(rows);
  const { traces, clock, options } = await setup({ fetch: braintrust.fetch });
  try {
    const bt = (fields: Record<string, unknown>) => addImport(traces, scope, { source: "braintrust", secretKey: "sk-bt-test-key-1234", ...fields }, "user-1", options);
    assert.match(JSON.stringify(await bt({ sourceProject: "nope" })), /no project nope/);
    assert.match(JSON.stringify(await bt({ sourceProject: "test", secretKey: "sk-bt-wrong-key-12345" })), /refused the API key/);
    const added = await bt({ sourceProject: "test", rules: [{ traceName: "support-agent", task: "support/answer" }] });
    assert.ok(!("error" in added));
    assert.deepEqual([added.baseUrl, added.sourceProject, added.publicKey], ["https://api.braintrust.dev", BT_PROJECT, null]);
    const first = await syncImport(traces, added.id, options);
    assert.equal(first?.lastError, null);
    assert.equal(first?.calls, 4);
    // Every call has its task, even where its run's root span came in a later page and was looked up.
    assert.deepEqual(new Set(Object.values(await stored(traces))), new Set(["support/answer"]));
    assert.ok(braintrust.queries.some(query => /is_root = true/.test(query)), "a root span outside the page was looked up");
    assert.equal((await traces.store.feedback(scope, { calls: ["f33742fafdee6779"] })).length, 4);
    assert.ok(!braintrust.queries[0]!.includes("_xact_id >"), "the first sync reads all 90 days");

    // Two hours on, a person changes a score on an old call: only that span is read again.
    clock.now = NOW + 2 * 60 * 60_000;
    const answer = rows.find(row => row.span_id === "f33742fafdee6779")!;
    Object.assign(answer, { _xact_id: "500", scores: { accepted: 1, correct: 1 } });
    braintrust.queries.length = 0;
    const second = await syncImport(traces, added.id, options);
    assert.match(braintrust.queries[0]!, /_xact_id > '107' OR created >= '2026-12-21T11:00:00.000Z'/);
    assert.equal(second?.calls, 1);
    const correct = (await traces.store.feedback(scope, { calls: ["f33742fafdee6779"] })).filter(item => item.name === "correct");
    assert.deepEqual(correct.map(item => item.value), [1], "the changed score replaced the first");

    // A change committed before the last one read, but visible only after that sync, is read by the next.
    clock.now = NOW + 4 * 60 * 60_000;
    const late = rows.find(row => row.span_id === "851e9d416b60046f")!;
    Object.assign(late, { _xact_id: "600", scores: { accepted: 0 }, hidden: true });
    Object.assign(answer, { _xact_id: "601", scores: { accepted: 1, correct: 1, helpful: 1 } });
    await syncImport(traces, added.id, options);
    late.hidden = false;
    clock.now = NOW + 6 * 60 * 60_000;
    braintrust.queries.length = 0;
    await syncImport(traces, added.id, options);
    assert.match(braintrust.queries[0]!, /_xact_id > '500'/, "from where the last finished sync started");
    assert.deepEqual((await traces.store.feedback(scope, { calls: ["851e9d416b60046f"] })).map(item => [item.name, item.value]), [["accepted", 0]]);

    // New rules read every call again, from the start.
    await setImportRules(traces, scope, added.id, [{ name: "Chat Completion", task: "support/chat" }], options);
    const [reset] = await traces.database.query<{ cursor: Record<string, unknown> }>("SELECT cursor FROM openmerit.imports WHERE id = $1", [added.id]);
    assert.deepEqual(reset?.cursor, {});
  } finally { await traces.store.close(); }
});

test("a Braintrust result sent as a redirect is read from where it points, without the API key, and one to a private address is refused", async () => {
  const braintrust = fakeBraintrust(braintrustRuns(DAY), { size: 3, redirect: true });
  const seen: Headers[] = [];
  const watched: typeof fetch = async (input, init) => { if (new URL(String(input)).hostname === "stored.example.com") seen.push(new Headers(init?.headers)); return braintrust.fetch(input, init); };
  const { traces, options } = await setup({ fetch: watched });
  try {
    const added = await addImport(traces, scope, { source: "braintrust", sourceProject: "test", secretKey: "sk-bt-test-key-1234" }, "user-1", options);
    assert.ok(!("error" in added));
    const synced = await syncImport(traces, added.id, options);
    assert.equal(synced?.lastError, null);
    assert.equal(Object.keys(await stored(traces)).length, 4, "every page, by the cursor in the stored copy's header");
    assert.ok(seen.length >= 3 && seen.every(headers => !headers.has("authorization")));

    const inside: typeof fetch = async (input, init) => (new URL(String(input)).pathname === "/btql" ? new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } }) : braintrust.fetch(input, init));
    const refused = await syncImport(traces, added.id, { ...options, fetch: inside });
    assert.match(refused?.lastError ?? "", /redirected \/btql to an address the server does not follow/);
  } finally { await traces.store.close(); }
});
