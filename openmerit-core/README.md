# OpenMerit

OpenMerit finds the cheapest model that does each task in your code as well as the one it uses today, measured on cases written from the task and checked by a person. Your coding agent is the main user: it sends a task over MCP or the CLI, relays OpenMerit's questions, and applies the switch you approve. Website: **[openmerit.ai](https://openmerit.ai)**.

The `openmerit` package holds the OpenMerit server, the same one openmerit.ai runs, and its clients:

- **`openmerit server start`** runs the server on your machine for one person, with its web app, free and without an account.
- **`openmerit login`** signs the CLI in to openmerit.ai instead.
- **`openmerit mcp`** and the CLI's tool commands (`openmerit recommend` and the rest) call whichever server the CLI uses.

## Install and set up

```sh
npm install -g openmerit        # Node.js 22.20+ or 24.5+
openmerit setup                 # register `openmerit mcp` with Claude Code and Codex
openmerit server start          # run the server here; or `openmerit login` for openmerit.ai
```

Then ask your coding agent to find a cheaper model for a task: it calls `openmerit_recommend`.

`openmerit setup` registers `openmerit mcp` as `openmerit` with Claude Code (user scope) and Codex, through their own `mcp add` commands, when their CLI is on your `PATH`. An existing `openmerit` entry is left unchanged. Otherwise it prints the stdio command to register with another client. It is safe to rerun. In a terminal it asks before registering; `--register-mcp` registers without asking, `--no-register-mcp` skips it, and `--yes` accepts every default.

### Supported platforms

| Platform | Status |
| --- | --- |
| Linux x64 and arm64 | Tested in CI: a global install with an empty npm cache, then `server start`, a job and `openmerit mcp` |
| macOS arm64 (Apple silicon) | Supported, but not currently tested in CI |
| Windows | Not supported: Rivet publishes no Windows engine, which `openmerit server start` needs. The client commands and `openmerit mcp` against openmerit.ai work. WSL 2 is untested |

A global install takes about 450 MB on Linux x64, most of it the local Rivet engine the server runs on.

### Files

