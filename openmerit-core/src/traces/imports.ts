// Imports: traces a team already records elsewhere, read through that service's API and converted to
// stored spans and feedback, so imported and captured calls are kept and read back alike. Each span
// and feedback keeps its source's ID, so reading it again replaces it. Imported calls carry no
// OpenMerit task: a project's rules give each one its call site's `agent/task` from what the source
// recorded about it, and a call no rule matches is kept without one.
import { BRAINTRUST_REQUEST, convertDialect } from "./dialects.ts";
import { GENAI_CONVENTIONS, type CallAttributes, type Feedback, type StoredSpan, type ToolExecutionAttributes } from "./types.ts";

/**
 * Gives matching calls a task. Every condition the rule sets must hold, and the first rule that
 * matches wins. Values are compared exactly.
 */
export interface TaskRule {
  /** The task, as the inventory names it: `agent/task`. */
  task: string;
  /** The call's own name in the source, such as a Langfuse generation's or a Braintrust span's name. */
  name?: string;
  /** The name of the trace the call is in: in Braintrust, its root span's. */
  traceName?: string;
  /** A tag the call's trace has: in Braintrust, its root span or the call's own span. */
  tag?: string;
  /** Metadata the call has, by key and value: in Braintrust, the call's own beside its root span's. */
  metadata?: Record<string, string>;
}

/** What a rule can match a call on. */
interface Recorded { name: string; traceName: string; tags: string[]; metadata: Record<string, unknown> }

const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

/** Why rules are refused, or null. */
export function rulesProblem(rules: unknown): string | null {
  if (!Array.isArray(rules)) return "rules must be a list of rules, such as [{\"traceName\": \"support-triage\", \"task\": \"support/triage\"}].";
  if (rules.length > 500) return "Send at most 500 rules.";
  for (const [index, rule] of rules.entries()) {
    const where = `Rule ${index + 1}`;
    if (!plain(rule)) return `${where} is not an object.`;
    const unknown = Object.keys(rule).filter(key => !["task", "name", "traceName", "tag", "metadata"].includes(key));
    if (unknown.length) return `${where} has ${unknown.join(", ")}: a rule has task, and name, traceName, tag or metadata to match.`;
    if (typeof rule.task !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(rule.task)) return `${where}'s task is not agent/task, such as "support/triage".`;
    for (const key of ["name", "traceName", "tag"]) if (rule[key] !== undefined && (typeof rule[key] !== "string" || !rule[key])) return `${where}'s ${key} is not text.`;
    if (rule.metadata !== undefined && (!plain(rule.metadata) || !Object.keys(rule.metadata).length || Object.values(rule.metadata).some(value => typeof value !== "string"))) return `${where}'s metadata is not an object of text values.`;
    if (rule.name === undefined && rule.traceName === undefined && rule.tag === undefined && rule.metadata === undefined) return `${where} matches every call: give it a name, traceName, tag or metadata.`;
  }
  return null;
}

/** The call's task: the one it recorded as metadata `openmerit.task`, else the first matching rule's. */
export function taskOf(call: Recorded, rules: readonly TaskRule[]): string | undefined {
  const own = text(call.metadata["openmerit.task"]);
  if (own) return own;
  return rules.find(rule =>
    (rule.name === undefined || rule.name === call.name) && (rule.traceName === undefined || rule.traceName === call.traceName) && (rule.tag === undefined || call.tags.includes(rule.tag))
    && (rule.metadata === undefined || Object.entries(rule.metadata).every(([key, value]) => String(call.metadata[key] ?? "") === value)))?.task;
}

// Langfuse: observations from its Observations API v2 (GET /api/public/v2/observations), and scores
// from its Scores API v3 (GET /api/public/v3/scores). An observation holds what the Langfuse SDKs
// record as `langfuse.observation.*` span attributes, which dialects.ts already converts.

/** The observation fields an import asks Langfuse for. */
export const LANGFUSE_FIELDS = "core,basic,io,metadata,model,usage,prompt,trace_context";
/** The observation types that are model calls and tool executions; the rest are spans around them. */
export const LANGFUSE_TYPES = ["GENERATION", "TOOL"];

/** Metadata Langfuse adds itself, about the SDK that sent the observation. */
const SDK_METADATA = /^(scope\.|resourceAttributes\.)/;

