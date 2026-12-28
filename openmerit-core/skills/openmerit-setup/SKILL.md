---
name: openmerit-setup
description: Sets up OpenMerit in a repository by finding its agents, their tasks and the model each task runs on in production, wherever that model is chosen (code defaults, environment variables, database tables, a model registry or an LLM gateway). Sets up read-only access to each source and writes openmerit.json and openmerit.md, a living inventory (Agents > Tasks > Models) that records an event whenever a task's model changes or a task is added or removed. Optionally sets up capture of the product tasks' production calls for a self-hosted OpenMerit server, or imports them from Langfuse or Braintrust, and proves that calls arrive. Use when asked to set up OpenMerit, inventory the models a codebase uses, track model changes, or send production calls or traces to OpenMerit.
---

# OpenMerit setup

The goal is one committed file, `openmerit.json`, that answers "which model does each task run on in production right now, and when did that change?" OpenMerit and coding agents read it to know which tasks exist and what each costs today. Two rules hold for the inventory (steps 1 to 8):

- **Read only.** Every source is read with a credential that cannot write: a read-only database role, a viewer API key, a config file. Never use an application or admin credential, and never write to a production system to test a reader.
- **Secrets stay out of the repository.** Readers take credentials from environment variables. `openmerit.json` names the variable, never its value.

The pieces this skill installs in the target repository:

| File | Role |
| --- | --- |
| `openmerit.json` | The sources (how to read each one) and the inventory: agents, their tasks, each task's model per scope, and the events |
| `openmerit.md` | The same inventory and the last 50 events as Markdown, written by the sync script |
| `.openmerit/sync.mts` | A copy of this skill's `scripts/sync.mts`: runs each reader, compares, records events, writes both files |
| `.openmerit/readers/*` | One small read-only reader per source, written for this repository |
| `.openmerit/callsites.jsonl` | Every call site that makes a model request, with its agent, task and whether it reaches customers (step 1) |
| `.github/workflows/openmerit.yml` | Optional: runs the sync on a schedule and commits changes (template in `templates/openmerit.yml`) |

## 1. Find the agents and tasks

Read the repository's guidance files first (AGENTS.md, CLAUDE.md, READMEs, architecture docs). Then find every place that calls a model:

- SDK clients and HTTP calls: `openai`, `anthropic`, `@google/genai`, `google.generativeai`, `litellm`, `langchain`, `bedrock-runtime`, `/chat/completions`, `/v1/messages`.
- Model ids and their names: `rg -n "gpt-|claude-|gemini-|llama|mistral|_MODEL\b|model_name|modelId"`, excluding lockfiles and tests.
- Existing registries: many codebases already keep a task list (a constants file, an admin "AI tasks" screen, a `llm_usage.task` label). When one exists, start from it rather than building a second list, and say so in `openmerit.json`; then filter it as below.

Name things the way the code does:

- **Agent**: a service, worker or agent class that makes calls on its own behalf, such as `api`, `voice-worker` or `support-agent`. A single app with one server is one agent.
- **Task**: one distinct purpose of a call, such as `chat-title` or `ticket-triage`. Two call sites that share a prompt and a model choice are one task.
- **Scope**: what varies the model for one task, such as a language, a tenant or a plan: `language:kn`, `tenant:acme`. Use `default` when nothing varies it.
- **User choice**: when the end user picks the model from an allowlist, report the default as the `default` row and every allowed model as its own `user-choice:<model>` row. Then changing the default records one `model_changed`, and changing the allowlist records choices added or removed. Do not key the default by model, or every default change also records an addition and a removal.

**Keep only the calls the product makes for its users.** A task belongs in the inventory when its output reaches a customer, or decides what reaches one: a reply, a summary, a learner's score, a check that blocks an unsafe answer. Leave out:

- **Offline evals and judges** that grade the app's own AI after the fact: quality, drift, groundedness and language judges, red-team sets, prompt experiments, shadow scorers. Their model is pinned on purpose, so their scores stay comparable over time. A judge whose score a customer sees, such as a learner's grade or progress chart, is a product task and stays.
- **Tests**: eval harnesses, replay and rehearsal runs, "Try it" and preview buttons, test consoles, lab sandboxes, model playgrounds.
- **Internal tooling** whose output stays with the company's own staff or developers: coding and PR agents, product-management, strategy and roadmap agents, internal analytics. Staff-run tools whose output customers later read, such as course authoring or a knowledge base the product answers from, are product tasks.

