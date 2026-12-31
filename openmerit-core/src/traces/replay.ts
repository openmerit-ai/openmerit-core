// Replay: a stored call sent again to another model, and that model's answer beside production's.
// The stored call becomes Pi's context (its system prompt, messages, images and tools) and is sent in
// one metered call with the answer schema and token limit it was made with. No tool runs and nothing
// is graded: how the two answers are compared is the caller's.
// A call that cannot be sent as production sent it is refused with the reason, instead of replayed
// without the part: a candidate that never saw the file would be compared with an answer that did.
// The same holds for a request whose tool calls and results do not pair up, which a provider
// rejects, and for an answer production never finished.
// A call that asked for JSON without a recorded schema, as OpenAI's `json_object` mode does, asks the
// candidate the same way when its request says JSON, as that mode requires: otherwise its schema was
// likely sent but not recorded, as the AI SDK's generateObject records it, and the call is refused.
// Not sent as production sent it: temperature, stop sequences and reasoning level, which the client
// does not take and which stay on the stored call; the answer schema and JSON mode on an Anthropic
// endpoint, as in evals; and an empty tool result, which Pi sends as "(no tool output)".
import type { Api, Context, ImageContent, Message as PiMessage, Model, TextContent, ToolCall as PiToolCall } from "@earendil-works/pi-ai";
import { assistantMessage, completionOf, schemaOf, type Meter, type ModelClient } from "../ranking/clients.ts";
import type { Completion, ToolCall } from "../ranking/types.ts";
import type { ChatMessage, OtherPart, Part, StoredCall, ToolCallPart, ToolCallResponsePart } from "./types.ts";

/** What a model answered: its text and its tool calls, their arguments as JSON text. A candidate's `Completion` has the same two fields. */
export interface Answer { text: string; toolCalls: ToolCall[] }

export type ReplayRequest =
  | {
    ok: true;
    /** The recorded request as Pi sends it. */
    context: Context;
    /** The JSON schema the call asked its answer in, when it asked for one. */
    schema?: object;
    /** The call asked for any JSON object, without a schema. */
    jsonObject?: true;
    /** The call's output token limit, when it set one. */
    maxTokens?: number;
    /** The request holds images, so only a model that takes them can be sent it. */
    images: boolean;
    production: Answer;
  }
  /** `reason`: why the call cannot be replayed as production sent it, in one sentence. */
  | { ok: false; reason: string };

/**
 * How a replay ended. `answered`: the candidate's answer is there to compare with production's.
 * `failed`: its endpoint gave an error or no answer (`candidate.status`, `candidate.error`), so there
 * is nothing to compare. `refused`: the call cannot be replayed on this candidate, and nothing was sent.
 */
export type Replay =
  | { outcome: "answered" | "failed"; production: Answer; candidate: Completion }
  | { outcome: "refused"; reason: string };

/** The part types a replay can send, by the role of the message that holds them. A model's reasoning is left out: no other model reads it. */
const SENDABLE: Record<string, readonly string[]> = {
  system: ["text"], developer: ["text"], user: ["text", "blob", "tool_call_response"], tool: ["tool_call_response"], assistant: ["text", "tool_call", "reasoning"],
};
const isSystem = (role: string) => role === "system" || role === "developer";

/** The conventions' finish reasons of an answer the model finished. Any other, such as "length" or "content_filter", is not an answer to compare with. */
const FINISHED: readonly string[] = ["stop", "tool_call"];

const plain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const string = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
const json = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value ?? null));
const textOf = (parts: readonly Part[]): string => parts.flatMap(part => (part.type === "text" && typeof part.content === "string" ? [part.content] : [])).join("");
const toolCalls = (parts: readonly Part[]) => parts.filter((part): part is ToolCallPart => part.type === "tool_call");
const list = (items: Iterable<string>): string => [...new Set(items)].join(", ");

/** A tool call's arguments as an object, or null when they are neither an object nor the JSON text of one. */
function argumentsOf(value: unknown): PiToolCall["arguments"] | null {
  if (value === undefined || value === null) return {};
  let read = value;
  if (typeof value === "string") try { read = JSON.parse(value); } catch { return null; }
  return plain(read) ? read as PiToolCall["arguments"] : null;
}

/** An image sent inline, which Pi can send: its base64 data and MIME type. */
const imageOf = (part: Part): ImageContent | null => {
  const data = string((part as OtherPart).content), mimeType = string((part as OtherPart).mime_type);
  return part.type === "blob" && part.modality === "image" && data && mimeType ? { type: "image", data, mimeType } : null;
};

/** A part as a person reads it: a linked image, not a uri. */
const named = (part: Part): string => {
  const kind = string((part as OtherPart).modality);
  return part.type === "uri" ? `a linked ${kind ?? "file"}` : part.type === "file" ? `an uploaded ${kind ?? "file"}` : kind ?? part.type;
};

