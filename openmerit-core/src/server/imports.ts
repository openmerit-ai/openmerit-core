// Imports: a project's calls and scores copied from Langfuse into the trace store, on a recurring sync.
// Each import keeps the service's address, its key (sealed with the server's key-encryption key, as
// endpoint keys are), the rules that give imported calls their tasks, and how far it has read. The
// first sync reads back as far as content is kept; each later one reads from an hour before where the
// last stopped, since Langfuse can make a call readable some minutes after it starts, and anything
// read twice replaces itself. Every server process syncs, so an import is leased to one at a time.
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { decryptKey, encryptKey, endpointUrlProblem } from "./keys.ts";
import { LANGFUSE_FIELDS, LANGFUSE_TYPES, langfuseFeedback, langfuseSpans, rulesProblem, type TaskRule } from "../traces/imports.ts";
import { DEFAULT_RETENTION, type Scope } from "../traces/store.ts";
import type { Traces } from "./ingest.ts";

export const SOURCES = ["langfuse"] as const;
export type Source = (typeof SOURCES)[number];

export const IMPORT_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS openmerit.imports (
    id text PRIMARY KEY, account_id text NOT NULL, project_id text NOT NULL, source text NOT NULL, base_url text NOT NULL, public_key text NOT NULL,
    sealed_secret text NOT NULL, secret_last4 text NOT NULL, rules jsonb NOT NULL, cursor jsonb NOT NULL DEFAULT '{}',
    calls bigint NOT NULL DEFAULT 0, feedback bigint NOT NULL DEFAULT 0, last_sync_at timestamptz, last_error text, lease text, lease_until timestamptz,
    created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (account_id, project_id, source, base_url, public_key)
  )`,
];

/** How often each import is synced, and how often the server checks for one that is due. */
export const SYNC_EVERY_MS = 60 * 60_000;
const TICK_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
/** How much of the source a sync reads before it records how far it got: few requests, since Langfuse Cloud limits them. */
const WINDOW_MS = 7 * DAY_MS;
/** How far before the last sync's end the next one starts reading. */
const OVERLAP_MS = 60 * 60_000;
/** How long a sync holds its import before another process may take it over; renewed as it goes. */
const LEASE = "15 minutes";

/** What an import needs from the server: its key-encryption key, and whether a private address may be read. */
export interface ImportOptions { key: () => Buffer | null; allowPrivate: boolean; fetch?: typeof fetch; now?: () => Date }

/** An import as it is listed: never its secret key. */
export interface Import {
  id: string; source: Source; baseUrl: string; publicKey: string; secretLast4: string; rules: TaskRule[];
  calls: number; feedback: number; syncedTo: string | null; lastSyncAt: string | null; lastError: string | null; syncing: boolean; createdBy: string; createdAt: string;
}
interface Row {
  id: string; account_id: string; project_id: string; source: Source; base_url: string; public_key: string; sealed_secret: string; secret_last4: string; rules: TaskRule[];
  cursor: Cursor; calls: string | number; feedback: string | number; last_sync_at: string | null; last_error: string | null; lease_until: string | null; created_by: string; created_at: string;
}
/** How far an import has read: the end of the last window of calls, and of scores, it read whole. */
interface Cursor { calls?: string; scores?: string }

const COLUMNS = "id, account_id, project_id, source, base_url, public_key, sealed_secret, secret_last4, rules, cursor, calls, feedback, last_sync_at::text, last_error, lease_until::text, created_by, created_at::text";
const iso = (value: string | null) => (value ? new Date(value).toISOString() : null);
const view = (row: Row, now: Date): Import => ({
  id: row.id, source: row.source, baseUrl: row.base_url, publicKey: row.public_key, secretLast4: row.secret_last4, rules: row.rules,
  calls: Number(row.calls), feedback: Number(row.feedback), syncedTo: row.cursor.calls ?? null, lastSyncAt: iso(row.last_sync_at), lastError: row.last_error,
  syncing: !!row.lease_until && Date.parse(row.lease_until) > now.getTime(), createdBy: row.created_by, createdAt: iso(row.created_at)!,
});
/** The key's associated data: an import's secret decrypts only for its account. */
const aad = (accountId: string) => `import:${accountId}`;

/** Why a sync could not read the source, in one sentence for whoever set the import up. */
class SourceError extends Error {}

/** GETs `path` from the import's service as JSON, waiting out a rate limit a few times. */
async function get(base: string, auth: string, path: string, params: Record<string, string>, options: ImportOptions): Promise<{ data?: unknown[]; meta?: { cursor?: string | null } }> {
  const url = `${base}${path}?${new URLSearchParams(params)}`;
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    // A redirect could lead the keys to an address base_url was checked not to be.
    try { response = await (options.fetch ?? fetch)(url, { headers: { authorization: auth, accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(60_000) }); }
    catch (error) { throw new SourceError(`Langfuse at ${base} could not be reached: ${error instanceof Error ? error.message : String(error)}.`); }
    if (response.status === 429 && attempt < 3) {
      const wait = Math.min(Number(response.headers.get("retry-after") ?? 10) || 10, 60);
      await response.body?.cancel();
      await sleep(wait * 1000);
      continue;
    }
    if (response.status === 401 || response.status === 403) { await response.body?.cancel(); throw new SourceError(`Langfuse refused the keys (${response.status}): check the public and secret key are the project's, with read access.`); }
    if (!response.ok) throw new SourceError(`Langfuse answered ${response.status} to ${path}: ${(await response.text()).slice(0, 300)}`);
    const body: unknown = await response.json().catch(() => null);
    if (!body || typeof body !== "object") throw new SourceError(`Langfuse answered ${path} with something other than JSON.`);
    return body as { data?: unknown[] };
  }
}

