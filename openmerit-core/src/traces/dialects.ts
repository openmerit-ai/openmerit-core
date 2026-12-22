// Spans from instrumentations that predate the GenAI conventions, converted to them on arrival: the
// Vercel AI SDK's legacy `ai.*` spans (its LegacyOpenTelemetry, and experimental_telemetry in AI SDK 4
// and 5), OpenLLMetry's `gen_ai.prompt.N.*` attributes from before its 0.5 conventions, and Langfuse's
// `langfuse.observation.*` attributes, Braintrust's logged spans (`braintrust.*`, which an import builds), OpenInference's
// `llm.*` and `tool.*` attributes, and the raw requests and responses the capture package sends. A span
// that already names its GenAI operation is left as it is.
// Each conversion moves what it reads into the conventions' attributes and leaves every other
// attribute in place, so nothing the application sent is lost.
import type { ChatMessage, OutputMessage, Part, ToolDefinition } from "./types.ts";

type Attributes = Record<string, unknown>;

/** Converts `attributes` in place, from the dialect it is in, if any. `name` is the span's name. */
export function convertDialect(name: string, attributes: Attributes): void {
  if (Object.hasOwn(attributes, "gen_ai.operation.name")) return;
  if (typeof attributes["openmerit.capture.api"] === "string") captured(attributes);
  else if (typeof attributes["ai.operationId"] === "string") aiSdk(attributes);
  else if (typeof attributes["langfuse.observation.type"] === "string") langfuse(name, attributes);
  else if (typeof attributes["braintrust.span.type"] === "string") braintrust(name, attributes);
  else if (typeof attributes["openinference.span.kind"] === "string") openInference(name, attributes);
  // OpenLLMetry names its request type; a span of another type, such as an embedding or a rerank, is not a call to convert.
  else if (own(attributes, "llm.request.type") ? attributes["llm.request.type"] === "chat" || attributes["llm.request.type"] === "completion" : Object.keys(attributes).some(key => PROMPT.test(key) || COMPLETION.test(key))) openLlmetry(attributes);
}

const own = (attributes: Attributes, key: string) => Object.hasOwn(attributes, key);
/** Sets `to` from `from` unless `to` is already set, and removes `from`. */
function move(attributes: Attributes, from: string, to: string, map: (value: unknown) => unknown = value => value) {
  if (!own(attributes, from)) return;
  const value = map(attributes[from]);
  delete attributes[from];
  if (!own(attributes, to) && value !== undefined && value !== null) attributes[to] = value;
}
const take = (attributes: Attributes, key: string): unknown => { const value = attributes[key]; delete attributes[key]; return value; };
/** JSON text parsed, or the value as it came. Text nested deeper than any message is kept as text, since writing it back out would overflow the stack. */
export const parsed = (value: unknown): unknown => {
  if (typeof value !== "string") return value;
  let result: unknown;
  try { result = JSON.parse(value); } catch { return value; }
  return depth(result) > 64 ? value : result;
};
/** How deeply `value` nests, counted without recursion. */
function depth(value: unknown): number {
  let deepest = 0;
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length) {
    const [item, level] = stack.pop()!;
    if (!item || typeof item !== "object") continue;
    deepest = Math.max(deepest, level + 1);
    if (deepest > 64) return deepest;
    for (const child of Object.values(item)) stack.push([child, level + 1]);
  }
  return deepest;
}
const record = (value: unknown): Attributes | null => (value && typeof value === "object" && !Array.isArray(value) ? value as Attributes : null);
const text = (value: unknown) => (typeof value === "string" ? value : null);
const number = (value: unknown) => { const result = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN; return Number.isFinite(result) ? result : undefined; };
const json = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value ?? null));

/** Finish reasons as the conventions name them, from the AI SDK's ("tool-calls"), OpenAI's ("tool_calls") and Anthropic's ("end_turn"). */
const FINISH: Record<string, string> = {
  "tool-calls": "tool_call", tool_calls: "tool_call", function_call: "tool_call", tool_use: "tool_call", "content-filter": "content_filter", length: "length", max_tokens: "length",
  stop: "stop", end_turn: "stop", stop_sequence: "stop", error: "error",
};
const finish = (value: unknown) => (typeof value === "string" ? (Object.hasOwn(FINISH, value) ? FINISH[value] : value) : undefined);

/** A data: URL as a blob part, any other URL as a uri part. */
function media(url: string, mime: string | null): Part {
  const data = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
  const type = data?.[1] ?? mime;
  const modality = type?.split("/")[0] === "application" ? "document" : type?.split("/")[0] ?? "image";
  if (data?.[2]) return { type: "blob", modality, mime_type: type, content: data[3]! };
  return { type: "uri", modality, mime_type: type, uri: url };
}

// The parts of a message, from the content shapes these instrumentations record: plain text, OpenAI's
// parts, Anthropic's blocks and the AI SDK's prompt parts. A part none of them defines is kept as it came.
// `depth` bounds the tool results nested in tool results that an application could send.
function parts(content: unknown, depth = 0): Part[] {
  if (content === null || content === undefined || content === "") return [];
  if (typeof content === "string") return [{ type: "text", content }];
  if (!Array.isArray(content) || depth > 4) return [{ type: "text", content: json(content) }];
  return content.map((item): Part => {
    const part = record(item);
    if (!part) return { type: "text", content: json(item) };
    switch (part.type) {
      case "text": case "input_text": case "output_text": return { type: "text", content: text(part.text) ?? text(part.content) ?? "" };
      case "reasoning": case "thinking": return { type: "reasoning", content: text(part.text) ?? text(part.thinking) ?? text(part.content) ?? "" };
      // Anthropic's encrypted thinking: reasoning whose text the provider does not show.
      case "redacted_thinking": return { type: "reasoning", content: "" };
      case "image_url": return media(text(record(part.image_url)?.url) ?? text(part.image_url) ?? "", null);
      case "image": {
        // Anthropic's { source: { type: "base64", media_type, data } }, or the AI SDK's { image, mimeType }.
        const source = record(part.source);
        if (source?.type === "base64" && typeof source.data === "string") return { type: "blob", modality: "image", mime_type: text(source.media_type), content: source.data };
        if (source?.type === "url" && typeof source.url === "string") return media(source.url, null);
        const image = text(part.image);
        if (image) return /^(https?|data):/.test(image) ? media(image, text(part.mimeType) ?? text(part.mediaType)) : { type: "blob", modality: "image", mime_type: text(part.mimeType) ?? text(part.mediaType), content: image };
        return { ...part, type: "image" };
      }
      case "file": {
        const data = text(part.data), mime = text(part.mediaType) ?? text(part.mimeType);
        if (data) return /^(https?|data):/.test(data) ? media(data, mime) : { type: "blob", modality: mime?.split("/")[0] === "application" ? "document" : mime?.split("/")[0] ?? "document", mime_type: mime, content: data };
        return { ...part, type: "file" };
      }
      case "tool-call": return { type: "tool_call", id: text(part.toolCallId), name: text(part.toolName) ?? "", arguments: parsed(part.input ?? part.args) };
      case "tool_use": return { type: "tool_call", id: text(part.id), name: text(part.name) ?? "", arguments: part.input };
      case "tool-result": {
        // AI SDK 5 wraps a result as { type: "json" | "text" | "error-text" | ..., value }; AI SDK 4 sends it bare.
        const output = record(part.output);
        return { type: "tool_call_response", id: text(part.toolCallId), response: output && "value" in output ? output.value : part.output ?? part.result };
      }
      case "tool_result": return { type: "tool_call_response", id: text(part.tool_use_id), response: Array.isArray(part.content) ? parts(part.content, depth + 1).map(item => ("content" in item ? item.content : item)).join("\n") : part.content };
      default: return { ...part, type: typeof part.type === "string" ? part.type : "unknown" };
    }
  });
}