/** What stops a part from being sent in a message of a role that may hold `allowed`, or null. */
function fault(part: Part, allowed: readonly string[]): string | null {
  if (!allowed.includes(part.type)) return named(part);
  if (part.type === "text" && typeof part.content !== "string") return "a text part without its text";
  if (part.type === "blob" && !imageOf(part)) return part.modality === "image" ? "an image without its data" : named(part);
  if (part.type === "tool_call" && !string(part.name)) return "a tool call without a name";
  if (part.type === "tool_call" && argumentsOf(part.arguments) === null) return "a tool call whose arguments are not a JSON object";
  return null;
}
const faults = (parts: readonly Part[], allowed: readonly string[]): string[] => parts.flatMap(part => fault(part, allowed) ?? []);

/**
 * A stored call as the request a replay sends, with production's answer. `model` is the candidate,
 * which Pi records as the writer of the recorded assistant turns. Refused, with the reason, when the
 * call kept no content, failed or did not finish in production, or holds what cannot be sent as
 * production sent it: audio, linked or uploaded files, tools only its provider runs or recorded
 * without their parameters, tool calls and results that do not pair up, an empty turn, or a system
 * message after the conversation began.
 */
export function replayRequest(call: StoredCall, model: Model<Api>): ReplayRequest {
  const attributes = call.attributes;
  const refuse = (reason: string): ReplayRequest => ({ ok: false, reason });
  if (attributes["error.type"]) return refuse(`The call failed in production (${attributes["error.type"]}), so it has no answer to compare with.`);
  const input = attributes["gen_ai.input.messages"] ?? [];
  if (!input.length) return refuse("It recorded no messages, as a call kept as metadata only.");
  const answer = attributes["gen_ai.output.messages"]?.[0];
  if (!answer) return refuse("It recorded no answer to compare with.");
  const ended = answer.finish_reason ?? attributes["gen_ai.response.finish_reasons"]?.[0];
  if (ended && !FINISHED.includes(ended)) return refuse(`Production's answer did not finish (${ended}), so it is not one to compare with.`);
  const schema = attributes["openmerit.output.schema"], kind = attributes["gen_ai.output.type"];
  if (kind && kind !== "text" && kind !== "json") return refuse(`It asked for ${kind} output, which a replay cannot ask for.`);
  const jsonObject = kind === "json" && !schema;

  const instructions = attributes["gen_ai.system_instructions"] ?? [];
  if (jsonObject && ![instructions, ...input.map(message => message.parts)].some(parts => /json/i.test(textOf(parts)))) {
    return refuse("It asked for JSON without a recorded schema, and its request does not say JSON, so its schema was likely sent but not recorded.");
  }
  const unsendable = [
    ...faults(instructions, SENDABLE.system!),
    ...input.flatMap(message => (Object.hasOwn(SENDABLE, message.role) ? faults(message.parts, SENDABLE[message.role]!) : [`a ${message.role} message`])),
  ];
  if (unsendable.length) return refuse(`Its request holds ${list(unsendable)}, which a replay cannot send.`);
  const unreadable = faults(answer.parts, SENDABLE.assistant!);
  if (unreadable.length) return refuse(`Its answer holds ${list(unreadable)}, which a replay cannot compare.`);
  if (!textOf(answer.parts).trim() && !toolCalls(answer.parts).length) return refuse("Its answer is empty, so there is nothing to compare with.");
  // Pi's context has one system prompt, so a system message that came later would move to the start.
  const opening = input.findIndex(message => !isSystem(message.role));
  if (opening < 0) return refuse("It recorded no messages to send.");
  if (input.slice(opening).some(message => isSystem(message.role))) return refuse("Its request holds a system message after the conversation began, which a replay would move to the start.");

  const definitions = attributes["gen_ai.tool.definitions"] ?? [];
  const foreign = definitions.filter(tool => tool.type !== "function" || !tool.name);
  if (foreign.length) return refuse(`It offers ${list(foreign.map(tool => tool.name ?? tool.type))}, which only its provider runs.`);
  // Tool definitions are large, so some instrumentations record only their names, or leave them out: the
  // candidate would be offered a tool without knowing its arguments, or no tool to call.
  const bare = definitions.filter(tool => !tool.parameters);
  if (bare.length) return refuse(`It recorded ${list(bare.map(tool => tool.name!))} without parameters, so a replay cannot offer what production offered.`);
  const tools = definitions.map(tool => ({ name: tool.name!, description: tool.description ?? "", parameters: schemaOf(tool.parameters!) }));
  const called = [...input.filter(message => message.role === "assistant"), answer].flatMap(message => toolCalls(message.parts).map(part => String(part.name)));
  const unlisted = called.filter(name => !tools.some(tool => tool.name === name));
  if (unlisted.length) return refuse(`It calls ${list(unlisted)}, which its recorded tools do not list.`);

  // Every call is sent under a new ID: recorded ones may repeat, or be in a form the candidate's provider rejects.
  let sent = 0;
  const callsOf = (message: ChatMessage) => toolCalls(message.parts).map(part => ({
    recorded: string(part.id), call: { type: "toolCall" as const, id: `call_${sent++}`, name: String(part.name), arguments: argumentsOf(part.arguments) ?? {} },
  }));

  const messages: PiMessage[] = [];
  // The calls of the last assistant turn that no result has answered yet. Every API wants each answered, once, before anything else is said.
  let pending: ReturnType<typeof callsOf> = [];
  const unanswered = "Its request holds a tool call with no recorded result.", empty = "Its request holds an empty message, which a replay cannot send.";
  for (const message of input.slice(opening)) {
    if (message.role === "assistant") {
      if (pending.length) return refuse(unanswered);
      const said = textOf(message.parts);
      pending = callsOf(message);
      // Pi leaves out a turn with nothing in it, such as one that recorded only reasoning, which would join the turns around it.
      if (!said.trim() && !pending.length) return refuse(empty);
      messages.push(assistantMessage(model, [...(said ? [{ type: "text" as const, text: said }] : []), ...pending.map(item => item.call)], pending.length ? "toolUse" : "stop"));
      continue;
    }
    // Tool results first: they come straight after the calls they answer, before the user's next words.
    // A result recorded without an ID answers the oldest call still unanswered.
    const results = message.parts.filter((part): part is ToolCallResponsePart => part.type === "tool_call_response");
    for (const part of results) {
      const answered = string(part.id) ? pending.find(item => item.recorded === part.id) : pending[0];
      if (!answered) return refuse("Its request holds a tool result that answers no recorded tool call.");
      pending = pending.filter(item => item !== answered);
      messages.push({ role: "toolResult", toolCallId: answered.call.id, toolName: answered.call.name, content: [{ type: "text", text: json(part.response) }], isError: false, timestamp: Date.now() });
    }
    const said = message.parts.flatMap((part): (TextContent | ImageContent)[] => {
      const image = imageOf(part);
      return part.type === "text" ? [{ type: "text", text: String(part.content) }] : image ? [image] : [];
    });
    if (!said.some(item => item.type === "image" || item.text.trim())) {
      if (!results.length) return refuse(empty);
      continue;
    }
    if (pending.length) return refuse(unanswered);
    // One text part is sent as text, as every endpoint takes it; several parts stay apart, as production sent them.
    messages.push({ role: "user", content: said.length === 1 && said[0]!.type === "text" ? said[0]!.text : said, timestamp: Date.now() });
  }
  if (pending.length) return refuse(unanswered);
  if (messages.at(-1)!.role === "assistant") return refuse("Its request ends with the model's own words for it to continue, which a replay cannot compare.");

  const system = [...instructions.map(part => textOf([part])), ...input.slice(0, opening).map(message => textOf(message.parts))].filter(Boolean).join("\n\n");
  const maxTokens = attributes["gen_ai.request.max_tokens"];
  return {
    ok: true,
    context: { ...(system ? { systemPrompt: system } : {}), messages, ...(tools.length ? { tools } : {}) },
    ...(schema ? { schema } : jsonObject ? { jsonObject: true as const } : {}), ...(maxTokens ? { maxTokens } : {}),
    images: input.some(message => message.parts.some(part => imageOf(part))),
    production: { text: textOf(answer.parts), toolCalls: callsOf(answer).map(item => ({ id: item.recorded ?? item.call.id, name: item.call.name, arguments: JSON.stringify(item.call.arguments) })) },
  };
}

