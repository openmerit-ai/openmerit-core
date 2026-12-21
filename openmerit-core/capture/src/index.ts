// @openmerit/capture: records an application's model calls for OpenMerit. Wrap a provider's client
// once per task; each call through it is sent, request and answer as the provider sent them, to the
// OpenMerit server's OTLP endpoint in the background. The server converts them to the OpenTelemetry
// GenAI conventions and removes secrets. Nothing here throws into the application or changes what the
// client returns, and the package has no dependencies, so it runs in Node, Bun, Deno and Workers.
import { anthropicEvents, openAIChunks } from "./streams.ts";

export interface CaptureOptions {
  /** The OpenMerit server, such as http://localhost:7330. Default: the OPENMERIT_URL environment variable. */
  url?: string;
  /** The project's ingest key, from `openmerit ingest-key`. Default: the OPENMERIT_INGEST_KEY environment variable. */
  key?: string;
  /** Changes a call before it is sent, such as to remove personal data. It gets copies: changing them changes nothing in the application. */
  mask?: (call: { request: unknown; response: unknown }) => { request: unknown; response: unknown };
  /** How long calls wait to be sent together, in milliseconds. Default: 1000. */
  interval?: number;
  /** Told when sending fails; by default the first failure is logged with console.warn. */
  onError?: (error: unknown) => void;
  /** The fetch to send with. Default: the global fetch. */
  fetch?: typeof fetch;
}

export interface WrapOptions {
  /** The task the calls belong to, as OpenMerit's inventory names it: `agent/task`, such as "support/triage". */
  task: string;
}

export interface FeedbackInput {
  /** The call it is about, from `callId(result)`. */
  callId: string;
  /** explicit: thumbs, a rating or a comment from a user. implicit: an edit, a regeneration, a retry or an acceptance. */
  kind: "explicit" | "implicit";
  /** Such as "thumbs", "rating", "edited", "regenerated", "retried" or "accepted". */
  name: string;
  value?: boolean | number | string;
  comment?: string;
  /** For an edit: the text the answer was changed to. */
  editedText?: string;
  /** Who gave it, such as the application's user ID. */
  by?: string;
  /** Sending feedback again with the same id replaces the first. */
  id?: string;
}

export interface Capture {
  /** An OpenAI client, or one of an OpenAI-compatible provider, whose chat.completions calls are captured as `task`'s. */
  wrapOpenAI<T extends object>(client: T, options: WrapOptions): T;
  /** An Anthropic client whose messages calls are captured as `task`'s. */
  wrapAnthropic<T extends object>(client: T, options: WrapOptions): T;
  /** The ID OpenMerit gives the call that returned `result` (a response, a stream, or a stream helper), for feedback on it. */
  callId(result: object): string | undefined;
  /** Sends feedback on calls. It never rejects: a failure goes to onError. */
  feedback(feedback: FeedbackInput | FeedbackInput[]): Promise<void>;
  /** Sends every call captured so far; await it before a serverless function or script ends. */
  flush(): Promise<void>;
}

type Json = Record<string, unknown>;
type Method = (this: unknown, ...args: unknown[]) => unknown;
type Chunks = () => { add(item: unknown): void; result(): unknown; finished(): boolean };
interface Call { api: string; host: string | null; task: string; traceId: string; spanId: string; start: number; request: string }

const VERSION = "0.1.0";
/** Calls are sent together once this many bytes wait, or the interval passes; the server takes 8 MB in one request. */
const BATCH_BYTES = 2 * 1024 * 1024;
/** Past this, the oldest waiting calls are dropped rather than held in the application's memory. */
const QUEUE_BYTES = 32 * 1024 * 1024;
/** Sends at once, each given this long; the rest wait in the queue, where the limit above applies. */
const SENDING = 2, TIMEOUT_MS = 15_000;
/** The server takes at most 1,000 feedback items in one request. */
const FEEDBACK_BATCH = 500, FEEDBACK_BYTES = 512 * 1024;
/** flush() waits this long at most for streams the application is still reading, such as one piped into a Worker's response. */
const READING_MS = 30_000;
/** A stream the application stopped reading before it ended: what it read is kept, and the call is not a finished answer. */
const CANCELLED = "cancelled";