/** An OpenAI-format message (role, content, tool_calls, tool_call_id), or an AI SDK or Anthropic one, in the conventions' shape. */
function message(value: unknown): ChatMessage | null {
  const item = record(value);
  if (!item || typeof item.role !== "string") return null;
  if (item.role === "tool" && typeof item.tool_call_id === "string") return { role: "tool", parts: [{ type: "tool_call_response", id: item.tool_call_id, response: Array.isArray(item.content) ? parts(item.content).map(part => ("content" in part ? part.content : "")).join("\n") : item.content }] };
  const content = parts(item.content);
  if (typeof item.reasoning === "string" && item.reasoning) content.unshift({ type: "reasoning", content: item.reasoning });
  if (typeof item.refusal === "string" && item.refusal) content.push({ type: "text", content: item.refusal });
  const calls = Array.isArray(item.tool_calls) ? item.tool_calls : [];
  for (const call of calls) {
    const fields = record(call), fn = record(fields?.function);
    if (fields) content.push({ type: "tool_call", id: text(fields.id), name: text(fn?.name) ?? text(fields.name) ?? "", arguments: parsed(fn?.arguments ?? fields.arguments) });
  }
  const legacy = record(item.function_call);
  if (legacy) content.push({ type: "tool_call", name: text(legacy.name) ?? "", arguments: parsed(legacy.arguments) });
  return { role: item.role, parts: content };
}

/** Messages split into the system instructions at their start and the rest; null when `value` is not a list of messages. */
function conversation(value: unknown): { instructions: Part[]; input: ChatMessage[] } | null {
  const list = Array.isArray(value) ? value : Array.isArray(record(value)?.messages) ? record(value)!.messages as unknown[] : null;
  if (!list?.length) return null;
  const messages = list.map(message);
  if (messages.some(item => !item)) return null;
  const all = messages as ChatMessage[];
  const opening = all.findIndex(item => item.role !== "system" && item.role !== "developer");
  const lead = opening < 0 ? all : all.slice(0, opening);
  return { instructions: lead.flatMap(item => item.parts), input: opening < 0 ? [] : all.slice(opening) };
}

function setConversation(attributes: Attributes, value: unknown): boolean {
  const found = conversation(value);
  if (!found) return false;
  if (found.instructions.length && !own(attributes, "gen_ai.system_instructions")) attributes["gen_ai.system_instructions"] = found.instructions;
  if (!own(attributes, "gen_ai.input.messages")) attributes["gen_ai.input.messages"] = found.input;
  return true;
}

// The Vercel AI SDK's legacy spans. Only the provider calls (doGenerate, doStream) are model calls; the
// spans around them, such as ai.generateText, cover every step of the call and are left out.
const AI_CALLS = new Set(["ai.generateText.doGenerate", "ai.streamText.doStream", "ai.generateObject.doGenerate", "ai.streamObject.doStream"]);
/** The AI SDK's provider IDs, such as "openai.chat" or "google.generative-ai", as the conventions name providers. */
const AI_PROVIDERS: Record<string, string> = {
  openai: "openai", anthropic: "anthropic", google: "gcp.gemini", "google.vertex": "gcp.vertex_ai", vertex: "gcp.vertex_ai", "amazon-bedrock": "aws.bedrock", bedrock: "aws.bedrock",
  azure: "azure.ai.openai", "azure-openai": "azure.ai.openai", mistral: "mistral_ai", groq: "groq", xai: "x_ai", deepseek: "deepseek", perplexity: "perplexity", cohere: "cohere",
};
const aiProvider = (value: unknown) => {
  if (typeof value !== "string") return undefined;
  const [first, second] = value.split(".");
  const known = (key: string) => (Object.hasOwn(AI_PROVIDERS, key) ? AI_PROVIDERS[key] : undefined);
  return known(`${first}.${second}`) ?? known(first!) ?? first;
};

