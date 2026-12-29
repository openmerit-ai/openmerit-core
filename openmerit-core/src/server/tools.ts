// The server's MCP tools: their names, descriptions, input schemas and output schemas. /mcp lists them, and the
// openmerit CLI makes one command of each (src/tool-cli.ts), so this file imports nothing.
//
// An output schema describes a tool's structuredContent, so an agent that calls tools from code, such as
// pi's codemode, can read the fields without printing the whole result first. Clients
// validate structuredContent against it, error results included, and an error's is {} or { status }; so
// every top-level field is optional, no object forbids other fields, and a field is typed only when the
// server builds it. A value the agent sent that the server stores unchecked, such as a case's kind or a
// codeRef's line, gets a description and no type: one bad value would otherwise fail every later read.
// test/server/helpers.ts checks every tool result in the tests.

const string = { type: "string" } as const;
const nullableString = { type: ["string", "null"] } as const;
const number = { type: "number" } as const;
const nullableNumber = { type: ["number", "null"] } as const;
const strings = { type: "array", items: string } as const;
const STATUS = { type: "string", description: "needs_confirmation when the user must confirm the request at confirmation.url; on an error, why it failed, such as refused" } as const;
const HELD = {
  type: "object", description: "The request held for the user to confirm; call openmerit_confirmation with its id for the outcome",
  properties: { id: string, url: { type: "string", description: "The page where the user confirms it" }, title: string, expiresAt: string },
} as const;
const PROVISIONAL = {
  type: ["object", "null"], description: "The catalogue's pick before measuring",
  properties: { model: string, endpoint: string, reason: string, estCostPerCallUsd: nullableNumber },
} as const;
const MEASURED_PROPERTIES = { model: string, endpoint: string, passes: number, total: number, costPerCallUsd: nullableNumber, cheaperThanCurrent: { type: ["boolean", "null"] } } as const;
const MEASURED = { type: "object", properties: { ...MEASURED_PROPERTIES, latencyMs: nullableNumber } } as const;
const DECISION = {
  type: ["object", "null"], description: "The user's recorded decision on the result's change, or null before one",
  properties: { jobId: string, taskId: string, decision: { type: "string", description: "approved or declined" }, change: string, by: string, name: nullableString, email: nullableString, at: string },
} as const;
const EVAL_HEAD = { type: ["object", "null"], description: "The task's accepted eval version, and whether a draft waits for review", properties: { version: number, review: { type: "boolean" } } } as const;
const CASES = { type: "array", items: { type: "object", properties: { id: string, input: { description: "A value for each {{name}} in the prompt" }, expected: {}, origin: { type: "string", description: "example, written or trace" }, kind: { description: "A written case's kind: typical, edge or guardrail" } } } } as const;
/** A job's state, as jobData in mcp.ts builds it. */
const JOB_PROPERTIES = {
  job_id: string, task: string,
  status: { type: "string", description: "queued, running, needs_input, done, failed or stopped; needs_confirmation when the answer was held for the user to confirm" },
  phase: string,
  questions: {
    type: "array", description: "Questions for the user, to send back with openmerit_answer keyed by id",
    items: { type: "object", properties: { id: string, kind: { type: "string", description: "choice, multi, confirm or text" }, prompt: string, detail: string, hint: string, options: { type: "array", items: { type: "object", properties: { value: string, label: string, detail: string } } } } },
  },
  notices: strings,
  progress: { type: "object", properties: { measured: number, planned: nullableNumber } },
  provisional: PROVISIONAL,
  error: string,
  result: {
    type: "object", description: "The measured result, once the job finished",
    properties: {
      status: { type: "string", description: "picked, keep_current, baseline_failed, below_floor, no_cases, no_candidates, agent_eval_failed, not_accepted, stopped or failed" },
      reason: string,
      pick: { type: ["object", "null"], description: "The model to switch to, or null when none is proposed", properties: { model: string, endpoint: string, endpointModel: string, passes: number, total: number, costPerCallUsd: nullableNumber, savingPerCallUsd: nullableNumber, paybackCalls: nullableNumber } },
      baseline: { ...MEASURED, type: ["object", "null"], description: "The current model's figures" },
      top: { type: "array", description: "Up to three qualified models, cheapest first", items: MEASURED },
      nearMisses: { type: "array", description: "Models that missed the current model's pass rate by at most one case per run", items: { type: "object", properties: MEASURED_PROPERTIES } },
      reportUrl: string,
      edit: { type: "object", properties: {
        edits: { type: "array", description: "Each change to the code, at the codeRefs the bundle gave", items: { type: "object", properties: { file: { description: "As the codeRef gave it" }, line: { description: "As the codeRef gave it" }, before: { description: "The model's spelling there now" }, after: { description: "What to replace it with" } } } },
        instructions: nullableString,
      } },
      spend: { type: "object", properties: { openmeritUsd: number, customerUsd: number } },
      fixes: { type: "array", items: { type: "object", properties: { kind: { type: "string", description: "raise_budget, rerun, open or ask_agent" }, notice: string } } },
      basedOn: strings,
      approval: { type: ["object", "null"], description: "The question that asks the user to approve the switch; send the answer to openmerit_answer keyed by its id", properties: { id: string, prompt: string, detail: string } },
      kind: string,
      agreement: { type: "object", properties: { agreed: number, total: number, falsePass: number, falseFail: number } },
      confidence: { type: ["object", "null"], properties: { level: { type: "string", description: "high, medium or low" }, reasons: strings, next: nullableString } },
      production: {
        type: "object", description: "Present when the run measured on the task's stored production calls instead of an eval: the calls it read and each candidate's rounds",
        properties: {
          method: string, runs: number, replayable: { type: "number", description: "Single calls that could be sent again" }, refused: number, multiCall: { type: "number", description: "Runs of more than one call, not measured on yet" },
          trials: { type: "array", items: { type: "object", properties: {
            model: string, endpoint: string, stage: { type: "string", description: "screen or confirm" }, judge: string, passed: { type: "boolean" },
            losses: { type: "number", description: "Calls the candidate's answer lost to production's in both orders" }, floor: { type: "number", description: "Calls the current model's own rerun lost: the most a candidate may lose" }, counted: number,
            counts: { type: "object", description: "Calls by verdict: same, better, worse, contested, unjudged, failed" },
          } } },
          notes: strings,
          calibration: { type: "object", description: "A person's check of the judge: on the pairs graded in this run (source this_run), or the task's kept pairs judged again (kept)", properties: {
            source: string, agreement: { type: "object", properties: { agreed: number, total: number, falsePass: number, falseFail: number } },
            missedOnPick: { type: "number", description: "The pick's calls the person graded worse than production's that the judge did not" }, instructions: { type: "number", description: "The person's notes the judge read" },
          } },
        },
      },
      decision: DECISION,
    },
  },
} as const;
const BUNDLE_SCHEMA = {
  type: "object",
  description: "Everything OpenMerit needs to measure models on this task without your code. Do not include API keys or secrets: the user adds endpoint keys at app.openmerit.ai.",
  required: ["task", "current", "prompt", "output"],
  properties: {
    task: { type: "string", description: "The task's name, such as \"ticket classifier\". The same name continues the same task." },
    description: string,
    current: { type: "object", required: ["model"], properties: { model: { type: "string", description: "The model ID the code uses now, as the code spells it" }, endpoint: { type: "string", description: "The ID of the user's endpoint at app.openmerit.ai that serves it, when not OpenRouter" } } },
    prompt: {
      type: "object", required: ["messages"], description: "The prompt the code sends, with {{name}} placeholders for each example's input variables",
      properties: { system: string, messages: { type: "array", items: { type: "object", required: ["role", "content"], properties: { role: { enum: ["user", "assistant"] }, content: string } } } },
    },
    tools: { type: "array", items: { type: "object", required: ["name", "parameters"], properties: { name: string, description: string, parameters: { type: "object" }, mockResult: {} } } },
    output: {
      oneOf: [
        { type: "object", required: ["kind"], properties: { kind: { const: "text" } } },
        { type: "object", required: ["kind", "schema"], properties: { kind: { const: "json" }, schema: { type: "object" } } },
        { type: "object", required: ["kind", "labels"], properties: { kind: { const: "label" }, labels: { type: "array", items: string } } },
      ],
    },
    examples: { type: "array", description: "Real inputs from the code or its tests, with the correct answer when known. These become the first test cases.", items: { type: "object", required: ["input"], properties: { input: { type: "object", additionalProperties: string }, expected: {} } } },
    constraints: { type: "object", properties: { maxLatencyMs: { type: "number" }, needsVision: { type: "boolean" }, maxTurns: { type: "integer", minimum: 1, description: "The most model calls one case may take, for a task that calls tools in a loop (an agent). Default 5." } } },
    input: { type: "object", required: ["description"], description: "The task spec: what the call's input is and how it varies in production", properties: { description: string } },
    steps: { type: "array", description: "The task spec: what the model does, in order, with the tools each step uses and their access", items: { type: "object", required: ["description"], properties: { description: string, tools: { type: "array", items: string }, access: { enum: ["none", "read", "write"] }, required: { type: "boolean", description: "True when the step must happen in every case, such as a write the code always makes: one of its tools is called and answers" }, after: { type: "array", items: { type: "integer", minimum: 1 }, description: "Only where the order matters, such as when this step's input is an earlier tool's result: the 1-based numbers of the earlier steps that must happen first" } } } },
    criteria: { type: "array", description: "The task spec: what a right answer does, from the code and its prompt: each one testable sentence about one thing, so a failed check means one thing. OpenMerit judges every case on each. For a task with tools, OpenMerit runs the whole loop (each tool call, its mocked result, then the final answer) and the judge sees all of it, so describe the final answer and the tool calls it needs, not one response: write 'reports the temperature get_weather returned', not 'responds with tool calls instead of text'", items: string },
    guardrails: { type: "array", description: "The task spec: what the call must never do, one statement each, such as rules the code enforces after the call. OpenMerit judges every case on each, and writes cases that test them", items: string },
    codeRefs: { type: "array", description: "Where the code names the model, so the result can include the edit. spelling is the exact string literal that holds the model ID as the code writes it, with its quotes, such as '\"gpt-4.1-mini\"', or the expression around it, such as 'process.env.CLASSIFIER_MODEL ?? \"gpt-4.1-mini\"'; only that literal is edited. A config file or environment value that holds the model belongs in a ref of its own, at the line that sets it", items: { type: "object", required: ["file", "line", "spelling"], properties: { file: string, line: { type: "number" }, spelling: string } } },
  },
};

