#!/usr/bin/env node
// Syncs a repository's model inventory: runs each source's read-only reader command, compares what
// they report with openmerit.json, records an event for every task added or removed and every model
// change, and rewrites openmerit.json and openmerit.md only when something changed.
//
//   node .openmerit/sync.mts [path/to/openmerit.json]
//
// Each reader prints a JSON array of rows to stdout:
//   { "agent": "support-api", "task": "ticket-triage", "model": "gpt-4o-mini",
//     "provider"?: "openai", "scope"?: "language:kn", "via"?: "prompts.model", "description"?: "...",
//     "gateway"?: "litellm" }
// A gateway's reader prints the names it routes instead:
//   { "alias": "fast", "model": "gemini/gemini-2.5-flash", "provider"?: "", "via"?: "config.yaml" }
// A task row with "gateway": "<source id>" names one of that source's aliases as its model, and sync
// records the model the alias routes to, so a change in the gateway alone records model_changed on
// every task routed through it. An alias ending in "*" routes every name with that prefix.
// No dependencies: Node.js 22.18+ runs this file as is.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

interface Source {
  id: string;
  /** What it reads, such as "Postgres table prompts (production replica)". */
  reads: string;
  /** How access is kept read-only, such as "role openmerit_reader with SELECT on 3 tables". */
  access: string;
  /** Shell command, run from the repository root, that prints the rows. */
  command: string;
  /** Set by sync when the last run of the command failed. */
  error?: string;
}

interface Model {
  scope: string; model: string; provider: string; via: string; source: string;
  /** The gateway source this task's calls go through, and the name the task asks it for. */
  gateway?: string; requested?: string;
  /** How the gateway routed the requested name, or why it could not. */
  routed?: string;
}
interface Alias { alias: string; model: string; provider: string; via: string; source: string }
interface Task { name: string; description?: string; models: Model[] }
interface Agent { name: string; tasks: Task[] }
type Event =
  | { at: string; type: "baseline"; tasks: number; models: number }
  | { at: string; type: "task_added" | "task_removed"; agent: string; task: string; scope: string; model: string; source: string }
  | { at: string; type: "model_changed"; agent: string; task: string; scope: string; from: string; to: string; source: string };
/** Calls the owner chose to leave out, such as offline evals, tests and internal tooling: `agent/task` globs. */
interface Exclusion { tasks: string[]; reason: string }
interface Inventory { version: 1; sources: Source[]; exclude?: Exclusion[]; agents: Agent[]; aliases?: Alias[]; events: Event[] }

/** One model selection, flattened. */
interface Entry extends Model { agent: string; task: string; description?: string }

const file = resolve(process.argv[2] ?? "openmerit.json");
const root = dirname(file);
const inventory = JSON.parse(readFileSync(file, "utf8")) as Inventory;
const before = JSON.stringify(inventory);
const now = new Date().toISOString();

