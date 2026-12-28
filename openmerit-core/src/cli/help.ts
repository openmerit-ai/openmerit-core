// The CLI's help: `openmerit help`, and `openmerit help <command>` or `openmerit <command> --help` for
// the commands that are not MCP tools (tool-cli.ts prints those). Styled only on a terminal:
// styleText drops the styles when stdout is not a TTY, under NO_COLOR or with TERM=dumb.
import { styleText } from "node:util";

type Rows = [name: string, text: string][];

/** A titled block of aligned rows, the name and the title in bold. */
export function section(title: string, rows: Rows): string {
  const width = Math.max(...rows.map(([name]) => name.length));
  return [styleText("bold", `${title}:`), ...rows.map(([name, text]) => `  ${styleText("bold", name.padEnd(width))}  ${text}`)].join("\n");
}

const usage = (line: string) => `${styleText("bold", "Usage:")}\n  ${line}`;

export const HELP = [
  "Find cheaper models that do each task in your code as well as the one it uses.",
  usage("openmerit <command> [flags]"),
  section("Get started", [
    ["setup", "Register the MCP server with Claude Code and Codex"],
    ["connect", "Power the harness with Claude Code, Codex or an API key"],
    ["login", "Sign in to openmerit.ai or a self-hosted server"],
    ["logout", "Forget the sign-in"],
    ["whoami", "Show the server, organization and role the CLI acts as"],
  ]),
  section("Tasks and jobs", [
    ["recommend", "Start measuring cheaper models for a task"],
    ["result", "Show a job's state, questions or result"],
    ["answer", "Send answers to a job's questions"],
    ["confirmation", "Check whether a held request was confirmed"],
    ["report", "Print a finished job's whole report"],
    ["tasks", "List the account's tasks"],
    ["eval", "Show a task's accepted eval and any draft"],
    ["eval-draft", "Revise, edit, accept or discard a task's eval draft"],
    ["eval-command", "Measure a task with the repository's eval (self-hosted)"],
    ["retire", "Stop re-running a task"],
    ["ingest-key", "Make or list a project's key for sending traces (self-hosted)"],
    ["captures", "Read back the calls your application sent as traces (self-hosted)"],
    ["import", "Import calls and feedback from Langfuse or Braintrust, with rules for their tasks (self-hosted)"],
    ["feedback", "Report a problem with OpenMerit's tools to the team (openmerit.ai)"],
  ]),
  section("Server", [
    ["server", "Start, stop or check the self-hosted server"],
    ["mcp", "Serve the tools to a coding agent over stdio"],
  ]),
  section("Other", [
    ["help", "Help about any command"],
    ["version", "Print the version"],
  ]),
  section("Flags", [
    ["-h, --help", "Help for openmerit or a command"],
    ["-v, --version", "Print the version"],
  ]),
  "Run `openmerit <command> --help` for a command's flags.",
].join("\n\n");

const yes: Rows[number] = ["--yes", "Accept defaults and never prompt"];

/** Help for the commands that are not MCP tools. */
export const COMMAND_HELP: Record<string, string> = {
  setup: [
    "Register `openmerit mcp` with Claude Code and Codex, and say how to get a server.",
    usage("openmerit setup [flags]"),
    section("Flags", [["--register-mcp", "Register without asking"], ["--no-register-mcp", "Skip registering"], yes]),
  ].join("\n\n"),
  connect: [
    "Power OpenMerit Harness with Claude Code (its own login), Codex models (a ChatGPT\nPlus/Pro sign-in) or an API key. Signs in when needed.",
    usage("openmerit connect [claude-code|codex|api] [flags]"),
    section("Flags", [
      ["--model <id>", "Model for claude-code or codex"],
      ["--device-code", "Sign in to ChatGPT with a code entered on any device"],
      ["--api-provider <name>", "The pi provider for api, such as anthropic"],
      ["--api-model <id>", "The model for api"],
      ["--api-key-env <VAR>", "The environment variable that holds the API key"],
      yes,
    ]),
  ].join("\n\n"),
  login: [
    "Sign in to openmerit.ai, or a self-hosted server. The other commands then use it;\nwithout a login they use the server `openmerit server start` runs on this machine.",
    usage("openmerit login [flags]"),
    section("Flags", [
      ["--server <url>", "A self-hosted server instead of openmerit.ai"],
      ["--token-file <path>", "Its token file (default ~/.openmerit/server/token)"],
      ["--no-browser", "Print the sign-in address instead of opening a browser"],
    ]),
  ].join("\n\n"),
  logout: ["Forget the sign-in.", usage("openmerit logout")].join("\n\n"),
  whoami: [
    "Show the server, organization and role the CLI acts as.",
    usage("openmerit whoami [flags]"),
    section("Flags", [["--json", "Print it as JSON"]]),
  ].join("\n\n"),
  server: [
    "Run the self-hosted OpenMerit server (the one openmerit.ai runs) on 127.0.0.1.",
    usage("openmerit server [start|status|stop|link|ingest] [flags]"),
    section("Commands", [
      ["start", "Start it in the background and print a sign-in link for its web app"],
      ["status", "Show whether it runs (the default)"],
      ["stop", "Stop it"],
      ["link", "Print a new one-time sign-in link for its web app"],
      ["ingest", "Run only the trace and feedback endpoints, in the foreground, writing to the Postgres OPENMERIT_CAPTURE_DATABASE_URL names"],
    ]),
    section("Flags", [["--port <n>", "Port for start (default 7330; its engine also takes the port + 1, + 2, + 3 and + 11), or for ingest (default 7340)"]]),
  ].join("\n\n"),
  mcp: [
    "Serve the server's tools as a stdio MCP server for Claude Code, Codex and other\nclients, forwarded to the server the CLI uses. `openmerit setup` registers it.",
    usage("openmerit mcp"),
  ].join("\n\n"),
};
