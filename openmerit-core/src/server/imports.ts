// Imports: a project's calls and scores copied from Langfuse or Braintrust into the trace store, on a
// recurring sync. Each import keeps the service's address, its key (sealed with the server's
// key-encryption key, as endpoint keys are), the rules that give imported calls their tasks, and how
// far it has read. The first sync reads back as far as content is kept; each later one reads what
// changed since, and again what started in the hour before the last sync, since a service can make a
// call readable some minutes after it starts. Anything read twice replaces itself. Every server
// process syncs, so an import is leased to one at a time.
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { decryptKey, encryptKey, endpointUrlProblem } from "./keys.ts";
import { braintrustFeedback, braintrustSpans, LANGFUSE_FIELDS, LANGFUSE_TYPES, langfuseFeedback, langfuseSpans, rulesProblem, type BraintrustEvent, type TaskRule } from "../traces/imports.ts";
import { DEFAULT_RETENTION, type Scope } from "../traces/store.ts";
import type { Feedback, StoredSpan } from "../traces/types.ts";
import type { Traces } from "./ingest.ts";
import { hasPlan, unpaid } from "./trace-limits.ts";

export const SOURCES = ["langfuse", "braintrust"] as const;
export type Source = (typeof SOURCES)[number];
const NAMES: Record<Source, string> = { langfuse: "Langfuse", braintrust: "Braintrust" };
const BRAINTRUST_API = "https://api.braintrust.dev";

// public_key holds what names the source's project with the secret key: Langfuse's public key, or
// Braintrust's project ID.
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
/** How much of Langfuse a sync reads before it records how far it got: few requests, since Langfuse Cloud limits them. */
const WINDOW_MS = 7 * DAY_MS;
/** How far before the last sync the next one reads again. */
const OVERLAP_MS = 60 * 60_000;
/** Rows per Braintrust query; a page of whole transactions can hold more. */
const BRAINTRUST_PAGE = 200;
/** How long a sync holds its import before another process may take it over; renewed as it goes. */
const LEASE = "15 minutes";

/** What an import needs from the server: its key-encryption key, and whether a private address may be read. */
/** `plan`: the plan page when a sync needs the account to have an active plan (hosted), else null or absent. */
export interface ImportOptions { key: () => Buffer | null; allowPrivate: boolean; plan?: string | null; fetch?: typeof fetch; now?: () => Date }

/** An import as it is listed: never its secret key. */
export interface Import {
  id: string; source: Source; baseUrl: string;
  /** Langfuse's public key, for a Langfuse import. */
  publicKey: string | null;
  /** Braintrust's project ID, for a Braintrust import. */
  sourceProject: string | null;
  secretLast4: string; rules: TaskRule[];
  calls: number; feedback: number; syncedTo: string | null; lastSyncAt: string | null; lastError: string | null; syncing: boolean; createdBy: string; createdAt: string;
}
interface Row {
  id: string; account_id: string; project_id: string; source: Source; base_url: string; public_key: string; sealed_secret: string; secret_last4: string; rules: TaskRule[];
  cursor: Cursor; calls: string | number; feedback: string | number; last_sync_at: string | null; last_error: string | null; lease_until: string | null; created_by: string; created_at: string;
}
/**
 * How far an import has read. Langfuse: the end of the last window of calls, and of scores, it read whole.
 * Braintrust: the last transaction it read whole (xact), the one the last sync that finished started
 * from (settled), and when that sync ran (calls). Rules only change calls, so new rules keep Langfuse's scores.
 */
interface Cursor { calls?: string; scores?: string; xact?: string; settled?: string }