function aiSdk(attributes: Attributes) {
  const operation = attributes["ai.operationId"] as string;
  if (operation === "ai.toolCall") {
    attributes["gen_ai.operation.name"] = "execute_tool";
    move(attributes, "ai.toolCall.name", "gen_ai.tool.name");
    move(attributes, "ai.toolCall.id", "gen_ai.tool.call.id");
    move(attributes, "ai.toolCall.args", "gen_ai.tool.call.arguments", parsed);
    move(attributes, "ai.toolCall.result", "gen_ai.tool.call.result", parsed);
    return;
  }
  if (!AI_CALLS.has(operation)) return;
  attributes["gen_ai.operation.name"] = "chat";
  if (!own(attributes, "gen_ai.provider.name")) { const provider = aiProvider(attributes["ai.model.provider"] ?? attributes["gen_ai.system"]); if (provider) attributes["gen_ai.provider.name"] = provider; }
  // experimental_telemetry's metadata is recorded on every span as ai.telemetry.metadata.<key>, so the task can be set there.
  move(attributes, "ai.telemetry.metadata.openmerit.task", "openmerit.task");
  move(attributes, "ai.model.id", "gen_ai.request.model");
  move(attributes, "ai.response.model", "gen_ai.response.model");
  move(attributes, "ai.response.id", "gen_ai.response.id");
  move(attributes, "ai.settings.maxOutputTokens", "gen_ai.request.max_tokens", number);
  move(attributes, "ai.settings.maxTokens", "gen_ai.request.max_tokens", number);
  for (const [from, to] of [["promptTokens", "input_tokens"], ["inputTokens", "input_tokens"], ["completionTokens", "output_tokens"], ["outputTokens", "output_tokens"], ["reasoningTokens", "reasoning.output_tokens"], ["cachedInputTokens", "cache_read.input_tokens"]] as const) {
    move(attributes, `ai.usage.${from}`, `gen_ai.usage.${to}`, number);
  }
  if (setConversation(attributes, parsed(attributes["ai.prompt.messages"]))) delete attributes["ai.prompt.messages"];
  const tools = attributes["ai.prompt.tools"];
  if (Array.isArray(tools) && !own(attributes, "gen_ai.tool.definitions")) {
    attributes["gen_ai.tool.definitions"] = tools.map(item => {
      const tool = record(parsed(item)) ?? {};
      // A provider tool, such as web search, is the provider's to run: its type is its provider ID.
      if (tool.type !== "function") return { ...tool, type: text(tool.id) ?? "provider", name: text(tool.name) ?? "" } satisfies ToolDefinition;
      return { type: "function", name: text(tool.name) ?? "", description: text(tool.description), parameters: record(tool.parameters ?? tool.inputSchema) } satisfies ToolDefinition;
    });
    delete attributes["ai.prompt.tools"];
  }
  // generateObject asks for JSON. Its schema is recorded only as ai.schema, and only by some versions.
  const object = own(attributes, "ai.response.object");
  if ((object || own(attributes, "ai.schema")) && !own(attributes, "gen_ai.output.type")) attributes["gen_ai.output.type"] = "json";
  move(attributes, "ai.schema", "openmerit.output.schema", value => record(parsed(value)) ?? undefined);
  const output: Part[] = [];
  const reasoning = take(attributes, "ai.response.reasoning");
  if (typeof reasoning === "string" && reasoning) output.push({ type: "reasoning", content: reasoning });
  const said = take(attributes, "ai.response.text") ?? take(attributes, "ai.response.object");
  if (typeof said === "string" && said) output.push({ type: "text", content: said });
  const calls = parsed(take(attributes, "ai.response.toolCalls"));
  if (Array.isArray(calls)) for (const call of calls) { const item = record(call); if (item) output.push({ type: "tool_call", id: text(item.toolCallId), name: text(item.toolName) ?? "", arguments: parsed(item.input ?? item.args) }); }
  const reason = finish(take(attributes, "ai.response.finishReason"));
  if (output.length && !own(attributes, "gen_ai.output.messages")) attributes["gen_ai.output.messages"] = [{ role: "assistant", parts: output, ...(reason ? { finish_reason: reason } : {}) } satisfies OutputMessage];
  const reasons = attributes["gen_ai.response.finish_reasons"];
  if (Array.isArray(reasons)) attributes["gen_ai.response.finish_reasons"] = reasons.map(item => finish(item) ?? item);
  else if (reason) attributes["gen_ai.response.finish_reasons"] = [reason];
  move(attributes, "gen_ai.usage.prompt_tokens", "gen_ai.usage.input_tokens", number);
  move(attributes, "gen_ai.usage.completion_tokens", "gen_ai.usage.output_tokens", number);
}

// OpenLLMetry before its 0.5 conventions: one attribute per field of each message, such as
// gen_ai.prompt.2.tool_calls.0.name, and the tools as llm.request.functions.N.*.
const PROMPT = /^gen_ai\.prompt\.(\d+)\.(.+)$/, COMPLETION = /^gen_ai\.completion\.(\d+)\.(.+)$/, FUNCTION = /^llm\.request\.functions\.(\d+)\.(.+)$/;

const MAX_INDEX = 1000;
/** The indexed attributes matching `pattern` as one object per index, in order, with nested `tool_calls.N.field` as arrays, and the keys they came from. */
function indexed(attributes: Attributes, pattern: RegExp): { items: Attributes[]; keys: string[] } {
  const items: Attributes[] = [], keys: string[] = [];
  for (const key of Object.keys(attributes)) {
    const match = pattern.exec(key);
    if (!match) continue;
    // No message has thousands of parts; an index like 4294967294 would make an array of that length.
    const index = Number(match[1]), field = match[2]!, value = attributes[key], call = /^tool_calls\.(\d+)\.(.+)$/.exec(field);
    if (index > MAX_INDEX || (call && Number(call[1]) > MAX_INDEX)) continue;
    keys.push(key);
    const item = items[index] ??= {};
    if (!call) { if (!own(item, field)) put(item, field, value); continue; }
    // A tool_calls field recorded whole, beside tool_calls.N fields, wins: it is not a list to add to.
    if (own(item, "tool_calls") && !Array.isArray(item.tool_calls)) continue;
    const calls = (item.tool_calls ??= []) as Attributes[];
    put(calls[Number(call[1])] ??= {}, call[2]!, value);
  }
  return { items: items.filter(Boolean), keys };
}
/** Sets `key` as an own property, so a field named `__proto__` is data. */
const put = (object: Attributes, key: string, value: unknown) => Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
const remove = (attributes: Attributes, keys: string[]) => { for (const key of keys) delete attributes[key]; };

