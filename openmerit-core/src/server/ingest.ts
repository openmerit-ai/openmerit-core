// The OTLP endpoint, /api/otlp/v1/traces, where an application's OpenTelemetry exporter sends its spans
// (OTEL_EXPORTER_OTLP_ENDPOINT=<server>/api/otlp), and the project ingest keys it takes. A key names
// one account and project, and only its SHA-256 is stored, beside the traces, in the trace store's
// database (config.traces). The store opens on first use, so a server that never takes traces never
// starts PGlite.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { bearer } from "./auth.ts";
import type { Config } from "./config.ts";
import { IMPORT_SCHEMA, scheduleImports, type ImportOptions } from "./imports.ts";
import { ingestKeyHash, newIngestKey } from "./keys.ts";
import { callsToday, countCalls, LIMITS_SCHEMA, traceLimits, unpaid, untilTomorrow, type TraceLimits } from "./trace-limits.ts";
import { otlpResponse, readOtlp, storedSpans } from "../traces/otlp.ts";
import { pglite, postgres, traceStore, type Database, type Rejected, type Scope, type TraceStore } from "../traces/store.ts";
import type { Feedback } from "../traces/types.ts";

export interface Traces { store: TraceStore; database: Database }
/** Opens the trace store once and returns it on every later call; a failed open is tried again on the next. */
export type OpenTraces = () => Promise<Traces>;

/**
 * The largest request the endpoint reads, before and after gzip. Reading a protobuf request takes about
 * 19 times its size in memory, so this bounds the work of one request near 150 MB. The app's serve()
 * still receives a whole body before any route sees it; the ingest process drops a body past this size
 * before answering 413.
 */
export const MAX_OTLP_BYTES = 8 * 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;

const KEYS = [
  `CREATE TABLE IF NOT EXISTS openmerit.ingest_keys (
    hash text PRIMARY KEY, id text NOT NULL UNIQUE, account_id text NOT NULL, project_id text NOT NULL,
    name text NOT NULL, last4 text NOT NULL, created_by text NOT NULL, created_at timestamptz NOT NULL DEFAULT now()
  )`,
  "CREATE INDEX IF NOT EXISTS ingest_keys_scope ON openmerit.ingest_keys (account_id, project_id)",
];

/**
 * The trace store the configuration names, or null when it names none. A store that already holds
 * traces is opened soon after the server starts, so its imports keep syncing without waiting for a request.
 * `upkeep: false` is for the ingest process (ingest-server.ts): it only stores what arrives, and leaves
 * imports and expiry to the app's server.
 */
export function tracesFrom(config: Pick<Config, "traces" | "keyEncryptionKey" | "allowPrivateEndpoints" | "mode" | "appUrl" | "limits">, { upkeep = true } = {}): OpenTraces | null {
  const where = config.traces;
  if (!where) return null;
  // The key is read when it is used: the server sets a self-hosted one after reading the configuration.
  const traces = opener(async () => {
    if ("databaseUrl" in where) return postgres(where.databaseUrl);
    mkdirSync(where.directory, { recursive: true, mode: 0o700 });
    return pglite(where.directory);
  }, upkeep ? { key: () => config.keyEncryptionKey, allowPrivate: config.allowPrivateEndpoints, plan: traceLimits(config).plan } : null);
  if (upkeep && ("databaseUrl" in where || existsSync(where.directory))) {
    setTimeout(() => { traces().catch((error: unknown) => console.error("Opening the trace store failed:", error)); }, 10_000).unref();
  }
  return traces;
}

/**
 * Opens the store on `open`'s database on first use, adds the ingest keys' and imports' tables, and
 * expires old traces then and daily. With `imports`, it also syncs the imports that are due, then and
 * every few minutes. With null, it does neither: another process keeps the store.
 */
export function opener(open: () => Promise<Database>, imports?: ImportOptions | null): OpenTraces {
  let opening: Promise<Traces> | null = null;
  return () => opening ??= (async () => {
    const database = await open();
    let store: TraceStore;
    try {
      store = await traceStore(database);
      // Under the store's lock, as its own tables are: servers and ingest processes may open a new database at once.
      await database.transaction(async tx => {
        await tx.query("SELECT pg_advisory_xact_lock(4207131926)");
        for (const statement of [...KEYS, ...IMPORT_SCHEMA, ...LIMITS_SCHEMA]) await tx.query(statement);
      });
    } catch (error) { await database.close().catch(() => {}); throw error; }
    if (imports === null) return { store, database };
    const expire = () => { store.expire().catch((error: unknown) => console.error("Expiring traces failed:", error)); };
    expire();
    setInterval(expire, DAY_MS).unref();
    if (imports) scheduleImports({ store, database }, imports);
    return { store, database };
  })().catch((error: unknown) => { opening = null; throw error; });
}