const COLUMNS = "id, account_id, project_id, source, base_url, public_key, sealed_secret, secret_last4, rules, cursor, calls, feedback, last_sync_at::text, last_error, lease_until::text, created_by, created_at::text";
const iso = (value: string | null) => (value ? new Date(value).toISOString() : null);
const view = (row: Row, now: Date): Import => ({
  id: row.id, source: row.source, baseUrl: row.base_url, publicKey: row.source === "langfuse" ? row.public_key : null, sourceProject: row.source === "braintrust" ? row.public_key : null,
  secretLast4: row.secret_last4, rules: row.rules,
  calls: Number(row.calls), feedback: Number(row.feedback), syncedTo: row.cursor.calls ?? null, lastSyncAt: iso(row.last_sync_at), lastError: row.last_error,
  syncing: !!row.lease_until && Date.parse(row.lease_until) > now.getTime(), createdBy: row.created_by, createdAt: iso(row.created_at)!,
});
/** The key's associated data: an import's secret decrypts only for its account. */
const aad = (accountId: string) => `import:${accountId}`;
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Why a sync could not read the source, in one sentence for whoever set the import up. */
class SourceError extends Error {}

/** A JSON request to the import's service, waiting out a rate limit a few times. */
async function request(source: Source, url: string, auth: string, body: unknown, options: ImportOptions): Promise<{ json: Record<string, unknown>; headers: Headers }> {
  const name = NAMES[source], path = new URL(url).pathname;
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    const init: RequestInit = body === undefined ? { headers: { authorization: auth, accept: "application/json" } }
      : { method: "POST", headers: { authorization: auth, accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(body) };
    // A redirect could lead the key to an address base_url was checked not to be, so it is followed here, without the key.
    try {
      response = await (options.fetch ?? fetch)(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(60_000) });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location"), target = location ? new URL(location, url).toString() : "";
        await response.body?.cancel();
        // Braintrust's hosted service sends a large result as a redirect to a stored copy.
        if (!target || endpointUrlProblem(target, options.allowPrivate)) throw new SourceError(`${name} redirected ${path} to an address the server does not follow.`);
        response = await (options.fetch ?? fetch)(target, { redirect: "error", signal: AbortSignal.timeout(60_000) });
      }
    } catch (error) {
      if (error instanceof SourceError) throw error;
      throw new SourceError(`${name} at ${new URL(url).origin} could not be reached: ${error instanceof Error ? error.message : String(error)}.`);
    }
    if (response.status === 429 && attempt < 3) {
      const wait = Math.min(Number(response.headers.get("retry-after") ?? 10) || 10, 60);
      await response.body?.cancel();
      await sleep(wait * 1000);
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel();
      throw new SourceError(source === "langfuse" ? `Langfuse refused the keys (${response.status}): check the public and secret key are the project's, with read access.`
        : `Braintrust refused the API key (${response.status}): check it is a key of the organization the project is in, with read access to its logs.`);
    }
    if (!response.ok) throw new SourceError(`${name} answered ${response.status} to ${path}: ${(await response.text()).slice(0, 300)}`);
    const json: unknown = await response.json().catch(() => null);
    if (!plain(json)) throw new SourceError(`${name} answered ${path} with something other than JSON.`);
    return { json, headers: response.headers };
  }
}

/** Every page of a Langfuse list, by its cursor. */
async function* pages(base: string, auth: string, path: string, params: Record<string, string>, options: ImportOptions): AsyncGenerator<unknown[]> {
  let cursor: string | null = null;
  do {
    const { json } = await request("langfuse", `${base}${path}?${new URLSearchParams(cursor ? { ...params, cursor } : params)}`, auth, undefined, options);
    yield Array.isArray(json.data) ? json.data : [];
    // A page may hold nothing while a cursor says more follow.
    const meta = plain(json.meta) ? json.meta : {};
    cursor = typeof meta.cursor === "string" && meta.cursor ? meta.cursor : null;
  } while (cursor);
}

const basic = (publicKey: string, secret: string) => `Basic ${Buffer.from(`${publicKey}:${secret}`).toString("base64")}`;
const authOf = (source: Source, publicKey: string, secret: string) => (source === "langfuse" ? basic(publicKey, secret) : `Bearer ${secret}`);
const trimmed = (url: string) => url.trim().replace(/\/+$/, "").replace(/\/api\/public$/, "").replace(/\/v1$/, "");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What a new import names: the service, its address, its project and its secret key. */
interface ImportInput { source: unknown; baseUrl?: unknown; publicKey?: unknown; sourceProject?: unknown; secretKey: unknown; rules?: unknown }