/** Every page of a Langfuse list, by its cursor. */
async function* pages(base: string, auth: string, path: string, params: Record<string, string>, options: ImportOptions): AsyncGenerator<unknown[]> {
  let cursor: string | null | undefined;
  do {
    const page = await get(base, auth, path, cursor ? { ...params, cursor } : params, options);
    yield Array.isArray(page.data) ? page.data : [];
    // A page may hold nothing while a cursor says more follow.
    cursor = typeof page.meta?.cursor === "string" && page.meta.cursor ? page.meta.cursor : null;
  } while (cursor);
}

const basic = (publicKey: string, secret: string) => `Basic ${Buffer.from(`${publicKey}:${secret}`).toString("base64")}`;
const trimmed = (url: string) => url.trim().replace(/\/+$/, "").replace(/\/api\/public$/, "");

/** Why an import is refused, or null. */
function importProblem(input: { source: unknown; baseUrl: unknown; publicKey: unknown; secretKey: unknown; rules: unknown }, allowPrivate: boolean): string | null {
  if (!SOURCES.includes(input.source as Source)) return `source must be one of ${SOURCES.join(", ")}.`;
  if (typeof input.baseUrl !== "string") return "base_url must be the Langfuse address, such as https://cloud.langfuse.com, https://us.cloud.langfuse.com or a self-hosted one.";
  const url = endpointUrlProblem(trimmed(input.baseUrl), allowPrivate);
  if (url) return url.replace("baseUrl", "base_url").replace("as apiKey", "as secret_key");
  if (typeof input.publicKey !== "string" || !/^pk-lf-[\w-]+$/.test(input.publicKey.trim())) return "public_key must be the Langfuse project's public key, pk-lf-…";
  if (typeof input.secretKey !== "string" || !/^sk-lf-[\w-]+$/.test(input.secretKey.trim())) return "secret_key must be the Langfuse project's secret key, sk-lf-…; pass it from the environment, such as --secret-key \"$LANGFUSE_SECRET_KEY\", so it is not written in the chat.";
  return input.rules === undefined ? null : rulesProblem(input.rules);
}

