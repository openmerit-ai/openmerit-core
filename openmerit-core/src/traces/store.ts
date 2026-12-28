// The trace store: where an application's production calls, their content and their feedback are
// kept, in one Postgres database. A self-hosted server uses its own Postgres; a local one uses PGlite,
// Postgres running inside Node, with the same schema and statements.
//
// A span's metadata (who, when, which model, tokens, cost) and its content (messages, tool arguments
// and results, the raw request, and any attribute the store does not know) are separate tables, so
// content can expire before metadata. Content is partitioned by the day a span started and metadata by
// its month, so a day or a month expires by dropping its partition, not by deleting rows. Postgres locks
// every partition a query may read: a year of daily metadata partitions ran out of a default server's
// lock table under twenty concurrent reads, so a read finds its spans in the few monthly partitions
// first, then reads content only from the days those spans are on.
// System instructions and tool definitions, usually most of a request and the same on every call, are
// stored once by hash. Content is kept as JSON text, so it reads back with its keys in their order, and
// secrets are removed from it before it is stored. Feedback is its own table, pointing at a call by ID,
// because it arrives later.
import { createHash } from "node:crypto";
import { redact } from "../engine/redact.ts";
import type { Feedback, StoredCall, StoredSpan } from "./types.ts";

/** A Postgres database, as the store uses it. Values arrive as the driver parses them, so the store reads back only JSON and text. */
export interface Database {
  query<Row = Record<string, unknown>>(text: string, params?: unknown[]): Promise<Row[]>;
  /** Runs `work` in one transaction: all of its writes are kept, or none. */
  transaction<T>(work: (database: Pick<Database, "query">) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/** PGlite in `directory`, or in memory without one. */
export async function pglite(directory?: string): Promise<Database> {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = await PGlite.create(directory);
  return {
    query: async <Row>(text: string, params?: unknown[]) => (await db.query<Row>(text, params)).rows,
    transaction: work => db.transaction(tx => work({ query: async <Row>(text: string, params?: unknown[]) => (await tx.query<Row>(text, params)).rows })),
    close: () => db.close(),
  };
}

/** A Postgres server at `url`, such as postgres://user:password@host:5432/database. */
export async function postgres(url: string): Promise<Database> {
  const { default: pg } = await import("pg");
  // A server that cannot be reached fails a query in 10 s instead of holding it until the operating system gives up.
  const pool = new pg.Pool({ connectionString: url, connectionTimeoutMillis: 10_000 });
  // The server closing an idle connection, as on a restart, is reported here; the pool drops it and the next query opens another. Unheard, the error would end the process.
  pool.on("error", () => {});
  return {
    query: async <Row>(text: string, params?: unknown[]) => (await pool.query(text, params)).rows as Row[],
    async transaction(work) {
      const client = await pool.connect();
      // A connection lost mid-transaction fails its next query, so the work fails and nothing is kept. Unheard, its error would end the process.
      const lost = () => {};
      client.on("error", lost);
      try {
        await client.query("BEGIN");
        const result = await work({ query: async <Row>(text: string, params?: unknown[]) => (await client.query(text, params)).rows as Row[] });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        client.off("error", lost);
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** Whose traffic a span is: an account and one of its projects. Nothing is read or written across scopes. */
export interface Scope { accountId: string; projectId: string }

/** How many days the store keeps a span's content and its metadata, counted from the day the span started. */
export interface Retention { contentDays: number; metadataDays: number }
/** 90 days of content, and 13 months of metadata. */
export const DEFAULT_RETENTION: Retention = { contentDays: 90, metadataDays: 396 };

/** Calls, tokens and cost of one task on one model. `costUsd` adds the costs the calls reported, and is null when none did. */
export interface Usage { task: string | null; model: string | null; calls: number; errors: number; inputTokens: number; outputTokens: number; costUsd: number | null }

/** Calls with no task that share system instructions: null when they had none. */
export interface Unassigned { instructions: unknown; calls: number; latest: string[] }

/** One run of a task: the task's calls in it, oldest first, and the feedback on those calls or on the run, oldest first. */
export interface Run { traceId: string; calls: StoredCall[]; feedback: Feedback[] }

/** Something the store would not keep, and why, in one sentence. */
export interface Rejected { id: string; reason: string }

export interface TraceStore {
  /**
   * Stores spans. A span has one ID in its scope: sent again, on any day, it replaces the first. Sent
   * without content it keeps the content it had; sent with any content, that content replaces all it had,
   * raw request, instructions and tools included. A span the store cannot keep is rejected with the reason,
   * and the others are still stored. Content older than its retention is not kept, as an import's backfill
   * may send. NUL characters and broken surrogate pairs are removed from everything; secrets from content.
   */
  write(scope: Scope, spans: readonly StoredSpan[]): Promise<{ stored: number; rejected: Rejected[] }>;
  /** One span with its content, where the store still keeps it; null when there is none. */
  span(scope: Scope, id: string): Promise<StoredSpan | null>;
  /**
   * Model calls, newest first, 100 unless `limit` says otherwise (at most 1,000). `from` is inclusive and
   * `to` exclusive, each in ISO 8601 with a time zone.
   */
  calls(scope: Scope, query?: { task?: string; model?: string; from?: string; to?: string; limit?: number }): Promise<StoredCall[]>;
  /**
   * Runs of one task, for model selection to read real inputs from, whatever method it uses: up to `limit`
   * runs (default 20, at most 500) and 1,000 calls in all, counting only calls whose content the store
   * still keeps. A run whose calls would pass 1,000 is left out whole, with the runs after it. With `seed`, a
   * random sample in an order the seed fixes: the same seed gives the same runs, and a run that arrives
   * later takes its place in that order without moving the others. Without one, the newest runs first.
   * `feedback` keeps only runs with feedback on one of the task's calls in them, or on the run itself;
   * feedback skews toward complaints, so such runs are no random sample. `model`, `from` (inclusive, by
   * default the oldest day of content) and `to` (exclusive) filter the calls, in ISO 8601 with a time zone.
   */
  runs(scope: Scope, query: { task: string; model?: string; from?: string; to?: string; feedback?: boolean; seed?: string; limit?: number }): Promise<Run[]>;
  /** Calls, tokens and cost by task and model, between `from` (inclusive) and `to` (exclusive). */
  usage(scope: Scope, range: { from: string; to: string }): Promise<Usage[]>;
  /**
   * Model calls with no task between `from` and `to` (at most 31 days apart), grouped by their system
   * instructions, most calls first: up to `limit` groups (default 10), each with the IDs of its latest
   * three calls. Calls whose content has expired are not counted.
   */
  unassigned(scope: Scope, range: { from: string; to: string; limit?: number }): Promise<Unassigned[]>;
  /**
   * Stores feedback; one already stored, by its ID, is replaced, and its call need not be stored yet.
   * Feedback the store cannot keep is rejected with the reason, and the rest is still stored. Its comment
   * and edited text are content: secrets are removed from them, and they expire with content of their time.
   */
  addFeedback(scope: Scope, feedback: readonly Feedback[]): Promise<{ stored: number; rejected: Rejected[] }>;
  /** The feedback on these calls and on these runs, by their trace IDs, oldest first. */
  feedback(scope: Scope, on: { calls?: readonly string[]; runs?: readonly string[] }): Promise<Feedback[]>;
  /**
   * Drops what is past its retention on `now`'s day, and returns the days of content and the months of
   * metadata whose partitions it dropped. Metadata of a month only partly past its retention is deleted
   * row by row.
   */
  expire(now?: Date): Promise<{ content: string[]; metadata: string[] }>;
  /** How many model calls and tool executions the project holds. */
  count(scope: Scope): Promise<number>;
  /**
   * Deletes every span, its content and the feedback of the project, or of the whole account without
   * `projectId`, a partition at a time: each statement holds its locks briefly, and one that fails is
   * retried by calling it again, which carries on from what is left.
   */
  forget(scope: { accountId: string; projectId?: string }): Promise<void>;
  close(): Promise<void>;
}

const SCHEMA = [
  "CREATE SCHEMA IF NOT EXISTS openmerit",
  `CREATE TABLE IF NOT EXISTS openmerit.spans (
    account_id text NOT NULL, project_id text NOT NULL, id text NOT NULL, day date NOT NULL,
    trace_id text NOT NULL, parent_id text, start_time timestamptz NOT NULL, end_time timestamptz,
    operation text NOT NULL, task text, model text, input_tokens bigint, output_tokens bigint, cost_usd double precision, error_type text,
    span jsonb NOT NULL,
    PRIMARY KEY (account_id, project_id, day, id)
  ) PARTITION BY RANGE (day)`,
  "CREATE INDEX IF NOT EXISTS spans_task ON openmerit.spans (account_id, project_id, task, start_time)",
  "CREATE INDEX IF NOT EXISTS spans_id ON openmerit.spans (account_id, project_id, id)",
  `CREATE TABLE IF NOT EXISTS openmerit.content (
    account_id text NOT NULL, project_id text NOT NULL, id text NOT NULL, day date NOT NULL,
    content json NOT NULL, instructions text, tools text, raw json,
    PRIMARY KEY (account_id, project_id, day, id)
  ) PARTITION BY RANGE (day)`,
  "CREATE INDEX IF NOT EXISTS content_id ON openmerit.content (account_id, project_id, id)",
  `CREATE TABLE IF NOT EXISTS openmerit.shared (
    account_id text NOT NULL, project_id text NOT NULL, hash text NOT NULL, body json NOT NULL, last_day date NOT NULL,
    PRIMARY KEY (account_id, project_id, hash)
  )`,
  `CREATE TABLE IF NOT EXISTS openmerit.feedback (
    account_id text NOT NULL, project_id text NOT NULL, id text NOT NULL, call_id text, trace_id text, time timestamptz NOT NULL, feedback jsonb NOT NULL,
    PRIMARY KEY (account_id, project_id, id)
  )`,
  "CREATE INDEX IF NOT EXISTS feedback_call ON openmerit.feedback (account_id, project_id, call_id)",
  // Feedback on a run came after the first stores were made: their feedback table gains its column.
  "ALTER TABLE openmerit.feedback ADD COLUMN IF NOT EXISTS trace_id text",
  "ALTER TABLE openmerit.feedback ALTER COLUMN call_id DROP NOT NULL",
  "CREATE INDEX IF NOT EXISTS feedback_trace ON openmerit.feedback (account_id, project_id, trace_id)",
];

/** The attributes that are metadata, kept as long as metadata is. Any other attribute is content. */
const METADATA = new Set([
  "gen_ai.operation.name", "gen_ai.provider.name", "gen_ai.request.model", "gen_ai.response.model", "gen_ai.response.id", "gen_ai.response.finish_reasons",
  "gen_ai.conversation.id", "user.id", "error.type", "gen_ai.request.temperature", "gen_ai.request.top_p", "gen_ai.request.top_k", "gen_ai.request.max_tokens",
  "gen_ai.request.seed", "gen_ai.request.frequency_penalty", "gen_ai.request.presence_penalty", "gen_ai.request.choice.count", "gen_ai.request.reasoning.level",
  "gen_ai.request.stream", "gen_ai.request.service_tier", "gen_ai.response.service_tier", "gen_ai.output.type",
  "openmerit.task", "openmerit.call_site", "openmerit.cost.usd", "gen_ai.tool.name", "gen_ai.tool.call.id", "gen_ai.tool.type",
]);
const scalar = (value: unknown) => value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
/** Metadata is a known attribute, or a token count, with a plain value: anything larger may carry what was said. */
const isMetadata = (key: string, value: unknown) =>
  (METADATA.has(key) || (key.startsWith("gen_ai.usage.") && typeof value === "number")) && (scalar(value) || (Array.isArray(value) && value.every(scalar)));
/** A span's own fields, kept in its metadata. Any other field it carries is content. */
const FIELDS = new Set(["id", "traceId", "parentId", "startTime", "endTime", "conventions"]);
/** Attributes stored once by hash, for the calls that share them. */
const INSTRUCTIONS = "gen_ai.system_instructions", TOOLS = "gen_ai.tool.definitions";

/** The longest ID, task, model or error type, in bytes: they are indexed, and Postgres limits an index row to about 2.7 KB. */
const LONGEST = 512;
const MAX_SPAN_BYTES = 128 * 1024 * 1024;
/** Rows sent in one statement, at most: Postgres limits one JSON value to 256 MB. */
const CHUNK_BYTES = 16 * 1024 * 1024;

const DAY_MS = 86_400_000;
/** The most calls one read of runs returns, so it holds a bounded amount of content. */
const MAX_RUN_CALLS = 1000;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** A time in ISO 8601 with its time zone, as an instant at UTC; null for any other form, whose day would depend on where it is read. */
const instant = (time: unknown): string | null => {
  if (typeof time !== "string" || !ISO.test(time)) return null;
  const at = Date.parse(time);
  return at >= 0 && at < 253_402_300_800_000 ? new Date(at).toISOString() : null;
};
const shift = (day: string, days: number): string => new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);
/** The month after a YYYY-MM month. */
const monthAfter = (month: string): string => new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 1)).toISOString().slice(0, 7);
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === "string" && value ? value : null);
const tooLong = (value: string | null) => value !== null && Buffer.byteLength(value) > LONGEST;
/** A token count the metadata can add up; one that is not a whole number stays in the span as recorded. */
const count = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);
const amount = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) && Math.abs(value) < 1e12 ? value : null);
const code = (error: unknown) => String((error as { code?: unknown } | null)?.code ?? "");
const byIdAndDay = <T extends { id: string; day: string }>(a: T, b: T) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/** Keys whose value is a secret whatever it looks like, such as an `api-key` header, a `password` field or an `accessToken`. */
const SECRET_KEY = /(?:api[_-]?key|apikey|token|secret|password|passwd|authorization|cookie|credentials?|private[_-]?key|access[_-]?key|subscription[_-]?key|session(?:[_-]?id)?)$/i;
/** Keys whose value names a kind of part, not what was said. */
const STRUCTURAL = new Set(["type", "role", "finish_reason", "mime_type", "modality", "type_original"]);
/** Keys that identify a part or name a tool, kept as they are on a message part or a tool definition: an object with a `type` or `role`. */
const IDENTIFYING = new Set(["id", "name", "file_id"]);
/** Text as Postgres can store it: without the NUL characters and lone surrogates its text and JSON types refuse. */
const storableText = (value: string) => value.replaceAll("\u0000", "").replace(LONE_SURROGATE, "\uFFFD");

