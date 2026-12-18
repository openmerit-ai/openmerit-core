// The openmerit-setup skill's sync script, run as a target repository runs it: reader commands print
// rows, and the script records events in openmerit.json and renders openmerit.md.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const script = new URL("../skills/openmerit-setup/scripts/sync.mts", import.meta.url).pathname;

test("sync records a baseline, then each model change, added and removed task, and keeps a failed source's rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "openmerit-sync-"));
  const rows = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
  const file = join(dir, "openmerit.json");
  writeFileSync(file, JSON.stringify({ version: 1, sources: [
    { id: "env", reads: "env", access: "none", command: "cat env.json" },
    { id: "db", reads: "prompts", access: "SELECT only", command: "cat db.json" },
  ], agents: [], events: [] }));
  const sync = () => execFileSync(process.execPath, [script, file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const inventory = () => JSON.parse(readFileSync(file, "utf8"));

  rows("env.json", [{ agent: "be", task: "debrief", model: "gpt-4o-mini", provider: "openai" }, { agent: "be", task: "translate", model: "gemini-2.5-flash" }]);
  // The later source wins for the same agent, task and scope.
  rows("db.json", [{ agent: "be", task: "debrief", model: "claude-haiku-5-5", provider: "anthropic", via: "prompts.model" }, { agent: "voice", task: "turn", scope: "language:kn", model: "gpt-4o" }]);
  sync();
  assert.deepEqual(inventory().events.map((event: { type: string; tasks: number; models: number }) => [event.type, event.tasks, event.models]), [["baseline", 3, 3]]);
  assert.equal(inventory().agents[0].tasks[0].models[0].model, "claude-haiku-5-5");

  assert.match(execFileSync(process.execPath, [script, file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), /^$/, "an unchanged run records nothing");
  const unchanged = readFileSync(file, "utf8");
  sync();
  assert.equal(readFileSync(file, "utf8"), unchanged, "an unchanged run leaves the file alone");

  rows("db.json", [{ agent: "be", task: "debrief", model: "gpt-5-mini", provider: "openai", via: "prompts.model" }, { agent: "voice", task: "summary", model: "gpt-4o-mini" }]);
  sync();
  const events = inventory().events.slice(1).map((event: { type: string; task: string; from?: string; to?: string }) => [event.type, event.task, event.from, event.to]);
  assert.deepEqual(events, [
    ["model_changed", "debrief", "anthropic/claude-haiku-5-5", "openai/gpt-5-mini"],
    ["task_added", "summary", undefined, undefined],
    ["task_removed", "turn", undefined, undefined],
  ]);

  // A source that fails, here with a password in its error, keeps its rows and records no removal.
  writeFileSync(join(dir, "fail.sh"), "printf 'Traceback (most recent call last):\\n  File \"r.py\", line 3\\nOperationalError: connect to postgres://reader:hun/ter2@db:5432 failed; password=s3cretpw, Authorization: Basic dXNlcjpwYXNz\\n' >&2; exit 2");
  const config = inventory();
  config.sources[1].command = "sh fail.sh";
  writeFileSync(file, JSON.stringify(config));
  sync();
  const after = inventory();
  assert.equal(after.events.length, 4);
  assert.equal(after.agents.find((agent: { name: string }) => agent.name === "voice").tasks[0].name, "summary");
  assert.match(after.sources[1].error, /^OperationalError: connect to postgres:\/\/\*\*\*@db/);
  const markdown = readFileSync(join(dir, "openmerit.md"), "utf8");
  for (const secret of ["hun/ter2", "ter2", "s3cretpw", "dXNlcjpwYXNz"]) assert.ok(!markdown.includes(secret) && !JSON.stringify(after).includes(secret), secret);
  assert.match(markdown, /be › debrief: anthropic\/claude-haiku-5-5 → openai\/gpt-5-mini \(from db\)/);
  assert.match(markdown, /\| debrief \| openai\/gpt-5-mini \| default \| db: prompts.model \|/);
});

test("an excluded task is never listed, and excluding a listed one drops it without recording a removal", () => {
  const dir = mkdtempSync(join(tmpdir(), "openmerit-exclude-"));
  const file = join(dir, "openmerit.json");
  writeFileSync(join(dir, "rows.json"), JSON.stringify([
    { agent: "api", task: "reply", model: "gpt-4o-mini" },
    { agent: "api", task: "drift-judge", model: "gpt-5" },
    { agent: "api", task: "builder.interview", model: "gpt-5" },
    { agent: "api", task: "builderXinterview", model: "gpt-5" },
  ]));
  const write = (exclude: unknown) => {
    const { agents = [], events = [] } = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    writeFileSync(file, JSON.stringify({ version: 1, sources: [{ id: "s", reads: "r", access: "a", command: "cat rows.json" }], exclude, agents, events }));
  };
  const sync = () => execFileSync(process.execPath, [script, file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const tasks = () => JSON.parse(readFileSync(file, "utf8")).agents[0].tasks.map((task: { name: string }) => task.name);

  write([]);
  sync();
  assert.deepEqual(tasks(), ["builder.interview", "builderXinterview", "drift-judge", "reply"]);
  // The dot in a pattern is literal: "builder.*" must not also match builderXinterview.
  write([{ tasks: ["*/*-judge"], reason: "Offline evals" }, { tasks: ["api/builder.*"], reason: "Internal tooling" }]);
  assert.equal(sync(), "", "excluding listed tasks records no event");
  assert.deepEqual(tasks(), ["builderXinterview", "reply"]);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).events.length, 1);
  assert.match(readFileSync(join(dir, "openmerit.md"), "utf8"), /- Offline evals: `\*\/\*-judge`/);
});

test("a task routed through a gateway records the model its alias routes to, and a gateway remap alone is a model change", () => {
  const dir = mkdtempSync(join(tmpdir(), "openmerit-gateway-"));
  const rows = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify(value));
  const file = join(dir, "openmerit.json");
  writeFileSync(file, JSON.stringify({ version: 1, sources: [
    { id: "env", reads: "env", access: "none", command: "cat env.json" },
    { id: "proxy", reads: "aliases", access: "viewer", command: "cat proxy.json" },
  ], agents: [], events: [] }));
  const sync = () => execFileSync(process.execPath, [script, file], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const models = () => Object.fromEntries(JSON.parse(readFileSync(file, "utf8")).agents[0].tasks.map((task: { name: string; models: { model: string }[] }) => [task.name, task.models[0]!.model]));

  rows("env.json", [
    { agent: "api", task: "search", model: "fast", gateway: "proxy" },
    { agent: "api", task: "excerpt", model: "fast", gateway: "proxy" },
    { agent: "api", task: "free", model: "openrouter/qwen/qwen3", gateway: "proxy" },
    { agent: "api", task: "typo", model: "fsat", gateway: "proxy" },
  ]);
  // The wildcard is listed first and is shorter, so an exact alias must still win over it.
  rows("proxy.json", [{ alias: "*", model: "*" }, { alias: "openrouter/*", model: "openrouter/*" }, { alias: "fast", model: "gemini/gemini-2.5-flash-preview-05-20" }]);
  sync();
  assert.deepEqual(models(), { excerpt: "gemini/gemini-2.5-flash-preview-05-20", free: "openrouter/qwen/qwen3", search: "gemini/gemini-2.5-flash-preview-05-20", typo: "fsat" });

  rows("proxy.json", [{ alias: "openrouter/*", model: "openrouter/*" }, { alias: "fast", model: "anthropic/claude-haiku-4-5" }]);
  const output = sync();
  assert.deepEqual(output.trim().split("\n").sort(), [
    "api › excerpt: gemini/gemini-2.5-flash-preview-05-20 → anthropic/claude-haiku-4-5 (from proxy)",
    "api › search: gemini/gemini-2.5-flash-preview-05-20 → anthropic/claude-haiku-4-5 (from proxy)",
  ]);
  assert.match(readFileSync(join(dir, "openmerit.md"), "utf8"), /\| typo \| fsat \| default \| env; proxy routes no model named fsat \|/);

  // The env reader failing must route its kept rows again, not keep the routed model as the name asked for.
  writeFileSync(join(dir, "env.json"), "not json");
  rows("proxy.json", [{ alias: "openrouter/*", model: "openrouter/*" }, { alias: "fast", model: "openai/gpt-5-mini" }]);
  sync();
  assert.equal(models().search, "openai/gpt-5-mini");
  // And the gateway failing keeps its last aliases.
  writeFileSync(join(dir, "proxy.json"), "not json");
  assert.equal(sync(), "");
  assert.equal(models().search, "openai/gpt-5-mini");
});
