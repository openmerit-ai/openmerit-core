// The stored format for an application's production traffic: each model call and tool execution as
// an OpenTelemetry GenAI span, the `openmerit.*` attributes for what the conventions lack, and the
// feedback that points at a call. Imports and capture both write this shape. Nothing in it depends
// on how models are chosen.

/**
 * The release of the OpenTelemetry GenAI semantic conventions these attribute names and message
 * shapes follow (github.com/open-telemetry/semantic-conventions-genai). Every GenAI attribute is
 * still marked Development there, so each stored span says which release it follows.
 */
export const GENAI_CONVENTIONS = "0.1.0";

export type Modality = "image" | "video" | "audio" | "document";

// The conventions give a field that may be absent as `null` by default, so a stored span may hold either.
export interface TextPart { type: "text"; content: string }
/** A tool call the model asked for. `arguments` is an object; an instrumentation that has only the JSON text records that. */
export interface ToolCallPart { type: "tool_call"; id?: string | null; name: string; arguments?: unknown }
/** What a tool answered. `id` is the call's; some instrumentations leave it out. */
export interface ToolCallResponsePart { type: "tool_call_response"; id?: string | null; response: unknown }
export interface ReasoningPart { type: "reasoning"; content: string }
/** Data sent inline, such as an image, base64-encoded in `content`. */
export interface BlobPart { type: "blob"; modality: Modality | string; mime_type?: string | null; content?: string | null }
export interface FilePart { type: "file"; modality: Modality | string; mime_type?: string | null; file_id: string }
export interface UriPart { type: "uri"; modality: Modality | string; mime_type?: string | null; uri: string }
/** A call to a tool the provider runs itself, such as web search, with the provider's own fields in `server_tool_call`. */
export interface ServerToolCallPart { type: "server_tool_call"; id?: string | null; name: string; server_tool_call: { type: string; [field: string]: unknown } }
export interface ServerToolCallResponsePart { type: "server_tool_call_response"; id?: string | null; server_tool_call_response: { type: string; [field: string]: unknown } }
/** What was said in an audio part, as text. */
export interface TranscriptionPart { type: "transcription"; content: string }
/** Where the provider replaced earlier turns with its own summary. */
export interface CompactionPart { type: "compaction"; id?: string | null; content?: string | null }
/** A part this release does not define, such as a provider's own or one a newer release added; it keeps its fields. */
export interface OtherPart { type: string; [field: string]: unknown }

/**
 * One part of a message. Stored spans come from other instrumentations too, so a reader checks a
 * part's fields instead of trusting its `type`.
 */
export type Part =
  | TextPart | ToolCallPart | ToolCallResponsePart | ReasoningPart | BlobPart | FilePart | UriPart
  | ServerToolCallPart | ServerToolCallResponsePart | TranscriptionPart | CompactionPart | OtherPart;

export type Role = "system" | "user" | "assistant" | "tool";
export interface ChatMessage { role: Role | string; parts: Part[]; name?: string | null }
export type FinishReason = "stop" | "length" | "content_filter" | "tool_call" | "compaction" | "error";
export interface OutputMessage extends ChatMessage { finish_reason?: FinishReason | string | null }

/** A tool the call offered. A `function` tool is the application's own; any other type is one its provider runs, such as web search. */
export interface ToolDefinition { type: string; name?: string; description?: string | null; parameters?: object | null; [field: string]: unknown }

/** What every stored span has. */
interface Span<Attributes> {
  /** The span's ID in OpenMerit. Feedback points at a call's, and the capture package returns it to the application. */
  id: string;
  /** The run the span belongs to: every call and tool execution of one request shares it. */
  traceId: string;
  /** The span this one ran inside, such as the agent's call that led to a tool execution. */
  parentId?: string;
  /** ISO 8601, as the application recorded them. */
  startTime: string;
  endTime: string;
  /** The GenAI conventions release `attributes` follows, as `GENAI_CONVENTIONS`. */
  conventions: string;
  attributes: Attributes;
}

/** A model call's attributes, by their names in the conventions. Content is absent for a call kept as metadata only. */
export interface CallAttributes {
  /** "chat", "generate_content" or "text_completion". */
  "gen_ai.operation.name": string;
  /** The provider as the conventions name it, such as "openai", "anthropic" or "aws.bedrock". */
  "gen_ai.provider.name": string;
  "gen_ai.request.model": string;
  "gen_ai.response.model"?: string;
  "gen_ai.response.id"?: string;
  "gen_ai.response.finish_reasons"?: string[];
  /** The application's own ID for the conversation, when it has one. */
  "gen_ai.conversation.id"?: string;
  /** The OpenTelemetry attribute for the application's end user. */
  "user.id"?: string;
  /** Set when the call failed, as the conventions' `error.type`: the provider's error code or the exception's name. */
  "error.type"?: string;

