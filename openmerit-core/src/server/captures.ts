// The openmerit_captures tool (`openmerit captures`): the calls a project's application sent, read back
// from the trace store, so whoever set up capture can see that a real call arrived whole. Each call is
// one line, with a preview of its prompt and answer and its feedback, and the calls that arrived without
// a prompt, an answer or a task are named with what to change. With call_id, one call is shown in full.
import { DEFAULT_RETENTION, type Scope, type TraceStore } from "../traces/store.ts";
import type { Feedback, StoredCall, StoredSpan } from "../traces/types.ts";

interface Result { text: string; data: Record<string, unknown>; isError?: boolean }

const PREVIEW = 120, FULL = 20_000;
const clip = (value: string, length: number) => (value.length > length ? `${value.slice(0, length - 1)}…` : value);
const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** A message's text and tool calls, on one line. */
function said(message: unknown): string {
  if (!plain(message) || !Array.isArray(message.parts)) return "";
  return message.parts.map(part => {
    if (!plain(part)) return "";
    if (part.type === "text" && typeof part.content === "string") return part.content;
    if (part.type === "tool_call") return `${String(part.name)}(${JSON.stringify(part.arguments ?? {})})`;
    if (part.type === "tool_call_response") return "[tool result]";
    return `[${String(part.type)}]`;
  }).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

/** The last message the application sent, and the answer. */
function preview(call: StoredCall) {
  const input = call.attributes["gen_ai.input.messages"], output = call.attributes["gen_ai.output.messages"];
  const prompt = Array.isArray(input) && input.length ? said(input[input.length - 1]) : "";
  const answer = Array.isArray(output) ? output.map(said).filter(Boolean).join(" ") : "";
  return { prompt: clip(prompt, PREVIEW), answer: clip(answer, PREVIEW) };
}

/** What the call arrived without, that a replay or a task's view needs. A call past content's retention has no prompt or answer any more, which says nothing about how it was sent. */
function missing(call: StoredCall): string[] {
  const attributes = call.attributes, gaps: string[] = [];
  if (!attributes["openmerit.task"]) gaps.push("task");
  if (Date.parse(call.startTime) < Date.now() - DEFAULT_RETENTION.contentDays * 86_400_000) return gaps;
  if (!Array.isArray(attributes["gen_ai.input.messages"]) || !attributes["gen_ai.input.messages"].length) gaps.push("prompt");
  if (!attributes["error.type"] && (!Array.isArray(attributes["gen_ai.output.messages"]) || !attributes["gen_ai.output.messages"].length)) gaps.push("answer");
  return gaps.sort((a, b) => ORDER.indexOf(a) - ORDER.indexOf(b));
}

const ORDER = ["prompt", "answer", "task"];
const CONTENT = "Most instrumentations record prompts and answers only when asked: set OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental and OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=span_only (OpenTelemetry's own; true puts them in log events, which the server does not take), TRACELOOP_TRACE_CONTENT=true (OpenLLMetry), or recordInputs and recordOutputs in the Vercel AI SDK's experimental_telemetry.";
const FIXES: Record<string, string> = {
  prompt: CONTENT, answer: CONTENT,
  task: "Set the attribute openmerit.task to the call site's agent/task on the model call's own span; a parent span's attributes do not reach it. In the Vercel AI SDK, pass experimental_telemetry: { isEnabled: true, metadata: { \"openmerit.task\": \"support/triage\" } }. Calls imported from Langfuse get theirs from the import's rules: openmerit_import lists the calls no rule matched.",
};

const feedbackLine = (item: Feedback) => `${item.name}${item.value === undefined ? "" : ` ${String(item.value)}`}${item.comment ? ` "${clip(item.comment, 60)}"` : ""}${item.traceId ? " (on the run)" : ""}`;

export async function captures(store: TraceStore, scope: Scope, project: string, args: Record<string, unknown>): Promise<Result> {
  if (typeof args.call_id === "string") {
    const span: StoredSpan | null = await store.span(scope, args.call_id);
    if (!span) return { text: `No call ${args.call_id} in ${project}, or it is past retention.`, data: {}, isError: true };
    const feedback = await store.feedback(scope, { calls: [span.id], runs: [span.traceId] });
    const full = JSON.stringify(span, null, 2);
    return {
      text: `${full.length > FULL ? `${full.slice(0, FULL)}\n… ${full.length - FULL} more characters; --json prints it whole.` : full}${feedback.length ? `\nFeedback: ${feedback.map(feedbackLine).join("; ")}` : ""}`,
      data: { call: span, feedback },
    };
  }
  const limit = typeof args.limit === "number" ? Math.max(1, Math.min(Math.trunc(args.limit), 100)) : 10;
  if (typeof args.from === "string" && (!/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/i.test(args.from) || !(Date.parse(args.from) >= 0))) {
    return { text: "from must be an ISO 8601 time with a time zone, such as 2026-12-21T00:00:00Z.", data: {}, isError: true };
  }
  const calls = await store.calls(scope, { ...(typeof args.task === "string" ? { task: args.task } : {}), ...(typeof args.model === "string" ? { model: args.model } : {}), ...(typeof args.from === "string" ? { from: args.from } : {}), limit });
  const filters = [typeof args.task === "string" ? `task ${args.task}` : "", typeof args.model === "string" ? `model ${args.model}` : "", typeof args.from === "string" ? `since ${args.from}` : ""].filter(Boolean).join(", ");
  if (!calls.length) {
    return { text: `${project} has no captured calls${filters ? ` for ${filters}` : ""}. If the application sent some, check its exporter's endpoint and ingest key (openmerit_ingest_key), and that it flushed before exiting; spans that are not model calls or tool executions are not kept.`, data: { calls: [], problems: [] } };
  }
  const feedback = await store.feedback(scope, { calls: calls.map(call => call.id), runs: [...new Set(calls.map(call => call.traceId))] });
  const rows = calls.map(call => {
    const attributes = call.attributes;
    return {
      id: call.id, traceId: call.traceId, time: call.startTime, task: attributes["openmerit.task"] ?? null, model: attributes["gen_ai.request.model"] ?? null,
      inputTokens: attributes["gen_ai.usage.input_tokens"] ?? null, outputTokens: attributes["gen_ai.usage.output_tokens"] ?? null, costUsd: attributes["openmerit.cost.usd"] ?? null,
      error: attributes["error.type"] ?? null, ...preview(call), missing: missing(call),
      feedback: feedback.filter(item => item.callId === call.id || item.traceId === call.traceId),
    };
  });
  const counts = new Map<string, number>();
  for (const row of rows) for (const gap of row.missing) counts.set(gap, (counts.get(gap) ?? 0) + 1);
  const problems = [...counts].map(([gap, count]) => `${count} of ${rows.length} call${rows.length === 1 ? "" : "s"} arrived without ${gap === "answer" ? "an answer" : `a ${gap}`}.${FIXES[gap] ? ` ${FIXES[gap]}` : ""}`);
  const line = (row: (typeof rows)[number]) => [
    `- ${row.time} ${row.task ?? "(no task)"} on ${row.model ?? "(no model)"} [${row.id}, run ${row.traceId}]`,
    row.inputTokens !== null || row.outputTokens !== null ? `, ${row.inputTokens ?? "?"} in / ${row.outputTokens ?? "?"} out` : "",
    typeof row.costUsd === "number" ? `, $${row.costUsd}` : "", row.error ? `, failed: ${row.error}` : "",
    `\n  ${row.prompt ? `"${row.prompt}"` : "(no prompt)"} → ${row.answer ? `"${row.answer}"` : row.error ? "(failed)" : "(no answer)"}`,
    row.feedback.length ? `\n  Feedback: ${row.feedback.map(feedbackLine).join("; ")}` : "",
  ].join("");
  const text = [`${project}'s ${rows.length === 1 ? "latest call" : `latest ${rows.length} calls`}${filters ? ` for ${filters}` : ""}, newest first:`, ...rows.map(line),
    problems.length ? `\n${problems.join("\n")}` : "\nEach arrived with its prompt, answer and task.", "openmerit_captures with call_id shows one call in full."].join("\n");
  return { text, data: { calls: rows, problems } };
}