/** A value as Postgres can store it, keys included, and, for content, without secrets. */
function storable<T>(value: T, secrets: boolean): T {
  const clean = (item: unknown, key: string, redacting: boolean): unknown => {
    if (typeof item === "string") {
      const kept = storableText(item);
      return !redacting || STRUCTURAL.has(key) ? kept : kept && SECRET_KEY.test(key) ? "[redacted]" : redact(kept);
    }
    if (Array.isArray(item)) return item.map(entry => clean(entry, key, redacting));
    if (!plain(item)) return item;
    // Inline data, such as an image, is base64: a key-shaped run in it is chance, and redacting it would corrupt the data.
    const data = item.type === "blob", part = typeof item.type === "string" || typeof item.role === "string";
    return Object.fromEntries(Object.entries(item).map(([name, entry]) =>
      [storableText(name), clean(entry, name, redacting && !(data && name === "content") && !(part && IDENTIFYING.has(name) && typeof entry === "string"))]));
  };
  return clean(value, "", secrets) as T;
}

/** A span ready to store: its metadata row, its content row when it has content in retention, and the shared content it points at. */
interface Prepared { id: string; day: string; metadata: string; content: string | null; shared: { hash: string; body: unknown }[]; bytes: number }

/** A span as rows, or why the store will not keep it. `window` holds today and the oldest days of content and metadata. */
function prepare(sent: unknown, window: { today: string; content: string; metadata: string }): Prepared | string {
  if (!plain(sent)) return "It is not a span.";
  const span = storable(sent, false);
  const id = text(span.id), traceId = text(span.traceId), start = instant(span.startTime), attributes = span.attributes;
  if (!id) return "It has no ID.";
  if (!traceId) return "It has no trace ID.";
  if (!start) return "Its start time is not an ISO 8601 time with a time zone.";
  const day = start.slice(0, 10);
  if (day > shift(window.today, 1)) return "It starts more than a day from now.";
  if (day < window.metadata) return `It started before ${window.metadata}, the oldest day the store keeps.`;
  if (!plain(attributes)) return "It has no attributes.";

  // Object.fromEntries keeps a key such as `__proto__` as data, where assigning it would set the prototype.
  const attributeEntries = Object.entries(attributes).filter(([, value]) => value !== undefined);
  const spanEntries = Object.entries(span).filter(([key, value]) => value !== undefined && key !== "attributes" && key !== "raw");
  const kept = Object.fromEntries(attributeEntries.filter(([key, value]) => isMetadata(key, value))), said = Object.fromEntries(attributeEntries.filter(([key, value]) => !isMetadata(key, value)));
  const own = Object.fromEntries(spanEntries.filter(([key]) => FIELDS.has(key))), fields = Object.fromEntries(spanEntries.filter(([key]) => !FIELDS.has(key)));
  const parent = text(span.parentId), operation = text(kept["gen_ai.operation.name"]) ?? "", task = text(kept["openmerit.task"]), model = text(kept["gen_ai.request.model"]), error = text(kept["error.type"]);
  if ([id, traceId, parent, operation, task, model, error].some(tooLong)) return `Its ID, trace ID, task, model or error type is longer than ${LONGEST} bytes.`;
  const metadata = JSON.stringify({
    id, day, trace_id: traceId, parent_id: parent, start_time: start, end_time: instant(span.endTime), operation, task, model,
    input_tokens: count(kept["gen_ai.usage.input_tokens"]), output_tokens: count(kept["gen_ai.usage.output_tokens"]), cost_usd: amount(kept["openmerit.cost.usd"]), error_type: error,
    span: { ...own, attributes: kept },
  });

  let content: string | null = null;
  const shared: Prepared["shared"] = [];
  if (day >= window.content) {
    // A null stays with the rest of the content, so it reads back as null.
    const share = (key: string): string | null => {
      const body = said[key];
      if (body === null || body === undefined) return null;
      delete said[key];
      const clean = storable(body, true), hash = createHash("sha256").update(JSON.stringify(clean)).digest("hex");
      shared.push({ hash, body: clean });
      return hash;
    };
    const instructions = share(INSTRUCTIONS), tools = share(TOOLS);
    const raw = span.raw === undefined || span.raw === null ? null : storable(span.raw, true);
    if (Object.keys(said).length || Object.keys(fields).length || instructions || tools || raw !== null) {
      content = JSON.stringify({ id, day, content: { attributes: storable(said, true), fields: storable(fields, true) }, instructions, tools, raw });
    }
  }
  const bytes = Buffer.byteLength(metadata) + (content ? Buffer.byteLength(content) : 0) + shared.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item.body)), 0);
  return { id, day, metadata, content, shared, bytes };
}

