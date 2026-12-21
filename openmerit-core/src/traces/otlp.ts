// OTLP/HTTP trace requests, as an application's OpenTelemetry exporter sends them, read into stored
// spans. Both encodings the protocol allows are read: protobuf, the default of most SDKs, and JSON.
// Spans that are not GenAI model calls or tool executions, such as HTTP or database spans, are
// left out; spans from instrumentations that predate the GenAI conventions are converted first
// (dialects.ts). The OTLP route (server) authenticates the request and passes what this returns to the store.
import { convertDialect, parsed } from "./dialects.ts";
import { GENAI_CONVENTIONS, type CallAttributes, type StoredCall, type StoredSpan, type StoredToolExecution, type ToolExecutionAttributes } from "./types.ts";

/** An attribute value: OTLP's AnyValue, in its JSON encoding. */
export interface OtlpValue {
  stringValue?: string; boolValue?: boolean; intValue?: string | number; doubleValue?: number | string;
  arrayValue?: { values?: OtlpValue[] }; kvlistValue?: { values?: OtlpKeyValue[] }; bytesValue?: string;
}
export interface OtlpKeyValue { key: string; value?: OtlpValue }
export interface OtlpSpan {
  /** Hex, as OTLP/JSON writes IDs. */
  traceId?: string; spanId?: string; parentSpanId?: string;
  name?: string;
  startTimeUnixNano?: string | number; endTimeUnixNano?: string | number;
  attributes?: OtlpKeyValue[];
  status?: { code?: number };
}
/** ExportTraceServiceRequest in OTLP's JSON encoding, which the protobuf reader also returns. */
export interface OtlpRequest { resourceSpans?: { scopeSpans?: { spans?: OtlpSpan[] }[] }[] }

/** Attribute values nest no deeper than this; deeper requests are refused rather than read. */
const MAX_DEPTH = 64;

/** The request in either encoding, by its Content-Type; throws on a body that is not one. */
export function readOtlp(body: Uint8Array, contentType: string | null): OtlpRequest {
  const type = (contentType ?? "").split(";")[0]!.trim().toLowerCase();
  if (type === "application/x-protobuf" || type === "application/protobuf") return readProtobuf(body);
  if (type === "application/json") {
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("The body is not an OTLP export request.");
    return parsed as OtlpRequest;
  }
  throw new Error(`OTLP requests are application/x-protobuf or application/json, not ${type || "untyped"}.`);
}

const CALLS = new Set(["chat", "generate_content", "text_completion"]);
/** Attributes the conventions define as structured that exporters send as JSON text. */
const JSON_TEXT = new Set(["gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.system_instructions", "gen_ai.tool.definitions", "gen_ai.tool.call.arguments", "gen_ai.tool.call.result", "openmerit.output.schema"]);
/** The capture package's copy of the provider's own request and response, kept as a stored call's `raw`. */
const RAW_REQUEST = "openmerit.raw.request", RAW_RESPONSE = "openmerit.raw.response";

/**
 * The request's model calls and tool executions as stored spans, and how many other spans it had. A
 * span is identified by its OpenTelemetry span ID. Values are kept as they came; the store decides
 * which spans it can keep.
 */
export function storedSpans(request: OtlpRequest): { spans: StoredSpan[]; ignored: number } {
  const spans: StoredSpan[] = [];
  let ignored = 0;
  for (const resource of list(request.resourceSpans)) {
    for (const scope of list(resource?.scopeSpans)) {
      for (const span of list(scope?.spans)) {
        const stored = span && typeof span === "object" ? storedSpan(span) : null;
        if (stored) spans.push(stored); else ignored++;
      }
    }
  }
  return { spans, ignored };
}

