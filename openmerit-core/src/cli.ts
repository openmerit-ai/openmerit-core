#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const started = Date.now();
const [command = "help", ...rest] = process.argv.slice(2);
const log = (line: string) => process.stderr.write(`${line}\n`);
/** The commands for the server's MCP tools (tool-cli.ts), which print their own help. test/server/cli.test.ts checks them against the tools. */
const TOOL_COMMAND_NAMES = ["recommend", "result", "answer", "confirmation", "eval-command", "tasks", "eval", "eval-draft", "report", "retire", "feedback"];
const ownHelp = TOOL_COMMAND_NAMES.includes(command);
const isHelp = command === "help" || command === "--help" || command === "-h" || (!ownHelp && (rest.includes("--help") || rest.includes("-h")));
const isVersion = command === "--version" || command === "-v" || command === "version";
// The command's name for telemetry, never its arguments. `mcp` reports each tool call instead.
const tracked = isHelp ? "help" : isVersion ? "version" : command === "mcp" ? null
  : ["setup", "connect", "server", "login", "logout", "whoami", ...TOOL_COMMAND_NAMES].includes(command) ? command : "unknown";
let handedOver = false;

async function update(json: boolean): Promise<number | null> {
  const { checkForUpdate, offerUpdate } = await import("./update.ts");
  const info = await checkForUpdate();
  if (!info.available) return null;
  const interactive = process.stdin.isTTY === true && !json;
  if (!interactive) { log(`openmerit ${info.latest} is available (installed ${info.current}). Update with: npm install -g openmerit@${info.latest}`); return null; }
  const { terminalPrompter } = await import("./cli/prompt.ts");
  const prompter = terminalPrompter();
  try { return await offerUpdate(info, { interactive, confirm: question => prompter.confirm(question, true), log, argv: process.argv.slice(2) }); } finally { prompter.close(); }
}

function mcpCommand(): string[] {
  const self = realpathSync(fileURLToPath(import.meta.url));
  const found = spawnSync("sh", ["-c", "command -v openmerit"], { encoding: "utf8" }).stdout.trim();
  try { if (found && realpathSync(found) === self) return ["openmerit", "mcp"]; } catch { /* fall through */ }
  return [process.execPath, self, "mcp"];
}

async function setup(args: string[]) {
  const { values } = parseArgs({ args, options: { "register-mcp": { type: "boolean" }, "no-register-mcp": { type: "boolean" }, yes: { type: "boolean" } } });
  const { runSetup } = await import("./setup.ts");
  const { terminalPrompter } = await import("./cli/prompt.ts");
  const prompter = process.stdin.isTTY === true && !values.yes ? terminalPrompter() : null;
  try {
    await runSetup({ prompter, log, env: process.env, mcpCommand: mcpCommand(), flags: values["register-mcp"] ? { registerMcp: true } : values["no-register-mcp"] ? { registerMcp: false } : {} });
  } finally { prompter?.close(); }
}

async function connectCommand(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    model: { type: "string" }, "device-code": { type: "boolean" }, "api-provider": { type: "string" }, "api-model": { type: "string" }, "api-key-env": { type: "string" }, yes: { type: "boolean" },
  } });
  const [kind] = positionals;
  if (kind && !["claude-code", "codex", "api"].includes(kind)) throw new Error("Connect claude-code, codex or api.");
  const { connect } = await import("./connect.ts");
  const { globalConfigLabel } = await import("./state/config.ts");
  const { terminalPrompter } = await import("./cli/prompt.ts");
  const interactive = process.stdin.isTTY === true && !values.yes;
  const prompter = interactive ? terminalPrompter() : null;
  try {
    const saved = await connect({ root: process.cwd(), prompter, log, env: process.env, flags: {
      ...(values.model ? { model: values.model } : {}), ...(values["device-code"] ? { deviceCode: true } : {}), ...(values["api-provider"] ? { apiProvider: values["api-provider"] } : {}),
      ...(values["api-model"] ? { apiModel: values["api-model"] } : {}), ...(values["api-key-env"] ? { apiKeyEnv: values["api-key-env"] } : {}), ...(!interactive ? { nonInteractive: true } : {}),
    } }, kind as "claude-code" | "codex" | "api" | undefined);
    if (saved) log(`Saved to ${globalConfigLabel()}.`);
    else process.exitCode = 1;
  } finally { prompter?.close(); }
}

async function loginCommand(args: string[]) {
  const { values } = parseArgs({ args, options: { server: { type: "string" }, "token-file": { type: "string" }, "no-browser": { type: "boolean" } } });
  const { login } = await import("./client.ts");
  const signedIn = await login({ log, ...(values.server ? { server: values.server } : {}), ...(values["token-file"] ? { tokenFile: values["token-file"] } : {}), ...(values["no-browser"] ? { open: () => {} } : {}) });
  log(`Signed in to ${signedIn.server}${signedIn.mode === "self-hosted" ? " (self-hosted)" : ""}. \`openmerit whoami\` shows the organization.`);
}

/** `openmerit help [command]`, or `<command> --help` for a command that is not an MCP tool. */
async function help(topic: string | undefined) {
  const { HELP, COMMAND_HELP } = await import("./cli/help.ts");
  const tools = await import("./tool-cli.ts");
  const tool = topic === undefined ? undefined : tools.TOOL_COMMANDS.get(topic);
  if (tool) return void process.stdout.write(`${tools.toolHelp(tool)}\n`);
  if (topic !== undefined && Object.hasOwn(COMMAND_HELP, topic)) return void process.stdout.write(`${COMMAND_HELP[topic]}\n`);
  if (topic !== undefined && command === "help") throw new Error(`Unknown command "${topic}". Run \`openmerit help\`.`);
  process.stdout.write(`${HELP}\n`);
}

async function main() {
  if (isHelp) return help(["help", "--help", "-h"].includes(command) ? rest[0] : command);
  if (isVersion) return void process.stdout.write(`${(await import("./update.ts")).packageVersion()}\n`);
  if (command === "mcp") return (await import("./mcp.ts")).serveMcp();
  if (command === "login") return loginCommand(rest);
  if (command === "logout") {
    const { logout } = await import("./client.ts");
    const was = logout();
    return void log(was ? `Signed out of ${was.server}.` : "The CLI was not signed in.");
  }
  if (command === "whoami") return (await import("./tool-cli.ts")).whoami(rest);
  const tools = await import("./tool-cli.ts");
  if (tools.TOOL_COMMANDS.has(command)) return tools.toolCommand(command, rest, log);
  if (command === "server") return (await import("./server-cli.ts")).serverCommand(rest, log);
  if (!["setup", "connect"].includes(command)) throw new Error(`Unknown command "${command}". Run \`openmerit help\`.`);
  const took = await update(false);
  // The updated version ran the command and reported it.
  if (took !== null) { process.exitCode = took; handedOver = true; return; }
  if (command === "setup") return setup(rest);
  return connectCommand(rest);
}

main().catch((error: unknown) => {
  process.stderr.write(`openmerit: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}).then(async () => {
  if (!tracked || handedOver) return;
  try {
    const { sendCommandRun } = await import("./telemetry.ts");
    await sendCommandRun({ command: tracked, surface: "cli", ok: !process.exitCode, durationMs: Date.now() - started });
  } catch { /* telemetry never affects the command */ }
});