const env = (name: string): string | undefined => {
  const value = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];
  return value || undefined;
};
const hex = (bytes: number) => [...crypto.getRandomValues(new Uint8Array(bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
const nanos = (ms: number) => `${Math.round(ms)}000000`;
const record = (value: unknown): Json | null => (value && typeof value === "object" && !Array.isArray(value) ? value as Json : null);

/** The host a client sends to, from its baseURL, so the server can name an OpenAI-compatible provider. */
function hostOf(client: object): string | null {
  const base = (client as { baseURL?: unknown }).baseURL;
  try { return typeof base === "string" ? new URL(base).hostname : null; } catch { return null; }
}

/** `target` with the methods at `paths` replaced by `wrap(...)`; every other property is the target's own. */
function intercept<T extends object>(target: T, paths: readonly (readonly string[])[], wrap: (name: string, original: Method, self: object) => Method): T {
  return new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key, object);
      const matching = paths.filter(path => path[0] === key);
      // Methods are bound to the client itself: SDKs keep private fields that a proxy does not have.
      if (!matching.length) return typeof value === "function" ? (value as Method).bind(object) : value;
      if (matching.some(path => path.length === 1) && typeof value === "function") return wrap(String(key), value as Method, object);
      return value && typeof value === "object" ? intercept(value, matching.map(path => path.slice(1)).filter(path => path.length), wrap) : value;
    },
  });
}

/**
 * `stream` with its iteration watched: each item goes to `add`, and `done` runs once when it ends, with
 * CANCELLED when the application stopped reading first. The SDKs' streams iterate through their own
 * `iterator()`, which tee() and toReadableStream() use too, so that is watched where it exists.
 */
function watch(stream: object, add: (item: unknown) => void, done: (error?: unknown) => void, reading: Set<Promise<void>>) {
  const own = (stream as { iterator?: unknown }).iterator;
  const key: PropertyKey = typeof own === "function" ? "iterator" : Symbol.asyncIterator;
  const iterate = Reflect.get(stream, key);
  if (typeof iterate !== "function") return;
  let ended = false, read: Promise<void> | null = null, stopped = () => {};
  const end = (error?: unknown) => {
    if (ended) return;
    ended = true;
    done(error);
    if (read) reading.delete(read);
    stopped();
  };
  Object.defineProperty(stream, key, {
    configurable: true, writable: true,
    value() {
      const inner = (iterate as () => AsyncIterator<unknown>).call(stream);
      // Only a stream being read is waited for by flush(): one nobody reads never ends.
      if (!read && !ended) { read = new Promise<void>(resolve => { stopped = resolve; }); reading.add(read); }
      const iterator: AsyncIterableIterator<unknown> = {
        async next() {
          try {
            const step = await inner.next();
            if (step.done) end(); else { try { add(step.value); } catch { /* never into the application */ } }
            return step;
          } catch (error) { end(error); throw error; }
        },
        async return(value?: unknown) { end(CANCELLED); return inner.return ? inner.return(value) : { done: true, value }; },
        async throw(error?: unknown) { end(error ?? CANCELLED); if (inner.throw) return inner.throw(error); throw error; },
        [Symbol.asyncIterator]() { return iterator; },
      };
      return iterator;
    },
  });
}