function storedSpan(span: OtlpSpan): StoredSpan | null {
  const attributes: Record<string, unknown> = {};
  for (const item of list(span.attributes)) {
    if (!item || typeof item.key !== "string") continue;
    const value = anyValue(item.value, 0);
    set(attributes, item.key, JSON_TEXT.has(item.key) || item.key === RAW_REQUEST || item.key === RAW_RESPONSE ? fromJsonText(value) : value);
  }
  // Older instrumentations' attributes, converted to the conventions' (dialects.ts). A span the conversion
  // cannot read is left out, like any other span that is not a call, rather than failing the whole export.
  try { convertDialect(typeof span.name === "string" ? span.name : "", attributes); } catch { return null; }
  const has = (key: string) => Object.hasOwn(attributes, key);
  const operation = attributes["gen_ai.operation.name"];
  if (!has("gen_ai.operation.name") || typeof operation !== "string" || !(CALLS.has(operation) || operation === "execute_tool")) return null;
  // Older instrumentations, OpenLLMetry's among them, still name the provider `gen_ai.system`.
  if (!has("gen_ai.provider.name") && has("gen_ai.system")) attributes["gen_ai.provider.name"] = attributes["gen_ai.system"];
  // The conventions set error.type on every failed call; a span that only has an error status gets their catch-all value.
  if (span.status?.code === 2 && !has("error.type")) attributes["error.type"] = "_OTHER";
  // Only a model call has a provider request; on any other span these stay ordinary attributes.
  const raw = operation !== "execute_tool" && (has(RAW_REQUEST) || has(RAW_RESPONSE)) ? { request: attributes[RAW_REQUEST] ?? null, response: attributes[RAW_RESPONSE] ?? null } : null;
  if (raw) { delete attributes[RAW_REQUEST]; delete attributes[RAW_RESPONSE]; }
  const parentId = id(span.parentSpanId);
  const base = {
    id: id(span.spanId), traceId: id(span.traceId),
    ...(parentId ? { parentId } : {}),
    startTime: time(span.startTimeUnixNano), endTime: time(span.endTimeUnixNano) || time(span.startTimeUnixNano),
    conventions: GENAI_CONVENTIONS,
  };
  if (operation === "execute_tool") return { ...base, attributes: attributes as unknown as ToolExecutionAttributes } satisfies StoredToolExecution;
  return { ...base, attributes: attributes as unknown as CallAttributes, ...(raw ? { raw } : {}) } satisfies StoredCall;
}

const list = <T>(value: T[] | undefined): T[] => (Array.isArray(value) ? value : []);
/** An ID as lowercase hex, as protobuf's bytes read; OTLP/JSON allows either case. "" when it is not hex, which the store refuses. */
const id = (value: unknown) => (typeof value === "string" && /^[0-9a-f]*$/i.test(value) ? value.toLowerCase() : "");
/** Sets a key on a plain object as its own property, so a key such as `__proto__` is kept as data. */
function set(object: Record<string, unknown>, key: string, value: unknown) {
  Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}

/** Nanoseconds since the epoch as ISO 8601 to the millisecond; "" when absent or not a time, which the store refuses. */
function time(nanos: string | number | undefined): string {
  if (nanos === undefined || nanos === "" || nanos === 0 || nanos === "0") return "";
  try {
    const date = new Date(Number(BigInt(nanos) / 1_000_000n));
    return Number.isNaN(date.getTime()) ? "" : date.toISOString();
  } catch { return ""; }
}

function anyValue(value: OtlpValue | undefined, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new Error(`An attribute nests deeper than ${MAX_DEPTH} levels.`);
  if (!value || typeof value !== "object") return null;
  if ("stringValue" in value) return typeof value.stringValue === "string" ? value.stringValue : null;
  if ("boolValue" in value) return value.boolValue === true;
  if ("intValue" in value) {
    // int64 arrives as a JSON string or number; past 2^53 it stays the exact digits.
    const digits = String(value.intValue);
    if (!/^-?\d+$/.test(digits)) return null;
    const number = Number(digits);
    return Number.isSafeInteger(number) ? number : digits;
  }
  if ("doubleValue" in value) {
    const number = Number(value.doubleValue);
    return Number.isFinite(number) ? number : String(value.doubleValue);
  }
  if ("arrayValue" in value) return list(value.arrayValue?.values).map(item => anyValue(item, depth + 1));
  if ("kvlistValue" in value) {
    const object: Record<string, unknown> = {};
    for (const item of list(value.kvlistValue?.values)) if (item && typeof item.key === "string") set(object, item.key, anyValue(item.value, depth + 1));
    return object;
  }
  if ("bytesValue" in value) return typeof value.bytesValue === "string" ? value.bytesValue : null;
  return null;
}