/**
 * Adds an import to the project, or, for the same service and public key, replaces its secret key and
 * its rules. The keys are tried first. New rules make the next sync read the last 90 days again, so
 * calls already imported in them get their new tasks.
 */
export async function addImport(traces: Traces, scope: Scope, input: { source: unknown; baseUrl: unknown; publicKey: unknown; secretKey: unknown; rules?: unknown }, by: string, options: ImportOptions): Promise<Import | { error: string }> {
  const problem = importProblem({ ...input, rules: input.rules }, options.allowPrivate);
  if (problem) return { error: problem };
  const key = options.key();
  if (!key) return { error: "This server has no key-encryption key to keep the import's secret key with: set OPENMERIT_KEY_ENCRYPTION_KEY." };
  const base = trimmed(String(input.baseUrl)), publicKey = String(input.publicKey).trim(), secret = String(input.secretKey).trim();
  try { await get(base, basic(publicKey, secret), "/api/public/projects", {}, options); }
  catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
  const rules = input.rules === undefined ? null : JSON.stringify(input.rules);
  const [row] = await traces.database.query<Row>(`INSERT INTO openmerit.imports (id, account_id, project_id, source, base_url, public_key, sealed_secret, secret_last4, rules, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, coalesce($9::jsonb, '[]'::jsonb), $10)
    ON CONFLICT (account_id, project_id, source, base_url, public_key) DO UPDATE SET sealed_secret = excluded.sealed_secret, secret_last4 = excluded.secret_last4,
      rules = coalesce($9::jsonb, openmerit.imports.rules),
      cursor = CASE WHEN $9::jsonb IS NULL OR $9::jsonb = openmerit.imports.rules THEN openmerit.imports.cursor ELSE openmerit.imports.cursor - 'calls' END,
      last_error = NULL
    RETURNING ${COLUMNS}`,
  [`im_${randomBytes(9).toString("base64url")}`, scope.accountId, scope.projectId, input.source, base, publicKey, encryptKey(key, aad(scope.accountId), secret), secret.slice(-4), rules, by]);
  return view(row!, (options.now ?? (() => new Date()))());
}

/** Replaces an import's rules; the next sync reads the last 90 days again. Null when the project has no such import. */
export async function setImportRules(traces: Traces, scope: Scope, id: string, rules: unknown, options: Pick<ImportOptions, "now">): Promise<Import | { error: string } | null> {
  const problem = rulesProblem(rules);
  if (problem) return { error: problem };
  const [row] = await traces.database.query<Row>(`UPDATE openmerit.imports SET rules = $4::jsonb, cursor = CASE WHEN rules = $4::jsonb THEN cursor ELSE cursor - 'calls' END
    WHERE account_id = $1 AND project_id = $2 AND id = $3 RETURNING ${COLUMNS}`, [scope.accountId, scope.projectId, id, JSON.stringify(rules)]);
  return row ? view(row, (options.now ?? (() => new Date()))()) : null;
}

/** The project's imports, oldest first. */
export async function importsOf(traces: Traces, scope: Scope, now = new Date()): Promise<Import[]> {
  return (await traces.database.query<Row>(`SELECT ${COLUMNS} FROM openmerit.imports WHERE account_id = $1 AND project_id = $2 ORDER BY created_at, id`, [scope.accountId, scope.projectId])).map(row => view(row, now));
}

/** Deletes an import, or every import of a project or account; the calls it imported stay until their retention ends. */
export async function removeImports(traces: Traces, scope: { accountId: string; projectId?: string }, id?: string): Promise<number> {
  const params = [scope.accountId, ...(scope.projectId ? [scope.projectId] : []), ...(id ? [id] : [])];
  const where = ["account_id = $1", scope.projectId ? "project_id = $2" : "", id ? `id = $${params.length}` : ""].filter(Boolean).join(" AND ");
  return (await traces.database.query(`DELETE FROM openmerit.imports WHERE ${where} RETURNING id`, params)).length;
}

