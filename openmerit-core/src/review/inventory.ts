// What the openmerit-setup skill leaves in a repository, read for the review: `openmerit.json` lists each
// agent's production tasks and the model each runs on now, read from where production chooses it (an
// environment variable, a database row, a registry or a gateway), and `.openmerit/callsites.jsonl` holds the
// call sites the skill traced, one JSON object per line: { file, line, agent, task, class }. With both, the
// review takes its tasks from the inventory instead of guessing them from the scan, and each spec's current
// model is the one production runs rather than the expression the code reads it through. Both files come
// from an untrusted checkout: every part is checked, malformed parts are skipped, and sizes are capped.
import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { redact } from "../engine/redact.ts";
import type { MappedTask } from "./index.ts";
import type { ScanResult, Usage } from "./scan.ts";

/** A task the inventory lists, with the model its default scope runs on and the call sites traced to it. */
export interface InventoryTask {
  agent: string;
  task: string;
  description: string | null;
  /** The model the `default` scope runs on, or the first scope's when none is `default`. */
  model: string;
  /** Where that model was read from, such as "Postgres llm_configs.model (role openmerit_reader)". */
  via: string;
  /** Other scopes whose model differs, such as "language:kn: gemini-2.5-flash". */
  otherScopes: string[];
  calls: { file: string; line: number }[];
}

export interface Inventory { tasks: InventoryTask[] }