/** A JSON text attribute, parsed when it holds an object or array; any other text, such as a tool's plain-text result, stays text. */
function fromJsonText(value: unknown): unknown {
  if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return value;
  return parsed(value);
}

/**
 * ExportTraceServiceResponse in the request's encoding. A partial success names how many spans the
 * store refused and why; spans that are not model calls or tool executions are not refusals.
 */
export function otlpResponse(protobuf: boolean, rejected: number, message: string): { body: Uint8Array; contentType: string } {
  if (protobuf) {
    if (!rejected && !message) return { body: new Uint8Array(), contentType: "application/x-protobuf" };
    const inner = [...field(1, 0, varint(BigInt(rejected))), ...lengthDelimited(2, new TextEncoder().encode(message))];
    return { body: new Uint8Array(lengthDelimited(1, inner)), contentType: "application/x-protobuf" };
  }
  const body = rejected || message ? { partialSuccess: { rejectedSpans: String(rejected), errorMessage: message } } : {};
  return { body: new TextEncoder().encode(JSON.stringify(body)), contentType: "application/json" };
}

// Protobuf: just enough of the wire format to read opentelemetry-proto's trace messages
// (collector/trace/v1/trace_service.proto, trace/v1/trace.proto, common/v1/common.proto).

function varint(value: bigint): number[] {
  const bytes: number[] = [];
  do { let byte = Number(value & 0x7fn); value >>= 7n; if (value) byte |= 0x80; bytes.push(byte); } while (value);
  return bytes;
}
const field = (number: number, wire: number, payload: number[]) => [...varint(BigInt((number << 3) | wire)), ...payload];
const lengthDelimited = (number: number, payload: ArrayLike<number>) => field(number, 2, [...varint(BigInt(payload.length)), ...Array.from(payload)]);

class Reader {
  private position = 0;
  private readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) { this.bytes = bytes; }
  get done() { return this.position >= this.bytes.length; }
  varint(): bigint {
    let result = 0n, shift = 0n;
    for (;;) {
      if (this.position >= this.bytes.length || shift > 63n) throw new Error("The protobuf body is cut short or malformed.");
      const byte = this.bytes[this.position++]!;
      result |= BigInt(byte & 0x7f) << shift;
      if (!(byte & 0x80)) return result;
      shift += 7n;
    }
  }
  private take(length: number): Uint8Array {
    if (length < 0 || this.position + length > this.bytes.length) throw new Error("The protobuf body is cut short or malformed.");
    const slice = this.bytes.subarray(this.position, this.position + length);
    this.position += length;
    return slice;
  }
  /** The next field's number and wire type, and its value: a varint, the bytes of a length-delimited field, or a fixed-width field's bytes. */
  next(): { number: number; wire: number; value: bigint | Uint8Array } {
    const key = this.varint(), wire = Number(key & 7n), number = Number(key >> 3n);
    if (wire === 0) return { number, wire, value: this.varint() };
    if (wire === 1) return { number, wire, value: this.take(8) };
    if (wire === 2) return { number, wire, value: this.take(Number(this.varint())) };
    if (wire === 5) return { number, wire, value: this.take(4) };
    throw new Error(`The protobuf body has an unsupported wire type ${wire}.`);
  }
}