| File | Holds |
| --- | --- |
| `~/.openmerit/login.json` (mode 0600) | The CLI's sign-in: openmerit.ai's OAuth tokens, or which self-hosted server and token file |
| `~/.openmerit/server/` | A self-hosted server's data: its engine store (tasks, runs, ledger), `token` and `key` (mode 0600), `server.json` and `server.log` |
| `~/.openmerit/config.json` | The harness choice (see [Connect the harness](#connect-the-harness)) |
| `~/.openmerit/agent/` | The harness's files: `auth.json` (mode 0600) with the ChatGPT sign-in, and pi-claude-bridge's config and log |
| `~/.openmerit/secrets.json` (mode 0600) | Keys you type in at the prompt |
| `~/.openmerit/telemetry.json` | The random install ID [telemetry](#telemetry) sends, and when its notice was shown |

Set `OPENMERIT_HOME` to move `~/.openmerit`.

### Connect the harness

```sh
openmerit connect                 # keep the working connection, or choose one
openmerit connect claude-code     # Claude Code with your Claude login
openmerit connect codex           # Codex models with your ChatGPT Plus or Pro sign-in
openmerit connect codex --device-code --yes   # the same on a server without a browser
openmerit connect api --api-provider anthropic --api-model claude-sonnet-5-5 --api-key-env ANTHROPIC_API_KEY
```

On a self-hosted server, the harness writes each task's cases, and rewrites them from your grades, on your own Claude or ChatGPT plan or API key, so writing an eval costs OpenMerit nothing. The server reads the connection when a job writes cases, so a new `openmerit connect` applies to the next job without a restart.

`openmerit connect` signs in where needed, makes one round trip through the harness and saves the connection only when that works. A failed check keeps the previous connection. `--model <id>` picks the model for Claude Code (default `claude-sonnet-5-5`) or Codex. Which Codex models a ChatGPT account may use depends on its plan, so without `--model` `openmerit connect codex` tries them from the highest catalogue ECI down and saves the first one the plan accepts.

- **Claude Code** runs your own installed Claude Code (`claude` on your `PATH`, or the path in `OPENMERIT_CLAUDE_BIN`) through pi-claude-bridge, which `openmerit connect claude-code` installs into `~/.openmerit/claude-bridge/` (about 30 MB) on first use. OpenMerit no longer bundles a copy of Claude Code. It uses your Claude Code login in `~/.claude`; when you are not logged in, `openmerit connect claude-code` offers `claude auth login`. On a server, set `CLAUDE_CODE_OAUTH_TOKEN` from `claude setup-token`, or `ANTHROPIC_API_KEY`. Claude Code gets no tools of its own and loads no project `.claude` settings.
- **Codex** uses pi's ChatGPT Plus or Pro sign-in, the same one pi's own `/login` offers. It is a browser sign-in, or a code you enter at `auth.openai.com/codex/device` from any device with `--device-code`, which also works on a server. You do not need the Codex CLI installed. Pi keeps the tokens in `~/.openmerit/agent/auth.json` (mode 0600) and refreshes them; OpenMerit does not read the Codex CLI's own login.
- **An API key** uses any provider pi knows, with a key from an environment variable or typed in and stored in `~/.openmerit/secrets.json`.

Whichever powers it, the harness reads the repository only through pi's read-only tools (read, grep, find and ls), and they refuse any path outside the repository.

### Inventory a repository's models

The `openmerit-setup` skill, in `skills/openmerit-setup/` of the [openmerit-core repository](https://github.com/openmerit-ai/openmerit-core), has a coding agent find every agent in a repository, the tasks it runs for its users (offline evals, tests and internal tooling are left out) and the model each task runs on in production, whether a code default, an environment variable, a database table, a model registry or a gateway chooses it; a task that asks a gateway such as LiteLLM for a name is recorded with the model the gateway routes that name to. The agent sets up read-only access to each source with you, writes a small reader per source, and commits `openmerit.json` and `openmerit.md`: agents, then tasks, then models, with an event each time a task's model changes or a task is added or removed. `node .openmerit/sync.mts` runs the readers and records the events; the skill's workflow template runs it hourly in CI. Once `openmerit.json` and the call-site trace are merged, the app's review of the repository writes a task spec for each task in it, with the model production runs as the current model, and a coding agent sends the same tasks with `openmerit_recommend`, named `agent/task`. When you ask, it also sets up capture of each product task's production calls for a self-hosted server, through OpenTelemetry or `@openmerit/capture`, named by task, and counts it done only once `openmerit captures` shows each task's call with its prompt, answer and task. Install the skill into a repository with `amp skill add <checkout>/openmerit-core/skills/openmerit-setup`, or copy the directory into the repository's `.agents/skills/`. It is not part of the npm package.

## MCP

`openmerit mcp` is a stdio MCP server for Claude Code, Codex and other clients; setup registers it for you. It forwards every message to the `/mcp` of the server the CLI uses (see [Client commands](#client-commands)): openmerit.ai after `openmerit login`, or the server `openmerit server start` runs. So the coding agent gets the server's tools (`openmerit_recommend`, `openmerit_result` and the rest), its confirmations and its results, signed in as the CLI, without a token in the client's configuration. Its stdout carries only protocol messages.

- It looks up the server for each message, so `openmerit login` or `openmerit server start` takes effect without restarting the client.
- Until there is a server, it still lists the tools, and each tool call answers that the user should run `openmerit login` or `openmerit server start`.
- A client that speaks MCP over HTTP can connect to `https://openmerit.ai/mcp`, or a self-hosted server's `/mcp`, directly instead.
- Every tool declares an output schema for its structured result, so an agent that calls tools from code, such as pi's codemode, knows the fields without printing the whole result first. Every field is optional, since an error's structured result has only `status` or nothing.
- On openmerit.ai, `openmerit_feedback` lets the coding agent tell the OpenMerit team when a tool's result was wrong, confusing or missing what it needed. The team reads the message with your organization and coding agent's name; API keys and tokens in common formats (such as `sk-…`, `ghp_…`, AWS keys and Bearer tokens) are redacted and the tool asks the agent to leave out code and personal data. It changes nothing in your account. A self-hosted server does not list the tool and collects no feedback. `OPENMERIT_TELEMETRY` and `DO_NOT_TRACK` do not turn it off, since the agent sends it on purpose.

In a task's first run on cases OpenMerit wrote, and in a run after the task changed, OpenMerit suggests a cheaper model to try instead of searching every model (Try this model, `kind: "try"` in the result). The job runs the current model on every case, as many times as the search does, then up to 3 cheaper models once each on every case, in this order (`tryOrder`): those the catalogue rates at least as capable as the current model, cheapest first, which puts the provisional pick first; then the rest, most capable first. A model qualifies by the search's rule: it scores at least what the current model scores, fails no case the current model passed in every run, meets any threshold and latency limit, and costs at least 10% less per call. On a changed task whose eval was accepted against its checks (below), the order runs over every eligible model whatever its price, and the first that meets the checks qualifies even when it costs more. A model that cannot run does not count toward the 3. Since every model runs on every case, with no screen, a run tries models even on fewer cases than a search screens on (5), as long as the current model passes at least one case in every run.

A person then compares the first model that qualifies with the current model on 6 cases: those the judge passed for one model and failed for the other first, then those both failed, then the rest, spread over kinds of case. Each case shows the task, the input and the checks a right answer must pass once, numbered as the judge numbers them (C1 and up for criteria, G1 and up for guardrails), then two answers side by side as Answer A and Answer B, each with its tool calls and what each tool returned when the model saw it. The answers are the current model's and the cheaper model's, without the models' names or the judge's grades, and which side each takes and the order of the cases are shuffled for each job. One click grades both answers: Both right, Only A is right, Only B is right, Both wrong or Can't tell (`both`, `only_a`, `only_b`, `neither`, `unsure`, with an optional note after a colon). Can't tell counts for nothing; at least one case must be graded. Each later comparison shows cases not compared before while any are left, since the current model's answer to a case is the same each time. When the person grades the cheaper model's answer wrong on a case where they graded the current model's right, that model is not suggested, and the next one in the order runs and is compared the same way, within the 3; the notes say why once grading ends. A model whose answers could not be shown, such as one whose calls failed, is not suggested either. When no model qualifies, the person compares the last one tried the same way, so a person checks every first run's eval. The person's grades accept the eval as version 1, or a changed task's draft as the next version. A run with nothing to compare, such as one whose current model passes under 80% of its own cases, saves no eval: the next run writes its cases again, and a changed task's draft stays open for review, in the app or with the coding agent.

The result shows the before and after: every case, with the current model's answer next to the suggestion's (or the last model tried, when none is suggested), each with the judge's grade and reason and, where the person graded it, their grade. Cases where the two differ come first. Answers are redacted and cut to 1,500 characters. The app shows it above the recommendation, `openmerit_result` gives the coding agent the cases where they differ, and the Markdown report, which a public link can share, leaves the answers out. The suggestion is the first cheaper model that did as well, not necessarily the cheapest that could: running the task again searches every model on the accepted eval. Every answer a person grades stays with the task, keyed by its case, model and answer (JSON compared with its keys sorted and without spacing, text exactly), and the result reports how often the judge agreed with those grades (`agreement`: answers it passed that the person graded wrong, and answers it failed that they graded right).

Every result with a verdict, a switch or keeping the current model, carries a confidence (`confidence` in `openmerit_result` and the report), with the reasons that limit it and the step that would raise it most. Each of these is one limit: every case, or most of them, written by OpenMerit rather than real; fewer than 20 distinct cases; a judge or written expected answers that no person has graded answers for; and a judge that agreed with under 90% of a person's grades. One limit makes it medium and two or more low. Measured against the eval's checks, a case the current model failed in every run that no person graded wrong, in this run or an earlier one, makes it low on its own, since its expected answer or a check may be wrong. In later runs, the judge grades the answers a person graded again on the accepted eval, and its agreement with them counts the same way. When no model OpenMerit tried meets the checks, the current model included, the result says there is nothing to switch to instead of recommending the current model.

Later runs and watch runs search every model on the accepted eval and ask for no grades. When the judge now grades an answer differently from the person, the run says which and lowers its confidence; it leaves the eval as it is, for the person to revise in the app or with the coding agent (`openmerit_eval_draft`). When the coding agent sends the task with a different prompt, tools or output, the eval reopens as a draft: a run started for it tries cheaper models on the draft the same way and the person's grades accept it as the next version, while the watch waits until it is accepted, there, in the app or with the coding agent.

## Server

`openmerit server start` runs the OpenMerit server, the same server openmerit.ai runs, on this machine for one person, in the background.

- It listens on `127.0.0.1` only, on port 7330 (`--port` or `OPENMERIT_PORT`). Its local Rivet engine takes the next two ports and the port 11 above, and its metrics the port 3 above: 7330 uses 7330 to 7333 and 7341.
- It keeps its tasks, runs, ledger, token and log in `~/.openmerit/server` (`OPENMERIT_DATA_DIR`). No account, plan or Clerk sign-in; the spend caps still apply.
- It writes each task's cases with the harness `openmerit connect` set up; without one, on OpenRouter with `OPENROUTER_API_KEY` from the environment `server start` runs in. That key also judges text answers and runs candidates on OpenRouter. Without either, a task measures on its examples and your own eval only. When the harness fails, such as a lapsed sign-in, the job says so and falls back to OpenRouter.
- Your own endpoints (`openmerit_recommend` measures on the models you allow on them) keep their keys encrypted with a key the server writes to `~/.openmerit/server/key` (mode 0600) on first start, or with `OPENMERIT_KEY_ENCRYPTION_KEY`. Keep the file: without it the server cannot open the endpoint keys it saved.
- It serves the web app at its own address. `start` prints a sign-in link for it, which works once, for ten minutes; `openmerit server link` prints a new one. The link opens a browser session of 30 days, which ends when the server restarts.
- Coding agents and scripts sign in with the token in `~/.openmerit/server/token`; `openmerit mcp` and the CLI read it for you. A critical request sent with the token, such as a higher budget, grades or a decision on a switch, waits until you confirm it in the web app: the token cannot confirm.
- `openmerit server status` shows whether it runs; `openmerit server stop` stops it. Its log is `~/.openmerit/server/server.log`.
- It takes your application's production model calls as OpenTelemetry traces at `/api/otlp/v1/traces`, with a project's ingest key from `openmerit ingest-key --name <what sends with it>`. Point the application's exporter at it with `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://localhost:7330/api/otlp/v1/traces` and `OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer <key>"`. It keeps model calls and tool executions, prompts and answers included: spans in the OpenTelemetry GenAI conventions (`gen_ai.operation.name`), and those of instrumentations that predate them, which it converts: the Vercel AI SDK's `ai.*` spans (AI SDK 4 and 5's `experimental_telemetry`, and `LegacyOpenTelemetry`), OpenLLMetry's `gen_ai.prompt.N.*` attributes from before its 0.5 conventions, Langfuse's `langfuse.observation.*` generations and tools, and OpenInference's `LLM` and `TOOL` spans (`llm.input_messages.N.*` and the rest), which Arize's instrumentations for Agno, DSPy, LangChain and LangGraph, LlamaIndex, CrewAI and others emit. It ignores other spans, such as OpenInference's chain, agent and retriever spans. DSPy's ReAct describes its tools in the prompt and sends no tool definitions, so its turns after the first, which carry earlier tool calls, cannot be replayed. A Langfuse generation records its tools only when its input holds them, as the OpenAI integration's `{messages, tools}` input does, and sometimes records no conversation; a call that used a tool it did not record, or has no conversation, is kept but cannot be replayed. It stores them in a PGlite database in `~/.openmerit/server/traces`, or in the Postgres `OPENMERIT_CAPTURE_DATABASE_URL` names; prompts and answers for 90 days, the rest for 13 months. The web app's Traces page makes, lists and revokes a project's keys, shows the address and how to send to it, and counts what arrived. `openmerit ingest-key` without `--name` lists the project's keys; to revoke one from a terminal, send `DELETE /api/ingest-keys/<id>` with the server's token, such as `curl -X DELETE -H "Authorization: Bearer $(cat ~/.openmerit/server/token)" http://localhost:7330/api/ingest-keys/<id>`. An application without OpenTelemetry can send its calls with the `@openmerit/capture` package instead (not yet published), which wraps an OpenAI or Anthropic client per task and sends each call's request and response as the provider sent them; the server converts them like any other span. `openmerit captures` (MCP `openmerit_captures`) reads them back, newest first, by `--task`, `--model` or `--from`: each call's model, tokens, cost, a preview of its prompt and answer, and its feedback, and which calls arrived without a prompt, an answer or a task, with what to change; `--call-id` shows one call in full. Set `openmerit.task` on the model call's own span to the call site's `agent/task`, as the inventory names it; in the Vercel AI SDK, `experimental_telemetry: { isEnabled: true, metadata: { "openmerit.task": "support/triage" } }`. With an OpenInference instrumentation, put it in the metadata, as Python's `with using_metadata({"openmerit.task": "support/triage"}):` around the call does. The application sends feedback with the same ingest key: `POST /api/feedback` with a JSON object, or a list of up to 1,000, each naming the call by `callId` (its span ID) or the whole run by `traceId`, with `kind` `explicit` (thumbs, a rating or a comment) or `implicit` (an edit, regeneration, retry or acceptance), a `name` such as `thumbs`, and optionally `value` (true, false, a number or text), `comment`, `editedText` (the text an answer was edited to), `by`, `time` (ISO 8601 with a time zone, not in the future; default now) and `id`, which makes a resend replace the first. Other fields are dropped. A request holds at most 1 MB. Feedback may arrive before its call; its comment and edited text are kept for 90 days, like prompts. The answer is `{"stored", "rejected"}`, each refusal with its place in the list (`index`) and the reason, and is a 400 when every item was refused. Deleting a project or the account deletes its traces, feedback, ingest keys and imports. The trace endpoint takes up to 100,000 calls and tool executions per account a day (`OPENMERIT_TRACE_CALLS_PER_DAY` changes it); past that it answers 429 until midnight UTC, and the calls sent meanwhile are not kept. openmerit.ai takes traces the same way, at `https://openmerit.ai/api/otlp/v1/traces`, for an organization with an active plan: sign in with `openmerit login`, then make the key with `openmerit ingest-key`.
- A job measures on the task's stored production calls instead of an eval when the trace store keeps at least 25 of the task's runs that are one call each and can be sent again (calls whose `openmerit.task` is the task's name). It reads up to 100 runs, in a random order fixed per task, and tries the cheaper models in `tryOrder`, at most 8: each answers 15 of the calls, then, when it held up, up to 30 others. A judge from another model family than the two being compared, `OPENMERIT_JUDGE_MODEL` or else `OPENMERIT_SECOND_JUDGE_MODEL` (`google/gemini-4-carbon` by default), says which of its answer and production's is better, in both orders; a call counts as lost only when it loses in both. The current model is sent the same calls again, and a model qualifies when it loses no more calls than that rerun did, with every call judged and at most a third of them judged differently depending on the order. The first that qualifies is the pick, with its cost per call from the replays. The result has `production`: the calls read, each model's rounds with their counts by verdict, and the calls it judged better, worse or differently by order, with its answer, which `openmerit_result` leaves out. No eval is written. The first such run asked for on a task (a watch's runs never ask) has a person grade up to 10 of the calls blind, each production's answer beside a cheaper model's in a random order (questions `grade_<task>_calibrate_<n>`, held for the person when a coding agent answers them), and keeps those grades on the task, with any note on what makes an answer right; later runs have the judge compare the kept calls again, with the notes as instructions, and count how often it agrees with the person, asking for more pairs once fewer than 5 of the kept ones are still in the store, and retiring those that are not, while the rest keep their notes. Calls the judge decided only by the order it was shown, and pairs the person found both wrong or could not tell, count for nothing. The result's `production.calibration` gives that agreement. A task with its own eval command, a data-region guardrail, a latency limit, an agent whose switches need its agent eval, a server without OpenMerit's OpenRouter key, or too few such calls is measured on an eval as before, and the result's notices say why when the store has some of its calls. The result keeps the first 300 characters of a model's answer on each call it did not judge the same, in the run's report, which lasts longer than the stored calls do. Multi-call runs (agents) are not measured on yet. Confidence is high only when the judge agreed with the person on at least 9 in 10 of 5 or more calls, and low when the person found the pick worse on a call the judge counted as no worse, which the result's notices also say.
- A team whose traces arrive in bursts can take them in a separate process, so ingest doesn't slow jobs, MCP or the web app: `openmerit server ingest` (default port 7340, `--port` to change it) serves only `/api/otlp/v1/traces`, `/api/feedback` and `/health`, in the foreground, as a container or process manager runs it. It needs a Postgres that the server also uses (`OPENMERIT_CAPTURE_DATABASE_URL` set for both), because PGlite runs inside one process; without one it refuses to start. It keeps no state, so several copies can run behind a load balancer that sends those two paths to them; the server keeps syncing imports and expiring old traces, and still takes traces itself. It keeps at most 8 MB of a request and answers a larger one 413 once it has arrived. Set `OPENMERIT_HOST=0.0.0.0` for it to listen beyond this machine.
- It imports calls a team already records in Langfuse, with no change to the application: `openmerit import --source langfuse --base-url https://cloud.langfuse.com --public-key pk-lf-… --secret-key "$LANGFUSE_SECRET_KEY"` (MCP `openmerit_import`), with the project's keys from its Langfuse settings; pass the secret key from the environment so it is never written in a chat. The server checks the keys, keeps the secret key encrypted with its key-encryption key, and syncs every hour: the first sync reads the last 90 days, a week at a time, and each later one reads from an hour before the last stopped, since Langfuse can make a call readable some minutes after it starts. It copies generations and tool executions, as Langfuse's Observations API v2 returns them, into the trace store under their Langfuse IDs, so a call read twice replaces itself, and converts them as it converts Langfuse's spans. Scores arrive as feedback on their call or run (Scores API v3): those the application sent as `explicit`, annotations a person gave in Langfuse as `review` (with the author), and corrections as `implicit` with the corrected text as `editedText`; scores from Langfuse's own evaluators and scores on sessions are left out. Imported calls have no task until a rule gives them one: `--rules '[{"traceName": "support-triage", "task": "support/triage"}]'` (or `@rules.json`), each rule matching a call on any of `name` (the generation's name), `traceName`, `tag` and `metadata` (`{"key": "value"}`), all of which must hold; the first matching rule wins, and a call whose metadata has `openmerit.task` keeps it. New rules make the next sync read the last 90 days again, giving those calls their new tasks. `openmerit import` without arguments lists the project's imports, what the last sync read and any error, and the last week's calls with no task, grouped by system prompt, with the names, tags and metadata a rule could match; `--id <id> --sync` syncs one now, `--id <id> --rules …` replaces its rules and `--id <id> --remove` removes it, keeping what it imported. Langfuse Cloud rate-limits its API, so a first sync on a busy project takes a while; `openmerit import` shows how far it read.
- It imports from Braintrust the same way: `openmerit import --source braintrust --source-project <name or ID> --secret-key "$BRAINTRUST_API_KEY"`, with an API key of the organization (add `--base-url` only for an organization with its own data plane). The server finds the project, keeps the key encrypted and syncs every hour. Braintrust records a change to a span, such as a score added later, as a new transaction, so the first sync reads the project's logs from the last 90 days and each later one reads every span changed since the last finished sync started reading, and again every span created in the hour before the last sync. It copies `llm` spans as calls, from the OpenAI, Anthropic and other wrappers that log messages, and `tool` spans as tool executions; Braintrust's own scorers' spans are left out. A call's tokens and Braintrust's estimated cost come with it. Rules match `name` on the span's name, `traceName` on its run's root span's name, `tag` on the run's or the span's tags, and `metadata` on the application's metadata of both, the span's winning. Braintrust keeps one value per score on a span; each becomes feedback on its call (an `llm` span) or its run (a root span), replaced when the score changes. Scores and comments from a person in Braintrust's app are `review`, with who gave them; those the application logged are `explicit`. An expected output is feedback with it as `editedText`: `review` when a person set it in the app, `implicit` when the application logged it. Scores on other spans are left out.

## Client commands

The CLI is also a client of an OpenMerit server, with one command for each of the server's MCP tools, so a script or a coding agent without MCP gets the same tools and fields.

- `openmerit login` signs in to openmerit.ai in your browser (OAuth with PKCE, on a loopback port). When the browser runs on another machine, paste the address it ends on. `--no-browser` only prints the sign-in address instead of opening a browser. `openmerit login --server <url>` signs in to a self-hosted server with its token file (`--token-file`, default `~/.openmerit/server/token`). The sign-in is kept in `~/.openmerit/login.json` (mode 0600), and the access token refreshes on its own. `openmerit logout` forgets it.
- Without a login, the commands use the server `openmerit server start` runs on this machine. `OPENMERIT_SERVER` with `OPENMERIT_TOKEN` overrides both, for scripts and CI.
- `openmerit whoami [--json]` names the server, organization and role.
- `openmerit recommend`, `result`, `answer`, `confirmation`, `eval-command`, `tasks`, `eval`, `eval-draft`, `report`, `retire`, `ingest-key`, `captures` and `feedback` call `openmerit_recommend` and the rest; `openmerit report --job-id <id>` (MCP `openmerit_report`) prints a finished job's whole report, every failed case's reason included, which the report link shows only after a browser sign-in. Each argument is a flag (`job_id` is `--job-id`); objects and arrays take JSON, `@file` or `-` for stdin, and `--input` takes every argument as one JSON object. They print the tool's text, or with `--json` its structured result. `openmerit <command> --help`, or `openmerit help <command>`, lists the arguments, as it lists the flags of `setup`, `connect`, `login`, `server` and the other commands.
- A critical request, such as a higher budget, grades or a decision on a switch, answers `needs_confirmation` with a link, as it does over MCP: you confirm it in the web app, never with a CLI flag.

## Eval contract

On a self-hosted server, `openmerit eval-command` (MCP `openmerit_eval_command`) makes a task's own eval command what measures each model, once you confirm it in the web app. The server runs the command once per model and item set, through a metering proxy on `127.0.0.1`. The command gets these environment variables:

| Variable | Value |
| --- | --- |
| `OPENMERIT_MODEL` | The model, as the endpoint names it (`gpt-5-nano` on OpenAI, `openai/gpt-5-nano` on OpenRouter) |
| `OPENAI_BASE_URL`, `OPENAI_API_KEY` | The proxy, also as `OPENMERIT_BASE_URL` and `OPENMERIT_API_KEY` |
| `OPENMERIT_ITEMS` | Comma-separated dataset item IDs to run; empty means every item |
| `OPENMERIT_RESULT` | A file path for the result |

`{{model}}` and `{{items}}` in the command, or in a mapped variable such as `CLASSIFIER_MODEL={{model}}`, become the same values. The eval sees only the proxy's one-run token, never the endpoint key. Its other environment passes through unchanged.

The eval reports per-item results itself: it writes `{"items": [{"id": string, "pass": boolean}]}` to `$OPENMERIT_RESULT`, or prints it as the last JSON line of stdout.

A non-zero exit, or no result for a requested item, marks the run failed.

A minimal eval that reports its own results, run as `node evals/classify.mjs`. It reads labelled tickets such as `{"id": "t1", "text": "I was charged twice this month.", "queue": "billing"}` from `evals/tickets.jsonl`:

```js
import { readFileSync, writeFileSync } from "node:fs";

const env = process.env;
const wanted = (env.OPENMERIT_ITEMS ?? "").split(",");
const only = wanted.filter(Boolean);
const tickets = readFileSync("evals/tickets.jsonl", "utf8")
  .trim().split("\n").map(line => JSON.parse(line))
  .filter(ticket => !only.length || only.includes(ticket.id));

const items = [];
for (const ticket of tickets) {
  const prompt = "Answer billing, bug or other: "
    + `which queue gets this ticket?\n\n${ticket.text}`;
  const url = `${env.OPENAI_BASE_URL}/chat/completions`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.OPENAI_API_KEY}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: env.OPENMERIT_MODEL,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  // A non-zero exit fails the run.
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { choices } = await response.json();
  const reply = choices[0].message.content;
  const answer = reply.trim().toLowerCase();
  items.push({ id: ticket.id, pass: answer === ticket.queue });
}
writeFileSync(env.OPENMERIT_RESULT, JSON.stringify({ items }));
```

## Updates

`openmerit setup` and `openmerit connect` check npm for a newer `openmerit`. In a terminal they ask before installing; otherwise they print the update command and continue. `openmerit mcp` reports an update to the client as a log notification. Set `OPENMERIT_NO_UPDATE_CHECK=1` to skip the check.

## Telemetry

OpenMerit sends anonymous usage data to OpenMerit's PostHog project: one `cli_command_run` event for each command you run and each tool call through `openmerit mcp`. The first command that sends one prints a notice to stderr; OpenMerit never asks.

- **What is sent:** the command or tool name (such as `whoami` or `openmerit_recommend`), whether it ran in the CLI or the MCP server, whether it succeeded, how long it took, and the OpenMerit version, OS, CPU architecture and Node.js version. The ID is a random install ID kept in `~/.openmerit/telemetry.json`; it is not linked to you or to an account.
- **What never is:** arguments, answers, code, file paths, repository names, model IDs, endpoint details, keys, error messages and output.
- **Turning it off:** set `OPENMERIT_TELEMETRY=0` (or `false` or `off`) or `DO_NOT_TRACK=1`. It is always off when `CI` is set. For the MCP server, set it in the environment your client starts `openmerit mcp` in. These settings do not cover `openmerit_feedback`, which the coding agent sends on purpose (see [MCP](#mcp)).

Sending never changes a command's output or exit code. It gives up after about 1 s, so an offline machine waits at most that long when a command ends.

## Uninstall

```sh
openmerit server stop                       # if you started one
claude mcp remove --scope user openmerit    # if setup registered the MCP server with Claude Code
codex mcp remove openmerit                  # and with Codex
npm uninstall -g openmerit
rm -rf ~/.openmerit                         # or your $OPENMERIT_HOME
```

Removing `~/.openmerit` deletes the CLI's sign-in, the harness connection and ChatGPT sign-in, the keys you typed in and a self-hosted server's tasks, runs and engine store (about 130 MB even when empty).

## Troubleshooting

**`openmerit server start` says the server did not start.** Its log, `~/.openmerit/server/server.log`, says why. A common cause is another program on one of its ports (7330 to 7333 and 7341 by default): start it with `--port` set to another port, such as 7430.

**A tool call says there is no OpenMerit server.** Run `openmerit server start`, or `openmerit login` for openmerit.ai; `openmerit mcp` picks it up without restarting your coding agent. `openmerit whoami` shows which server the CLI uses.

## Data handling

| Data | Where it goes |
| --- | --- |
| The task bundle your coding agent sends (its prompt, tools, examples and code references) | The server the CLI uses: your machine when self-hosted, openmerit.ai when signed in |
| Cases and answers | OpenRouter, to write cases, run candidates and judge; and your own endpoints, on the models you allow. A run on stored production calls sends those calls the same way, and its report keeps up to 300 characters of a model's answer on the calls a person may want to read |
| The change that applies a switch you approved (openmerit.ai, or a server with its own GitHub App) | The task's GitHub repository, as a pull request the OpenMerit GitHub App opens on a branch of its own, with the run's evidence; only when the app can write there |
| The CLI's sign-in and server token | Your machine, mode 0600 |
| Traces your application sends a self-hosted server (prompts, answers, tool calls, tokens and cost) | That server's trace database: `~/.openmerit/server/traces`, or your Postgres. Secrets in common formats are removed from prompts and answers before they are stored; they are not otherwise encrypted by OpenMerit. Ingest keys are stored only as hashes |
| Feedback your coding agent sends with `openmerit_feedback` (openmerit.ai only) | OpenMerit's PostHog project, with your organization and user IDs and the coding agent's name, for the OpenMerit team to read. See [MCP](#mcp) |
| Usage data | OpenMerit's PostHog project: command and tool names, success, duration and versions, with a random install ID, unless you turn it off. See [Telemetry](#telemetry) |

## Limitations

- The server's local Rivet engine makes the install larger: about 300 MB on Linux and 160 MB on macOS.
- A self-hosted server is for one person; teams come later, through OIDC sign-in.
- The hosted server does not run your eval command yet: `openmerit eval-command` works on a self-hosted server only.
- pi-claude-bridge drives Claude Code through the Claude Agent SDK with your subscription. Anthropic has changed its stated billing for that use before and may again.

## Engine

`openmerit/engine` exports the search and its rules, which the OpenMerit server runs, for apps that run the same search.

- `evaluateTask`: a task's whole evaluation: the current model's repeated runs with the early stop, the samples, the search, the finalists' runs, the leader, the challengers (screened first) and the qualified Top 3, plus `nearMisses`, the models that missed the current model's score by at most one item per run. With `floor` (`EVAL_FLOOR`, 0.8, by default) it returns `below_floor` and screens nothing when the current model passes less than that share of its item runs, since the eval cannot then tell models apart; a caller whose own eval decides with its own threshold passes `floor: null`. `kinds` maps items to their kind for `baseline.byKind`, the current model's pass rate per kind, and `floorNote` words the verdict. The caller supplies `measure`, its only side effect, and `sample`, so a replay draws the same items. The server runs it.
- The task's result and its change: `taskResult` (the baseline, every candidate with why it did or did not qualify, the Top 3, the near misses and the pick, the cheapest Top 3 model that costs less per item than the current model), `eligible` (the pool rule: a priced, non-free catalogue model cheaper than the current one that supports the task's tools, images and structured output), `provisionalPick` (the cheapest pool model the catalogue rates at least as capable as the current one, named before anything is measured) and `proposeEdit` (replaces only the string literal that names the model, keeping its quotes, a `provider:` prefix and the code around it, and gives instructions for a ref with no literal, a fallback literal or a move to another endpoint). The server's result uses `proposeEdit`.
- Evidence and connections: `mergeEvidence` gathers what each connection knows about a task (graders, cases, priority and code refs), each piece naming the connection it came from, and `strongest` is the quality rule: the strongest grader (the customer's own eval, expected outputs, parity with recorded answers, confirmed labels, then a judge), real cases before written ones, and recorded spend before a request. `basedOn` writes the report's "Based on" lines, and `basedOnAll` names every grader and case source after the strongest, for a run in which all of them counted. `meetsCriteria` and `evaluateTask`'s `criteria` measure against an accepted Eval's checks (decision 7 of the plan), and `taskResult`'s `summary` words that result. A `Connector` declares the ports it fills (`list`, `evidence`, `measure`, `change`) and whether it may write; `MeasurePort` is `evaluateTask`'s `measure` and `sample`, and `ChangePort` proposes the change for a pick. `approve` records who approved a change and when; nothing is applied by it. The connections live in openmerit-core's `src/connectors/`: the eval command (the repository's own eval as the customer's grader and Measure port) and the agent bundle (`openmerit_recommend`'s bundle). They are not package exports.
- `tryOrder` and `evaluateTask`'s `trying`: Try this model, a task's first run. `tryOrder` orders the cheaper options: those the catalogue rates at least as capable as the current model, cheapest first, then the rest, most capable first. With `trying`, `evaluateTask` runs them once on every item in that order, in place of the search, the challengers and the provisional pick, until one qualifies, costs at least `MIN_SAVING` less per item and the caller's `confirm` accepts it; one `confirm` turns down gets the shortfall `graded`. At most `max` options that ran count.
- `binarySearch`, `challengers` and `order`: the model binary search over any ladder, ordered weakest first. `order` sorts catalogue models by ECI; a vendor's named tiers can be passed in their own order. `ladder` sets apart options without an ECI, such as fine-tunes, and `challengers` measures every one of them.
- The catalogue types, `catalogueIndex` and `requestPrice`, and the Epoch ECI parsers.
- `Ledger`: reserve a model call's expected cost, then settle it with what it cost, or release it. Each call has a key, and repeating an operation on a key changes nothing. Spend is split into OpenMerit-paid and customer-paid. `MemoryLedger` implements it for tests; the server's account ledger implements it in production.
- `resolveGuardrails`: guardrails at the environment, agent and task levels. Constraints (allowed providers, models and endpoints, region, spend caps) can only be narrowed by a lower level; defaults (budget, repeats, pass rates, latency, watch, action policy, agent eval) can be replaced either way. It reports which level set each value, and rejects settings that would widen a constraint.
- `checkAgent`: the agent-eval rule. It checks a task's pick against the whole agent's eval, then the next finalists, then all passing switches together, keeping the largest savings that pass together.
- `redact`: the rules that replace key- and token-shaped text.

## Ranking

`openmerit/ranking` measures a candidate model on a task when OpenMerit, not the application, writes the cases and the grader, as the OpenMerit server does.

- `TaskBundle` describes one task: its prompt with `{{var}}` placeholders, the tools it offers with their parameter schemas and a mocked result for each, its output (text, JSON with a schema, or one of a set of labels), examples, and in `constraints.maxTurns` the most model calls one case may take (5 by default). A task that offers tools is an agent: it can take several calls. Its optional task spec says what a review of the code found: `input` (what the call receives), `steps` (what the model does, with the tools and access of each), `criteria` (what a right answer does) and `guardrails` (what the call must never do). A step can be `required` (it must happen in every case: one of its tools is called and answers) and can list in `after` the 1-based numbers of earlier steps that must happen first, only where the order matters. A `Case` is one input with its expected answer, and `toolResults` can give it its own mocked result per tool, by name. A mocked result may be a list of `{ when?, result }` entries, matched on each call's arguments: the first entry whose `when` fields all equal the call's, else the first entry without `when`; a call no entry matches is answered with an error, as a lookup that finds nothing. A case from a trace (`origin: "trace"`) holds its recorded request as OpenAI chat messages in `input.messages`, and the recorded assistant message as `expected`.
- `createClient` calls OpenRouter, any OpenAI-compatible API, and Anthropic's Messages API, through [Pi](https://pi.dev)'s model layer (`@earendil-works/pi-ai`). For a JSON task it asks for the answer in the bundle's schema, as OpenAI's `response_format` (`json_schema`), on OpenRouter and OpenAI-compatible endpoints; Anthropic's API has no such field. Each call reserves its expected cost in a `Ledger` (from `openmerit/engine`) under a key, and settles it once with the cost the endpoint reports, such as OpenRouter's, or a list-price estimate from the reported tokens. The reservation is made once Pi has built the request and before it is sent. It retries rate limits and server errors as the eval proxy does, and only the answer it keeps is charged. Each attempt waits at most 120 s for an answer (`timeoutMs` changes it), and an attempt that gets none is not retried.
- `writeCases` puts the bundle's examples first, then has a model write more cases through a completion function the caller passes in. It asks for `WRITER_BATCH` (4) cases a call, each call listing the inputs already written so it adds new ones, with one call more when too few are usable. It drops written cases that leave a placeholder empty, give an answer the output cannot have, or repeat another case, and keeps an input given as a list or object as JSON. It returns why cases were lost (`lost`), and `shortfallNote` words a shortfall for the job's notices. The writer sees the task spec and gives each written case a `kind`: `typical`, `edge` (about a quarter) or `guardrail` (about a quarter, when the spec has guardrails); `caseKind` returns it, or the origin for examples and traces. With `labelCheck`, it also returns a question that asks the user to confirm the written cases' answers, in the shape `openmerit_result`'s questions use.
- `runCase` runs one case in Pi's agent loop (`@earendil-works/pi-agent-core`), for single calls and agents alike: it fills the prompt, offers the tools, and answers each tool call with the case's mocked result for that tool, else the tool's own, never a real system. A single call is the same loop with no tools. Pi checks each call's arguments against the tool's schema. A model still calling tools at the task's `maxTurns` fails the case. It returns the final output, every tool call in order, the Pi transcript, which is the case's trace, and the calls it refused (`refused`: a tool the task does not offer, arguments the schema refuses, arguments no `when` matches, or no mocked result), each also a tool result in the transcript; it keeps none of them. `invalidCases` lists the cases the eval cannot run because one of the task's tools has no mocked result for them: that is the eval's defect, so they count for no model, and `createMeasure` refuses to measure them. A trace case is sent as its recorded messages, in one call.
- Graders: `exactMatch`, `labelMatch`, `jsonSchema` (the schema, and the fields the case expects: text without case or spacing, lists as sets, and with a judge, a field that still differs is judged on its meaning against the expected value instead of failed), `judge` (a rubric graded by one fixed judge model, which also reads the tool calls), `parity` (for a trace case: the same tool calls, or the same answer) and `flow` (an agent's whole transcript: a call to a tool the task does not offer fails the case; a call the tool's schema or mocked result refused went back to the model as the tool's error, as a real API's would, and fails the case only if the model never calls that tool again successfully; every step check passes; and the answer passes another grader). The step checks, S1 and up by step number (`stepChecksFor`), are the spec's required steps and its `after` orders, checked on the tool calls that answered; a step that lists no tools cannot be checked and is reported, never failed. `checksBasedOn` names the C…, G… and S… checks for a report's "Based on". `graderFor` picks one from the bundle's output. Graders get the case's tool calls and Pi transcript. The judge's rubric defaults to the task itself (`rubricFor`: its description and input), and it answers one check per criterion and per guardrail (`checksFor`); any failed check fails the answer. When a judge is given, a label that matches is also judged on the spec's guardrails alone, and a JSON answer that matches its schema and the fields the case expects is also judged on the criteria and the guardrails, without a reference answer: the expected fields hold only what the input fully determines, so the criteria cover the rest. A failing grade carries a one-sentence `reason`, redacted and at most 200 characters. A judge whose provider filters the case throws `Ungradable`, and `createMeasure` reports that case with `failure: "ungradable"`; `evaluateTask` leaves a measurement's `ungradable` items out for every model, including runs measured before, and lists them in `ungradable`. The judge's calls are metered in the ledger, but not counted as the candidate's cost.
- `createMeasure` returns the measure function the search takes. It returns each case's pass or fail, with the grader's reason for a failed case, the candidate's cost and its mean latency per case, never what the model answered. `onCase` gets each case's output, tool calls, refused calls and Pi transcript as it finishes, for the caller's run artifact. A candidate the endpoint refuses on every case throws `CandidateUnavailable`, so the search skips it as untested. Once one of a candidate's calls gets no answer, its remaining cases are not sent and count as not answered, so a silent model ends its measure within one timeout. Calls are keyed by job, run, endpoint, model and case, so a workflow step that replays is not charged twice.

Model selection on stored production calls lives in openmerit-core's `src/selection/` and is not a package export; a job runs it on a task the trace store keeps enough calls of (see Server). A `SelectionMethod` takes a task's stored calls, its current model and the cheaper candidates, and returns a pick with its evidence, doing its model calls through a `Bench`, so a better method can replace it without changing the job or the traces it reads. The one method, `pairwise-judge-v1`, takes single-call tasks only: it replays the cheaper candidates in `tryOrder` (the cheapest the catalogue rates as capable first), at most 8, on 15 stored calls, then up to 30 unseen ones, and asks a judge from another model family which answer is better, in both orders; a task with fewer than 25 replayable calls measures nothing. A candidate passes when it loses no more inputs than the current model loses to its own rerun.

`node scripts/spike-ranking.ts` measures one task end to end with real calls on OpenRouter and on OpenAI. It needs `OPENROUTER_API_KEY` and `OPENAI_API_KEY`, spends at most $1, and no check runs it.

## Development

```sh
npm ci
npm run check            # strict typecheck and the CLI's tests; fakes, no paid calls
npm run test:server      # the server's tests on local Rivet engines, about 2.5 minutes
npm run build:catalogue  # maintainers: rebuild data/catalogue.json (OpenRouter, Epoch)
npm run build && npm pack
```

`node scripts/smoke-packed.ts` packs and installs the package globally, then runs `server start`, a job and `openmerit mcp` against a local fake OpenRouter.