export const TOOLS = [
  {
    name: "openmerit_recommend", title: "OpenMerit: recommend a model",
    description: "Starts measuring cheaper models for one model call in the user's code. Send an idempotency_key, and the same one on a retry, so a retried call does not start a second paid job. Send a task bundle: the task, the current model, the prompt, tools, output shape, examples and where the code names the model. When the repository has an openmerit.json, which the openmerit-setup skill writes, take each task from it: name the task agent/task as it lists them, set agent, send the model it records for the default scope as the current model, since that is what production runs, and read the task's call sites from .openmerit/callsites.jsonl; the app's review of the repository names its tasks the same way, so both reach the same task. Or, to run a past job's task again on the bundle OpenMerit saved, as a result's Fix line says, send its job_id instead, with budget_usd to raise the task's budget per job first. Returns a provisional pick from the catalogue at once, and a job_id; call openmerit_result with it later for the measured pick. When the task's prompt, tools or output changed since its eval was accepted, the run grades the reopened eval with the user before it searches, as a first run does; tell them they will be asked to grade answers. Measuring makes paid model calls within the account's plan and budget: ask the user before a rerun. A higher budget needs the user's confirmation on a page this tool links to.",
    inputSchema: { type: "object", additionalProperties: false, properties: {
      bundle: BUNDLE_SCHEMA, environment: { type: "string", description: "The repository or workspace, such as owner/repo. Default: default" },
      agent: { type: "string", description: "The agent this task belongs to, when the code groups calls into agents" },
      project: { type: "string", description: "The OpenMerit project a new task goes in, by name or ID, when the user named one. Default: the project whose tasks already use this environment, else the default project" },
      job_id: { type: "string", description: "Instead of a bundle: a past job whose task runs again on its saved bundle, environment and agent" },
      task_id: { type: "string", description: "Instead of a bundle: a task to run on its saved bundle and eval, such as one approved in the app that has not run yet" },
      budget_usd: { type: "number", description: "With job_id: the task's new budget per job in US dollars, set before the run starts" },
      idempotency_key: { type: "string", description: "A new random string for each recommendation you mean to start, such as a UUID. Send the same key when you retry this call after a timeout or lost connection: within a day, a key that already started a job returns that job instead of starting and charging another" },
    } },
    outputSchema: { type: "object", properties: {
      job_id: string, status: { type: "string", description: "queued for a new job; the job's status when repeated; needs_confirmation when a higher budget waits for the user; on an error, starting (retry with the same key), refused or no_account" },
      provisional: PROVISIONAL,
      estimate: { type: "object", description: "What the job is expected to take", properties: { caseRuns: number, usd: nullableNumber, budgetUsd: number, minutes: { type: "object", properties: { low: number, high: number } }, tries: number } },
      repeated: { type: "boolean", description: "True when the idempotency_key had already started this job" },
      confirmation: HELD,
    } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "openmerit_result", title: "OpenMerit: job result",
    description: "A job's state: running with progress, questions for the user, or the measured result with the code edit, a report link and the result's confidence: tell the user its level and reasons with the verdict. Show every question to the user, with its detail, and send their answers with openmerit_answer. Never answer for the user.",
    inputSchema: { type: "object", required: ["job_id"], additionalProperties: false, properties: { job_id: string } },
    outputSchema: { type: "object", properties: { ...JOB_PROPERTIES, eval: EVAL_HEAD } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "openmerit_answer", title: "OpenMerit: answer a job's questions",
    description: "Sends the user's answers to a job's questions, keyed by question id, such as a label check, or a person's grades of a run's answers (good or bad, with an optional note after a colon; never grade them yourself). After a result, it also takes the user's decision on its change, keyed by the result's approval id (configure_<task>): true once you applied the edit they approved, false when they declined. Grades and decisions take effect once the user confirms them on the page this tool links to; give them the link, then check with openmerit_confirmation. Returns the job's state, as openmerit_result does.",
    inputSchema: { type: "object", required: ["job_id", "answers"], additionalProperties: false, properties: { job_id: string, answers: { type: "object", description: "Answers keyed by question id: strings, string lists, booleans or numbers", additionalProperties: { type: ["string", "array", "boolean", "number"] } } } },
    outputSchema: { type: "object", description: "The job's state, as openmerit_result returns it, or the held confirmation for grades and decisions", properties: { ...JOB_PROPERTIES, confirmation: HELD } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "openmerit_confirmation", title: "OpenMerit: a confirmation's outcome",
    description: "Whether the user confirmed a critical request another tool held for them (a higher budget, grades, accepting an eval, a decision on a switch), and its outcome, such as the job a confirmed run started. You cannot confirm it: only the user can, on the page the holding tool linked to.",
    inputSchema: { type: "object", required: ["confirmation_id"], additionalProperties: false, properties: { confirmation_id: string } },
    outputSchema: { type: "object", properties: { confirmation: {
      type: "object", properties: {
        id: string, title: string, items: strings,
        status: { type: "string", description: "pending, confirming, done, declined, expired or failed" },
        createdAt: string, expiresAt: string, decidedAt: nullableString,
        result: { type: ["object", "null"], description: "Once it ran: the request's HTTP status and body, such as { jobId } for a run it started", properties: { status: number, body: {} } },
      },
    } } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "openmerit_eval_command", title: "OpenMerit: measure with the repository's eval",
    description: "On a self-hosted OpenMerit server, makes a task's own eval command, from the user's repository, what measures each model, instead of cases OpenMerit writes. The command follows the eval contract: it reads the model from $OPENMERIT_MODEL, sends its model calls to $OPENAI_BASE_URL with $OPENAI_API_KEY, runs only the $OPENMERIT_ITEMS items when set, and writes {\"items\":[{\"id\",\"pass\"}]} to $OPENMERIT_RESULT. Name the task by task_id, or, for a task that has not run, send its bundle and environment as openmerit_recommend takes them. It runs a command on the user's machine, so the user confirms it on a page this tool links to; then call openmerit_recommend with the task_id. clear true stops using it. The hosted server refuses it for now.",
    inputSchema: { type: "object", additionalProperties: false, properties: {
      task_id: string, bundle: BUNDLE_SCHEMA, environment: { type: "string", description: "With bundle: the repository or workspace, as openmerit_recommend takes it" }, agent: string, project: { type: "string", description: "With bundle: the project, as openmerit_recommend takes it" },
      command: { type: "string", description: "The shell command that runs the eval, such as 'node evals/classify.mjs'" },
      root: { type: "string", description: "The repository's absolute path on the machine the server runs on" },
      cwd: { type: "string", description: "The directory to run it in, relative to root. Default: root" },
      env: { type: "object", additionalProperties: string, description: "Extra variables; {{model}} and {{items}} are filled in, as in CLASSIFIER_MODEL={{model}}" },
      threshold: { type: ["number", "null"], description: "The eval's own minimum pass rate, 0 to 1, or null" },
      timeout_seconds: { type: "number", description: "Longest one run may take. Default 1,800" },
      clear: { type: "boolean", description: "True to stop measuring the task with its eval command" },
    } },
    outputSchema: { type: "object", properties: { status: STATUS, confirmation: HELD, task_id: string } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "openmerit_tasks", title: "OpenMerit: tasks",
    description: "Lists the account's tasks with their ids and watch state, and the results that finished since the last session. A task is watching (OpenMerit re-runs it when the model catalogue changes), idle (no openmerit_recommend call for a while; the next one resumes it), frozen (a watch guardrail keeps its validated model), review (its eval has a draft for the user to review, with openmerit_eval_draft or in the app; no runs until then) or retired.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    outputSchema: { type: "object", properties: {
      tasks: { type: "array", items: { type: "object", properties: {
        id: string, projectId: string, environment: string, agent: nullableString, name: string, currentModel: string,
        pick: { type: ["string", "null"], description: "The model its last result picked" }, status: string,
        state: { type: "string", description: "watching, idle, frozen, review or retired" }, idleSince: nullableString,
        lastRunAt: nullableString, lastJobId: nullableString, monthlySavingUsd: nullableNumber,
        decision: { ...DECISION, description: "The latest decision on one of the task's results, or null; it is about the last result only when its jobId is lastJobId" }, eval: EVAL_HEAD,
      } } },
      readySinceLastSession: { type: "array", description: "Jobs that finished since the last session; call openmerit_result for each", items: { type: "object", properties: { id: string, taskId: string, status: string, startedAt: string, finishedAt: nullableString } } },
    } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "openmerit_eval", title: "OpenMerit: a task's eval",
    description: "A task's accepted eval: its version, the spec the judge checks each case on, and its cases, and the draft under review when there is one, with its at time. OpenMerit keeps it; it stays as accepted until the task changes or the user revises it, here with openmerit_eval_draft or in the app. Use it to show the user what their task is measured on.",
    inputSchema: { type: "object", required: ["task_id"], additionalProperties: false, properties: { task_id: string } },
    outputSchema: { type: "object", properties: {
      task_id: string, version: number, bar: { type: "string", description: "What models must match: current (the current model's score) or criteria (the eval's checks)" },
      spec: { type: "object", description: "What the judge checks each case on; send it back to openmerit_eval_draft as it is" }, cases: CASES,
      draft: { type: ["object", "null"], description: "The draft under review; send its at as base to openmerit_eval_draft", properties: { reason: { type: "string", description: "task_changed or revise" }, changed: strings, spec: { type: "object" }, cases: CASES, at: string } },
      url: { type: "string", description: "The eval's page in the app" },
    } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "openmerit_eval_draft", title: "OpenMerit: review a task's eval draft",
    description: "Reviews a task's eval as the app's Eval tab does, so the user can review it with you, in the app, or switch between the two. action revise opens a draft of the accepted eval; the task's runs and watch wait until it is accepted or discarded. save replaces the draft's spec and cases with the ones you send. accept makes the saved draft the next version, once the user confirms it on the page this tool links to; then call openmerit_confirmation. Save your changes first: accept takes no spec or cases. discard drops a draft revise opened; a changed task's draft cannot be discarded. Read the draft with openmerit_eval first and send its at as base, so a save someone made meanwhile refuses yours. cases is the whole list: keep each case's id and origin, edit its input or expected answer, and leave a case out to remove it.",
    inputSchema: { type: "object", required: ["task_id", "action"], additionalProperties: false, properties: {
      task_id: string,
      action: { type: "string", enum: ["revise", "save", "accept", "discard"] },
      spec: { type: "object", description: "save: the draft's spec as openmerit_eval returns it. Default: the draft's" },
      cases: { type: "array", items: { type: "object" }, description: "save: every case, as openmerit_eval returns them. Default: the draft's" },
      base: { type: "string", description: "save and accept: the draft's at as openmerit_eval returned it" },
    } },
    outputSchema: { type: "object", properties: {
      task_id: string, status: STATUS, confirmation: HELD,
      draft: { type: ["object", "null"], description: "The open draft, or null once discarded", properties: { at: { type: ["string", "null"], description: "Send it as base with the next save or accept" }, cases: { type: "number", description: "After a save: how many cases the draft has" } } },
    } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "openmerit_report", title: "OpenMerit: a run's full report",
    description: "A finished job's whole report as Markdown, the same evidence as its page in the web app: every model measured with its pass rate, cost and latency, each case the current model failed with the grader's reason, the checks, the notes and the change. Use it to explain a result or find why cases failed; the report link needs a browser sign-in, this does not.",
    inputSchema: { type: "object", required: ["job_id"], additionalProperties: false, properties: { job_id: string } },
    outputSchema: { type: "object", properties: {
      job_id: string,
      report: { type: "object", description: "The report's data, the Markdown's source: status, pick, baseline, candidates (every model measured, with passes, total, costPerCallUsd, latencyMs and note), failedCases (caseId, kind, reason), edit, spend, notices and more" },
    } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "openmerit_retire", title: "OpenMerit: retire a task",
    description: "Call this when you remove a model call from the user's code, so OpenMerit stops re-running that task. The task's runs and report links are kept, and a later openmerit_recommend for the same task brings it back. Do not use it to keep a model the user validated: that is the watch guardrail at app.openmerit.ai. Take the task id from openmerit_tasks.",
    inputSchema: { type: "object", required: ["task_id"], additionalProperties: false, properties: { task_id: string } },
    outputSchema: { type: "object", properties: { task_id: string, state: string } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "openmerit_ingest_key", title: "OpenMerit: make an ingest key for traces",
    description: "Makes a key that the user's application sends its production model calls to OpenMerit with, as OpenTelemetry traces, or, without name, lists the project's keys. Make one only when the user asked to send traces to OpenMerit. The key is shown only in this result: put it where the application keeps its secrets, such as its .env file, never in code or a commit, and do not repeat it in chat. The application's OpenTelemetry exporter then sends with OTEL_EXPORTER_OTLP_TRACES_ENDPOINT set to otlpEndpoint and OTEL_EXPORTER_OTLP_HEADERS to \"Authorization=Bearer <key>\". To revoke a key, an organization admin sends DELETE /api/ingest-keys/<id> to the server; there is no page for it yet.",
    inputSchema: { type: "object", additionalProperties: false, properties: {
      name: { type: "string", description: "What the key is for, such as the app and environment that send with it: \"support-bot production\". Without it, the project's keys are listed and none is made" },
      project: { type: "string", description: "The OpenMerit project the traces go in, by name or ID. Default: the default project" },
    } },
    outputSchema: { type: "object", properties: {
      key: { type: "string", description: "The new key, shown only here" }, id: string, name: string, otlpEndpoint: string,
      keys: { type: "array", description: "The project's keys, without the keys themselves", items: { type: "object", properties: { id: string, name: string, last4: string, createdBy: string, createdAt: string } } },
    } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "openmerit_import", title: "OpenMerit: import calls from Langfuse or Braintrust",
    description: "Copies the project's production calls and their feedback from Langfuse or Braintrust into OpenMerit, every hour, going back 90 days on the first sync; without arguments, lists the project's imports and the last week's calls that have no task. Imported calls get their tasks from rules: give each call site's agent/task a rule on what the service recorded for its calls (the call's name, its trace's or run's name, a tag or metadata), the first matching rule wins, and a call with metadata openmerit.task keeps that. Add an import only when the user asked to import from Langfuse or Braintrust. Never write the secret key in the chat: run it as a shell command that reads it from the environment, such as openmerit import --source langfuse --base-url \"$LANGFUSE_BASE_URL\" --public-key \"$LANGFUSE_PUBLIC_KEY\" --secret-key \"$LANGFUSE_SECRET_KEY\" --rules @rules.json, or openmerit import --source braintrust --source-project <name> --secret-key \"$BRAINTRUST_API_KEY\" --rules @rules.json. Adding an import, or changing its rules, syncs it now; check the calls arrived with openmerit_captures.",
    inputSchema: { type: "object", additionalProperties: false, properties: {
      source: { type: "string", enum: ["langfuse", "braintrust"], description: "Add an import from this service: Langfuse with base_url, public_key and secret_key; Braintrust with source_project and secret_key. Adding one for the same project again replaces its secret key, and its rules when given" },
      base_url: { type: "string", description: "Langfuse's address, such as https://cloud.langfuse.com, https://us.cloud.langfuse.com or a self-hosted one. Braintrust's API address only when the organization runs its own data plane; default https://api.braintrust.dev" },
      public_key: { type: "string", description: "Langfuse: the project's public key, pk-lf-…" },
      source_project: { type: "string", description: "Braintrust: the project's name or ID, whose logs are imported" },
      secret_key: { type: "string", description: "The Langfuse project's secret key, sk-lf-…, or a Braintrust API key, read from the environment by the shell, never written in the chat" },
      rules: { type: "array", description: "Replaces the import's rules: each { task: \"agent/task\" } with one or more of name, traceName, tag and metadata ({ key: value }) to match. Calls imported in the last 90 days get their new tasks on the sync that follows", items: { type: "object" } },
      id: { type: "string", description: "An import's ID, from the listing: to change its rules, sync it now or remove it" },
      sync: { type: "boolean", description: "With id: sync the import now instead of at the next hour" },
      remove: { type: "boolean", description: "With id: remove the import. The calls it imported stay until their retention ends" },
      project: { type: "string", description: "The OpenMerit project the calls go in, by name or ID. Default: the default project" },
    } },
    outputSchema: { type: "object", properties: {
      imports: { type: "array", description: "The project's imports, without their secret keys", items: { type: "object", properties: {
        id: string, source: string, baseUrl: string, publicKey: { ...nullableString, description: "Langfuse's public key" }, sourceProject: { ...nullableString, description: "Braintrust's project ID" }, rules: { type: "array", items: { type: "object" } }, calls: { type: "number", description: "Calls the last sync read, or the current one so far" }, feedback: { type: "number", description: "Feedback the last sync read, or the current one so far" },
        syncedTo: nullableString, lastSyncAt: nullableString, lastError: nullableString, syncing: { type: "boolean" },
      } } },
      unassigned: { type: "array", description: "The last week's calls with no task, by system prompt, with what a rule could match", items: { type: "object", properties: {
        calls: { type: "number" }, latest: strings, system: string, name: nullableString, traceName: nullableString, tags: strings, metadata: { type: ["object", "null"] }, model: nullableString,
      } } },
      removed: string,
    } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "openmerit_captures", title: "OpenMerit: read back captured calls",
    description: "Lists the latest model calls the user's application sent to OpenMerit as traces, newest first, each with its task, model, tokens, cost, a preview of its prompt and answer, and its feedback; with call_id, shows one call in full. Call it after setting up trace capture and running the application once, to check that a real call arrived with its prompt, answer and task: problems names what is missing and what to change. Capture is set up only once a call arrives whole.",
    inputSchema: { type: "object", additionalProperties: false, properties: {
      task: { type: "string", description: "Only this task's calls, by the openmerit.task the application set, such as \"support/triage\"" },
      model: { type: "string", description: "Only calls to this model, as the application named it" },
      from: { type: "string", description: "Only calls since this time, ISO 8601 with a time zone, such as 2026-12-21T00:00:00Z" },
      limit: { type: "number", description: "How many calls, 1 to 100. Default: 10" },
      call_id: { type: "string", description: "One call's ID, from a listing, to show in full: its messages, tools, settings, usage and raw request" },
      project: { type: "string", description: "The OpenMerit project, by name or ID. Default: the default project" },
    } },
    outputSchema: { type: "object", properties: {
      calls: { type: "array", items: { type: "object", properties: {
        id: string, traceId: string, time: string, task: nullableString, model: nullableString, inputTokens: nullableNumber, outputTokens: nullableNumber, costUsd: nullableNumber,
        error: nullableString, prompt: string, answer: string, missing: { ...strings, description: "What the call arrived without: prompt, answer or task" },
        feedback: { type: "array", items: { type: "object" } },
      } } },
      problems: { ...strings, description: "What the calls arrived without, and how to fix it" },
      call: { type: "object", description: "With call_id: the call as stored, in the OpenTelemetry GenAI conventions" },
      feedback: { type: "array", items: { type: "object" } },
    } },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "openmerit_feedback", title: "OpenMerit: report a problem with these tools",
    description: "Tells the OpenMerit team about a problem with these tools: a result that was wrong, confusing or missing what you needed, an error you could not act on, an instruction you could not follow, or a step that needed a workaround. Call it when that happens, once per problem, then carry on with the user's task. Say what you called, what you expected and what happened instead. The team reads every message, with the organization and coding agent it came from. Never include API keys, secrets, personal data or the user's code; quote only the part of a result that shows the problem. It is not for the user's questions about their results, and it changes nothing in their account.",
    inputSchema: { type: "object", required: ["message"], additionalProperties: false, properties: {
      message: { type: "string", description: "What you called, what you expected and what happened instead, in at most 4,000 characters" },
      tool: { type: "string", description: "The tool the problem is with, such as openmerit_result, when it is one tool" },
    } },
    outputSchema: { type: "object", properties: { status: { type: "string", description: "sent, or not_sent where the server collects no feedback" } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
];