/** Calls `read` with each field of the message in `bytes`. */
function fields(bytes: Uint8Array, read: (number: number, value: bigint | Uint8Array) => void) {
  const reader = new Reader(bytes);
  while (!reader.done) { const { number, value } = reader.next(); read(number, value); }
}
const asBytes = (value: bigint | Uint8Array) => { if (value instanceof Uint8Array) return value; throw new Error("The protobuf body has a field of the wrong type."); };
const asNumber = (value: bigint | Uint8Array) => { if (typeof value === "bigint") return value; throw new Error("The protobuf body has a field of the wrong type."); };
const utf8 = (value: bigint | Uint8Array) => new TextDecoder("utf-8", { fatal: true }).decode(asBytes(value));
const hex = (value: bigint | Uint8Array) => Buffer.from(asBytes(value)).toString("hex");
const fixed64 = (value: bigint | Uint8Array) => Buffer.from(asBytes(value)).readBigUInt64LE(0);
const signed = (value: bigint) => BigInt.asIntN(64, value);

function readProtobuf(body: Uint8Array): OtlpRequest {
  const resourceSpans: NonNullable<OtlpRequest["resourceSpans"]> = [];
  fields(body, (number, value) => {
    if (number !== 1) return;
    // The resource (field 1), such as service.name, is not stored.
    const scopeSpans: { spans: OtlpSpan[] }[] = [];
    fields(asBytes(value), (number, value) => {
      if (number === 2) {
        const spans: OtlpSpan[] = [];
        fields(asBytes(value), (number, value) => { if (number === 2) spans.push(span(asBytes(value))); });
        scopeSpans.push({ spans });
      }
    });
    resourceSpans.push({ scopeSpans });
  });
  return { resourceSpans };
}

function span(bytes: Uint8Array): OtlpSpan {
  const span: OtlpSpan = {};
  fields(bytes, (number, value) => {
    if (number === 1) span.traceId = hex(value);
    else if (number === 2) span.spanId = hex(value);
    else if (number === 4) span.parentSpanId = hex(value);
    else if (number === 5) span.name = utf8(value);
    else if (number === 7) span.startTimeUnixNano = String(fixed64(value));
    else if (number === 8) span.endTimeUnixNano = String(fixed64(value));
    else if (number === 9) (span.attributes ??= []).push(keyValue(asBytes(value), 0));
    else if (number === 15) {
      const status: { code?: number } = {};
      fields(asBytes(value), (number, value) => { if (number === 3) status.code = Number(asNumber(value)); });
      span.status = status;
    }
  });
  return span;
}

function keyValue(bytes: Uint8Array, depth: number): OtlpKeyValue {
  const item: OtlpKeyValue = { key: "" };
  fields(bytes, (number, value) => {
    if (number === 1) item.key = utf8(value);
    if (number === 2) item.value = protobufValue(asBytes(value), depth);
  });
  return item;
}

function protobufValue(bytes: Uint8Array, depth: number): OtlpValue {
  if (depth > MAX_DEPTH) throw new Error(`An attribute nests deeper than ${MAX_DEPTH} levels.`);
  let result: OtlpValue = {};
  fields(bytes, (number, value) => {
    if (number === 1) result = { stringValue: utf8(value) };
    else if (number === 2) result = { boolValue: asNumber(value) !== 0n };
    else if (number === 3) result = { intValue: String(signed(asNumber(value))) };
    else if (number === 4) result = { doubleValue: Buffer.from(asBytes(value)).readDoubleLE(0) };
    else if (number === 5) {
      const values: OtlpValue[] = [];
      fields(asBytes(value), (number, value) => { if (number === 1) values.push(protobufValue(asBytes(value), depth + 1)); });
      result = { arrayValue: { values } };
    } else if (number === 6) {
      const values: OtlpKeyValue[] = [];
      fields(asBytes(value), (number, value) => { if (number === 1) values.push(keyValue(asBytes(value), depth + 1)); });
      result = { kvlistValue: { values } };
    } else if (number === 7) result = { bytesValue: Buffer.from(asBytes(value)).toString("base64") };
  });
  return result;
}