/** An ingest key as it is listed: never the key, which is shown once, when it is made. */
export interface IngestKey { id: string; name: string; last4: string; createdBy: string; createdAt: string }
interface KeyRow { id: string; name: string; last4: string; created_by: string; created_at: string }
const view = (row: KeyRow): IngestKey => ({ id: row.id, name: row.name, last4: row.last4, createdBy: row.created_by, createdAt: new Date(row.created_at).toISOString() });
const COLUMNS = "id, name, last4, created_by, created_at::text AS created_at";

/** Why a key's name is refused, or null. */
export const ingestKeyNameProblem = (name: unknown) => typeof name === "string" && name.trim().length >= 1 && name.trim().length <= 100 && !/[\u0000-\u001f\u007f]/.test(name) ? null : "name must be 1 to 100 characters on one line, such as the app or environment that sends with the key.";

/** A new key for the project, returned with the key itself, which is not kept. */
export async function createIngestKey(traces: Traces, scope: Scope, name: string, by: string): Promise<IngestKey & { key: string }> {
  const { key, hash } = newIngestKey(), id = `ik_${hash.slice(0, 16)}`;
  const [row] = await traces.database.query<KeyRow>(`INSERT INTO openmerit.ingest_keys (hash, id, account_id, project_id, name, last4, created_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLUMNS}`, [hash, id, scope.accountId, scope.projectId, name.trim(), key.slice(-4), by]);
  return { ...view(row!), key };
}

/** The project's keys, newest first. */
export async function ingestKeys(traces: Traces, scope: Scope): Promise<IngestKey[]> {
  return (await traces.database.query<KeyRow>(`SELECT ${COLUMNS} FROM openmerit.ingest_keys WHERE account_id = $1 AND project_id = $2 ORDER BY created_at DESC, id`, [scope.accountId, scope.projectId])).map(view);
}

/** Deletes one of the project's keys; false when it has no such key. Requests with it are refused from then on. */
export async function revokeIngestKey(traces: Traces, scope: Scope, id: string): Promise<boolean> {
  return (await traces.database.query("DELETE FROM openmerit.ingest_keys WHERE account_id = $1 AND project_id = $2 AND id = $3 RETURNING id", [scope.accountId, scope.projectId, id])).length > 0;
}

/** Deletes every key of the account's project; for a project or account that is deleted. */
export async function revokeIngestKeys(traces: Traces, scope: { accountId: string; projectId?: string }): Promise<void> {
  if (scope.projectId) await traces.database.query("DELETE FROM openmerit.ingest_keys WHERE account_id = $1 AND project_id = $2", [scope.accountId, scope.projectId]);
  else await traces.database.query("DELETE FROM openmerit.ingest_keys WHERE account_id = $1", [scope.accountId]);
}

// A database that fails now, such as during a restart, answers 503, which clients retry; any other 5xx they drop.
const unavailable = (error: unknown) => { console.error("The trace store failed:", error); return text(503, "The trace store is not available. Try again."); };

/**
 * The open store and the project `key` sends to, or the response that refuses the request: 401 for an
 * unknown key, 403 for an account without the plan `limits` needs. OTLP clients retry neither.
 */
async function keyProject(traces: OpenTraces, key: string, limits: TraceLimits): Promise<{ open: Traces; scope: Scope } | Response> {
  let open: Traces;
  try { open = await traces(); }
  catch (error) { console.error("Opening the trace store failed:", error); return text(503, "The trace store is not available. Try again."); }
  let owner: { account_id: string; project_id: string; paid: boolean } | undefined;
  try {
    [owner] = await open.database.query<{ account_id: string; project_id: string; paid: boolean }>(`SELECT k.account_id, k.project_id, coalesce(p.until > now(), false) AS paid
      FROM openmerit.ingest_keys k LEFT JOIN openmerit.paid_accounts p ON p.account_id = k.account_id WHERE k.hash = $1`, [ingestKeyHash(key)]);
  }
  catch (error) { return unavailable(error); }
  if (!owner) return text(401, "This is not an ingest key of any project, or it was revoked.");
  if (limits.plan && !owner.paid) return text(403, unpaid(limits.plan));
  return { open, scope: { accountId: owner.account_id, projectId: owner.project_id } };
}