/** Langfuse observations as stored spans, with their tasks from `rules`. Observations that are not model calls or tool executions are left out. */
export function langfuseSpans(observations: readonly unknown[], rules: readonly TaskRule[]): StoredSpan[] {
  const spans: StoredSpan[] = [];
  for (const observation of observations) {
    if (!plain(observation) || !LANGFUSE_TYPES.includes(String(observation.type))) continue;
    const id = text(observation.id), traceId = text(observation.traceId), start = text(observation.startTime);
    if (!id || !traceId || !start) continue;
    const name = text(observation.name) ?? "", traceName = text(observation.traceName) ?? "";
    const tags = Array.isArray(observation.tags) ? observation.tags.filter((tag): tag is string => typeof tag === "string") : [];
    const metadata = plain(observation.metadata) ? Object.fromEntries(Object.entries(observation.metadata).filter(([key]) => !SDK_METADATA.test(key))) : {};
    const json = (value: unknown) => (plain(value) && Object.keys(value).length ? JSON.stringify(value) : undefined);
    const recorded: Record<string, unknown> = {
      "langfuse.observation.type": String(observation.type).toLowerCase(),
      "langfuse.observation.input": observation.input ?? undefined, "langfuse.observation.output": observation.output ?? undefined,
      "langfuse.observation.model.name": text(observation.model), "langfuse.observation.model.parameters": json(observation.modelParameters),
      "langfuse.observation.usage_details": json(observation.usageDetails), "langfuse.observation.cost_details": json(observation.costDetails),
      "langfuse.observation.level": text(observation.level), "langfuse.observation.status_message": text(observation.statusMessage),
      "langfuse.user.id": text(observation.userId), "langfuse.session.id": text(observation.sessionId),
      // What the call was recorded with, kept for rules written later and for the reader.
      "langfuse.observation.name": name || undefined, "langfuse.trace.name": traceName || undefined, "langfuse.trace.tags": tags.length ? tags : undefined,
      "langfuse.observation.metadata": Object.keys(metadata).length ? metadata : undefined, "langfuse.environment": text(observation.environment),
      "langfuse.prompt.name": text(observation.promptName), "langfuse.prompt.version": typeof observation.promptVersion === "number" ? observation.promptVersion : undefined,
    };
    const attributes = Object.fromEntries(Object.entries(recorded).filter(([, value]) => value !== undefined));
    convertDialect(name, attributes);
    const operation = attributes["gen_ai.operation.name"];
    if (operation !== "chat" && operation !== "execute_tool") continue;
    if (operation === "chat") {
      const task = taskOf({ name, traceName, tags, metadata }, rules);
      if (task) attributes["openmerit.task"] = task;
    }
    const parentId = text(observation.parentObservationId);
    spans.push({
      id, traceId, ...(parentId ? { parentId } : {}), startTime: start, endTime: text(observation.endTime) ?? start, conventions: GENAI_CONVENTIONS,
      attributes: attributes as unknown as CallAttributes & ToolExecutionAttributes,
    });
  }
  return spans;
}

/**
 * Langfuse scores as feedback on a call (an observation's score) or a run (a trace's). A score the
 * application sent is explicit, a person's annotation in Langfuse a review, and a correction an
 * implicit edit with the corrected text. Langfuse's own evaluators' scores, a model's verdicts, are
 * left out, as are scores on sessions and experiments.
 */
export function langfuseFeedback(scores: readonly unknown[]): Feedback[] {
  const feedback: Feedback[] = [];
  for (const score of scores) {
    if (!plain(score) || !plain(score.subject)) continue;
    const id = text(score.id), name = text(score.name), time = text(score.timestamp), subject = score.subject, on = text(subject.id);
    const source = String(score.source ?? "").toUpperCase(), type = String(score.dataType ?? "").toUpperCase();
    if (!id || !name || !time || !on || source === "EVAL" || (subject.kind !== "observation" && subject.kind !== "trace")) continue;
    const value = score.value;
    const item: Feedback = {
      id: `langfuse:${id}`, ...(subject.kind === "observation" ? { callId: on } : { traceId: on }),
      kind: source === "ANNOTATION" ? "review" : type === "CORRECTION" ? "implicit" : "explicit", name, time,
    };
    if (type === "CORRECTION") { if (typeof value === "string") item.editedText = value; }
    else if (typeof value === "boolean" || typeof value === "number" || typeof value === "string") item.value = value;
    const comment = text(score.comment), by = text(score.authorUserId);
    if (comment) item.comment = comment;
    if (by) item.by = by;
    feedback.push(item);
  }
  return feedback;
}