/** Starts capturing. Without a url and key, from the options or the environment, it captures nothing and says so once. */
export function createCapture(options: CaptureOptions = {}): Capture {
  const url = (options.url ?? env("OPENMERIT_URL"))?.replace(/\/+$/, ""), key = options.key ?? env("OPENMERIT_INGEST_KEY");
  const send = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const interval = options.interval ?? 1000;
  let warned = false;
  const failed = options.onError ?? ((error: unknown) => {
    if (warned) return;
    warned = true;
    console.warn(`@openmerit/capture: ${error instanceof Error ? error.message : String(error)} Later failures are not logged.`);
  });
  const report = (error: unknown) => { try { failed(error); } catch { /* an onError that throws stays here */ } };
  if (!url || !key) report(new Error("No OpenMerit url or ingest key: set OPENMERIT_URL and OPENMERIT_INGEST_KEY, or pass url and key. Nothing is captured."));
  const ids = new WeakMap<object, string>();
  // Each call is numbered as it is queued, so flush() waits for the calls queued before it and not for later traffic.
  let queue: { span: Json; bytes: number; seq: number }[] = [], queued = 0, seq = 0, due = 0, timer: ReturnType<typeof setTimeout> | null = null, draining = false;
  const sending = new Map<Promise<void>, number>(), reading = new Set<Promise<void>>();

  const post = (path: string, body: string, first = 0) => {
    const done = (async () => {
      try {
        const signal = typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(TIMEOUT_MS) : undefined;
        const response = await send(`${url}${path}`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body, ...(signal ? { signal } : {}) });
        if (!response.ok) report(new Error(`OpenMerit answered ${response.status} to ${path}: ${(await response.text().catch(() => "")).slice(0, 300)}`));
      } catch (error) { report(error); }
    })();
    sending.set(done, first);
    void done.finally(() => { sending.delete(done); pump(); });
    return done;
  };

  /** Sends waiting calls in batches, at most SENDING at once: all of them once the interval passed or on flush(), otherwise only full batches. */
  const pump = () => {
    while (queue.length && sending.size < SENDING && (draining || queued >= BATCH_BYTES)) {
      let bytes = 0, count = 0;
      while (count < queue.length && (count === 0 || bytes + queue[count]!.bytes <= BATCH_BYTES)) bytes += queue[count++]!.bytes;
      const batch = queue.slice(0, count);
      queue = queue.slice(count);
      queued -= bytes;
      void post("/api/otlp/v1/traces", JSON.stringify({ resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [{ scope: { name: "@openmerit/capture", version: VERSION }, spans: batch.map(item => item.span) }] }] }), batch[0]!.seq);
    }
    if (!queue.length) draining = false;
  };
  const drain = () => { if (timer) { clearTimeout(timer); timer = null; } draining = true; pump(); };

  const enqueue = (call: Call, response: unknown, error?: unknown) => {
    if (!url || !key) return;
    try {
      // The request was copied as text when the call started, so a later change to the application's objects is not recorded.
      let request: unknown = JSON.parse(call.request), answer = response;
      if (options.mask) ({ request, response: answer } = options.mask({ request, response: response === null || response === undefined ? response : JSON.parse(JSON.stringify(response)) }));
      const attributes: Json = { "openmerit.capture.api": call.api, "openmerit.task": call.task, "openmerit.raw.request": JSON.stringify(request) };
      if (answer !== null && answer !== undefined) attributes["openmerit.raw.response"] = JSON.stringify(answer);
      if (call.host) attributes["server.address"] = call.host;
      if (error !== undefined) attributes["error.type"] = errorType(error);
      const model = record(request)?.model;
      const span = {
        traceId: call.traceId, spanId: call.spanId, name: `chat ${typeof model === "string" ? model : ""}`.trim(), kind: 3,
        startTimeUnixNano: nanos(call.start), endTimeUnixNano: nanos(Date.now()),
        attributes: Object.entries(attributes).map(([name, value]) => ({ key: name, value: { stringValue: String(value) } })),
        ...(error !== undefined ? { status: { code: 2, message: error instanceof Error ? error.message.slice(0, 500) : String(error) } } : {}),
      };
      const bytes = JSON.stringify(span).length;
      queue.push({ span, bytes, seq: ++seq });
      queued += bytes;
      while (queued > QUEUE_BYTES && queue.length > 1) queued -= queue.shift()!.bytes;
      pump();
      // A timer set during a Worker's request may never fire once the request ends: one past its time is replaced.
      if (timer && Date.now() > due + interval) { clearTimeout(timer); timer = null; }
      if (!timer && queue.length) {
        due = Date.now() + interval;
        timer = setTimeout(drain, interval);
        // In Node, a waiting send does not keep a finished script running; flush() sends it.
        (timer as { unref?: () => void }).unref?.();
      }
    } catch (failure) { report(failure); }
  };

  /** Watches what a captured method returned, without changing it or reading it earlier than the application would. */
  const observe = (call: Call, result: unknown, helper: boolean, streamed: boolean, chunks: Chunks) => {
    if (!result || typeof result !== "object") return;
    const answered = (value: unknown) => {
      if (value && typeof value === "object") ids.set(value, call.spanId);
      if (!streamed || !value || typeof value !== "object") return enqueue(call, value);
      const answer = chunks();
      // A stream left after its answer finished, before trailing chunks such as usage, is a finished answer.
      watch(value, item => answer.add(item), error => enqueue(call, answer.result(), error === CANCELLED && answer.finished() ? undefined : error), reading);
    };
    const failedCall = (error: unknown) => enqueue(call, null, error);
    // A stream helper, such as messages.stream(), returns its stream at once and resolves its final answer at the end.
    if (helper) {
      ids.set(result, call.spanId);
      const final = (result as Json).finalChatCompletion ?? (result as Json).finalMessage, on = (result as Json).on;
      if (typeof final !== "function") return;
      // Asking for the final answer early would mark the helper's errors as handled, hiding them from the application, which
      // the SDKs otherwise raise as unhandled rejections. After "end", which follows errors and aborts too, it only reads the outcome.
      const outcome = () => (final as () => Promise<unknown>).call(result).then(value => enqueue(call, value), failedCall).catch(report);
      if (typeof on === "function") (on as (event: string, listener: () => void) => unknown).call(result, "end", outcome); else outcome();
      return;
    }
    // The SDKs' promises read the response when something first asks for the parsed result, through parse(); asResponse()
    // reads the raw response instead. Watching parse() leaves asResponse() working, and runs before the application's own handler.
    const parse = (result as { parse?: unknown }).parse;
    if (typeof parse === "function") {
      let watched = false;
      Object.defineProperty(result, "parse", {
        configurable: true, writable: true,
        value(this: unknown, ...args: unknown[]) {
          const parsed = (parse as Method).apply(this, args);
          if (!watched && parsed && typeof (parsed as Promise<unknown>).then === "function") { watched = true; (parsed as Promise<unknown>).then(answered, failedCall).catch(report); }
          return parsed;
        },
      });
    } else if (typeof (result as Promise<unknown>).then === "function") (result as Promise<unknown>).then(answered, failedCall).catch(report);
  };

  /** A provider method that takes the request as its first argument, captured; what it returns is the application's, unchanged. */
  const captured = (api: string, task: string, host: string | null, chunks: Chunks, rewrap: (client: object) => object) =>
    (name: string, original: Method, self: object): Method => {
      // withOptions() returns a new client, which is captured too.
      if (name === "withOptions") return (...args: unknown[]) => { const client = original.apply(self, args); return client && typeof client === "object" ? rewrap(client) : client; };
      return (...args: unknown[]) => {
        let call: Call | null = null;
        try { call = { api, host, task, traceId: hex(16), spanId: hex(8), start: Date.now(), request: JSON.stringify(args[0] ?? null) }; } catch (error) { report(error); }
        let result: unknown;
        try { result = original.apply(self, args); } catch (error) { if (call) enqueue(call, null, error); throw error; }
        if (call) { try { observe(call, result, name === "stream", record(args[0])?.stream === true, chunks); } catch (error) { report(error); } }
        return result;
      };
    };

  const capture: Capture = {
    wrapOpenAI(client, options) {
      return intercept(client, [["chat", "completions", "create"], ["chat", "completions", "parse"], ["chat", "completions", "stream"], ["withOptions"]],
        captured("openai.chat.completions", options.task, hostOf(client), openAIChunks, next => capture.wrapOpenAI(next, options)));
    },
    wrapAnthropic(client, options) {
      return intercept(client, [["messages", "create"], ["messages", "stream"], ["withOptions"]],
        captured("anthropic.messages", options.task, null, anthropicEvents, next => capture.wrapAnthropic(next, options)));
    },
    callId: result => ids.get(result),
    async feedback(feedback) {
      if (!url || !key) return;
      const items = Array.isArray(feedback) ? feedback : [feedback];
      let batch: FeedbackInput[] = [], bytes = 0;
      for (const item of items) {
        const size = JSON.stringify(item).length * 3;
        if (batch.length && (batch.length >= FEEDBACK_BATCH || bytes + size > FEEDBACK_BYTES)) { await post("/api/feedback", JSON.stringify(batch)); batch = []; bytes = 0; }
        batch.push(item);
        bytes += size;
      }
      if (batch.length) await post("/api/feedback", JSON.stringify(batch));
    },
    async flush() {
      // Streams still being read, such as one piped into a Worker's response, end first, for READING_MS at most.
      if (reading.size) {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([Promise.all([...reading]), new Promise(resolve => { timeout = setTimeout(resolve, READING_MS); })]);
        clearTimeout(timeout);
      }
      // A stream helper's final answer resolves just after its stream ends: let it, so a call just read is sent.
      await new Promise(resolve => setTimeout(resolve, 0));
      const last = seq;
      drain();
      // Calls queued later, by traffic that goes on, are not waited for.
      while (queue.some(item => item.seq <= last) || [...sending.values()].some(first => first <= last)) {
        if (sending.size) await Promise.race(sending.keys()); else drain();
      }
    },
  };
  return capture;
}

/** The conventions' error.type: the provider's status, such as "429", "cancelled" for a stream read only in part, or the error's name. */
function errorType(error: unknown): string {
  if (error === CANCELLED) return CANCELLED;
  const status = record(error)?.status;
  if (typeof status === "number") return String(status);
  return error instanceof Error && error.name && error.name !== "Error" ? error.name : "_OTHER";
}
