// The bench selection methods measure on: stored calls replayed on models through the metered client,
// and a judge asked which of two answers to one input is better. Every call is metered under its own
// key in the job's ledger, so the job's budget bounds a method however many calls it makes.
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Ledger } from "../engine/ledger.ts";
import type { ModelClient } from "../ranking/clients.ts";
import { replay, replayRequest, type Answer } from "../traces/replay.ts";
import type { Run } from "../traces/store.ts";
import type { ChatMessage, Part } from "../traces/types.ts";
import type { Bench, Input, Preference } from "./index.ts";

export const COMPARE_SYSTEM = [
  "You compare two answers a model gave to the same input in an application, and say which is better for the task.",
  "Judge what the application needs from the answer: correctness, following the instructions in the input, and the format it asked for. Do not prefer an answer for being longer.",
  "Answers that are as good as each other for this input are \"same\", even when worded differently.",
  "When a tool's result appears in the input, facts taken from it are grounded.",
  "Reply with JSON only: {\"reason\": \"one short sentence\", \"better\": \"A\" or \"B\" or \"same\"}.",
].join("\n");

/** At most this much of an input or an answer goes to the judge; the end of a long conversation is kept. */
const INPUT_CHARS = 12_000, ANSWER_CHARS = 4_000;
const clip = (text: string, limit: number, keepEnd = false) => (text.length <= limit ? text : keepEnd ? `…${text.slice(text.length - limit + 1)}` : `${text.slice(0, limit - 1)}…`);
const json = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value ?? null));

const partText = (part: Part): string => {
  if (part.type === "text") return typeof part.content === "string" ? part.content : "";
  if (part.type === "tool_call") return `[calls tool ${part.name} with ${json(part.arguments ?? {})}]`;
  if (part.type === "tool_call_response") return `[tool result: ${clip(json(part.response), 2000)}]`;
  if (part.type === "reasoning") return "";
  return `[${"modality" in part && typeof part.modality === "string" ? part.modality : part.type}]`;
};

/** A stored call's input as the judge reads it: its system instructions, then each message by role. */
export function describeInput(input: Pick<Input, "call">): string {
  const instructions: unknown = input.call.attributes["gen_ai.system_instructions"], sent: unknown = input.call.attributes["gen_ai.input.messages"];
  const system = Array.isArray(instructions) ? (instructions as Part[]).map(partText).join("") : "";
  const messages = Array.isArray(sent) ? sent as ChatMessage[] : [];
  const lines = [...(system ? [`system: ${system}`] : []), ...messages.map(message => `${message.role}: ${(message.parts ?? []).map(partText).filter(Boolean).join(" ")}`)];
  return clip(lines.join("\n\n"), INPUT_CHARS, true);
}

const describeAnswer = (answer: Answer) => clip([answer.text, ...answer.toolCalls.map(call => `[calls tool ${call.name} with ${call.arguments}]`)].filter(Boolean).join("\n") || "(empty)", ANSWER_CHARS);

/** The judge's preference from its reply: the last JSON object holding `better`, else the last `"better": "…"` pair, for a reply whose reason holds braces. */
export function readPreference(text: string): Preference | null {
  for (const found of [...text.matchAll(/\{[^{}]*\}/g)].reverse()) {
    try {
      const better = (JSON.parse(found[0]) as { better?: unknown }).better;
      if (typeof better === "string") {
        const value = better.trim().toLowerCase();
        if (value === "a" || value === "b" || value === "same") return value;
      }
    } catch { /* not this one */ }
  }
  const pair = [...text.matchAll(/"better"\s*:\s*"\s*(a|b|same)\s*"/gi)].at(-1);
  return pair ? (pair[1]!.toLowerCase() as Preference) : null;
}

/** A Bench over stored calls: candidates answer by replay, and judges compare through the same client. */
export function traceBench(input: { client: ModelClient; ledger: Ledger; task: { name: string; description?: string }; instructions?: readonly string[]; signal?: AbortSignal }): Bench {
  const { client, ledger, signal } = input;
  const meter = (key: string) => ({ ledger, key, ...(signal ? { signal } : {}) });
  return {
    async answer(item, option, key) {
      const done = await replay({ call: item.call, client, candidate: { model: option.model, endpoint: option.endpoint }, ...meter(key) });
      if (done.outcome === "refused") return { ok: false, reason: done.reason, unavailable: true, costUsd: 0 };
      if (done.outcome === "failed") return { ok: false, reason: done.candidate.error ?? `${option.model} gave no answer (status ${done.candidate.status}).`, unavailable: done.candidate.status === 404, costUsd: done.candidate.costUsd };
      return { ok: true, answer: { text: done.candidate.text, toolCalls: done.candidate.toolCalls }, costUsd: done.candidate.costUsd };
    },
    async compare(item, a, b, judge, key) {
      const prompt = [
        `Task: ${input.task.name}${input.task.description ? `: ${input.task.description}` : ""}`,
        ...(input.instructions?.length ? [`What the task's owner says matters:\n${input.instructions.map(line => `- ${line}`).join("\n")}`] : []),
        `Input:\n${describeInput(item)}`,
        `Answer A:\n${describeAnswer(a)}`,
        `Answer B:\n${describeAnswer(b)}`,
      ].join("\n\n");
      const answer = await client.complete({ endpoint: judge.endpoint, model: judge.model, system: COMPARE_SYSTEM, messages: [{ role: "user", content: prompt }], maxTokens: 1024 }, meter(key));
      return { preference: answer.ok ? readPreference(answer.text) : null, costUsd: answer.costUsd };
    },
  };
}

/**
 * A task's runs as inputs a single-call method can measure on: each run with exactly one call of the
 * task, whose call can be sent as production sent it. The others are counted with why, for the result.
 */
export function replayableInputs(runs: readonly Run[], model: Model<Api>): { inputs: Input[]; refused: { id: string; reason: string }[]; multiCall: number } {
  const inputs: Input[] = [], refused: { id: string; reason: string }[] = [];
  let multiCall = 0;
  for (const run of runs) {
    if (run.calls.length !== 1) { multiCall += 1; continue; }
    const call = run.calls[0]!, request = replayRequest(call, model);
    if (request.ok) inputs.push({ id: call.id, call, production: request.production });
    else refused.push({ id: call.id, reason: request.reason });
  }
  return { inputs, refused, multiCall };
}