// Braintrust: a project's logs, as its API returns them (POST /btql with project_logs, or the fetch
// endpoint): one event per span, with its type in span_attributes, the run as root_span_id and the
// parent spans as span_parents, all by span ID. A run's name, tags and the application's metadata are
// usually on its root span, so rules read them from there.

/** A Braintrust log event: the fields an import reads. */
export interface BraintrustEvent {
  id?: unknown; span_id?: unknown; root_span_id?: unknown; span_parents?: unknown; is_root?: unknown; created?: unknown;
  span_attributes?: unknown; input?: unknown; output?: unknown; expected?: unknown; error?: unknown; metadata?: unknown; metrics?: unknown;
  scores?: unknown; tags?: unknown; comments?: unknown; audit_data?: unknown; _xact_id?: unknown;
}

const seconds = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? new Date(Math.round(value * 1000)).toISOString() : undefined);
const tagsOf = (value: unknown) => (Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === "string") : []);
/** What the application put in a span's metadata, without the request settings Braintrust's wrappers copy there. */
const ownMetadata = (event: BraintrustEvent) => (plain(event.metadata) ? Object.fromEntries(Object.entries(event.metadata).filter(([key]) => !BRAINTRUST_REQUEST.has(key))) : {});
const spanType = (event: BraintrustEvent) => (plain(event.span_attributes) ? event.span_attributes.type : undefined);
/** A span a Braintrust scorer logged, with a model's or a function's verdict: not the application's. */
const scorer = (event: BraintrustEvent) => plain(event.span_attributes) && (event.span_attributes.purpose === "scorer" || event.span_attributes.type === "score");

/** Braintrust's llm and tool spans as stored spans, with their tasks from `rules`. `roots` holds the runs' root spans, by root_span_id. */
export function braintrustSpans(events: readonly BraintrustEvent[], roots: ReadonlyMap<string, BraintrustEvent>, rules: readonly TaskRule[]): StoredSpan[] {
  const spans: StoredSpan[] = [];
  for (const event of events) {
    const type = spanType(event);
    if ((type !== "llm" && type !== "tool") || scorer(event)) continue;
    const id = text(event.span_id), traceId = text(event.root_span_id), metrics = plain(event.metrics) ? event.metrics : {};
    const start = seconds(metrics.start) ?? text(event.created);
    if (!id || !traceId || !start) continue;
    const name = plain(event.span_attributes) ? text(event.span_attributes.name) ?? "" : "";
    const root = roots.get(traceId), rootName = root && plain(root.span_attributes) ? text(root.span_attributes.name) ?? "" : "";
    const tags = [...new Set([...tagsOf(root?.tags), ...tagsOf(event.tags)])], metadata = { ...(root ? ownMetadata(root) : {}), ...ownMetadata(event) };
    const recorded: Record<string, unknown> = {
      "braintrust.span.type": type, "braintrust.input": event.input ?? undefined, "braintrust.output": event.output ?? undefined,
      "braintrust.metadata": plain(event.metadata) ? event.metadata : undefined, "braintrust.metrics": metrics, "braintrust.error": event.error ?? undefined,
      // What the call was recorded with, kept for rules written later and for the reader.
      "braintrust.span.name": name || undefined, "braintrust.root.name": rootName || undefined, "braintrust.tags": tags.length ? tags : undefined,
      "braintrust.app_metadata": Object.keys(metadata).length ? metadata : undefined, "user.id": text(metadata.user_id) ?? text(metadata.userId),
    };
    const attributes = Object.fromEntries(Object.entries(recorded).filter(([, value]) => value !== undefined));
    convertDialect(name, attributes);
    // The request's own metadata is now in the conventions' attributes; the application's is braintrust.app_metadata.
    delete attributes["braintrust.metadata"];
    const operation = attributes["gen_ai.operation.name"];
    if (operation !== "chat" && operation !== "execute_tool") continue;
    if (operation === "chat") {
      const task = taskOf({ name, traceName: rootName, tags, metadata }, rules);
      if (task) attributes["openmerit.task"] = task;
    }
    const parentId = Array.isArray(event.span_parents) ? text(event.span_parents[0]) : undefined;
    spans.push({
      id, traceId, ...(parentId ? { parentId } : {}), startTime: start, endTime: seconds(metrics.end) ?? start, conventions: GENAI_CONVENTIONS,
      attributes: attributes as unknown as CallAttributes & ToolExecutionAttributes,
    });
  }
  return spans;
}