const text = (status: number, error: string, headers: Record<string, string> = {}) => new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json", ...headers } });
const PROTOBUF = new Set(["application/x-protobuf", "application/protobuf"]);

/**
 * An OTLP/HTTP trace export, as https://opentelemetry.io/docs/specs/otlp/#otlphttp defines it: protobuf
 * or JSON, plain or gzipped, with the project's ingest key as `Authorization: Bearer <key>`. Model calls
 * and tool executions are stored; spans the store refuses come back as a partial success. Refusals of
 * the request itself use the statuses OTLP clients do not retry (400, 401, 403, 413, 415); 503, when the
 * store cannot be opened, they retry. Past the account's daily cap the answer is 429 with the seconds until
 * midnight UTC, longer than exporters wait to retry, so they drop those spans.
 */
export async function handleOtlp(request: Request, traces: OpenTraces | null, limits: TraceLimits): Promise<Response> {
  if (request.method !== "POST") return text(405, "Send OTLP trace exports with POST.", { allow: "POST" });
  if (!traces) return text(503, "This server keeps no traces: set OPENMERIT_CAPTURE_DATABASE_URL to a Postgres database.");
  const key = bearer(request);
  if (!key) return text(401, "Send the project's ingest key as `Authorization: Bearer <key>`, such as with OTEL_EXPORTER_OTLP_HEADERS=\"Authorization=Bearer <key>\".");
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!PROTOBUF.has(type) && type !== "application/json") return text(415, "OTLP trace exports are application/x-protobuf or application/json.");
  const encoding = (request.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
  if (encoding !== "identity" && encoding !== "gzip") return text(415, "OTLP trace exports are sent plain or gzipped.");

  const found = await keyProject(traces, key, limits);
  if (found instanceof Response) return found;
  const { open, scope } = found;
  // The cap is checked before the body is read; a request that crosses it is still stored whole.
  try {
    if (await callsToday(open.database, scope.accountId) >= limits.callsPerDay) {
      return text(429, `This account sent ${limits.callsPerDay.toLocaleString("en-US")} calls today, its daily limit. Sending resumes at midnight UTC.`, { "retry-after": String(untilTomorrow()) });
    }
  } catch (error) { return unavailable(error); }

  const tooLarge = () => text(413, `An OTLP request may hold at most ${MAX_OTLP_BYTES / 1024 / 1024} MB of spans; send smaller batches, such as with OTEL_BSP_MAX_EXPORT_BATCH_SIZE.`);
  if (Number(request.headers.get("content-length") ?? 0) > MAX_OTLP_BYTES) return tooLarge();
  let body = new Uint8Array(await request.arrayBuffer());
  if (body.length > MAX_OTLP_BYTES) return tooLarge();
  if (encoding === "gzip") {
    try { body = new Uint8Array(gunzipSync(body, { maxOutputLength: MAX_OTLP_BYTES })); }
    catch (error) {
      if (error instanceof RangeError) return tooLarge();
      return text(400, "The body is not valid gzip.");
    }
  }
  let spans;
  try { spans = storedSpans(readOtlp(body, type)).spans; }
  catch (error) { return text(400, `The body is not an OTLP trace export: ${error instanceof Error ? error.message : String(error)}`); }

  let rejected;
  try {
    ({ rejected } = await open.store.write(scope, spans));
    await countCalls(open.database, scope.accountId, spans.length - rejected.length);
  }
  catch (error) { return unavailable(error); }
  const shown = rejected.slice(0, 10).map(item => `${item.id}: ${item.reason}`).join(" ");
  const answer = otlpResponse(PROTOBUF.has(type), rejected.length, rejected.length > 10 ? `${shown} And ${rejected.length - 10} more.` : shown);
  return new Response(Buffer.from(answer.body), { status: 200, headers: { "content-type": answer.contentType } });
}

/** The request's body as text, or null once it passes `limit` bytes, whether or not it said its length. */
async function bounded(request: Request, limit: number): Promise<string | null> {
  if (!request.body) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  const reader = request.body.getReader();
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    size += read.value.byteLength;
    if (size > limit) { await reader.cancel().catch(() => {}); return null; }
    parts.push(read.value);
  }
  return Buffer.concat(parts).toString("utf8");
}

/** The most feedback one request carries. */
export const MAX_FEEDBACK = 1000;
const MAX_FEEDBACK_BYTES = 1024 * 1024;
/** What an application reports; "review" is a person's verdict in OpenMerit, not the application's. */
const APP_KINDS = new Set(["explicit", "implicit"]);