/** One message's tool_calls.N.* fields as OpenAI's tool calls. */
const legacyCalls = (value: unknown) => (Array.isArray(value) ? value.map(record).filter(call => call !== null).map(call => ({ id: call.id, function: { name: call.name, arguments: call.arguments } })) : value);
/** Content recorded as JSON text of a list of parts, as the Anthropic instrumentation records blocks, parsed; any other text stays text. */
const legacyContent = (value: unknown) => {
  if (typeof value !== "string" || !/^\s*\[/.test(value)) return value;
  const list = parsed(value);
  return Array.isArray(list) && list.length && list.every(item => typeof record(item)?.type === "string") ? list : value;
};

/** OpenLLMetry's provider names before 0.5, such as "OpenAI" or "MistralAI", as the conventions name them. */
const LLMETRY_PROVIDERS: Record<string, string> = { mistralai: "mistral_ai", vertexai: "gcp.vertex_ai", gemini: "gcp.gemini", bedrock: "aws.bedrock", aws: "aws.bedrock", azure: "azure.ai.openai", watsonx: "ibm.watsonx.ai" };

function openLlmetry(attributes: Attributes) {
  attributes["gen_ai.operation.name"] = take(attributes, "llm.request.type") === "completion" ? "text_completion" : "chat";
  if (!own(attributes, "gen_ai.provider.name") && typeof attributes["gen_ai.system"] === "string") {
    const system = (attributes["gen_ai.system"] as string).toLowerCase();
    attributes["gen_ai.provider.name"] = Object.hasOwn(LLMETRY_PROVIDERS, system) ? LLMETRY_PROVIDERS[system] : system;
  }
  // A completion request's prompt is recorded as gen_ai.prompt.0.user, without a role.
  const prompts = indexed(attributes, PROMPT);
  const messages = prompts.items.map(item => (own(item, "role") || !own(item, "user") ? item : { role: "user", content: item.user })).map(item => ({ ...item, content: legacyContent(item.content), tool_calls: legacyCalls(item.tool_calls) }));
  if (setConversation(attributes, messages)) remove(attributes, prompts.keys);
  // The Anthropic instrumentation records extended thinking as a completion of its own, with the role
  // "thinking", before the answer: it is the answer's reasoning, not a second answer. It writes the
  // call's finish reason on the first completion, so on the thinking one.
  const completions = indexed(attributes, COMPLETION);
  if (completions.items.length && !own(attributes, "gen_ai.output.messages")) {
    const output: OutputMessage[] = [];
    let thinking: Part[] = [], carried: string | undefined;
    for (const item of completions.items) {
      if (item.role === "thinking") { carried ??= finish(item.finish_reason); thinking.push(...parts(legacyContent(item.content)).map((part): Part => (part.type === "text" ? { type: "reasoning", content: part.content } : part))); continue; }
      const converted = message({ role: "assistant", ...item, content: legacyContent(item.content), tool_calls: legacyCalls(item.tool_calls) });
      if (!converted) { output.length = 0; break; }
      const reason = finish(item.finish_reason) ?? carried;
      output.push({ ...converted, parts: [...thinking, ...converted.parts], ...(reason ? { finish_reason: reason } : {}) });
      thinking = [];
      carried = undefined;
    }
    if (thinking.length) output.push({ role: "assistant", parts: thinking, ...(carried ? { finish_reason: carried } : {}) });
    if (output.length) {
      attributes["gen_ai.output.messages"] = output;
      const reasons = output.map(item => item.finish_reason).filter((item): item is string => !!item);
      if (reasons.length && !own(attributes, "gen_ai.response.finish_reasons")) attributes["gen_ai.response.finish_reasons"] = reasons;
      remove(attributes, completions.keys);
    }
  }
  const functions = indexed(attributes, FUNCTION);
  if (functions.items.length && !own(attributes, "gen_ai.tool.definitions")) {
    attributes["gen_ai.tool.definitions"] = functions.items.map(item => ({ type: "function", name: text(item.name) ?? "", description: text(item.description), parameters: record(parsed(item.parameters)) }) satisfies ToolDefinition);
    remove(attributes, functions.keys);
  }
  move(attributes, "gen_ai.usage.prompt_tokens", "gen_ai.usage.input_tokens", number);
  move(attributes, "gen_ai.usage.completion_tokens", "gen_ai.usage.output_tokens", number);
  move(attributes, "gen_ai.usage.cache_read_input_tokens", "gen_ai.usage.cache_read.input_tokens", number);
  move(attributes, "gen_ai.usage.cache_creation_input_tokens", "gen_ai.usage.cache_write.input_tokens", number);
  move(attributes, "llm.usage.reasoning_tokens", "gen_ai.usage.reasoning.output_tokens", number);
  move(attributes, "gen_ai.request.structured_output_schema", "openmerit.output.schema", value => record(parsed(value)) ?? undefined);
  if (own(attributes, "openmerit.output.schema")) attributes["gen_ai.output.type"] ??= "json";
  move(attributes, "gen_ai.user", "user.id");
  move(attributes, "llm.user", "user.id");
  move(attributes, "llm.is_streaming", "gen_ai.request.stream");
}

// Langfuse: an observation's type says what it is, and its input and output are JSON of any shape. A
// generation whose input is not a list of messages, such as a structured prompt the application builds
// itself, keeps its input as it came and gets no messages, so a replay refuses it rather than guess.
function langfuse(name: string, attributes: Attributes) {
  const type = attributes["langfuse.observation.type"];
  if (type !== "tool" && type !== "generation") return;
  move(attributes, "langfuse.user.id", "user.id");
  move(attributes, "langfuse.session.id", "gen_ai.conversation.id");
  if (type === "tool") {
    attributes["gen_ai.operation.name"] = "execute_tool";
    attributes["gen_ai.tool.name"] = name;
    delete attributes["langfuse.observation.type"];
    move(attributes, "langfuse.observation.input", "gen_ai.tool.call.arguments", parsed);
    move(attributes, "langfuse.observation.output", "gen_ai.tool.call.result", parsed);
    return;
  }
  attributes["gen_ai.operation.name"] = "chat";
  delete attributes["langfuse.observation.type"];
  move(attributes, "langfuse.observation.model.name", "gen_ai.request.model");
  const input = parsed(attributes["langfuse.observation.input"]);
  // An input of { messages, tools }, as some integrations record an OpenAI request, carries the tools too; a list of messages does not.
  const tools = record(input)?.tools;
  if (Array.isArray(tools) && !own(attributes, "gen_ai.tool.definitions")) {
    attributes["gen_ai.tool.definitions"] = tools.map(item => {
      const tool = record(item) ?? {}, fn = record(tool.function);
      return fn ? { type: "function", name: text(fn.name) ?? "", description: text(fn.description), parameters: record(fn.parameters) } satisfies ToolDefinition : { ...tool, type: text(tool.type) ?? "function" };
    });
  }
  if (setConversation(attributes, input)) delete attributes["langfuse.observation.input"];
  // An output is a message, or the answer's text. Text that happens to be JSON, such as a structured
  // answer, is still the text the model answered with. A list, or an item with a type, such as the
  // Responses API's function_call, is an answer in a shape this does not read: it gets no messages.
  const recorded = attributes["langfuse.observation.output"], output = parsed(recorded), item = record(output);
  const answer = item?.role ? message(output) : typeof output === "string" ? { role: "assistant", parts: [{ type: "text", content: output }] }
    : typeof recorded === "string" && recorded && !Array.isArray(output) && !own(item ?? {}, "type") ? { role: "assistant", parts: [{ type: "text", content: recorded }] } : null;
  if (answer && !own(attributes, "gen_ai.output.messages")) {
    attributes["gen_ai.output.messages"] = [answer];
    delete attributes["langfuse.observation.output"];
  }
  // Langfuse counts cached and other kinds of tokens apart from `input` and `output` (input_cached_tokens,
  // cache_read_input_tokens, output_reasoning_tokens); the conventions' counts include them.
  const usage = record(parsed(take(attributes, "langfuse.observation.usage_details"))) ?? {};
  const total = (side: "input" | "output", cache: string[]) => (number(usage[side]) === undefined ? undefined
    : Object.keys(usage).filter(key => key === side || (key.startsWith(`${side}_`) && key !== `${side}_tokens`) || cache.includes(key)).reduce((sum, key) => sum + (number(usage[key]) ?? 0), 0));
  const first = (keys: string[]) => keys.map(key => number(usage[key])).find(item => item !== undefined);
  for (const [to, value] of [
    ["input_tokens", total("input", ["cache_read_input_tokens", "cache_creation_input_tokens"]) ?? first(["prompt_tokens", "input_tokens"])],
    ["output_tokens", total("output", []) ?? first(["completion_tokens", "output_tokens"])],
    ["cache_read.input_tokens", first(["cache_read_input_tokens", "input_cached_tokens"])], ["cache_write.input_tokens", first(["cache_creation_input_tokens"])],
    ["reasoning.output_tokens", first(["output_reasoning_tokens", "reasoning_tokens"])],
  ] as const) {
    if (value !== undefined && !own(attributes, `gen_ai.usage.${to}`)) attributes[`gen_ai.usage.${to}`] = value;
  }
  const cost = number(record(parsed(take(attributes, "langfuse.observation.cost_details")))?.total);
  if (cost !== undefined && !own(attributes, "openmerit.cost.usd")) attributes["openmerit.cost.usd"] = cost;
  const parameters = record(parsed(attributes["langfuse.observation.model.parameters"]));
  if (parameters) {
    const left = requestParameters(attributes, parameters);
    if (Object.keys(left).length) attributes["langfuse.observation.model.parameters"] = JSON.stringify(left);
    else delete attributes["langfuse.observation.model.parameters"];
  }
  if (attributes["langfuse.observation.level"] === "ERROR" && !own(attributes, "error.type")) attributes["error.type"] = "_OTHER";
}

/** A request's settings, as OpenAI's and Anthropic's requests name them, in the conventions' attributes; returns the ones no attribute holds. */
function requestParameters(attributes: Attributes, parameters: Attributes): Attributes {
  const left: Attributes = {};
  const set = (key: string, value: unknown) => { if (!own(attributes, key)) attributes[key] = value; };
  const NUMBERS: Record<string, string> = {
    temperature: "temperature", top_p: "top_p", top_k: "top_k", max_tokens: "max_tokens", max_completion_tokens: "max_tokens", max_output_tokens: "max_tokens",
    frequency_penalty: "frequency_penalty", presence_penalty: "presence_penalty", seed: "seed", n: "choice.count",
  };
  const texts = (value: unknown) => typeof value === "string" || (Array.isArray(value) && value.every(item => typeof item === "string"));
  for (const [key, value] of Object.entries(parameters)) {
    const format = key === "response_format" ? record(value) : null;
    const schema = record(record(format?.json_schema)?.schema);
    if (Object.hasOwn(NUMBERS, key) && number(value) !== undefined) set(`gen_ai.request.${NUMBERS[key]}`, number(value));
    else if ((key === "stop" || key === "stop_sequences") && texts(value)) set("gen_ai.request.stop_sequences", typeof value === "string" ? [value] : value);
    else if (key === "reasoning_effort" && typeof value === "string") set("gen_ai.request.reasoning.level", value);
    else if (key === "stream" && typeof value === "boolean") set("gen_ai.request.stream", value);
    else if (format?.type === "text") set("gen_ai.output.type", "text");
    else if (format?.type === "json_object") set("gen_ai.output.type", "json");
    else if (format?.type === "json_schema" && schema) { set("gen_ai.output.type", "json"); set("openmerit.output.schema", schema); }
    else put(left, key, value);
  }
  return left;
}

// Calls the capture package recorded (openmerit-core/capture): the provider's own request and response,
// which it sends as openmerit.raw.request and openmerit.raw.response and the server keeps as they were,
// converted here to the conventions' attributes. `openmerit.capture.api` names the API they are in.
const OPENAI_HOSTS: Record<string, string> = {
  "api.openai.com": "openai", "openrouter.ai": "openrouter", "api.groq.com": "groq", "api.deepseek.com": "deepseek", "api.x.ai": "x_ai", "api.mistral.ai": "mistral_ai",
  "api.together.xyz": "together_ai", "api.fireworks.ai": "fireworks_ai", "generativelanguage.googleapis.com": "gcp.gemini",
};

function captured(attributes: Attributes) {
  const api = take(attributes, "openmerit.capture.api"), request = record(attributes["openmerit.raw.request"]), response = record(attributes["openmerit.raw.response"]);
  if ((api !== "openai.chat.completions" && api !== "anthropic.messages") || !request) return;
  attributes["gen_ai.operation.name"] = "chat";
  const host = attributes["server.address"];
  if (!own(attributes, "gen_ai.provider.name")) {
    attributes["gen_ai.provider.name"] = api === "anthropic.messages" ? "anthropic" : typeof host === "string" && Object.hasOwn(OPENAI_HOSTS, host) ? OPENAI_HOSTS[host]! : typeof host === "string" ? host : "openai";
  }
  if (typeof request.model === "string") attributes["gen_ai.request.model"] ??= request.model;
  if (typeof response?.model === "string") attributes["gen_ai.response.model"] ??= response.model;
  if (typeof response?.id === "string") attributes["gen_ai.response.id"] ??= response.id;
  const { messages, tools, system, model: _model, ...settings } = request;
  requestParameters(attributes, settings);
  if (api === "openai.chat.completions") {
    setConversation(attributes, messages);
    if (Array.isArray(tools)) attributes["gen_ai.tool.definitions"] ??= toolDefinitions(tools);
    const choices = Array.isArray(response?.choices) ? response.choices.map(record).filter(item => item !== null) : [];
    const output = choices.flatMap(choice => { const said = message(choice.message); const reason = finish(choice.finish_reason); return said ? [{ ...said, ...(reason ? { finish_reason: reason } : {}) }] : []; });
    if (output.length) attributes["gen_ai.output.messages"] ??= output;
    const reasons = output.map(item => item.finish_reason).filter((item): item is string => !!item);
    if (reasons.length) attributes["gen_ai.response.finish_reasons"] ??= reasons;
    const usage = record(response?.usage);
    if (usage) {
      for (const [to, value] of [["input_tokens", usage.prompt_tokens], ["output_tokens", usage.completion_tokens], ["cache_read.input_tokens", record(usage.prompt_tokens_details)?.cached_tokens], ["reasoning.output_tokens", record(usage.completion_tokens_details)?.reasoning_tokens]] as const) {
        if (number(value) !== undefined) attributes[`gen_ai.usage.${to}`] ??= number(value);
      }
    }
    return;
  }
  // Anthropic: system instructions apart from the messages, tools with input_schema, and content blocks. Its
  // output_config asks for a JSON schema (format) and a reasoning effort.
  const config = record(settings.output_config), format = record(config?.format);
  if (format?.type === "json_schema" && record(format.schema)) { attributes["gen_ai.output.type"] ??= "json"; attributes["openmerit.output.schema"] ??= record(format.schema); }
  if (typeof config?.effort === "string") attributes["gen_ai.request.reasoning.level"] ??= config.effort;
  const instructions = parts(typeof system === "string" ? system : Array.isArray(system) ? system : null);
  if (instructions.length) attributes["gen_ai.system_instructions"] ??= instructions;
  const input = Array.isArray(messages) ? messages.map(message) : [];
  if (input.length && input.every(item => item !== null)) attributes["gen_ai.input.messages"] ??= input;
  if (Array.isArray(tools)) attributes["gen_ai.tool.definitions"] ??= toolDefinitions(tools);
  const answer = response ? message({ role: "assistant", content: response.content }) : null;
  const reason = finish(response?.stop_reason);
  if (answer) attributes["gen_ai.output.messages"] ??= [{ ...answer, ...(reason ? { finish_reason: reason } : {}) }];
  if (reason) attributes["gen_ai.response.finish_reasons"] ??= [reason];
  const usage = record(response?.usage);
  if (usage) {
    // Anthropic counts cache reads and writes apart from input_tokens; the conventions' input includes them.
    const read = number(usage.cache_read_input_tokens), written = number(usage.cache_creation_input_tokens), input = number(usage.input_tokens);
    if (input !== undefined) attributes["gen_ai.usage.input_tokens"] ??= input + (read ?? 0) + (written ?? 0);
    if (number(usage.output_tokens) !== undefined) attributes["gen_ai.usage.output_tokens"] ??= number(usage.output_tokens);
    if (read !== undefined) attributes["gen_ai.usage.cache_read.input_tokens"] ??= read;
    if (written !== undefined) attributes["gen_ai.usage.cache_write.input_tokens"] ??= written;
  }
}

/**
 * Tools as OpenAI's requests ({ type: "function", function }) or Anthropic's ({ name, input_schema })
 * offer them. Any other tool, such as Anthropic's or OpenAI's web search, is the provider's to run, and
 * keeps its fields with its type.
 */
function toolDefinitions(tools: unknown[]): ToolDefinition[] {
  return tools.map(item => {
    const tool = record(item) ?? {}, fn = record(tool.function);
    // A function may leave parameters out, which OpenAI reads as taking none.
    if (fn) return { type: "function", name: text(fn.name) ?? "", description: text(fn.description), parameters: record(fn.parameters) ?? { type: "object", properties: {} } } satisfies ToolDefinition;
    // Anthropic's own tools have input_schema, or type "custom"; OpenAI's custom tools keep theirs under `custom`.
    if (tool.input_schema !== undefined || (tool.type === "custom" && tool.custom === undefined)) return { type: "function", name: text(tool.name) ?? "", description: text(tool.description), parameters: record(tool.input_schema) } satisfies ToolDefinition;
    return { ...tool, type: text(tool.type) ?? "function", name: text(tool.name) ?? "" };
  });
}

// Braintrust: a logged span's type, its input and output (JSON of the shape its SDK's wrapper records),
// its metadata (the request's settings and tools beside the application's own fields) and its metrics
// (tokens, cost and times). The OpenAI wrapper records the messages as input and the choices as output;
// the Anthropic wrapper puts the system prompt first among the messages and records the answer as
// { role, content }. An input that is not a list of messages gets none, so a replay refuses it.
/** The settings Braintrust's wrappers copy from a request into metadata, which are not the application's. */
export const BRAINTRUST_REQUEST = new Set([
  "model", "provider", "tools", "tool_choice", "temperature", "top_p", "top_k", "max_tokens", "max_completion_tokens", "max_output_tokens", "stop", "stop_sequences", "seed", "n",
  "frequency_penalty", "presence_penalty", "response_format", "reasoning_effort", "stream", "stream_options", "parallel_tool_calls", "output_config", "thinking", "stop_reason", "stop_sequence",
  "service_tier", "requested_service_tier", "served_service_tier", "user", "metadata",
]);
const BRAINTRUST_PROVIDERS: Record<string, string> = { openai: "openai", anthropic: "anthropic", google: "gcp.gemini", gemini: "gcp.gemini", bedrock: "aws.bedrock", mistral: "mistral_ai", groq: "groq", xai: "x_ai" };

function braintrust(name: string, attributes: Attributes) {
  const type = take(attributes, "braintrust.span.type"), input = parsed(attributes["braintrust.input"]), output = parsed(attributes["braintrust.output"]);
  const metadata = record(parsed(attributes["braintrust.metadata"])) ?? {}, metrics = record(parsed(take(attributes, "braintrust.metrics"))) ?? {};
  if (type === "tool") {
    attributes["gen_ai.operation.name"] = "execute_tool";
    attributes["gen_ai.tool.name"] = name;
    // A traced function records its arguments as a list, one per parameter; a tool takes one.
    attributes["gen_ai.tool.call.arguments"] = Array.isArray(input) && input.length === 1 ? input[0] : input;
    attributes["gen_ai.tool.call.result"] = output;
    delete attributes["braintrust.input"]; delete attributes["braintrust.output"];
    return;
  }
  if (type !== "llm") return;
  attributes["gen_ai.operation.name"] = "chat";
  if (typeof metadata.model === "string") attributes["gen_ai.request.model"] ??= metadata.model;
  const provider = text(metadata.provider);
  if (provider) attributes["gen_ai.provider.name"] ??= Object.hasOwn(BRAINTRUST_PROVIDERS, provider) ? BRAINTRUST_PROVIDERS[provider]! : provider;
  const settings = Object.fromEntries(Object.entries(metadata).filter(([key]) => BRAINTRUST_REQUEST.has(key) && key !== "model" && key !== "provider" && key !== "tools" && key !== "metadata" && key !== "user"));
  requestParameters(attributes, settings);
  const config = record(metadata.output_config), format = record(config?.format);
  if (format?.type === "json_schema" && record(format.schema)) { attributes["gen_ai.output.type"] ??= "json"; attributes["openmerit.output.schema"] ??= record(format.schema); }
  if (Array.isArray(metadata.tools)) attributes["gen_ai.tool.definitions"] ??= toolDefinitions(metadata.tools);
  if (setConversation(attributes, input)) delete attributes["braintrust.input"];
  // The OpenAI wrapper's output is the list of choices; the Anthropic wrapper's, and others', one message or the answer's text.
  const choices = Array.isArray(output) && output.every(item => record(item)?.message) ? output.map(item => record(item)!) : null;
  const answers: OutputMessage[] = choices
    ? choices.flatMap(choice => { const said = message(choice.message); const reason = finish(choice.finish_reason); return said ? [{ ...said, ...(reason ? { finish_reason: reason } : {}) }] : []; })
    : record(output)?.role ? [message(output)].filter((item): item is ChatMessage => !!item).map(item => { const reason = finish(metadata.stop_reason); return { ...item, ...(reason ? { finish_reason: reason } : {}) }; })
      : typeof output === "string" && output ? [{ role: "assistant", parts: [{ type: "text", content: output }] }] : [];
  if (answers.length) {
    attributes["gen_ai.output.messages"] ??= answers;
    delete attributes["braintrust.output"];
    const reasons = answers.map(item => item.finish_reason).filter((item): item is string => !!item);
    if (reasons.length) attributes["gen_ai.response.finish_reasons"] ??= reasons;
  }
  // Braintrust's prompt_tokens count every input token, cached ones included, as the conventions do.
  for (const [from, to] of [["prompt_tokens", "input_tokens"], ["completion_tokens", "output_tokens"], ["prompt_cached_tokens", "cache_read.input_tokens"], ["prompt_cache_creation_tokens", "cache_write.input_tokens"], ["completion_reasoning_tokens", "reasoning.output_tokens"]] as const) {
    if (number(metrics[from]) !== undefined) attributes[`gen_ai.usage.${to}`] ??= number(metrics[from]);
  }
  if (number(metrics.estimated_cost) !== undefined) attributes["openmerit.cost.usd"] ??= number(metrics.estimated_cost);
  if (attributes["braintrust.error"] !== undefined && attributes["braintrust.error"] !== null) attributes["error.type"] ??= "_OTHER";
}

// OpenInference (Arize's conventions, which its instrumentations for Agno, DSPy, LangChain and LangGraph,
// LlamaIndex, CrewAI and others emit): a span's kind says what it is, and its messages, tools and
// tool calls are flattened into indexed attributes such as
// llm.input_messages.1.message.tool_calls.0.tool_call.function.name. Only LLM spans are model calls;
// LangGraph also records the conversation on its CHAIN and AGENT spans, which are not.
const OPENINFERENCE_PROVIDERS: Record<string, string> = {
  // OpenInference's "google" is Vertex AI; its "vertexai" and "amazon" come from llm.system.
  google: "gcp.vertex_ai", vertexai: "gcp.vertex_ai", aws: "aws.bedrock", amazon: "aws.bedrock", bedrock: "aws.bedrock", azure: "azure.ai.openai", mistralai: "mistral_ai", xai: "x_ai",
  together: "together_ai", fireworks: "fireworks_ai",
};

/**
 * The attributes under `prefix.` as one nested value, numeric segments as list indexes, and the keys they
 * came from. `complete` is false when a key conflicts with another, such as a field under a list, an index
 * under an object or a value under a value, indexes past any message, or leaves a gap in the list: the
 * caller then converts nothing, so a replay refuses the call rather than send part of it.
 */
function nested(attributes: Attributes, prefix: string): { value: unknown[]; keys: string[]; complete: boolean } {
  const root: unknown[] = [], keys: string[] = [];
  const numeric = (segment: string) => /^(0|[1-9]\d*)$/.test(segment);
  let complete = true;
  for (const key of Object.keys(attributes)) {
    if (!key.startsWith(`${prefix}.`)) continue;
    const path = key.slice(prefix.length + 1).split(".");
    if (!numeric(path[0]!) || path.some(segment => numeric(segment) && Number(segment) > MAX_INDEX)) { complete = false; continue; }
    let container: Attributes | unknown[] = root, placed = false;
    for (const [index, segment] of path.entries()) {
      if (Array.isArray(container) !== numeric(segment)) break;
      // Only the container's own fields are read, so a segment such as __proto__ is a field like any other.
      const current: unknown = Object.hasOwn(container, segment) ? (container as Attributes)[segment] : undefined;
      if (index === path.length - 1) {
        if (current !== undefined) break;
        put(container as Attributes, segment, attributes[key]);
        placed = true;
        break;
      }
      const next = current === undefined ? (numeric(path[index + 1]!) ? [] : {}) : current;
      if (!next || typeof next !== "object") break;
      if (current === undefined) put(container as Attributes, segment, next);
      container = next as Attributes | unknown[];
    }
    if (placed) keys.push(key); else complete = false;
  }
  return { value: root, keys, complete: complete && Array.from(root).every(item => item !== undefined) };
}

/**
 * An OpenInference message ({ message: { role, content or contents, tool_calls, tool_call_id } }) in
 * OpenAI's shape, which message() reads; null when it holds a part this does not convert, such as audio,
 * a document or a tool call among its contents, or a gap in its lists, so the span keeps its attributes
 * as they came and a replay refuses it rather than send something else.
 */
function openInferenceMessage(value: unknown): Attributes | null {
  const item = record(record(value)?.message) ?? {};
  // Array.from reads a gap in a sparse list as undefined, which converts to no part.
  const list = (field: unknown) => (Array.isArray(field) ? Array.from(field as unknown[]) : undefined);
  const contents = list(item.contents)?.map(entry => {
    const part = record(record(entry)?.message_content);
    if (part?.type === "text" && typeof part.text === "string") return { type: "text", text: part.text };
    if (part?.type === "reasoning" && typeof part.text === "string") return { type: "reasoning", text: part.text };
    const url = text(record(record(part?.image)?.image)?.url);
    return part?.type === "image" && url ? { type: "image_url", image_url: { url } } : null;
  });
  const calls = list(item.tool_calls)?.map(entry => {
    const call = record(record(entry)?.tool_call), fn = record(call?.function);
    return fn && typeof fn.name === "string" ? { id: call!.id, function: { name: fn.name, arguments: fn.arguments } } : null;
  });
  if ([...contents ?? [], ...calls ?? []].some(part => !part)) return null;
  const legacy = typeof item.function_call_name === "string" ? { function_call: { name: item.function_call_name, arguments: item.function_call_arguments_json } } : {};
  return { ...item, content: item.content ?? contents, ...(calls ? { tool_calls: calls } : {}), ...legacy };
}

function openInference(name: string, attributes: Attributes) {
  const kind = attributes["openinference.span.kind"];
  if (kind !== "LLM" && kind !== "TOOL") return;
  delete attributes["openinference.span.kind"];
  move(attributes, "session.id", "gen_ai.conversation.id");
  // The application's metadata (using_metadata, or LangChain's run metadata) can carry the task.
  const metadata = record(parsed(attributes.metadata));
  if (metadata && typeof metadata["openmerit.task"] === "string") {
    attributes["openmerit.task"] ??= metadata["openmerit.task"];
    delete metadata["openmerit.task"];
    if (Object.keys(metadata).length) attributes.metadata = JSON.stringify(metadata); else delete attributes.metadata;
  }
  if (kind === "TOOL") {
    attributes["gen_ai.operation.name"] = "execute_tool";
    // DSPy names a tool's span after the method it calls, such as order_status.__call__.
    attributes["gen_ai.tool.name"] = text(take(attributes, "tool.name")) ?? name.replace(/\.__call__$/, "");
    move(attributes, "tool.description", "gen_ai.tool.description");
    move(attributes, "tool_call.id", "gen_ai.tool.call.id");
    move(attributes, "tool.id", "gen_ai.tool.call.id");
    // A value is JSON only when its MIME type says so; the default is text. DSPy records a tool's arguments
    // as { kwargs }; LangChain records its result as the ToolMessage it made.
    const read = (side: "input" | "output") => { const value = take(attributes, `${side}.value`); return take(attributes, `${side}.mime_type`) === "application/json" ? parsed(value) : value; };
    const raw = attributes["input.value"], input = read("input"), args = record(input), output = read("output"), message = record(output);
    const keyword = args && Object.keys(args).every(key => key === "kwargs" || (key === "args" && Array.isArray(args.args) && !args.args.length)) ? record(args.kwargs) : null;
    if (input !== undefined) attributes["gen_ai.tool.call.arguments"] = keyword ?? input;
    if (output !== undefined) attributes["gen_ai.tool.call.result"] = message?.type === "tool" && record(message.data) ? record(message.data)!.content : output;
    // Agno records the call's arguments as tool.parameters too, where OpenInference keeps the tool's schema.
    if (raw !== undefined && attributes["tool.parameters"] === raw) delete attributes["tool.parameters"];
    return;
  }
  // A completion's prompt is recorded as llm.prompts.N.prompt.text, which this does not convert; a replay refuses it.
  attributes["gen_ai.operation.name"] = Object.keys(attributes).some(key => key.startsWith("llm.prompts.")) && !Object.keys(attributes).some(key => key.startsWith("llm.input_messages.")) ? "text_completion" : "chat";
  // llm.model_name is the model that answered when the response names it; the request's own is in its parameters.
  const parameters = record(parsed(attributes["llm.invocation_parameters"]));
  const requested = text(parameters?.model) ?? text(parameters?.model_name);
  if (requested) { attributes["gen_ai.request.model"] ??= requested; move(attributes, "llm.model_name", "gen_ai.response.model"); }
  else move(attributes, "llm.model_name", "gen_ai.request.model");
  const provider = text(attributes["llm.provider"]) ?? text(attributes["llm.system"]);
  if (provider && !own(attributes, "gen_ai.provider.name")) { const key = provider.toLowerCase(); attributes["gen_ai.provider.name"] = Object.hasOwn(OPENINFERENCE_PROVIDERS, key) ? OPENINFERENCE_PROVIDERS[key]! : key; }
  delete attributes["llm.provider"]; delete attributes["llm.system"];
  const input = nested(attributes, "llm.input_messages");
  if (input.complete && setConversation(attributes, input.value.map(openInferenceMessage))) { remove(attributes, input.keys); delete attributes["input.value"]; delete attributes["input.mime_type"]; }
  const tools = nested(attributes, "llm.tools");
  // The request's own list of tools, when its parameters hold one, is the one it sent. A tool recorded by
  // name alone, or a schema that is not JSON, gets no parameters, so a replay refuses to offer it without them.
  if (Array.isArray(parameters?.tools)) attributes["gen_ai.tool.definitions"] ??= toolDefinitions(parameters.tools);
  if (tools.keys.length || !tools.complete) {
    const unread = (tool: Attributes | null): ToolDefinition => ({ type: "function", name: text(tool?.name) ?? "", description: text(tool?.description), parameters: null });
    const definitions = tools.complete ? tools.value.map(item => { const tool = record(record(item)?.tool), schema = record(parsed(tool?.json_schema)); return schema ? toolDefinitions([schema])[0]! : unread(tool); }) : [unread(null)];
    attributes["gen_ai.tool.definitions"] ??= definitions;
    if (tools.complete) remove(attributes, tools.keys);
  }
  const output = nested(attributes, "llm.output_messages");
  const reason = finish(take(attributes, "llm.finish_reason"));
  const answers = output.complete ? output.value.map(item => { const converted = openInferenceMessage(item); return converted ? message({ role: "assistant", ...converted }) : null; }) : [null];
  if (answers.length && answers.every(item => item) && !own(attributes, "gen_ai.output.messages")) {
    attributes["gen_ai.output.messages"] = (answers as ChatMessage[]).map(item => ({ ...item, ...(reason ? { finish_reason: reason } : {}) }) satisfies OutputMessage);
    remove(attributes, output.keys); delete attributes["output.value"]; delete attributes["output.mime_type"];
  }
  if (reason) attributes["gen_ai.response.finish_reasons"] ??= [reason];
  // OpenInference's prompt count includes cached tokens, as the conventions' input count does.
  for (const [from, to] of [["prompt", "input_tokens"], ["completion", "output_tokens"], ["prompt_details.cache_read", "cache_read.input_tokens"], ["prompt_details.cache_write", "cache_write.input_tokens"], ["completion_details.reasoning", "reasoning.output_tokens"]] as const) {
    move(attributes, `llm.token_count.${from}`, `gen_ai.usage.${to}`, number);
  }
  move(attributes, "llm.cost.total", "openmerit.cost.usd", number);
  if (parameters) {
    const { model: _model, model_name: _name, tools: _tools, ...settings } = parameters;
    const left = requestParameters(attributes, settings);
    if (Object.keys(left).length) attributes["llm.invocation_parameters"] = JSON.stringify(left); else delete attributes["llm.invocation_parameters"];
  }
}