/** Thrown when a sync no longer holds its import, as after the import's rules changed or it was removed. */
class Released extends Error {}

/**
 * Syncs one import, unless another process holds it: reads its calls a week at a time, oldest first,
 * then its scores the same way, and records how far it got after each week, so a sync that stops
 * resumes there. It holds the import with a lease it renews on every page, and stops at the next page
 * once its import's rules change or the import is removed; new rules make the import due at once.
 * Returns the import afterwards, or null when another process holds it or it is gone.
 */
export async function syncImport(traces: Traces, id: string, options: ImportOptions): Promise<Import | null> {
  // Cursors and windows follow this clock; leases and due times the database's, which only orders syncs.
  const now = (options.now ?? (() => new Date()))(), key = options.key(), lease = randomBytes(9).toString("base64url");
  // The counts are the sync's own: a sync reads again the last hour the one before it read.
  const [row] = await traces.database.query<Row>(`UPDATE openmerit.imports SET lease = $2, lease_until = now() + interval '${LEASE}', calls = 0, feedback = 0
    WHERE id = $1 AND (lease_until IS NULL OR lease_until < now()) RETURNING ${COLUMNS}`, [id, lease]);
  if (!row) return null;
  const scope = { accountId: row.account_id, projectId: row.project_id }, cursor: Cursor = { ...row.cursor }, rules = JSON.stringify(row.rules);
  /** Renews the lease and records the cursor and counts, while the sync still holds the import under the rules it read. */
  const save = async (fields: { calls?: number; feedback?: number } = {}) => {
    const held = await traces.database.query(`UPDATE openmerit.imports SET cursor = $3::jsonb, calls = calls + $4, feedback = feedback + $5, lease_until = now() + interval '${LEASE}'
      WHERE id = $1 AND lease = $2 AND rules = $6::jsonb RETURNING id`, [id, lease, JSON.stringify(cursor), fields.calls ?? 0, fields.feedback ?? 0, rules]);
    if (!held.length) throw new Released();
  };
  let error: string | null = null, released = false;
  try {
    if (!key) throw new SourceError("This server has no key-encryption key, so it cannot read the import's secret key.");
    let secret: string;
    try { secret = decryptKey(key, aad(row.account_id), row.sealed_secret); }
    catch { throw new SourceError("The server can no longer read this import's secret key, as after its key-encryption key changed. Add the import again with its keys."); }
    const auth = basic(row.public_key, secret), oldest = now.getTime() - DEFAULT_RETENTION.contentDays * DAY_MS;
    const start = (at: string | undefined) => Math.max(oldest, at ? Date.parse(at) - OVERLAP_MS : oldest);
    const filter = JSON.stringify([{ type: "stringOptions", column: "type", operator: "any of", value: LANGFUSE_TYPES }]);
    for (let from = start(cursor.calls); from < now.getTime();) {
      const to = Math.min(from + WINDOW_MS, now.getTime());
      for await (const page of pages(row.base_url, auth, "/api/public/v2/observations", { fields: LANGFUSE_FIELDS, fromStartTime: new Date(from).toISOString(), toStartTime: new Date(to).toISOString(), filter, limit: "1000" }, options)) {
        // The check comes before the write, so a sync whose import is gone writes nothing more.
        await save();
        const spans = langfuseSpans(page, row.rules);
        if (!spans.length) continue;
        const { rejected } = await traces.store.write(scope, spans), refused = new Set(rejected.map(item => item.id));
        await save({ calls: spans.filter(span => span.attributes["gen_ai.operation.name"] !== "execute_tool" && !refused.has(span.id)).length });
      }
      cursor.calls = new Date(to).toISOString();
      await save();
      from = to;
    }
    for (let from = start(cursor.scores); from < now.getTime();) {
      const to = Math.min(from + WINDOW_MS, now.getTime());
      for await (const page of pages(row.base_url, auth, "/api/public/v3/scores", { fields: "details,subject,annotation", fromTimestamp: new Date(from).toISOString(), toTimestamp: new Date(to).toISOString(), limit: "100" }, options)) {
        await save();
        const items = langfuseFeedback(page);
        if (items.length) await save({ feedback: (await traces.store.addFeedback(scope, items)).stored });
      }
      cursor.scores = new Date(to).toISOString();
      await save();
      from = to;
    }
  } catch (caught) {
    if (caught instanceof Released) released = true;
    else {
      error = caught instanceof SourceError ? caught.message : `The sync failed: ${caught instanceof Error ? caught.message : String(caught)}`;
      if (!(caught instanceof SourceError)) console.error(`Syncing import ${id} failed:`, caught);
    }
  }
  // A sync stopped by new rules leaves the import due, so the next check syncs it under them.
  const [after] = await traces.database.query<Row>(`UPDATE openmerit.imports SET lease = NULL, lease_until = NULL,
      last_sync_at = CASE WHEN $3 THEN NULL ELSE $4::timestamptz END, last_error = CASE WHEN $3 THEN last_error ELSE $5 END
    WHERE id = $1 AND lease = $2 RETURNING ${COLUMNS}`, [id, lease, released, now.toISOString(), error]);
  if (after) return view(after, now);
  return released ? (await traces.database.query<Row>(`SELECT ${COLUMNS} FROM openmerit.imports WHERE id = $1`, [id])).map(item => view(item, now))[0] ?? null : null;
}