/** Why an import is refused, or null. */
function importProblem(input: ImportInput, allowPrivate: boolean): string | null {
  if (!SOURCES.includes(input.source as Source)) return `source must be one of ${SOURCES.join(", ")}.`;
  const braintrust = input.source === "braintrust";
  if (typeof input.baseUrl !== "string" && !(braintrust && input.baseUrl === undefined)) {
    return braintrust ? "base_url must be Braintrust's API address, https://api.braintrust.dev unless the organization runs its own data plane." : "base_url must be the Langfuse address, such as https://cloud.langfuse.com, https://us.cloud.langfuse.com or a self-hosted one.";
  }
  const url = endpointUrlProblem(trimmed(typeof input.baseUrl === "string" ? input.baseUrl : BRAINTRUST_API), allowPrivate);
  if (url) return url.replace("baseUrl", "base_url").replace("as apiKey", "as secret_key");
  if (braintrust) {
    if (typeof input.sourceProject !== "string" || !input.sourceProject.trim() || input.sourceProject.length > 200) return "source_project must be the Braintrust project's name or ID.";
    if (typeof input.secretKey !== "string" || !/^\S{16,}$/.test(input.secretKey.trim())) return "secret_key must be a Braintrust API key; pass it from the environment, such as --secret-key \"$BRAINTRUST_API_KEY\", so it is not written in the chat.";
  } else {
    if (typeof input.publicKey !== "string" || !/^pk-lf-[\w-]+$/.test(input.publicKey.trim())) return "public_key must be the Langfuse project's public key, pk-lf-…";
    if (typeof input.secretKey !== "string" || !/^sk-lf-[\w-]+$/.test(input.secretKey.trim())) return "secret_key must be the Langfuse project's secret key, sk-lf-…; pass it from the environment, such as --secret-key \"$LANGFUSE_SECRET_KEY\", so it is not written in the chat.";
  }
  return input.rules === undefined ? null : rulesProblem(input.rules);
}

/** Checks the keys against the service, and returns what names its project with them: Langfuse's public key, or Braintrust's project ID. */
async function check(source: Source, base: string, input: ImportInput, secret: string, options: ImportOptions): Promise<string> {
  if (source === "langfuse") {
    const publicKey = String(input.publicKey).trim();
    await request(source, `${base}/api/public/projects`, basic(publicKey, secret), undefined, options);
    return publicKey;
  }
  const named = String(input.sourceProject).trim();
  const url = UUID.test(named) ? `${base}/v1/project/${named.toLowerCase()}` : `${base}/v1/project?${new URLSearchParams({ project_name: named })}`;
  const { json } = await request(source, url, `Bearer ${secret}`, undefined, options);
  const found = UUID.test(named) ? json : Array.isArray(json.objects) ? json.objects.find(item => plain(item) && item.name === named) : undefined;
  const id = plain(found) && typeof found.id === "string" && UUID.test(found.id) ? found.id : null;
  if (!id) throw new SourceError(`The Braintrust API key's organization has no project ${named}.`);
  return id;
}

/**
 * Adds an import to the project, or, for the same service and project, replaces its secret key and
 * its rules. The keys are tried first. New rules make the next sync read the last 90 days again, so
 * calls already imported in them get their new tasks.
 */