**Decide from the code, never from names or descriptions.** A registry's trigger text, a task's name and a doc comment are claims, and they drift. For every call site that issues a model request:

1. Trace its callers up to each entry point: an HTTP route with its auth guards and permissions, a scheduler or queue consumer, a worker session, a script, a CI job or an eval harness. Calls between services count: follow an HTTP call into the other service's route and back to whoever calls it.
2. Look up who holds each permission or feature toggle on that path: the company's own staff roles only, or customer roles (end users, org admins, owners, authors).
3. Follow the output: shown to a customer, gates what a customer sees, published as content customers read, or stored only to grade the app's own AI or for staff.
4. Note settings that keep the path off or in shadow mode in production, with their defaults.

A task stays when any of its call sites reaches a customer, including staff-run authoring whose output customers read. It is left out only when every call site is an eval, a test or internal. When the evidence is unclear, keep the task and ask the owner. In a large codebase, split the tracing by service or directory across subagents, and have each write one JSON line per call site with its entry points, output and class.

Keep that trace as `.openmerit/callsites.jsonl`, so a reviewer can check every decision against the code and OpenMerit can read each task's code (step 8). Write one JSON object per line for every call site, kept or not:

```json
{"file": "api/src/replies/draft.ts", "line": 42, "agent": "api", "task": "reply-draft", "class": "product",
 "entry": [{"kind": "http", "detail": "POST /v1/tickets/:id/reply", "who": "customer agents"}],
 "output_to": "shown to the customer's support agent as a draft", "evidence": "draft() is called only from ReplyController.create"}
```

`file` is relative to the repository root, `line` is the line of the model request, and `agent` and `task` are the names `openmerit.json` uses. `class` is `product`, `offline-eval`, `test`, `internal` or `unclear`. A call site no task covers gets task `unmapped:<file>#<line>`. Record what is left out as `exclude` rules in `openmerit.json` (step 5), listing task ids grouped by reason. Report call sites that no registry row covers: a reader built on the registry cannot see them. Show the user the left-out list and the unclear cases before relying on it. A new call that no rule matches shows up as `task_added`; trace it the same way before adding a rule.

## 2. Find where each task's model is chosen

For each task, trace the selection chain from the call site outward and write it down, highest priority first. Typical layers:

| Layer | Where to look | How to read it in production |
| --- | --- | --- |
| Code default | A constant, a config default, a registry row | From the deployed commit; the code is the source |
| Environment variable | `*_MODEL`, config schema (`env.validation.ts`, `settings.py`, Helm values, Terraform, `.env.example`) | The deployment's config: a ConfigMap, the platform's env API, or a `/config` endpoint. Read only the model variables, never the whole environment |
| Database table | Migrations and entities naming `model`, `provider`, `llm_config`; admin screens that edit them | A read-only role on a replica or the primary, with `SELECT` on those tables only |
| Model registry | MLflow, SageMaker, Vertex, an internal service | Its read API with a viewer token |
| Gateway | LiteLLM, Portkey, OpenRouter, Kong, Cloudflare or Vercel AI Gateway: routes and aliases that map a name to a model | The gateway's read-only admin API, or its config file in the repository. When the gateway passes the model id through unchanged (only picking among hosts), it adds no layer: say so in `via` and read the model where the code names it |
| Request override | An explicit model on the call, an experiment flag | Usually not inventory; note it under the task's description |

When the application already resolves the chain itself, such as an endpoint that reports each task's effective model, read that rather than reimplementing the chain: a second copy of the rules drifts. Fill the gaps it cannot see, such as per-language models, from the tables behind them.

## 3. Set up read-only access

Do the access setup with the user; a wrong guess costs a production credential. For each source:

- **Postgres**: propose, and let the user run, a role that can only read the tables involved:

  ```sql
  CREATE ROLE openmerit_reader LOGIN PASSWORD '<generated>';
  ALTER ROLE openmerit_reader SET default_transaction_read_only = on;
  GRANT CONNECT ON DATABASE <db> TO openmerit_reader;
  GRANT USAGE ON SCHEMA public TO openmerit_reader;
  GRANT SELECT ON <table>, <table> TO openmerit_reader;
  ```

  The grants are what keep it read-only: `default_transaction_read_only` is only a session default that the role can turn off itself. Postgres also lets every role create temporary tables (`TEMPORARY` is granted to `PUBLIC`), which touch no stored data; to remove that too, have the user run `REVOKE TEMPORARY ON DATABASE <db> FROM PUBLIC` once they have checked no application role relies on it. MySQL: `GRANT SELECT ON <db>.<table> TO 'openmerit_reader'@'%'`. Prefer a replica. The reader also starts its own session read-only (`SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY`, or `BEGIN READ ONLY`).