/** Syncs every import that is due, one after another. */
export async function syncDue(traces: Traces, options: ImportOptions): Promise<void> {
  const due = await traces.database.query<{ id: string }>(`SELECT id FROM openmerit.imports WHERE (last_sync_at IS NULL OR last_sync_at < now() - interval '${SYNC_EVERY_MS / 60_000} minutes')
    AND (lease_until IS NULL OR lease_until < now()) ORDER BY last_sync_at NULLS FIRST`);
  for (const { id } of due) await syncImport(traces, id, options);
}

/** Checks for due imports now and every few minutes, without overlapping itself. */
export function scheduleImports(traces: Traces, options: ImportOptions): void {
  let running = false;
  const tick = () => {
    if (running) return;
    running = true;
    syncDue(traces, options).catch((error: unknown) => console.error("Syncing imports failed:", error)).finally(() => { running = false; });
  };
  tick();
  setInterval(tick, TICK_MS).unref();
}

// The openmerit_import tool (`openmerit import`).

interface Result { text: string; data: Record<string, unknown>; isError?: boolean }
/** How long the tool waits for a sync before answering that it carries on. */
const WAIT_MS = 45_000;
const clip = (value: string, length: number) => (value.length > length ? `${value.slice(0, length - 1)}…` : value);
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** A sync, or null once `ms` pass first; the sync carries on either way. */
const within = <T>(work: Promise<T>, ms: number) => Promise.race([work, sleep(ms, null, { ref: false })]);

function line(item: Import): string {
  const status = item.syncing ? "syncing now" : item.lastSyncAt ? `last synced ${item.lastSyncAt}` : "not synced yet";
  return `- ${item.source} ${item.baseUrl}, key ${item.publicKey} [${item.id}]: the ${item.syncing ? "current" : "last"} sync read ${item.calls} call${item.calls === 1 ? "" : "s"} and ${item.feedback} feedback, all read up to ${item.syncedTo ?? "nothing yet"}, ${status}; ${item.rules.length} rule${item.rules.length === 1 ? "" : "s"}${item.lastError ? `\n  Last sync failed: ${item.lastError}` : ""}`;
}