/** JSON rows as arrays of at most CHUNK_BYTES, one per statement. */
function chunks(rows: readonly string[]): string[] {
  const out: string[] = [];
  let batch: string[] = [], size = 0;
  for (const row of rows) {
    if (batch.length && size + row.length > CHUNK_BYTES) { out.push(`[${batch.join(",")}]`); batch = []; size = 0; }
    batch.push(row); size += row.length;
  }
  if (batch.length) out.push(`[${batch.join(",")}]`);
  return out;
}

const UPSERT_SHARED = `INSERT INTO openmerit.shared (account_id, project_id, hash, body, last_day)
  SELECT $1, $2, x.hash, x.body, x.last_day FROM json_to_recordset($3::json) AS x(hash text, body json, last_day date) ORDER BY x.hash
  ON CONFLICT (account_id, project_id, hash) DO UPDATE SET last_day = excluded.last_day WHERE openmerit.shared.last_day < excluded.last_day`;
const UPSERT_SPANS = `INSERT INTO openmerit.spans (account_id, project_id, id, day, trace_id, parent_id, start_time, end_time, operation, task, model, input_tokens, output_tokens, cost_usd, error_type, span)
  SELECT $1, $2, x.id, x.day, x.trace_id, x.parent_id, x.start_time, x.end_time, x.operation, x.task, x.model, x.input_tokens, x.output_tokens, x.cost_usd, x.error_type, x.span
  FROM json_to_recordset($3::json) AS x(id text, day date, trace_id text, parent_id text, start_time timestamptz, end_time timestamptz, operation text, task text, model text,
    input_tokens bigint, output_tokens bigint, cost_usd double precision, error_type text, span jsonb) ORDER BY x.day, x.id
  ON CONFLICT (account_id, project_id, day, id) DO UPDATE SET trace_id = excluded.trace_id, parent_id = excluded.parent_id, start_time = excluded.start_time, end_time = excluded.end_time,
    operation = excluded.operation, task = excluded.task, model = excluded.model, input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens, cost_usd = excluded.cost_usd,
    error_type = excluded.error_type, span = excluded.span`;