/**
 * Feedback on the project's calls or runs, from the application, with the ingest key it sends its
 * traces with: one feedback object, or a list of up to MAX_FEEDBACK, as JSON. Each names the call
 * (`callId`, a span ID) or the run (`traceId`) it is about, which need not have arrived yet. `id` makes
 * a resend replace the first instead of adding to it, and defaults to a new one; `time` defaults to now.
 * Feedback the store refuses is listed with the reason, and the rest is stored.
 */
export async function handleFeedback(request: Request, traces: OpenTraces | null, limits: TraceLimits): Promise<Response> {
  if (request.method !== "POST") return text(405, "Send feedback with POST.", { allow: "POST" });
  if (!traces) return text(503, "This server keeps no traces: set OPENMERIT_CAPTURE_DATABASE_URL to a Postgres database.");
  const key = bearer(request);
  if (!key) return text(401, "Send the project's ingest key as `Authorization: Bearer <key>`: the key its traces are sent with.");
  if ((request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") return text(415, "Feedback is application/json.");
  const tooLarge = () => text(413, `A feedback request may hold at most ${MAX_FEEDBACK_BYTES / 1024 / 1024} MB.`);
  if (Number(request.headers.get("content-length") ?? 0) > MAX_FEEDBACK_BYTES) return tooLarge();
  // The key is checked before the body is read, so only a project's application can make the server read one.
  const found = await keyProject(traces, key, limits);
  if (found instanceof Response) return found;
  const raw = await bounded(request, MAX_FEEDBACK_BYTES);
  if (raw === null) return tooLarge();
  let sent: unknown;
  try { sent = JSON.parse(raw); } catch { return text(400, "The body is not JSON."); }
  const list = Array.isArray(sent) ? sent : [sent];
  if (list.length > MAX_FEEDBACK) return text(413, `Send at most ${MAX_FEEDBACK} feedback items in one request.`);

  // Each refusal names the item by its place in the request and the id it was sent with, if any.
  const rejected: (Rejected & { index: number })[] = [], items: Feedback[] = [], sentAs = new Map<string, { index: number; id: string }>(), now = Date.now();
  for (const [index, item] of list.entries()) {
    const given = item && typeof item === "object" && !Array.isArray(item) ? item as Record<string, unknown> : null;
    const id = typeof given?.id === "string" ? given.id : "";
    const textual = (field: string) => given?.[field] === undefined || typeof given[field] === "string";
    const at = typeof given?.time === "string" ? Date.parse(given.time) : now;
    const reason = !given ? "It is not a feedback object." : given.id !== undefined && (typeof given.id !== "string" || !given.id) ? "Its id is not a non-empty string."
      : !APP_KINDS.has(given.kind as string) ? "Its kind is not explicit (a rating, thumbs or comment from a user) or implicit (an edit, regeneration, retry or acceptance)."
      : typeof given.name !== "string" || !given.name.trim() ? "It has no name, such as \"thumbs\", \"rating\", \"edited\" or \"accepted\"."
      : given.value !== undefined && !["boolean", "number", "string"].includes(typeof given.value) ? "Its value is not true, false, a number or text."
      : !textual("callId") || !textual("traceId") || !textual("comment") || !textual("editedText") || !textual("by") ? "Its callId, traceId, comment, editedText and by are text where given."
      : given.time !== undefined && typeof given.time !== "string" ? "Its time is not an ISO 8601 time with a time zone."
      // Retention counts from a feedback's time, so one from the future would outlive its content.
      : at > now + 5 * 60_000 ? "Its time is in the future." : null;
    if (reason) { rejected.push({ index, id, reason }); continue; }
    const stored = id || `fb_${randomUUID()}`;
    sentAs.set(stored, { index, id });
    // Only the fields feedback has are kept, so nothing the application adds escapes redaction or retention.
    const kept: Record<string, unknown> = { id: stored, kind: given!.kind, name: given!.name, time: given!.time ?? new Date(now).toISOString() };
    for (const field of ["callId", "traceId", "value", "comment", "editedText", "by"]) if (given![field] !== undefined) kept[field] = given![field];
    items.push(kept as unknown as Feedback);
  }
  let stored: number;
  try {
    const result = await found.open.store.addFeedback(found.scope, items);
    stored = result.stored;
    for (const item of result.rejected) rejected.push({ ...(sentAs.get(item.id) ?? { index: -1, id: item.id }), reason: item.reason });
    rejected.sort((a, b) => a.index - b.index);
  }
  catch (error) { return unavailable(error); }
  return new Response(JSON.stringify({ stored, rejected }), { status: rejected.length && !stored ? 400 : 200, headers: { "content-type": "application/json" } });
}