export async function addImport(traces: Traces, scope: Scope, input: ImportInput, by: string, options: ImportOptions): Promise<Import | { error: string }> {
  const problem = importProblem(input, options.allowPrivate);
  if (problem) return { error: problem };
  const key = options.key();
  if (!key) return { error: "This server has no key-encryption key to keep the import's secret key with: set OPENMERIT_KEY_ENCRYPTION_KEY." };
  const source = input.source as Source, base = trimmed(typeof input.baseUrl === "string" ? input.baseUrl : BRAINTRUST_API), secret = String(input.secretKey).trim();
  let account: string;
  try { account = await check(source, base, input, secret, options); }
  catch (error) { return { error: error instanceof Error ? error.message : String(error) }; }
  const rules = input.rules === undefined ? null : JSON.stringify(input.rules);
  const [row] = await traces.database.query<Row>(`INSERT INTO openmerit.imports (id, account_id, project_id, source, base_url, public_key, sealed_secret, secret_last4, rules, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, coalesce($9::jsonb, '[]'::jsonb), $10)
    ON CONFLICT (account_id, project_id, source, base_url, public_key) DO UPDATE SET sealed_secret = excluded.sealed_secret, secret_last4 = excluded.secret_last4,
      rules = coalesce($9::jsonb, openmerit.imports.rules),
      cursor = CASE WHEN $9::jsonb IS NULL OR $9::jsonb = openmerit.imports.rules THEN openmerit.imports.cursor ELSE openmerit.imports.cursor - 'calls' - 'xact' - 'settled' END,
      last_error = NULL
    RETURNING ${COLUMNS}`,
  [`im_${randomBytes(9).toString("base64url")}`, scope.accountId, scope.projectId, source, base, account, encryptKey(key, aad(scope.accountId), secret), secret.slice(-4), rules, by]);
  return view(row!, (options.now ?? (() => new Date()))());
}