const MAX_BYTES = 4_000_000;
/** The most call-site lines read, and call sites per task, whose code the review shows. */
export const MAX_CALL_LINES = 50_000, MAX_CALLS_PER_TASK = 20;
/** The most inventory tasks read; the review's budget bounds how many it writes specs for. */
export const MAX_TASKS = 500;
/** The longest task name a bundle may have (start.ts's bundleProblem): a longer agent/task could never be approved. */
const MAX_NAME = 200;
const MAX_TEXT = 300;
/** Classes of traced call sites that are not production tasks; the skill keeps `product` and `unclear` ones. */
const LEFT_OUT = new Set(["offline-eval", "test", "internal"]);

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim().slice(0, MAX_TEXT) : null;
/** A repository-relative path that stays inside the repository. */
const inside = (file: string): string | null => {
  const path = normalize(file).replace(/^\.\//, "");
  return isAbsolute(path) || path === ".." || path.startsWith("../") ? null : path;
};
const read = (root: string, file: string): string | null => {
  try { return statSync(join(root, file)).size <= MAX_BYTES ? readFileSync(join(root, file), "utf8") : null; } catch { return null; }
};
const parse = (raw: string): unknown => { try { return JSON.parse(raw); } catch { return null; } };

/**
 * The repository's inventory, or null when it has no `openmerit.json` the skill wrote or no traced call
 * site to review from, so the review maps the scan itself. Malformed parts are skipped.
 */
export function readInventory(root: string): Inventory | null {
  const json = parse(read(root, "openmerit.json") ?? "");
  if (!isObject(json) || json.version !== 1 || !Array.isArray(json.agents)) return null;
  // Call sites by agent/task, and by task name alone for a trace that names a task's agent differently.
  const calls = new Map<string, { file: string; line: number }[]>();
  /** Each traced task name, with the agents the trace names it under. */
  const traced = new Map<string, Set<string>>();
  const add = (key: string, call: { file: string; line: number }) => { const list = calls.get(key); if (!list) calls.set(key, [call]); else if (list.length < MAX_CALLS_PER_TASK) list.push(call); };
  const lines = (read(root, ".openmerit/callsites.jsonl") ?? "").split("\n", MAX_CALL_LINES);
  for (const line of lines) {
    const row = line.trim() ? parse(line) : null;
    if (!isObject(row)) continue;
    const agent = text(row.agent), task = text(row.task), path = text(row.file), file = path && inside(path), at = row.line;
    if (!agent || !task || !file || typeof at !== "number" || !Number.isInteger(at) || at < 1 || LEFT_OUT.has(text(row.class) ?? "")) continue;
    add(`${agent}/${task}`, { file, line: at });
    add(`*/${task}`, { file, line: at });
    traced.set(task, (traced.get(task) ?? new Set()).add(agent));
  }
  const tasks: InventoryTask[] = [];
  const seen = new Set<string>();
  for (const agent of json.agents as unknown[]) {
    const agentName = isObject(agent) ? text(agent.name) : null;
    if (!agentName || !isObject(agent) || !Array.isArray(agent.tasks)) continue;
    for (const task of agent.tasks as unknown[]) {
      if (!isObject(task) || tasks.length >= MAX_TASKS) continue;
      const name = text(task.name);
      const models = (Array.isArray(task.models) ? task.models as unknown[] : []).filter(isObject).filter(row => text(row.model));
      if (!name || !models.length || seen.has(`${agentName}/${name}`) || `${agentName}/${name}`.length > MAX_NAME) continue;
      seen.add(`${agentName}/${name}`);
      const main = models.find(row => row.scope === "default") ?? models[0]!;
      const model = text(main.model)!;
      tasks.push({
        agent: agentName, task: name, description: text(task.description), model, via: text(main.via) ?? text(main.source) ?? "openmerit.json",
        otherScopes: models.filter(row => row !== main && text(row.model) !== model).map(row => `${text(row.scope) ?? "?"}: ${text(row.model)}`),
        calls: calls.get(`${agentName}/${name}`) ?? [],
      });
    }
  }
  // A task the trace names under another agent takes those call sites only when no other inventory task claims
  // them and no other agent's task has that name, so one agent's code is never reviewed as another's task.
  const listed = new Set(tasks.map(task => `${task.agent}/${task.task}`));
  const named = new Map<string, number>();
  for (const task of tasks) named.set(task.task, (named.get(task.task) ?? 0) + 1);
  for (const task of tasks) {
    if (task.calls.length || named.get(task.task)! > 1) continue;
    const owners = [...traced.get(task.task) ?? []];
    if (owners.length && owners.every(owner => !listed.has(`${owner}/${task.task}`))) task.calls = calls.get(`*/${task.task}`) ?? [];
  }
  return tasks.some(task => task.calls.length) ? { tasks } : null;
}

/** Scan usages within this many lines before a call site, or this many after it, belong to it: the model argument or the line that picks it. */
const BEFORE = 20, AFTER = 3;

/**
 * The inventory's tasks as the review's mapped tasks. Each takes the scan's model usages near its call
 * sites, or the call site itself when no usage is near; the scan returned has those call sites added. Tasks
 * the trace has no call site for cannot be reviewed from code and are returned apart.
 */
export function inventoryTasks(root: string, inventory: Inventory, scan: ScanResult, canonical: (model: string) => string): { scan: ScanResult; tasks: MappedTask[]; untraced: InventoryTask[] } {
  const usages = [...scan.usages];
  const lines = new Map<string, string[] | null>();
  const source = (file: string) => {
    if (!lines.has(file)) lines.set(file, read(root, file)?.split("\n") ?? null);
    return lines.get(file);
  };
  const tasks: MappedTask[] = [], untraced: InventoryTask[] = [];
  for (const item of inventory.tasks) {
    const ids = new Set<string>();
    for (const call of item.calls) {
      const near = scan.usages.filter(usage => usage.kind === "model" && usage.file === call.file && usage.line >= call.line - BEFORE && usage.line <= call.line + AFTER);
      for (const usage of near) ids.add(usage.id);
      const snippet = source(call.file)?.[call.line - 1];
      if (near.length || snippet === undefined) continue;
      const usage: Usage = { id: `c${usages.length + 1}`, kind: "model", file: call.file, line: call.line, value: redact(item.model), dynamic: true, catalogueId: null, snippet: redact(snippet.trim().slice(0, 240)) };
      usages.push(usage);
      ids.add(usage.id);
    }
    if (!ids.size) { untraced.push(item); continue; }
    const scopes = item.otherScopes.length ? ` Other scopes run other models: ${item.otherScopes.slice(0, 5).join("; ")}${item.otherScopes.length > 5 ? `; and ${item.otherScopes.length - 5} more` : ""}.` : "";
    tasks.push({
      name: `${item.agent}/${item.task}`,
      // Text from openmerit.json, which the repository's author wrote: quoted as data, as the rest of the repository is.
      description: `${JSON.stringify(item.description ?? item.task)} (from openmerit.json). Production runs ${JSON.stringify(item.model)}, read from ${JSON.stringify(item.via)}.${scopes}`,
      usageIds: [...ids], usesTools: false, needsVision: false, structuredOutput: false, currentModel: canonical(item.model),
    });
  }
  return { scan: { ...scan, usages }, tasks, untraced };
}