const UPSERT_CONTENT = `INSERT INTO openmerit.content (account_id, project_id, id, day, content, instructions, tools, raw)
  SELECT $1, $2, x.id, x.day, x.content, x.instructions, x.tools, x.raw FROM json_to_recordset($3::json) AS x(id text, day date, content json, instructions text, tools text, raw json) ORDER BY x.day, x.id
  ON CONFLICT (account_id, project_id, day, id) DO UPDATE SET content = excluded.content, instructions = excluded.instructions, tools = excluded.tools, raw = excluded.raw`;
/** Moves content to its span's new day, and keeps the shared content it points at as long as it. */
const MOVE_CONTENT = `WITH moved AS (
    UPDATE openmerit.content c SET day = x.day FROM json_to_recordset($3::json) AS x(id text, day date)
    WHERE c.account_id = $1 AND c.project_id = $2 AND c.id = x.id AND c.day <> x.day RETURNING c.instructions, c.tools, c.day)
  UPDATE openmerit.shared s SET last_day = m.day
  FROM (SELECT h.hash, max(moved.day) AS day FROM moved, LATERAL (VALUES (moved.instructions), (moved.tools)) AS h(hash) WHERE h.hash IS NOT NULL GROUP BY h.hash) AS m
  WHERE s.account_id = $1 AND s.project_id = $2 AND s.hash = m.hash AND s.last_day < m.day`;
const ON_OTHER_DAYS = (table: "spans" | "content") => `DELETE FROM openmerit.${table} t USING json_to_recordset($3::json) AS x(id text, day date)
  WHERE t.account_id = $1 AND t.project_id = $2 AND t.id = x.id AND t.day <> x.day`;

interface MetadataRow { id: string; day: string; span: Record<string, unknown> & { attributes: Record<string, unknown> } }
interface ContentRow { id: string; day: string; content: { attributes?: Record<string, unknown>; fields?: Record<string, unknown> }; instructions: string | null; tools: string | null; raw: unknown }

/** A span as it was written, from its metadata, its content and the shared content that points at. */
function assembled(row: MetadataRow, content: ContentRow | undefined, bodies: ReadonlyMap<string, unknown>): StoredSpan {
  const shared = (hash: string | null | undefined, key: string) => (hash && bodies.has(hash) ? { [key]: bodies.get(hash) } : {});
  return {
    ...row.span, ...content?.content.fields,
    attributes: { ...row.span.attributes, ...content?.content.attributes, ...shared(content?.instructions, INSTRUCTIONS), ...shared(content?.tools, TOOLS) },
    ...(content?.raw === null || content?.raw === undefined ? {} : { raw: content.raw }),
  } as unknown as StoredSpan;
}

