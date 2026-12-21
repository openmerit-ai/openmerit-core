// The OTLP endpoint, /api/otlp/v1/traces, where an application's OpenTelemetry exporter sends its spans
// (OTEL_EXPORTER_OTLP_ENDPOINT=<server>/api/otlp), and the project ingest keys it takes. A key names
// one account and project, and only its SHA-256 is stored, beside the traces, in the trace store's
// database (config.traces). The store opens on first use, so a server that never takes traces never
// starts PGlite.
import { mkdirSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { bearer } from "./auth.ts";
import type { Config } from "./config.ts";
import { ingestKeyHash, newIngestKey } from "./keys.ts";
import { otlpResponse, readOtlp, storedSpans } from "../traces/otlp.ts";
import { pglite, postgres, traceStore, type Database, type Scope, type TraceStore } from "../traces/store.ts";

export interface Traces { store: TraceStore; database: Database }
/** Opens the trace store once and returns it on every later call; a failed open is tried again on the next. */
export type OpenTraces = () => Promise<Traces>;

/**
 * The largest request the endpoint reads, before and after gzip. Reading a protobuf request takes about
 * 19 times its size in memory, so this bounds the work of one request near 150 MB. serve() in app.ts
 * still receives a whole body before any route sees it.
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

/** The trace store the configuration names, or null when it names none. */
export function tracesFrom(config: Pick<Config, "traces">): OpenTraces | null {
  const where = config.traces;
  if (!where) return null;
  return opener(async () => {
    if ("databaseUrl" in where) return postgres(where.databaseUrl);
    mkdirSync(where.directory, { recursive: true, mode: 0o700 });
    return pglite(where.directory);
  });
}

/** Opens the store on `open`'s database on first use, adds the ingest keys' table, and expires old traces then and daily. */
export function opener(open: () => Promise<Database>): OpenTraces {
  let opening: Promise<Traces> | null = null;
  return () => opening ??= (async () => {
    const database = await open();
    let store: TraceStore;
    try {
      store = await traceStore(database);
      for (const statement of KEYS) await database.query(statement);
    } catch (error) { await database.close().catch(() => {}); throw error; }
    const expire = () => { store.expire().catch((error: unknown) => console.error("Expiring traces failed:", error)); };
    expire();
    setInterval(expire, DAY_MS).unref();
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

const text = (status: number, error: string, headers: Record<string, string> = {}) => new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json", ...headers } });
const PROTOBUF = new Set(["application/x-protobuf", "application/protobuf"]);

/**
 * An OTLP/HTTP trace export, as https://opentelemetry.io/docs/specs/otlp/#otlphttp defines it: protobuf
 * or JSON, plain or gzipped, with the project's ingest key as `Authorization: Bearer <key>`. Model calls
 * and tool executions are stored; spans the store refuses come back as a partial success. Refusals of
 * the request itself use the statuses OTLP clients do not retry (400, 401, 413, 415); 503, when the
 * store cannot be opened, they retry.
 */
export async function handleOtlp(request: Request, traces: OpenTraces | null): Promise<Response> {
  if (request.method !== "POST") return text(405, "Send OTLP trace exports with POST.", { allow: "POST" });
  if (!traces) return text(503, "This server keeps no traces: set OPENMERIT_CAPTURE_DATABASE_URL to a Postgres database.");
  const key = bearer(request);
  if (!key) return text(401, "Send the project's ingest key as `Authorization: Bearer <key>`, such as with OTEL_EXPORTER_OTLP_HEADERS=\"Authorization=Bearer <key>\".");
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!PROTOBUF.has(type) && type !== "application/json") return text(415, "OTLP trace exports are application/x-protobuf or application/json.");
  const encoding = (request.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
  if (encoding !== "identity" && encoding !== "gzip") return text(415, "OTLP trace exports are sent plain or gzipped.");

  let open: Traces;
  try { open = await traces(); }
  catch (error) { console.error("Opening the trace store failed:", error); return text(503, "The trace store is not available. Try again."); }
  // A database that fails now, such as during a restart, answers 503, which clients retry; any other 5xx they drop.
  const unavailable = (error: unknown) => { console.error("The trace store failed:", error); return text(503, "The trace store is not available. Try again."); };
  let owner: { account_id: string; project_id: string } | undefined;
  try { [owner] = await open.database.query<{ account_id: string; project_id: string }>("SELECT account_id, project_id FROM openmerit.ingest_keys WHERE hash = $1", [ingestKeyHash(key)]); }
  catch (error) { return unavailable(error); }
  if (!owner) return text(401, "This is not an ingest key of any project, or it was revoked.");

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
  try { ({ rejected } = await open.store.write({ accountId: owner.account_id, projectId: owner.project_id }, spans)); }
  catch (error) { return unavailable(error); }
  const shown = rejected.slice(0, 10).map(item => `${item.id}: ${item.reason}`).join(" ");
  const answer = otlpResponse(PROTOBUF.has(type), rejected.length, rejected.length > 10 ? `${shown} And ${rejected.length - 10} more.` : shown);
  return new Response(Buffer.from(answer.body), { status: 200, headers: { "content-type": answer.contentType } });
}