/**
 * Sends a stored call to `candidate` once and returns its answer beside production's. The call is
 * metered under `key`, which must be new for every send: the ledger charges a key once. Throws
 * BudgetRefused, as `client.call`, when the ledger refuses the call's cost, and for an endpoint the
 * client does not have.
 */
export async function replay(input: { call: StoredCall; client: ModelClient; candidate: { model: string; endpoint: string } } & Meter): Promise<Replay> {
  const { client, candidate } = input;
  const model = client.model(candidate.endpoint, candidate.model);
  const request = replayRequest(input.call, model);
  if (!request.ok) return { outcome: "refused", reason: request.reason };
  // A model the catalogue does not know is sent no images: Pi would swap them for a placeholder.
  if (request.images && !model.input.includes("image")) return { outcome: "refused", reason: `Its request holds images, which ${candidate.model} is not known to take.` };
  const answer = await client.call(
    { endpoint: candidate.endpoint, model: candidate.model, context: request.context, ...(request.maxTokens ? { maxTokens: request.maxTokens } : {}), ...(request.schema ? { jsonSchema: request.schema } : request.jsonObject ? { jsonObject: true } : {}) },
    { ledger: input.ledger, key: input.key, ...(input.signal ? { signal: input.signal } : {}) },
  );
  return { outcome: answer.ok ? "answered" : "failed", production: request.production, candidate: completionOf(answer) };
}