/** A time a caller gave, as an instant; throws when it is not ISO 8601 with a time zone. */
function argument(value: string, name: string): string {
  const at = instant(value);
  if (!at) throw new Error(`${name} must be an ISO 8601 time with a time zone, such as 2026-12-21T00:00:00Z`);
  return at;
}

/**
 * The store in `database`, whose tables it creates when they are missing. `now` is the clock that
 * decides which days a write may still add to.
 */
export async function traceStore(database: Database, options: { retention?: Retention; now?: () => Date } = {}): Promise<TraceStore> {
  const retention = options.retention ?? DEFAULT_RETENTION, now = options.now ?? (() => new Date());
  if (!(retention.contentDays >= 0 && retention.metadataDays >= retention.contentDays)) throw new Error("Metadata must be kept at least as long as content");
  await database.transaction(async tx => {
    // Two servers opening a new database at once would both create its tables: one waits for the other.
    await tx.query("SELECT pg_advisory_xact_lock(4207131926)");
    for (const statement of SCHEMA) await tx.query(statement);
  });

  // The partitions this process knows exist: each is created once, with the first span of its month or day.
  const partitions = new Set<string>();
  const partition = async (table: "spans" | "content", key: string) => {
    const name = `${table}_${key.replaceAll("-", "")}`;
    if (partitions.has(name)) return;
    const [from, to] = table === "spans" ? [`${key}-01`, `${monthAfter(key)}-01`] : [key, shift(key, 1)];
    // Another process may create the same partition at the same moment; Postgres then reports a duplicate.
    await database.query(`CREATE TABLE IF NOT EXISTS openmerit.${name} PARTITION OF openmerit.${table} FOR VALUES FROM ('${from}') TO ('${to}')`)
      .catch((error: unknown) => { if (!["42P07", "23505"].includes(code(error))) throw error; });
    partitions.add(name);
  };
  const cutoffs = (at: Date) => { const today = at.toISOString().slice(0, 10); return { today, content: shift(today, -retention.contentDays), metadata: shift(today, -retention.metadataDays) }; };

  /** Runs a read's statements in one snapshot, so a write that moves a span between them cannot hide its content. */
  const snapshot = <T>(work: (tx: Pick<Database, "query">) => Promise<T>) => database.transaction(async tx => {
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    return work(tx);
  });
  /** The spans of these metadata rows with their content: from the days they are on only, so Postgres reads and locks only those partitions. */
  const withContent = async (database: Pick<Database, "query">, scope: Scope, rows: readonly MetadataRow[]): Promise<StoredSpan[]> => {
    if (!rows.length) return [];
    const scoped = [scope.accountId, scope.projectId];
    // The days are written into the statement, not passed as a parameter, so Postgres prunes the other partitions before it locks them.
    const days = [...new Set(rows.map(row => row.day))].filter(day => DAY.test(day)).map(day => `'${day}'`).join(", ");
    const contents = await database.query<ContentRow>(`SELECT id, to_char(day, 'YYYY-MM-DD') AS day, content, instructions, tools, raw FROM openmerit.content
      WHERE account_id = $1 AND project_id = $2 AND day IN (${days}) AND id IN (SELECT json_array_elements_text($3::json))`, [...scoped, JSON.stringify(rows.map(row => row.id))]);
    const hashes = [...new Set(contents.flatMap(row => [row.instructions, row.tools].filter((hash): hash is string => !!hash)))];
    const bodies = new Map(hashes.length ? (await database.query<{ hash: string; body: unknown }>(`SELECT hash, body FROM openmerit.shared
      WHERE account_id = $1 AND project_id = $2 AND hash IN (SELECT json_array_elements_text($3::json))`, [...scoped, JSON.stringify(hashes)])).map(row => [row.hash, row.body]) : []);
    const byKey = new Map(contents.map(row => [`${row.day}/${row.id}`, row]));
    return rows.map(row => assembled(row, byKey.get(`${row.day}/${row.id}`), bodies));
  };

  /** The feedback on these calls and on these runs, by their trace IDs, oldest first. */
  const feedbackOn = async (database: Pick<Database, "query">, scope: Scope, calls: readonly string[], runs: readonly string[]): Promise<Feedback[]> => {
    if (!calls.length && !runs.length) return [];
    const rows = await database.query<{ feedback: Feedback }>(`SELECT feedback FROM openmerit.feedback WHERE account_id = $1 AND project_id = $2
      AND (call_id IN (SELECT jsonb_array_elements_text($3::jsonb)) OR trace_id IN (SELECT jsonb_array_elements_text($4::jsonb))) ORDER BY time, id`, [scope.accountId, scope.projectId, JSON.stringify(calls), JSON.stringify(runs)]);
    return rows.map(row => row.feedback);
  };

  return {
    async write(scope, spans) {
      const window = cutoffs(now());
      const rejected: Rejected[] = [], rows = new Map<string, Prepared>();
      for (const sent of spans) {
        let prepared: Prepared | string;
        // Too deep to walk, or a value JSON cannot hold, such as a BigInt from a protobuf import.
        try { prepared = prepare(sent, window); } catch (error) { prepared = error instanceof RangeError ? "It is nested too deeply to store." : "It holds a value JSON cannot hold."; }
        const id = plain(sent) && typeof sent.id === "string" ? sent.id : "";
        if (typeof prepared === "string") rejected.push({ id, reason: prepared });
        else if (prepared.bytes > MAX_SPAN_BYTES) rejected.push({ id, reason: `It is larger than ${MAX_SPAN_BYTES / 1024 / 1024} MB.` });
        // One span per ID: the last one sent wins, as a later write would.
        else { rows.delete(prepared.id); rows.set(prepared.id, prepared); }
      }
      if (!rows.size) return { stored: 0, rejected };

      // Rows in one order for every write, so two writes of the same spans lock them in the same order and cannot deadlock.
      const sorted = [...rows.values()].sort(byIdAndDay);
      const shared = new Map<string, { hash: string; body: unknown; last_day: string }>();
      for (const row of sorted) for (const item of row.shared) {
        const known = shared.get(item.hash);
        if (!known || known.last_day < row.day) shared.set(item.hash, { ...item, last_day: row.day });
      }
      const sharedRows = chunks([...shared.values()].sort((a, b) => (a.hash < b.hash ? -1 : 1)).map(item => JSON.stringify(item)));
      const metadataRows = chunks(sorted.map(row => row.metadata)), contentRows = chunks(sorted.flatMap(row => row.content ?? []));
      const scoped = [scope.accountId, scope.projectId];

      const store = async (tx: Pick<Database, "query">) => {
        // One write at a time per scope: two writes of one ID on different days would otherwise each find it on no other day, and store it twice.
        await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1 || '/' || $2, 0))", scoped);
        // A span already stored on another day moves to its new day: its metadata is replaced, and its content
        // follows it unless it was sent with new content or its new day is past content's retention.
        const before = await tx.query<{ id: string; day: string }>(`SELECT id, to_char(day, 'YYYY-MM-DD') AS day FROM openmerit.spans
          WHERE account_id = $1 AND project_id = $2 AND id IN (SELECT json_array_elements_text($3::json)) ORDER BY day, id`, [...scoped, JSON.stringify(sorted.map(row => row.id))]);
        const moved = before.flatMap(old => { const row = rows.get(old.id)!; return row.day === old.day ? [] : [{ id: row.id, day: row.day, carry: !row.content && row.day >= window.content }]; });
        if (moved.length) {
          await tx.query(ON_OTHER_DAYS("spans"), [...scoped, JSON.stringify(moved)]);
          const carried = moved.filter(item => item.carry);
          if (carried.length) await tx.query(MOVE_CONTENT, [...scoped, JSON.stringify(carried)]);
          await tx.query(ON_OTHER_DAYS("content"), [...scoped, JSON.stringify(moved)]);
        }
        // A hash's last day only moves forward, so a day's content never outlives the shared content it points at.
        for (const chunk of sharedRows) await tx.query(UPSERT_SHARED, [...scoped, chunk]);
        for (const chunk of metadataRows) await tx.query(UPSERT_SPANS, [...scoped, chunk]);
        // A span sent again without its content, as a sync that reads only metadata sends it, keeps the content it had.
        for (const chunk of contentRows) await tx.query(UPSERT_CONTENT, [...scoped, chunk]);
      };

      const months = [...new Set(sorted.map(row => row.day.slice(0, 7)))], days = [...new Set(sorted.filter(row => row.day >= window.content).map(row => row.day))];
      const ensure = async () => {
        for (const month of months) await partition("spans", month);
        for (const day of days) await partition("content", day);
      };
      await ensure();
      try { await database.transaction(store); } catch (error) {
        // Another process dropped a partition this one created, as its expiry does: create it again and write once more.
        if (code(error) !== "23514") throw error;
        for (const month of months) partitions.delete(`spans_${month.replaceAll("-", "")}`);
        for (const day of days) partitions.delete(`content_${day.replaceAll("-", "")}`);
        await ensure();
        await database.transaction(store);
      }
      return { stored: rows.size, rejected };
    },

    async span(scope, id) {
      return snapshot(async tx => {
        const rows = await tx.query<MetadataRow>("SELECT id, to_char(day, 'YYYY-MM-DD') AS day, span FROM openmerit.spans WHERE account_id = $1 AND project_id = $2 AND id = $3 ORDER BY day DESC LIMIT 1", [scope.accountId, scope.projectId, id]);
        return (await withContent(tx, scope, rows))[0] ?? null;
      });
    },

    async calls(scope, query = {}) {
      const params: unknown[] = [scope.accountId, scope.projectId];
      const where = (clause: string, value: unknown) => { params.push(value); return ` AND ${clause.replace("?", `$${params.length}`)}`; };
      const from = query.from === undefined ? null : argument(query.from, "from"), to = query.to === undefined ? null : argument(query.to, "to");
      // The day bounds let Postgres skip the months outside the range.
      const filters = [
        query.task === undefined ? "" : where("task = ?", query.task), query.model === undefined ? "" : where("model = ?", query.model),
        from === null ? "" : where("start_time >= ?::timestamptz", from) + where("day >= ?::date", from.slice(0, 10)),
        to === null ? "" : where("start_time < ?::timestamptz", to) + where("day <= ?::date", to.slice(0, 10)),
      ].join("");
      params.push(typeof query.limit === "number" && Number.isFinite(query.limit) ? Math.max(1, Math.min(Math.trunc(query.limit), 1000)) : 100);
      return snapshot(async tx => {
        const rows = await tx.query<MetadataRow>(`SELECT id, to_char(day, 'YYYY-MM-DD') AS day, span FROM openmerit.spans
          WHERE account_id = $1 AND project_id = $2 AND operation <> 'execute_tool'${filters} ORDER BY start_time DESC, id LIMIT $${params.length}`, params);
        return (await withContent(tx, scope, rows)) as StoredCall[];
      });
    },

    async runs(scope, query) {
      const window = cutoffs(now());
      const from = query.from === undefined ? `${window.content}T00:00:00.000Z` : argument(query.from, "from"), to = query.to === undefined ? null : argument(query.to, "to");
      const params: unknown[] = [scope.accountId, scope.projectId, query.task, from];
      const add = (value: unknown) => { params.push(value); return `$${params.length}`; };
      // The days are written into the statement, as withContent does, so Postgres reads and locks only their partitions.
      const first = from.slice(0, 10) < window.content ? window.content : from.slice(0, 10), last = to === null ? shift(window.today, 1) : to.slice(0, 10);
      const days = (alias: string) => `${alias}.day >= '${first}' AND ${alias}.day <= '${last}'`;
      if (![first, last].every(day => DAY.test(day)) || first > last) return [];
      const kept = `s.account_id = $1 AND s.project_id = $2 AND s.task = $3 AND s.operation <> 'execute_tool' AND s.start_time >= $4::timestamptz AND ${days("s")}`
        + (to === null ? "" : ` AND s.start_time < ${add(to)}::timestamptz`) + (query.model === undefined ? "" : ` AND s.model = ${add(query.model)}`)
        + ` AND EXISTS (SELECT 1 FROM openmerit.content c WHERE c.account_id = s.account_id AND c.project_id = s.project_id AND c.day = s.day AND c.id = s.id AND ${days("c")})`;
      // The calls' own filters, which the second statement reads them by again.
      const filters = params.length;
      const withFeedback = query.feedback ? ` AND EXISTS (SELECT 1 FROM openmerit.feedback f WHERE f.account_id = s.account_id AND f.project_id = s.project_id AND (f.call_id = s.id OR f.trace_id = s.trace_id))` : "";
      // md5 is hex, and the C collation sorts it the same on every server.
      const order = query.seed === undefined ? "max(s.start_time) DESC" : `md5(s.trace_id || ':' || ${add(query.seed)}) COLLATE "C"`;
      const limit = add(typeof query.limit === "number" && Number.isFinite(query.limit) ? Math.max(1, Math.min(Math.trunc(query.limit), 500)) : 20);
      return snapshot(async tx => {
        const found = await tx.query<{ trace_id: string; calls: number }>(`SELECT s.trace_id, count(*)::int AS calls FROM openmerit.spans s WHERE ${kept}${withFeedback}
          GROUP BY s.trace_id ORDER BY ${order}, s.trace_id LIMIT ${limit}`, params);
        const picked: string[] = [];
        let total = 0;
        for (const run of found) { total += run.calls; if (total > MAX_RUN_CALLS) break; picked.push(run.trace_id); }
        if (!picked.length) return [];
        const rows = await tx.query<MetadataRow & { trace_id: string }>(`SELECT s.id, to_char(s.day, 'YYYY-MM-DD') AS day, s.span, s.trace_id FROM openmerit.spans s
          WHERE ${kept} AND s.trace_id IN (SELECT json_array_elements_text($${filters + 1}::json)) ORDER BY s.start_time, s.id`, [...params.slice(0, filters), JSON.stringify(picked)]);
        const calls = (await withContent(tx, scope, rows)) as StoredCall[];
        const feedback = await feedbackOn(tx, scope, calls.map(call => call.id), picked);
        const runs = new Map<string, Run>(picked.map(traceId => [traceId, { traceId, calls: [], feedback: [] }])), runOf = new Map<string, string>();
        for (const call of calls) { runs.get(call.traceId)?.calls.push(call); runOf.set(call.id, call.traceId); }
        for (const item of feedback) runs.get(item.traceId ?? runOf.get(item.callId ?? "") ?? "")?.feedback.push(item);
        return [...runs.values()];
      });
    },

    async usage(scope, range) {
      const from = argument(range.from, "from"), to = argument(range.to, "to");
      const rows = await database.query<{ task: string | null; model: string | null; calls: number; errors: number; input_tokens: number; output_tokens: number; cost_usd: number | null }>(
        `SELECT task, model, count(*)::int AS calls, count(error_type)::int AS errors, coalesce(sum(input_tokens), 0)::float8 AS input_tokens, coalesce(sum(output_tokens), 0)::float8 AS output_tokens, sum(cost_usd)::float8 AS cost_usd
         FROM openmerit.spans WHERE account_id = $1 AND project_id = $2 AND operation <> 'execute_tool' AND start_time >= $3::timestamptz AND start_time < $4::timestamptz AND day >= $5::date AND day <= $6::date
         GROUP BY task, model ORDER BY task NULLS LAST, model NULLS LAST`, [scope.accountId, scope.projectId, from, to, from.slice(0, 10), to.slice(0, 10)]);
      return rows.map(row => ({ task: row.task, model: row.model, calls: row.calls, errors: row.errors, inputTokens: row.input_tokens, outputTokens: row.output_tokens, costUsd: row.cost_usd }));
    },

    async unassigned(scope, range) {
      const from = argument(range.from, "from"), to = argument(range.to, "to");
      if (Date.parse(to) - Date.parse(from) > 31 * DAY_MS) throw new Error("from and to must be at most 31 days apart");
      if (to <= from) return [];
      // The days are written into the statement, as withContent does, so Postgres locks only their partitions.
      const days: string[] = [];
      for (let day = from.slice(0, 10); day <= to.slice(0, 10); day = shift(day, 1)) days.push(`'${day}'`);
      const limit = typeof range.limit === "number" && Number.isFinite(range.limit) ? Math.max(1, Math.min(Math.trunc(range.limit), 100)) : 10;
      const rows = await database.query<{ hash: string | null; calls: number; latest: string[] }>(`SELECT c.instructions AS hash, count(*)::int AS calls,
          (array_agg(s.id ORDER BY s.start_time DESC, s.id))[1:3] AS latest
        FROM openmerit.spans s JOIN openmerit.content c ON c.account_id = s.account_id AND c.project_id = s.project_id AND c.day = s.day AND c.id = s.id
        WHERE s.account_id = $1 AND s.project_id = $2 AND s.task IS NULL AND s.operation <> 'execute_tool' AND s.start_time >= $3::timestamptz AND s.start_time < $4::timestamptz
          AND s.day IN (${days.join(", ")}) AND c.day IN (${days.join(", ")})
        GROUP BY c.instructions ORDER BY calls DESC, hash NULLS LAST LIMIT $5`, [scope.accountId, scope.projectId, from, to, limit]);
      const hashes = rows.flatMap(row => (row.hash ? [row.hash] : []));
      const bodies = new Map(hashes.length ? (await database.query<{ hash: string; body: unknown }>(`SELECT hash, body FROM openmerit.shared
        WHERE account_id = $1 AND project_id = $2 AND hash IN (SELECT json_array_elements_text($3::json))`, [scope.accountId, scope.projectId, JSON.stringify(hashes)])).map(row => [row.hash, row.body]) : []);
      return rows.map(row => ({ instructions: row.hash ? bodies.get(row.hash) ?? null : null, calls: row.calls, latest: row.latest }));
    },

    async addFeedback(scope, feedback) {
      const rejected: Rejected[] = [], rows = new Map<string, string>();
      for (const sent of feedback) {
        const given = plain(sent) && typeof sent.id === "string" ? sent.id : "";
        let item: Record<string, unknown>;
        try { item = plain(sent) ? storable(sent, false) : {}; JSON.stringify(item); } catch (error) {
          rejected.push({ id: given, reason: error instanceof RangeError ? "It is nested too deeply to store." : "It holds a value JSON cannot hold." });
          continue;
        }
        const id = text(item.id), callId = text(item.callId), traceId = text(item.traceId), time = instant(item.time);
        const reason = !plain(sent) ? "It is not feedback." : !id ? "It has no ID." : !callId && !traceId ? "It names no call or run: send callId or traceId."
          : callId && traceId ? "It names both a call and a run: send callId or traceId, not both." : !time ? "Its time is not an ISO 8601 time with a time zone."
          : tooLong(id) || tooLong(callId ?? traceId) ? `Its ID or the ID of what it is about is longer than ${LONGEST} bytes.` : null;
        if (reason || !id) { rejected.push({ id: given, reason: reason ?? "It has no ID." }); continue; }
        // Only what a person wrote is content. IDs and values are kept as they are: key-shaped IDs are common.
        for (const field of ["comment", "editedText"]) if (typeof item[field] === "string") item[field] = redact(item[field]);
        rows.delete(id);
        rows.set(id, JSON.stringify({ id, call_id: callId, trace_id: traceId, time, feedback: item }));
      }
      const sorted = [...rows.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, row]) => row);
      for (const chunk of chunks(sorted)) {
        await database.query(`INSERT INTO openmerit.feedback (account_id, project_id, id, call_id, trace_id, time, feedback)
          SELECT $1, $2, x.id, x.call_id, x.trace_id, x.time, x.feedback FROM json_to_recordset($3::json) AS x(id text, call_id text, trace_id text, time timestamptz, feedback jsonb) ORDER BY x.id
          ON CONFLICT (account_id, project_id, id) DO UPDATE SET call_id = excluded.call_id, trace_id = excluded.trace_id, time = excluded.time, feedback = excluded.feedback`, [scope.accountId, scope.projectId, chunk]);
      }
      return { stored: rows.size, rejected };
    },

    feedback: (scope, on) => feedbackOn(database, scope, on.calls ?? [], on.runs ?? []),

    async expire(at = now()) {
      const { content: oldestContent, metadata: oldest } = cutoffs(at);
      const tables = await database.query<{ name: string }>(`SELECT c.relname AS name FROM pg_inherits i
        JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent JOIN pg_namespace n ON n.oid = p.relnamespace
        WHERE n.nspname = 'openmerit' AND p.relname IN ('spans', 'content') ORDER BY c.relname`);
      const dropped = { content: [] as string[], metadata: [] as string[] };
      for (const { name } of tables) {
        const day = /^content_(\d{4})(\d{2})(\d{2})$/.exec(name), month = /^spans_(\d{4})(\d{2})$/.exec(name);
        if (day) {
          const value = `${day[1]}-${day[2]}-${day[3]}`;
          if (value >= oldestContent) continue;
          dropped.content.push(value);
        } else if (month) {
          const value = `${month[1]}-${month[2]}`;
          if (`${monthAfter(value)}-01` > oldest) continue;
          dropped.metadata.push(value);
        } else continue;
        await database.query(`DROP TABLE IF EXISTS openmerit.${name}`);
        partitions.delete(name);
      }
      // The month the cutoff falls in keeps its later days.
      await database.query("DELETE FROM openmerit.spans WHERE day < $1::date", [oldest]);
      // Shared content last used before the oldest day of content is pointed at by nothing that is left.
      await database.query("DELETE FROM openmerit.shared WHERE last_day < $1::date", [oldestContent]);
      // Feedback times are instants, so its cutoffs are midnight at UTC, as the days of spans are, whatever the server's time zone.
      await database.query("DELETE FROM openmerit.feedback WHERE time < $1::timestamptz", [`${oldest}T00:00:00Z`]);
      await database.query("UPDATE openmerit.feedback SET feedback = feedback - 'comment' - 'editedText' WHERE time < $1::timestamptz AND (feedback ? 'comment' OR feedback ? 'editedText')", [`${oldestContent}T00:00:00Z`]);
      return dropped;
    },

    async count(scope) {
      const [row] = await database.query<{ n: string | number }>("SELECT count(*) AS n FROM openmerit.spans WHERE account_id = $1 AND project_id = $2", [scope.accountId, scope.projectId]);
      return Number(row?.n ?? 0);
    },

    async forget({ accountId, projectId }) {
      const tables = await database.query<{ name: string }>(`SELECT c.relname AS name FROM pg_inherits i
        JOIN pg_class c ON c.oid = i.inhrelid JOIN pg_class p ON p.oid = i.inhparent JOIN pg_namespace n ON n.oid = p.relnamespace
        WHERE n.nspname = 'openmerit' AND p.relname IN ('spans', 'content') ORDER BY c.relname`);
      const where = projectId === undefined ? "account_id = $1" : "account_id = $1 AND project_id = $2", params = projectId === undefined ? [accountId] : [accountId, projectId];
      for (const { name } of [...tables, { name: "shared" }, { name: "feedback" }]) await database.query(`DELETE FROM openmerit.${name} WHERE ${where}`, params);
    },

    close: () => database.close(),
  };
}