/** Replaces an import's rules; the next sync reads the last 90 days again. Null when the project has no such import. */
export async function setImportRules(traces: Traces, scope: Scope, id: string, rules: unknown, options: Pick<ImportOptions, "now">): Promise<Import | { error: string } | null> {
  const problem = rulesProblem(rules);
  if (problem) return { error: problem };
  const [row] = await traces.database.query<Row>(`UPDATE openmerit.imports SET rules = $4::jsonb, cursor = CASE WHEN rules = $4::jsonb THEN cursor ELSE cursor - 'calls' - 'xact' - 'settled' END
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

/** What a source's reader works with during one sync. */
interface Sync {
  row: Row; auth: string; cursor: Cursor; options: ImportOptions; now: Date;
  /** The oldest time content is kept from. */
  oldest: number;
  /** Renews the lease and records the cursor; throws Released once the sync no longer holds its import. Call it before each write. */
  save(): Promise<void>;
  /** Stores spans and counts the calls among them. */
  write(spans: StoredSpan[]): Promise<void>;
  feedback(items: Feedback[]): Promise<void>;
}

/** Langfuse: calls a week at a time, oldest first, then scores the same way, each window recorded once read whole. */
async function readLangfuse(sync: Sync): Promise<void> {
  const { row, auth, cursor, options, now, oldest } = sync;
  const start = (at: string | undefined) => Math.max(oldest, at ? Date.parse(at) - OVERLAP_MS : oldest);
  const filter = JSON.stringify([{ type: "stringOptions", column: "type", operator: "any of", value: LANGFUSE_TYPES }]);
  for (let from = start(cursor.calls); from < now.getTime();) {
    const to = Math.min(from + WINDOW_MS, now.getTime());
    for await (const page of pages(row.base_url, auth, "/api/public/v2/observations", { fields: LANGFUSE_FIELDS, fromStartTime: new Date(from).toISOString(), toStartTime: new Date(to).toISOString(), filter, limit: "1000" }, options)) {
      // The check comes before the write, so a sync whose import is gone writes nothing more.
      await sync.save();
      await sync.write(langfuseSpans(page, row.rules));
    }
    cursor.calls = new Date(to).toISOString();
    await sync.save();
    from = to;
  }
  for (let from = start(cursor.scores); from < now.getTime();) {
    const to = Math.min(from + WINDOW_MS, now.getTime());
    for await (const page of pages(row.base_url, auth, "/api/public/v3/scores", { fields: "details,subject,annotation", fromTimestamp: new Date(from).toISOString(), toTimestamp: new Date(to).toISOString(), limit: "100" }, options)) {
      await sync.save();
      await sync.feedback(langfuseFeedback(page));
    }
    cursor.scores = new Date(to).toISOString();
    await sync.save();
    from = to;
  }
}

const DIGITS = /^\d+$/, TOKEN = /^[\w\-+/=]+$/;
/** The later of two Braintrust transaction IDs, which are integers longer than a double holds. */
const later = (a: string | undefined, b: string) => (a === undefined || BigInt(b) > BigInt(a) ? b : a);

/**
 * Braintrust: every span its project's logs changed since the last finished sync started reading,
 * oldest transaction first, which holds each span once at its latest, scores and comments added since
 * included; and again every span created in the hour before that sync. Each page is
 * whole transactions, so the last one it holds is recorded once it is stored.
 */
async function readBraintrust(sync: Sync): Promise<void> {
  const { row, auth, cursor, options, now, oldest } = sync;
  const project = row.public_key;
  if (!UUID.test(project)) throw new SourceError("This Braintrust import names no project ID. Add it again with its project.");
  const btql = (query: string) => request("braintrust", `${row.base_url}/btql`, auth, { query, fmt: "json" }, options);
  // From where the last finished sync started, so a change made visible after a later transaction was read is read on the next sync.
  const start = cursor.xact, settled = cursor.settled ?? cursor.xact;
  const xact = settled && DIGITS.test(settled) ? settled : undefined, since = cursor.calls ? Math.max(oldest, Date.parse(cursor.calls) - OVERLAP_MS) : undefined;
  const changed = xact === undefined ? "" : ` AND (_xact_id > '${xact}'${since === undefined ? "" : ` OR created >= '${new Date(since).toISOString()}'`})`;
  const where = `created >= '${new Date(oldest).toISOString()}'${changed}`;
  for (let page: string | null = null; ;) {
    await sync.save();
    const { json, headers } = await btql(`SELECT * FROM project_logs('${project}', shape => 'spans') WHERE ${where} ORDER BY _xact_id ASC LIMIT ${BRAINTRUST_PAGE}${page ? ` OFFSET '${page}'` : ""}`);
    const events = (Array.isArray(json.data) ? json.data : []).filter(plain) as BraintrustEvent[];
    // A run's root span holds its name, tags and metadata for the rules; it may be in another page, or unchanged.
    const roots = new Map<string, BraintrustEvent>();
    for (const event of events) if (event.is_root === true && typeof event.root_span_id === "string") roots.set(event.root_span_id, event);
    const missing = [...new Set(events.flatMap(event => (typeof event.root_span_id === "string" && !roots.has(event.root_span_id) && /^[\w-]+$/.test(event.root_span_id) ? [event.root_span_id] : [])))];
    for (let at = 0; at < missing.length; at += 100) {
      const found = await btql(`SELECT * FROM project_logs('${project}', shape => 'spans') WHERE created >= '${new Date(oldest - DAY_MS).toISOString()}' AND is_root = true AND root_span_id IN (${missing.slice(at, at + 100).map(id => `'${id}'`).join(", ")}) LIMIT 1000`);
      for (const root of Array.isArray(found.json.data) ? found.json.data.filter(plain) : []) if (typeof root.root_span_id === "string") roots.set(root.root_span_id, root);
    }
    await sync.save();
    await sync.write(braintrustSpans(events, roots, row.rules));
    await sync.feedback(braintrustFeedback(events));
    for (const event of events) if (typeof event._xact_id === "string" && DIGITS.test(event._xact_id)) cursor.xact = later(cursor.xact, event._xact_id);
    await sync.save();
    // A large result is a redirect to a stored copy, whose cursor is in its own header.
    const next = typeof json.cursor === "string" && json.cursor ? json.cursor : headers.get("x-amz-meta-bt_cursor") ?? headers.get("x-bt-cursor");
    if (!next) break;
    if (!TOKEN.test(next)) throw new SourceError("Braintrust answered with a cursor the server does not read.");
    page = next;
  }
  cursor.calls = now.toISOString();
  if (start !== undefined) cursor.settled = start;
  await sync.save();
}

/**
 * Syncs one import, unless another process holds it, and records how far it got as it goes, so a sync
 * that stops resumes there. It holds the import with a lease it renews on every page, and stops at the
 * next page once its import's rules change or the import is removed; new rules make the import due at
 * once. Returns the import afterwards, or null when another process holds it or it is gone.
 */
export async function syncImport(traces: Traces, id: string, options: ImportOptions): Promise<Import | null> {
  // Cursors and windows follow this clock; leases and due times the database's, which only orders syncs.
  const now = (options.now ?? (() => new Date()))(), key = options.key(), lease = randomBytes(9).toString("base64url");
  // The counts are the sync's own: a sync reads again the last hour the one before it read.
  const [row] = await traces.database.query<Row>(`UPDATE openmerit.imports SET lease = $2, lease_until = now() + interval '${LEASE}', calls = 0, feedback = 0
    WHERE id = $1 AND (lease_until IS NULL OR lease_until < now()) RETURNING ${COLUMNS}`, [id, lease]);
  if (!row) return null;
  const scope = { accountId: row.account_id, projectId: row.project_id }, cursor: Cursor = { ...row.cursor }, rules = JSON.stringify(row.rules);
  const counts = { calls: 0, feedback: 0 };
  /** Renews the lease and records the cursor and counts, while the sync still holds the import under the rules it read. */
  const save = async () => {
    const held = await traces.database.query(`UPDATE openmerit.imports SET cursor = $3::jsonb, calls = calls + $4, feedback = feedback + $5, lease_until = now() + interval '${LEASE}'
      WHERE id = $1 AND lease = $2 AND rules = $6::jsonb RETURNING id`, [id, lease, JSON.stringify(cursor), counts.calls, counts.feedback, rules]);
    if (!held.length) throw new Released();
    counts.calls = 0; counts.feedback = 0;
  };
  // unpaid: the account has no plan recorded; the import stays due, so the next check syncs it once the plan is.
  let error: string | null = null, released = false, unpaidAccount = false;
  try {
    if (options.plan && !(await hasPlan(traces.database, row.account_id))) { unpaidAccount = true; throw new SourceError(unpaid(options.plan)); }
    if (!key) throw new SourceError("This server has no key-encryption key, so it cannot read the import's secret key.");
    let secret: string;
    try { secret = decryptKey(key, aad(row.account_id), row.sealed_secret); }
    catch { throw new SourceError("The server can no longer read this import's secret key, as after its key-encryption key changed. Add the import again with its keys."); }
    const sync: Sync = {
      row, auth: authOf(row.source, row.public_key, secret), cursor, options, now, oldest: now.getTime() - DEFAULT_RETENTION.contentDays * DAY_MS, save,
      async write(spans) {
        if (!spans.length) return;
        const { rejected } = await traces.store.write(scope, spans), refused = new Set(rejected.map(item => item.id));
        counts.calls += spans.filter(span => span.attributes["gen_ai.operation.name"] !== "execute_tool" && !refused.has(span.id)).length;
      },
      async feedback(items) { if (items.length) counts.feedback += (await traces.store.addFeedback(scope, items)).stored; },
    };
    await (row.source === "braintrust" ? readBraintrust(sync) : readLangfuse(sync));
  } catch (caught) {
    if (caught instanceof Released) released = true;
    else {
      error = caught instanceof SourceError ? caught.message : `The sync failed: ${caught instanceof Error ? caught.message : String(caught)}`;
      if (!(caught instanceof SourceError)) console.error(`Syncing import ${id} failed:`, caught);
    }
  }
  // A sync stopped by new rules leaves the import due, so the next check syncs it under them.
  // What was written since the last save still counts, as when a page's write is followed by a failed request.
  const [after] = await traces.database.query<Row>(`UPDATE openmerit.imports SET lease = NULL, lease_until = NULL, calls = calls + $6, feedback = feedback + $7,
      last_sync_at = CASE WHEN $3 THEN NULL WHEN $8 THEN last_sync_at ELSE $4::timestamptz END, last_error = CASE WHEN $3 THEN last_error ELSE $5 END
    WHERE id = $1 AND lease = $2 RETURNING ${COLUMNS}`, [id, lease, released, now.toISOString(), error, counts.calls, counts.feedback, unpaidAccount]);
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

/** A sync, or null once `ms` pass first; the sync carries on either way. */
const within = <T>(work: Promise<T>, ms: number) => Promise.race([work, sleep(ms, null, { ref: false })]);

function line(item: Import): string {
  const status = item.syncing ? "syncing now" : item.lastSyncAt ? `last synced ${item.lastSyncAt}` : "not synced yet";
  return `- ${item.source} ${item.baseUrl}, ${item.publicKey ? `key ${item.publicKey}` : `project ${item.sourceProject}`} [${item.id}]: the ${item.syncing ? "current" : "last"} sync read ${item.calls} call${item.calls === 1 ? "" : "s"} and ${item.feedback} feedback, all read up to ${item.syncedTo ?? "nothing yet"}, ${status}; ${item.rules.length} rule${item.rules.length === 1 ? "" : "s"}${item.lastError ? `\n  Last sync failed: ${item.lastError}` : ""}`;
}

/** The project's calls with no task in the last week, by system prompt, each with what a rule could match. */
async function unassigned(traces: Traces, scope: Scope, now: Date) {
  const groups = await traces.store.unassigned(scope, { from: new Date(now.getTime() - 7 * DAY_MS).toISOString(), to: new Date(now.getTime() + 60_000).toISOString() });
  return Promise.all(groups.map(async group => {
    const call = group.latest[0] ? await traces.store.span(scope, group.latest[0]) : null;
    const attributes: Record<string, unknown> = call ? call.attributes as unknown as Record<string, unknown> : {};
    const instructions = Array.isArray(group.instructions) ? group.instructions.map(part => (plain(part) && typeof part.content === "string" ? part.content : "")).join(" ") : "";
    // What each source recorded for the call, as its import keeps it.
    const pick = (...keys: string[]) => keys.map(key => attributes[key]).find(value => value !== undefined) ?? null;
    const tags = pick("langfuse.trace.tags", "braintrust.tags");
    return {
      calls: group.calls, latest: group.latest, system: clip(instructions.replace(/\s+/g, " ").trim(), 200),
      name: pick("langfuse.observation.name", "braintrust.span.name"), traceName: pick("langfuse.trace.name", "braintrust.root.name"), tags: Array.isArray(tags) ? tags : [],
      metadata: pick("langfuse.observation.metadata", "braintrust.app_metadata"), model: attributes["gen_ai.request.model"] ?? null,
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
    const added = await addImport(traces, scope, { source: args.source, baseUrl: args.base_url, publicKey: args.public_key, sourceProject: args.source_project, secretKey: args.secret_key, rules: args.rules }, by, options);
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
  const listing = imports.length ? `${project}'s imports:\n${imports.map(line).join("\n")}` : `${project} has no imports. Add one from Langfuse with source, base_url, public_key and secret_key, or from Braintrust with source, source_project and secret_key.`;
  const untasked = groups.length ? `\nCalls in the last 7 days with no task, by system prompt; give each group a task with a rule on its name, traceName, tag or metadata:\n${groups.map(group => [
    `- ${group.calls} call${group.calls === 1 ? "" : "s"}${group.model ? ` to ${String(group.model)}` : ""}: name ${JSON.stringify(group.name)}, traceName ${JSON.stringify(group.traceName)}, tags ${JSON.stringify(group.tags)}`,
    group.metadata ? `, metadata ${JSON.stringify(group.metadata)}` : "", `\n  System: ${group.system ? `"${group.system}"` : "(none)"} [latest call ${group.latest[0] ?? ""}]`,
  ].join("")).join("\n")}` : "";
  return { text: [note, listing, untasked].filter(Boolean).join("\n"), data: { imports, unassigned: groups } };
}