const key = (entry: { agent: string; task: string; scope: string }) => `${entry.agent}\u0000${entry.task}\u0000${entry.scope}`;
const label = (entry: { model: string; provider: string }) => (entry.provider ? `${entry.provider}/${entry.model}` : entry.model);
/** Keeps credentials in connection strings, auth headers and key=value pairs out of a committed error message. */
const redact = (text: string) => text.replace(/:\/\/[^\s]*@/g, "://***@")
  .replace(/(bearer\s+|basic\s+|(?:token|key|secret|password|passwd|pwd)["']?\s*[=:]\s*["']?)[^\s"',]+/gi, "$1***");

// An excluded task is dropped from what the readers report and from the stored inventory alike, so
// excluding a task already listed removes it without recording task_removed.
const glob = (pattern: string) => new RegExp(`^${pattern.split("*").map(part => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
const exclusions = (inventory.exclude ?? []).flatMap(rule => rule.tasks.map(glob));
const included = (entry: { agent: string; task: string }) => !exclusions.some(pattern => pattern.test(`${entry.agent}/${entry.task}`));

// Stored rows hold the routed model, which changes are measured against. A row kept for a failed source
// is routed again from the name it asked for, so a gateway change still reaches it.
const stored: Entry[] = (inventory.agents ?? []).flatMap(agent => agent.tasks.flatMap(task => task.models.map(model => ({
  ...model, agent: agent.name, task: task.name, ...(task.description ? { description: task.description } : {}),
})))).filter(included);
const previous: Entry[] = stored.map(({ requested, routed: _routed, ...entry }) => ({ ...entry, ...(requested ? { model: requested, provider: "" } : {}) }));
const previousAliases = inventory.aliases ?? [];

function read(source: Source): { entries: Entry[]; aliases: Alias[] } {
  const stdout = execFileSync("sh", ["-c", source.command], { cwd: root, encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  const rows: unknown = JSON.parse(stdout);
  if (!Array.isArray(rows)) throw new Error("the reader must print a JSON array");
  const entries: Entry[] = [];
  const aliases: Alias[] = [];
  rows.forEach((row: Record<string, unknown>, index) => {
    const text = (field: string) => (typeof row[field] === "string" ? row[field] : "");
    const required = typeof row.alias === "string" ? ["alias", "model"] : ["agent", "task", "model"];
    for (const field of required) if (!text(field)) throw new Error(`row ${index} has no ${field}`);
    if (text("alias")) return void aliases.push({ alias: text("alias"), model: text("model"), provider: text("provider"), via: text("via"), source: source.id });
    if (text("gateway") && !inventory.sources.some(other => other.id === text("gateway"))) throw new Error(`row ${index} names gateway "${text("gateway")}", which is not a source`);
    entries.push({
      agent: text("agent"), task: text("task"), model: text("model"), provider: text("provider"),
      scope: text("scope") || "default", via: text("via"), source: source.id,
      ...(text("gateway") ? { gateway: text("gateway") } : {}),
      ...(text("description") ? { description: text("description") } : {}),
    });
  });
  return { entries, aliases };
}

/** The model a gateway routes a task's requested name to: an exact alias first, then the longest wildcard. */
function route(entry: Entry, aliases: Alias[]): Entry {
  if (!entry.gateway) return entry;
  const routes = aliases.filter(alias => alias.source === entry.gateway);
  const match = routes.find(alias => alias.alias === entry.model)
    ?? routes.filter(alias => alias.alias.endsWith("*") && entry.model.startsWith(alias.alias.slice(0, -1))).sort((a, b) => b.alias.length - a.alias.length)[0];
  if (!match) return { ...entry, routed: `${entry.gateway} routes no model named ${entry.model}` };
  const model = match.model.includes("*") ? match.model.replace("*", entry.model.slice(match.alias.length - 1)) : match.model;
  return { ...entry, requested: entry.model, model, provider: match.provider, routed: `${entry.gateway}: ${entry.model} → ${model}${match.via ? ` (${match.via})` : ""}` };
}

// A later source overrides an earlier one for the same agent, task and scope. A failed source keeps
// what it reported last time, so an outage never records its tasks as removed.
const collected = new Map<string, Entry>();
const aliases: Alias[] = [];
for (const source of inventory.sources) {
  let rows: Entry[];
  try {
    const read_ = read(source);
    rows = read_.entries;
    aliases.push(...read_.aliases);
    delete source.error;
  } catch (error) {
    // A Python traceback or Node stack names the error on one line, such as "urllib.error.URLError: …"
    // or "Error: …"; otherwise the first line, which is what a reader's own exit message is.
    const lines = `${(error as { stderr?: string }).stderr?.trim() || (error as Error).message}`.split("\n").map(line => line.trim()).filter(Boolean);
    const named = lines.findLast(line => /^[\w.]*(Error|Exception)\b[^:\s]*:/.test(line));
    source.error = redact((named ?? lines[0] ?? "failed").slice(0, 300));
    process.stderr.write(`openmerit sync: source "${source.id}" failed: ${source.error}\n`);
    rows = previous.filter(entry => entry.source === source.id);
    aliases.push(...previousAliases.filter(alias => alias.source === source.id));
  }
  for (const row of rows.filter(included)) collected.set(key(row), row);
}
const current = new Map([...collected].map(([id, entry]) => [id, route(entry, aliases)]));

const events: Event[] = [];
const old = new Map(stored.map(entry => [key(entry), entry]));
if (!stored.length && !(inventory.events ?? []).length) {
  if (current.size) events.push({ at: now, type: "baseline", tasks: new Set([...current.values()].map(entry => `${entry.agent}\u0000${entry.task}`)).size, models: current.size });
} else {
  for (const [id, entry] of current) {
    const was = old.get(id);
    const where = { agent: entry.agent, task: entry.task, scope: entry.scope, source: entry.source };
    if (!was) events.push({ at: now, type: "task_added", ...where, model: label(entry) });
    // When the task still asks for the same name, the gateway changed where it goes.
    else if (label(was) !== label(entry)) events.push({ at: now, type: "model_changed", ...where, from: label(was), to: label(entry),
      ...(entry.gateway && was.requested === entry.requested ? { source: entry.gateway } : {}) });
  }
  for (const [id, was] of old) if (!current.has(id)) events.push({ at: now, type: "task_removed", agent: was.agent, task: was.task, scope: was.scope, model: label(was), source: was.source });
}

const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name);
const agents = new Map<string, Map<string, Task>>();
for (const entry of current.values()) {
  const tasks = agents.get(entry.agent) ?? agents.set(entry.agent, new Map()).get(entry.agent)!;
  const task = tasks.get(entry.task) ?? tasks.set(entry.task, { name: entry.task, ...(entry.description ? { description: entry.description } : {}), models: [] }).get(entry.task)!;
  task.models.push({
    scope: entry.scope, model: entry.model, provider: entry.provider, via: entry.via, source: entry.source,
    ...(entry.gateway ? { gateway: entry.gateway } : {}), ...(entry.requested ? { requested: entry.requested } : {}), ...(entry.routed ? { routed: entry.routed } : {}),
  });
}
inventory.agents = [...agents].map(([name, tasks]) => ({
  name, tasks: [...tasks.values()].sort(byName).map(task => ({ ...task, models: task.models.sort((a, b) => (a.scope === "default" ? -1 : b.scope === "default" ? 1 : a.scope.localeCompare(b.scope))) })),
})).sort(byName);
if (aliases.length) inventory.aliases = aliases.sort((a, b) => a.source.localeCompare(b.source) || a.alias.localeCompare(b.alias));
else delete inventory.aliases;
inventory.events = [...(inventory.events ?? []), ...events];

if (JSON.stringify(inventory) === before) {
  process.stderr.write("openmerit sync: no change.\n");
  process.exit(0);
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");
const describe = (event: Event) => {
  if (event.type === "baseline") return `First inventory: ${event.tasks} tasks, ${event.models} model selections`;
  const where = `${event.agent} › ${event.task}${event.scope === "default" ? "" : ` (${event.scope})`}`;
  if (event.type === "model_changed") return `${where}: ${event.from} → ${event.to} (from ${event.source})`;
  return `${where} ${event.type === "task_added" ? "added" : "removed"} on ${event.model} (from ${event.source})`;
};
const markdown = [
  "# OpenMerit model inventory",
  "",
  "Agents, their tasks and the model each task runs on in production, read from the sources below. `node .openmerit/sync.mts` writes this file from `openmerit.json`; do not edit it by hand.",
  "",
  "## Sources",
  "",
  "| Source | Reads | Read-only access | Last run |",
  "| --- | --- | --- | --- |",
  ...inventory.sources.map(source => `| ${cell(source.id)} | ${cell(source.reads)} | ${cell(source.access)} | ${source.error ? `failed: ${cell(source.error)}` : "ok"} |`),
  "",
  ...(inventory.exclude?.length ? [
    "Left out on purpose, by `exclude` in `openmerit.json`:",
    "",
    ...inventory.exclude.map(rule => `- ${rule.reason}: ${rule.tasks.map(task => `\`${task}\``).join(", ")}`),
    "",
  ] : []),
  ...inventory.agents.flatMap(agent => [
    `## ${agent.name}`,
    "",
    "| Task | Model | Scope | Read from |",
    "| --- | --- | --- | --- |",
    ...agent.tasks.flatMap(task => task.models.map(model => `| ${cell(task.name)} | ${cell(label(model))} | ${cell(model.scope)} | ${cell([[model.source, model.via].filter(Boolean).join(": "), model.routed].filter(Boolean).join("; "))} |`)),
    "",
  ]),
  "## Changes",
  "",
  ...(inventory.events.length ? inventory.events.slice(-50).reverse().map(event => `- ${event.at.slice(0, 16).replace("T", " ")} UTC: ${describe(event)}`) : ["None yet."]),
  "",
].join("\n");

writeFileSync(file, `${JSON.stringify(inventory, null, 2)}\n`);
writeFileSync(join(root, "openmerit.md"), markdown);
for (const event of events) process.stdout.write(`${describe(event)}\n`);
process.stderr.write(`openmerit sync: ${events.length} event${events.length === 1 ? "" : "s"} recorded.\n`);
