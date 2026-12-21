// Imports: traces a team already records elsewhere, read through that service's API and converted to
// stored spans and feedback, so imported and captured calls are kept and read back alike. Each span
// and feedback keeps its source's ID, so reading it again replaces it. Imported calls carry no
// OpenMerit task: a project's rules give each one its call site's `agent/task` from what the source
// recorded about it, and a call no rule matches is kept without one.
import { convertDialect } from "./dialects.ts";
import { GENAI_CONVENTIONS, type CallAttributes, type Feedback, type StoredSpan, type ToolExecutionAttributes } from "./types.ts";

/**
 * Gives matching calls a task. Every condition the rule sets must hold, and the first rule that
 * matches wins. Values are compared exactly.
 */
export interface TaskRule {
  /** The task, as the inventory names it: `agent/task`. */
  task: string;
  /** The call's own name in the source, such as a Langfuse generation's name. */
  name?: string;
  /** The name of the trace the call is in. */
  traceName?: string;
  /** A tag the call's trace has. */
  tag?: string;
  /** Metadata the call has, by key and value. */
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
