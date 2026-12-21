// A streamed answer, rebuilt from its chunks into the shape the same request returns without streaming,
// so the server reads both alike.

type Json = Record<string, unknown>;
const record = (value: unknown): Json | null => (value && typeof value === "object" && !Array.isArray(value) ? value as Json : null);
const text = (value: unknown) => (typeof value === "string" ? value : "");

/** An OpenAI chat completion from its chunks: content, refusals and tool calls joined, finish reasons, and the usage the last chunk carries with stream_options.include_usage. */
export function openAIChunks() {
  const answer: Json = { object: "chat.completion", choices: [] as Json[] };
  const choices = answer.choices as Json[];
  return {
    add(chunk: unknown) {
      const item = record(chunk);
      if (!item) return;
      for (const key of ["id", "model", "created", "system_fingerprint", "service_tier"]) if (item[key] !== undefined) answer[key] = item[key];
      if (record(item.usage)) answer.usage = item.usage;
      for (const choice of Array.isArray(item.choices) ? item.choices : []) {
        const part = record(choice), delta = record(part?.delta);
        if (!part || typeof part.index !== "number") continue;
        const into = choices[part.index] ??= { index: part.index, message: { role: "assistant", content: null }, finish_reason: null };
        const message = into.message as Json;
        if (typeof delta?.content === "string") message.content = text(message.content) + delta.content;
        if (typeof delta?.refusal === "string") message.refusal = text(message.refusal) + delta.refusal;
        for (const call of Array.isArray(delta?.tool_calls) ? delta.tool_calls : []) {
          const piece = record(call), fn = record(piece?.function);
          if (!piece || typeof piece.index !== "number") continue;
          const calls = (message.tool_calls ??= []) as Json[];
          const to = calls[piece.index] ??= { id: "", type: "function", function: { name: "", arguments: "" } };
          const toFn = to.function as Json;
          if (typeof piece.id === "string") to.id = piece.id;
          // A name arrives whole, in the first chunk; some compatible providers send it again in later ones.
          if (typeof fn?.name === "string" && fn.name) toFn.name = fn.name;
          if (typeof fn?.arguments === "string") toFn.arguments = text(toFn.arguments) + fn.arguments;
        }
        if (part.finish_reason) into.finish_reason = part.finish_reason;
      }
    },
    result: () => ({ ...answer, choices: choices.filter(Boolean) }),
    /** Whether the answer ended, as the provider says: an application may stop reading before the chunks after it. */
    finished: () => choices.some(choice => choice?.finish_reason),
  };
}

/** An Anthropic message from its stream events: text, thinking and tool input joined, the stop reason, and usage from message_start and message_delta. */
export function anthropicEvents() {
  let answer: Json = { type: "message", role: "assistant", content: [] };
  const inputs = new Map<number, string>();
  return {
    add(event: unknown) {
      const item = record(event);
      if (!item) return;
      const content = answer.content as Json[];
      if (item.type === "message_start" && record(item.message)) answer = { ...record(item.message), content: [] };
      else if (item.type === "content_block_start" && typeof item.index === "number" && record(item.content_block)) (answer.content as Json[])[item.index] = { ...record(item.content_block) };
      else if (item.type === "content_block_delta" && typeof item.index === "number") {
        const block = content[item.index], delta = record(item.delta);
        if (!block || !delta) return;
        if (delta.type === "text_delta") block.text = text(block.text) + text(delta.text);
        else if (delta.type === "thinking_delta") block.thinking = text(block.thinking) + text(delta.thinking);
        else if (delta.type === "signature_delta") block.signature = text(delta.signature);
        else if (delta.type === "input_json_delta") inputs.set(item.index, (inputs.get(item.index) ?? "") + text(delta.partial_json));
      } else if (item.type === "content_block_stop" && typeof item.index === "number" && inputs.has(item.index)) {
        const block = content[item.index];
        if (block) { try { block.input = JSON.parse(inputs.get(item.index) || "{}"); } catch { block.input = inputs.get(item.index); } }
        inputs.delete(item.index);
      } else if (item.type === "message_delta") {
        const delta = record(item.delta);
        if (delta) for (const key of ["stop_reason", "stop_sequence"]) if (delta[key] !== undefined) answer[key] = delta[key];
        // message_delta's usage may hold null for counts it does not report, which keep message_start's.
        const usage = record(item.usage);
        if (usage) answer.usage = { ...record(answer.usage), ...Object.fromEntries(Object.entries(usage).filter(([, value]) => value !== null && value !== undefined)) };
      }
    },
    result: () => ({ ...answer, content: (answer.content as Json[]).filter(Boolean) }),
    finished: () => !!answer.stop_reason,
  };
}