  "gen_ai.request.temperature"?: number;
  "gen_ai.request.top_p"?: number;
  "gen_ai.request.top_k"?: number;
  "gen_ai.request.max_tokens"?: number;
  "gen_ai.request.stop_sequences"?: string[];
  "gen_ai.request.seed"?: number;
  "gen_ai.request.frequency_penalty"?: number;
  "gen_ai.request.presence_penalty"?: number;
  "gen_ai.request.choice.count"?: number;
  /** The reasoning effort as sent to the provider, such as "low". */
  "gen_ai.request.reasoning.level"?: string;
  "gen_ai.request.stream"?: boolean;
  /** The kind of output asked for. "json" says only that JSON was asked for; its schema is `openmerit.output.schema`. */
  "gen_ai.output.type"?: "text" | "json" | "image" | "speech";

  /** All input tokens, cached ones included. */
  "gen_ai.usage.input_tokens"?: number;
  /** All output tokens, reasoning included. */
  "gen_ai.usage.output_tokens"?: number;
  "gen_ai.usage.cache_read.input_tokens"?: number;
  "gen_ai.usage.cache_write.input_tokens"?: number;
  "gen_ai.usage.reasoning.output_tokens"?: number;

  "gen_ai.system_instructions"?: Part[];
  "gen_ai.input.messages"?: ChatMessage[];
  /** One message per choice; the first is the answer the application used. */
  "gen_ai.output.messages"?: OutputMessage[];
  "gen_ai.tool.definitions"?: ToolDefinition[];

  /** The task the call belongs to, as the inventory names it: `agent/task`. An import that matched no task has none. */
  "openmerit.task"?: string;
  /** Where the application makes the call, as `file:line`. */
  "openmerit.call_site"?: string;
  /** The JSON schema the call asked its answer in, such as OpenAI's `response_format`. The conventions have no attribute for it. */
  "openmerit.output.schema"?: object;
  /** What the call cost in US dollars, where the provider or the source reported it; otherwise cost is worked out from usage and list prices. */
  "openmerit.cost.usd"?: number;
}

/** One model call. */
export interface StoredCall extends Span<CallAttributes> {
  /** The provider's request and response as they were sent, which only the capture package sees. */
  raw?: { request: unknown; response: unknown };
}

/** A tool execution's attributes: the conventions' `execute_tool` span. */
export interface ToolExecutionAttributes {
  "gen_ai.operation.name": "execute_tool";
  "gen_ai.tool.name": string;
  /** The ID of the model's tool call this execution answers. */
  "gen_ai.tool.call.id"?: string;
  "gen_ai.tool.type"?: string;
  "gen_ai.tool.description"?: string;
  "gen_ai.tool.call.arguments"?: unknown;
  "gen_ai.tool.call.result"?: unknown;
  "error.type"?: string;
}

/** One execution of a tool by the application. */
export type StoredToolExecution = Span<ToolExecutionAttributes>;

/** What the store keeps: a model call or a tool execution. */
export type StoredSpan = StoredCall | StoredToolExecution;

/**
 * One signal about a call's answer, stored apart from the call because it arrives later and often
 * from another service. `explicit` is what the application's user said, `implicit` what they did
 * with the answer, and `review` a person's verdict inside OpenMerit.
 */
export interface Feedback {
  id: string;
  /** The `id` of the call it is about, or, for feedback on a whole run, such as on an agent's answer, `traceId`: one of the two. */
  callId?: string;
  /** The `traceId` of the run it is about. An application sending through an OpenTelemetry exporter knows its run's trace ID, from its active span, more often than a model call's span ID. */
  traceId?: string;
  kind: "explicit" | "implicit" | "review";
  /** What was said or done, as its source names it, such as "thumbs", "rating", "edited", "regenerated", "retried" or "accepted". */
  name: string;
  /** Its value, where it has one: true or false for thumbs or accepted, a number for a rating, a label for a verdict. */
  value?: boolean | number | string;
  comment?: string;
  /** For an edit: the text the answer was changed to. */
  editedText?: string;
  /** Who gave it: the application's end user, or the reviewer in OpenMerit. */
  by?: string;
  /** ISO 8601. */
  time: string;
}