- **HTTP APIs** (the app's admin endpoint, a registry, a gateway): a token with the narrowest viewer scope the system has. When the system has no such token, say so plainly and use the narrowest one that exists; note it in the source's `access`.
- **Gateways**: a viewer role usually blocks admin writes but still lets the key call models, which spends money. Limit the key to the read route as well. On LiteLLM, create a user with role `proxy_admin_viewer`, then a key for it with `allowed_routes: ["/model/info"]` (needs the proxy's database); `models: ["no-default-models"]` also blocks calls but hides every model from `/model/info`, so it does not work. Prove both: an admin write such as `POST /model/new` and a model call both refused.
- **Environment and config**: read the model variables from the deployment's config source; never copy secrets into the repository.

Store each credential as an environment variable named `OPENMERIT_<SOURCE>_<WHAT>` (such as `OPENMERIT_APP_DB_URL`) wherever the sync runs: the user's CI secrets or Amp's secrets, never a committed file. **Prove each credential is read-only** before relying on it: try one harmless write it should refuse and check that it fails. For Postgres, run `SET default_transaction_read_only = off`, then `UPDATE <table> SET model = model WHERE false`: it must fail with `permission denied`, not only with "read-only transaction", which proves nothing about the grants. Record what you ran in the source's `access`.

## 4. Write the readers

Write one reader per source under `.openmerit/readers/`, in the repository's own language and with dependencies it already has: Python, Go, a shell script with `psql` or `curl`, anything that prints JSON. A Node reader in a repository without `"type": "module"` uses the `.mts` extension, as the sync script does. Each prints a JSON array to stdout and exits non-zero on any failure:

```json
[{ "agent": "support-api", "task": "ticket-triage", "model": "gpt-4o-mini", "provider": "openai",
   "scope": "default", "via": "prompts.model (row TRIAGE_V2)", "description": "Routes a new ticket to a queue" }]
```

`agent`, `task` and `model` are required. `via` says which layer supplied the model, so a reader of the inventory can see why a task runs where it runs. A reader that cannot reach its source fails rather than printing an empty list: an empty list records every one of its tasks as removed.

**Gateways.** When a task asks a gateway for a name that the gateway maps to a model (a LiteLLM `model_name`, a Portkey config, an OpenRouter preset), no single source knows the model: the app's config holds the name and the gateway holds the mapping. Report both and let the sync join them. The task's reader adds `"gateway": "<gateway source id>"` to each row and puts the requested name in `model`; the gateway's reader prints one row per name it routes, `{ "alias": "fast", "model": "anthropic/claude-haiku-4-5", "via": "config.yaml" }`, with `*` at the end of an alias for a prefix route such as `openrouter/*`. A name routed to several deployments (load balancing) lists them all in `model`, joined with ` | `. The sync then records the model the alias routes to, credits a change to the gateway when only the mapping moved, and marks a task whose name the gateway does not route, which would fail at request time. Read the gateway's live admin API rather than its config file when it can also be changed from an admin UI or a database. Leave out entries the gateway generates by expanding a wildcard into a provider's catalogue, or the inventory changes every time the provider lists a model.

**Tasks behind a flag.** When a feature flag or setting turns a task on and off (such as title generation being disabled), report the task only while it is on, so turning it on records `task_added`, and turning it off records `task_removed`.

When code is the only source, the reader reads the code at the checked-out commit: import the module that holds the model constants when it has no side effects, or parse the file. Find the call sites the same way each run (such as every call of the app's model factory) and map each to its task by file and order; report a call site the map does not know as task `unmapped:<file>#<n>` with model `unknown`, so a new call shows up as a `task_added` event instead of going unnoticed. Never hard-code the task list alone, since then a new task never appears.

## 5. Write openmerit.json and run the sync

Copy `scripts/sync.mts` to `.openmerit/sync.mts`, then write `openmerit.json`, listing sources from least to most authoritative: when two report the same agent, task and scope, the later one wins.

```json
{
  "version": 1,
  "sources": [
    { "id": "code", "reads": "app/llm/config.py defaults and every complete() call site",
      "access": "The repository at the checked-out commit; no credential",
      "command": "python3 .openmerit/readers/code.py" },
    { "id": "litellm", "reads": "LiteLLM proxy GET /model/info: the model each name routes to",
      "access": "Key OPENMERIT_LITELLM_KEY, role proxy_admin_viewer, allowed_routes [/model/info]; /model/new and /chat/completions refused",
      "command": "python3 .openmerit/readers/litellm.py" },
    { "id": "app-db", "reads": "Postgres tenant_settings.llm_model: per-tenant overrides",
      "access": "Role openmerit_reader (OPENMERIT_APP_DB_URL), SELECT on 1 table; UPDATE refused with permission denied",
      "command": "sh .openmerit/readers/tenants.sh" }
  ],
  "exclude": [
    { "tasks": ["api/answer-quality-judge", "api/drift-judge"], "reason": "Offline evals: every call site is a scheduled job that stores scores only staff see" },
    { "tasks": ["api/prompt-playground"], "reason": "Tests: reached only from the admin playground route" },
    { "tasks": ["worker/pr-review-agent"], "reason": "Internal tooling: run only by CI" }
  ],
  "agents": [],
  "events": []
}
```

Run `node .openmerit/sync.mts`. It needs Node.js 22.18 or newer and nothing else, whatever language the repository uses; the CI template installs Node itself. The first run records one `baseline` event. Each later run records:

- `model_changed`: a task's model or provider changed, with from and to, including a change in where a gateway routes the name it asks for;
- `task_added` and `task_removed`: a task, or a scope of one, appeared or disappeared.

A task that an `exclude` rule matches is never listed. Adding a rule for a task that is already listed drops it without recording `task_removed`.

A run with no change leaves both files untouched, so committing after each run never makes empty commits. A source that fails keeps the rows it reported last time and shows the error in `openmerit.md`, with credentials in URLs and tokens redacted.

Read `openmerit.md` with the user. Check a few tasks against the code by hand, especially ones whose model comes from a database row or a gateway alias.

## 6. Keep it living

The sync only notices a change when it runs, so run it where the credentials live:

- **CI** (the usual choice): copy `templates/openmerit.yml` to `.github/workflows/openmerit.yml`. It runs hourly and on pushes that touch model code, and commits `openmerit.json` and `openmerit.md` when they change. Add the reader secrets to the repository's Actions secrets. CI must be able to reach the sources; when production sits on a private network, use a self-hosted runner there or run the sync on a machine inside it.
- **Amp**: a scheduled thread that runs `node .openmerit/sync.mts` and opens a pull request when the files change.

A change that is made and reverted between two runs is not recorded; say what interval the user chose.

## 7. Verify, then hand over

Prove the events work without touching production: point one reader at a copy of the data, or a local or staging environment, change one task's model there, run the sync, and check that `openmerit.md` shows a `model_changed` event with the right from and to. Change it back and check the second event. Pick the new model by name, so the test cannot pick the model the task already runs. When the application caches its model settings, such as a prompt cache with a TTL, its own endpoint reports the change only after the cache expires: wait that long before the sync, and tell the user that events from that source can arrive one run late.

Then commit `openmerit.json`, `openmerit.md`, `.openmerit/` and the workflow on a branch, and follow the repository's own rules for landing it. Pushing, and adding secrets to CI, needs the user's approval. Report each agent's tasks and models with where each was read from, what the `exclude` rules leave out, which sources could not be read and why, and any task whose model the readers cannot see.

## 8. Hand over to OpenMerit

OpenMerit measures cheaper models per task, starting from a task spec (its prompt, tools, output and checks) and the model the task runs on now. The inventory gives it both the task list and the current model, through either way in:

- **The OpenMerit app.** The user adds the repository under Repositories on the project page. The review clones the default branch, so `openmerit.json` and `.openmerit/callsites.jsonl` must be merged there first. With them, the review writes one spec per task in the inventory from its traced call sites, named `agent/task`, with the inventory's model as the current model. It does not guess tasks from the code, so evals, tests and internal tools you left out stay out. It lists inventory tasks that have no call site in the trace, and the scan's model calls that no kept task covers. The user approves each task there.
- **A coding agent with OpenMerit's MCP server** (`openmerit setup` registers it with Claude Code and Codex). For each task the user wants measured, write the bundle from the task's call sites and call `openmerit_recommend` with `agent` set and the task named `agent/task`. Send the model `openmerit.json` records for the `default` scope as `current.model`, and in `codeRefs` the line the model is read from (the env file, the config or the call site). Measuring makes paid model calls, so ask the user before each.

Both name a task the same way, so a task approved in the app and one sent by a coding agent are the same task. Neither reads the sync's events yet: after a `model_changed` event, run the task again from the app or with `openmerit_recommend`, so OpenMerit measures against the new model.

## 9. Capture production calls (when the user asks)

OpenMerit can keep each product task's real calls, with their prompts, answers, cost and the users' feedback, to measure candidate models on real inputs. This step changes production code and sends customers' prompts and answers to an OpenMerit server, so do it only when the user asks for it. It needs step 1's call-site trace and task names; when `.openmerit/callsites.jsonl` does not exist, do step 1 first. Steps 2 to 8 are not needed.

**The server.** Ask the user whether production sends its calls to openmerit.ai or to a self-hosted OpenMerit server that production can reach. For openmerit.ai, the organization needs an active plan, the server is `https://openmerit.ai`, and `openmerit login` signs in. For a self-hosted server, ask for its URL and a token, and run `openmerit` commands with `OPENMERIT_SERVER` and `OPENMERIT_TOKEN` set. Never use a server you start locally. The server removes secrets such as API keys before it stores anything, and keeps prompts and answers for 90 days. Ask the user whether personal data must be masked before it leaves the application.

**The key.** Make one ingest key per application and environment with `openmerit_ingest_key` (`openmerit ingest-key --name "<app> production"`). The key is shown once and goes in the application's secret store, never in a committed file: as `OPENMERIT_INGEST_KEY`, beside `OPENMERIT_URL`, for the capture package, or in the exporter's header (`OTEL_EXPORTER_OTLP_HEADERS` only when OpenMerit is its only exporter). Adding production secrets needs the user's approval.

**The way in.** Capture each call site of a task the inventory keeps, and name its task with the inventory's `agent/task`, so captured calls match inventory tasks. Pick the way in from what the call site already has:

- TypeScript calling the OpenAI or Anthropic SDK directly: [`@openmerit/capture`](https://github.com/openmerit-ai/openmerit-core/blob/main/openmerit-core/capture/README.md), which wraps the client once per task, such as `capture.wrapOpenAI(client, { task: "support-api/ticket-triage" })`, and has `mask` for personal data. It is not on npm yet; until it is, use an OpenTelemetry instrumentation such as OpenLLMetry.
- The Vercel AI SDK: `experimental_telemetry: { isEnabled: true, metadata: { "openmerit.task": "<agent/task>" } }` on each call, exported over OTLP as below.
- A Python agent framework such as Agno, DSPy, LangChain or LangGraph, LlamaIndex or CrewAI: its OpenInference instrumentation (`openinference-instrumentation-<framework>`, instrumented with the OpenMerit tracer provider), exported over OTLP as below, with each task's calls inside `with using_metadata({"openmerit.task": "<agent/task>"}):` from `openinference.instrumentation`. OpenInference records content by default.
- Anything else, in any language: an OpenTelemetry instrumentation of the model SDK, such as OpenLLMetry or OpenTelemetry's own GenAI instrumentations, exported to `<server>/api/otlp/v1/traces` with the header `Authorization: Bearer <key>` (written `Authorization=Bearer%20<key>` in `OTEL_EXPORTER_OTLP_HEADERS`). The server takes OTLP over HTTP only, so set `OTEL_EXPORTER_OTLP_TRACES_PROTOCOL=http/protobuf`: Python exports gRPC by default. Turn on content capture, which instrumentations leave off: for OpenTelemetry's own, `OTEL_SEMCONV_STABILITY_OPT_IN=gen_ai_latest_experimental` and `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=span_only`; for OpenLLMetry, `TRACELOOP_TRACE_CONTENT=true`.

When the application already exports traces elsewhere, such as to Datadog, Honeycomb or a collector, leave that exporter as it is and add a second one for OpenMerit: a batch span processor with an OTLP HTTP exporter given the endpoint and header, or a second exporter in its collector. Tell the user. A second exporter takes the endpoint, header and HTTP protocol in its own code or collector config, not from `OTEL_EXPORTER_OTLP_*` variables, which belong to the existing exporter.

The server reads the task only from the model call's own span, which an instrumentation creates inside the SDK. When the code cannot set attributes on that span, wrap the call in a span with `openmerit.task` set, and register a span processor that copies the attribute to every span started inside it. In Python (a Node `SpanProcessor`'s `onStart` does the same):

```python
from opentelemetry import trace
from opentelemetry.sdk.trace import SpanProcessor

class OpenMeritTask(SpanProcessor):
    def on_start(self, span, parent_context=None):
        task = getattr(trace.get_current_span(parent_context), "attributes", {}).get("openmerit.task")
        if task and "openmerit.task" not in span.attributes:
            span.set_attribute("openmerit.task", task)

# after the SDK TracerProvider is set up
trace.get_tracer_provider().add_span_processor(OpenMeritTask())
```

**Feedback.** Where the application already records feedback (thumbs, ratings, edits, regenerations, accepted drafts), send it too, in the format the [OpenMerit README](https://github.com/openmerit-ai/openmerit-core/blob/main/openmerit-core/README.md#server) gives. With the capture package, call `capture.feedback()` with `capture.callId(result)`. With OpenTelemetry, send `POST <server>/api/feedback` with the ingest key and name the run by `traceId`, the trace ID of the span around the call: the model call's span ID is not one the application can read.

**Capture is set up only once a real call arrives whole.** With the user's approval, since it makes paid model calls, run each captured task once, locally or in staging, with a key made for that environment. Then call `openmerit_captures` (`openmerit captures --task <agent/task>`): each task needs a call listed with its prompt, its answer and its task. Fix what its problems name, and run the task again until none is left. Commit the changes on a branch and follow the repository's own rules for landing them; pushing needs the user's approval. Report which tasks are captured and how, what each one's call looked like, and which call sites could not be captured and why.

## 10. Import calls from Langfuse or Braintrust (when the user asks)

When the application already sends its calls to Langfuse or Braintrust, OpenMerit can copy them from there every hour, with their scores as feedback, instead of capturing them itself (step 9); nothing in the application changes. Do it only when the user asks. It needs step 1's call-site trace and task names, and the server from step 9.

**The keys.** The import reads with the Langfuse project's public and secret key, from its settings in Langfuse. Ask the user for the project's address (`https://cloud.langfuse.com`, `https://us.cloud.langfuse.com` or their own) and its public key. Never ask for the secret key in the chat: have the user put it in the environment of the shell you run `openmerit` in, such as `LANGFUSE_SECRET_KEY` in a `.env` file you load, and pass it as `--secret-key "$LANGFUSE_SECRET_KEY"`.

For Braintrust, ask for the project's name and have the user put an API key of its organization in the environment, such as `BRAINTRUST_API_KEY`; run `openmerit import --source braintrust --source-project <name> --secret-key "$BRAINTRUST_API_KEY" --rules @rules.json`, and everything below works the same.

**The rules.** Imported calls carry no OpenMerit task: a rule per call site gives its calls the inventory's `agent/task`. Read how each kept call site reaches Langfuse or Braintrust (the generation, `observe` or `traced` name it gives the call or its run, its tags, its metadata) and write a rule on what tells that call site's calls apart from the rest, such as `{"name": "triage-ticket", "task": "support-api/ticket-triage"}`. Every field a rule sets must match, and the first matching rule wins, so put a narrower rule before a broader one. When call sites share a name, such as a framework's default, the user can add `openmerit.task` to the call's metadata instead, which wins over every rule. Write the rules to a file you do not commit, since they live on the server.

**Run it.** `openmerit import --source langfuse --base-url <address> --public-key <pk-lf-…> --secret-key "$LANGFUSE_SECRET_KEY" --rules @rules.json` checks the keys and starts the first sync, which reads the last 90 days. Run `openmerit import` until the sync is done; it lists the last week's calls with no task, grouped by system prompt, with the names, tags and metadata a rule could match. Each group is a call site a rule missed or one the inventory left out: add a rule for a kept call site and send the full list again with `openmerit import --id <id> --rules @rules.json`, which reads the last 90 days again with the new tasks. Leave out groups the inventory leaves out, such as evals. Then check each task with `openmerit captures --task <agent/task>`: it needs calls with their prompt and answer. A call recorded without its messages, or without the tools it used, is kept but cannot be replayed; `openmerit captures` names what is missing. Report the tasks imported, how many calls and how much feedback each got, the groups left without a task and why, and the call sites whose calls the service does not record.