/** The project's calls with no task in the last week, by system prompt, each with what a rule could match. */
async function unassigned(traces: Traces, scope: Scope, now: Date) {
  const groups = await traces.store.unassigned(scope, { from: new Date(now.getTime() - 7 * DAY_MS).toISOString(), to: new Date(now.getTime() + 60_000).toISOString() });
  return Promise.all(groups.map(async group => {
    const call = group.latest[0] ? await traces.store.span(scope, group.latest[0]) : null;
    const attributes: Record<string, unknown> = call ? call.attributes as unknown as Record<string, unknown> : {};
    const instructions = Array.isArray(group.instructions) ? group.instructions.map(part => (plain(part) && typeof part.content === "string" ? part.content : "")).join(" ") : "";
    const tags = attributes["langfuse.trace.tags"];
    return {
      calls: group.calls, latest: group.latest, system: clip(instructions.replace(/\s+/g, " ").trim(), 200),
      name: attributes["langfuse.observation.name"] ?? null, traceName: attributes["langfuse.trace.name"] ?? null, tags: Array.isArray(tags) ? tags : [],
      metadata: attributes["langfuse.observation.metadata"] ?? null, model: attributes["gen_ai.request.model"] ?? null,
    };
  }));
}

export async function importTool(traces: Traces, scope: Scope, project: string, args: Record<string, unknown>, by: string, options: ImportOptions): Promise<Result> {
  const now = (options.now ?? (() => new Date()))();
  const id = typeof args.id === "string" ? args.id : undefined;
  const known = id ? (await importsOf(traces, scope, now)).find(item => item.id === id) : undefined;
  if (id && !known) return { text: `No import ${id} in ${project}. openmerit_import without arguments lists them.`, data: {}, isError: true };
  if (args.remove === true) {
    if (!id) return { text: "remove needs the import's id.", data: {}, isError: true };
    await removeImports(traces, scope, id);
    return { text: `Removed the import ${id}. The calls it imported stay until their retention ends.`, data: { removed: id } };
  }
  let changed: Import | undefined;
  if (args.source !== undefined) {
    const added = await addImport(traces, scope, { source: args.source, baseUrl: args.base_url, publicKey: args.public_key, secretKey: args.secret_key, rules: args.rules }, by, options);
    if ("error" in added) return { text: added.error, data: {}, isError: true };
    changed = added;
  } else if (id && args.rules !== undefined) {
    const updated = await setImportRules(traces, scope, id, args.rules, options);
    if (!updated || "error" in updated) return { text: updated?.error ?? `No import ${id} in ${project}.`, data: {}, isError: true };
    changed = updated;
  }
  // A new import, or one whose rules changed, syncs now; so does one asked to.
  let note = "";
  const target = changed ?? (args.sync === true ? known : undefined);
  if (args.sync === true && !target) return { text: "sync needs the import's id.", data: {}, isError: true };
  if (target) {
    const synced = await within(syncImport(traces, target.id, options), WAIT_MS);
    note = synced ? (synced.lastError ? `The sync failed: ${synced.lastError}` : `Synced ${target.id}.`) : changed && target.syncing ? `${target.id} was syncing under its old rules; it syncs again under the new ones within five minutes.` : `${target.id} is still syncing; call openmerit_import again to see how far it got.`;
  }
  const imports = await importsOf(traces, scope, now), groups = await unassigned(traces, scope, now);
  const listing = imports.length ? `${project}'s imports:\n${imports.map(line).join("\n")}` : `${project} has no imports. Add one with source, base_url, public_key and secret_key.`;
  const untasked = groups.length ? `\nCalls in the last 7 days with no task, by system prompt; give each group a task with a rule on its name, traceName, tag or metadata:\n${groups.map(group => [
    `- ${group.calls} call${group.calls === 1 ? "" : "s"}${group.model ? ` to ${String(group.model)}` : ""}: name ${JSON.stringify(group.name)}, traceName ${JSON.stringify(group.traceName)}, tags ${JSON.stringify(group.tags)}`,
    group.metadata ? `, metadata ${JSON.stringify(group.metadata)}` : "", `\n  System: ${group.system ? `"${group.system}"` : "(none)"} [latest call ${group.latest[0] ?? ""}]`,
  ].join("")).join("\n")}` : "";
  return { text: [note, listing, untasked].filter(Boolean).join("\n"), data: { imports, unassigned: groups } };
}