/**
 * Braintrust feedback as OpenMerit feedback: each score and comment on an llm span is feedback on that
 * call, and on a root span feedback on its run. Braintrust keeps one value per score name on a span, so
 * each becomes one feedback item that a later sync replaces. A score or comment a person gave in
 * Braintrust's app is a review; one the application logged is explicit. An expected output is editedText:
 * a review when a person set it, an implicit edit when the application did. Spans Braintrust's scorers logged, a model's verdicts,
 * are left out, as are scores on other spans.
 */
export function braintrustFeedback(events: readonly BraintrustEvent[]): Feedback[] {
  const feedback: Feedback[] = [];
  for (const event of events) {
    if (scorer(event)) continue;
    const span = text(event.span_id), run = text(event.root_span_id), type = spanType(event);
    const on = type === "llm" && span ? { callId: span } : event.is_root === true && run ? { traceId: run } : null;
    if (!on || !span) continue;
    // Who last set each score, and the expected output, from the span's audit trail: a person in Braintrust's
    // app (source "app"), or the application through the API. Through the API, the user Braintrust names is
    // the API key's owner, not who gave the feedback, so only a person's is kept.
    const setBy = new Map<string, { person: boolean; by?: string }>();
    let lastMerge: { person: boolean; by?: string } | undefined;
    for (const item of Array.isArray(event.audit_data) ? event.audit_data.filter(plain) : []) {
      const change = plain(item.audit_data) ? item.audit_data : {}, path = Array.isArray(change.path) ? change.path : [];
      if (change.action !== "merge") continue;
      const person = item.source === "app", by = person && plain(item.metadata) ? text(item.metadata.user_id) : undefined, who = { person, ...(by ? { by } : {}) };
      if (path[0] === "scores") for (const name of plain(change.to) ? Object.keys(change.to) : typeof path[1] === "string" ? [path[1]] : []) setBy.set(`score:${name}`, who);
      if (path[0] === "expected") setBy.set("expected", who);
      lastMerge = who;
    }
    // Braintrust records no time for a score, so it takes the span's; it expires with its call.
    const time = seconds(plain(event.metrics) ? event.metrics.end : undefined) ?? text(event.created);
    if (!time) continue;
    if (plain(event.scores)) {
      for (const [name, value] of Object.entries(event.scores)) {
        if (typeof value !== "number") continue;
        const who = setBy.get(`score:${name}`);
        feedback.push({ id: `braintrust:${span}:score:${name}`, ...on, kind: who?.person ? "review" : "explicit", name, value, time, ...(who?.by ? { by: who.by } : {}) });
      }
    }
    // An expected output is what the answer should have been: a reviewer's, unless the application set it.
    // Braintrust records it as a change of its own only when it changes alone; sent with scores, it rides on
    // the last change, and logged with the span it has none, so the application set it.
    if (event.expected !== null && event.expected !== undefined) {
      const who = setBy.get("expected") ?? lastMerge;
      feedback.push({ id: `braintrust:${span}:expected`, ...on, kind: who?.person ? "review" : "implicit", name: "expected", editedText: typeof event.expected === "string" ? event.expected : JSON.stringify(event.expected), time, ...(who?.by ? { by: who.by } : {}) });
    }
    for (const comment of Array.isArray(event.comments) ? event.comments.filter(plain) : []) {
      const said = plain(comment.comment) ? text(comment.comment.text) : undefined, id = text(comment.id), at = text(comment.created) ?? time;
      if (!said || !id) continue;
      const fromApp = comment.source === "app", author = fromApp && plain(comment.metadata) ? text(comment.metadata.user_id) : undefined;
      feedback.push({ id: `braintrust:comment:${id}`, ...on, kind: fromApp ? "review" : "explicit", name: "comment", comment: said, time: at, ...(author ? { by: author } : {}) });
    }
  }
  return feedback;
}
