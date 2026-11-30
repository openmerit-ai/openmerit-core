// Every step of a run a person or a coding agent takes works from either side: a task taken from its first
// question to the switch through the web app's /api alone, and the same through MCP tools alone, where only
// what needs a person, grades and the switch, waits on the confirm page.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bundle, caller, CLERK, fakeModels, personGrade, startApp, stop, subscribe, waitFor } from "./helpers.ts";

type Question = { id: string; kind: string; detail?: string };
type Run = { status: string; report?: null; questions?: Question[]; pick?: { model: string } | null; approval?: { id: string } | null };

/** What a person answers: a label check's queue, or a grade of the answer as OpenMerit's fake grades it. */
const answerFor = (question: Question) => (question.id.startsWith("label_") ? "billing" : personGrade(question.detail ?? ""));

test("a run goes from its label check to the switch through the web app alone, and through MCP tools alone", async () => {
  const models = await fakeModels();
  const app = await startApp({ models, env: CLERK });
  try {
    await subscribe(app, "org_parity");
    const person = caller(app, "test:user_p:org_parity:admin");

    // The web app: after the coding agent sent the task, every question, grade and the decision go through /api.
    const started = await person.tool("openmerit_recommend", { bundle: bundle("app classifier"), environment: "acme/app-only" });
    const jobId = started.data.job_id as string;
    const asked: string[] = [];
    const report = await waitFor(async () => {
      const run = (await person.api<Run>(`/api/runs/${jobId}`)).body;
      if (run.status === "needs_input" && run.questions?.length) {
        asked.push(...run.questions.map(question => question.id));
        const sent = await person.api(`/api/runs/${jobId}/answers`, { method: "POST", body: JSON.stringify({ answers: Object.fromEntries(run.questions.map(question => [question.id, answerFor(question)])) }) });
        assert.equal(sent.status, 200, JSON.stringify(sent.body));
      }
      return run;
      // The saved report has no `report` field; the live job before it has `report: null`.
    }, run => run.report === undefined, 180_000);
    assert.ok(asked.includes("label_example-7"), `the label check is answered in the app: ${asked.join(", ")}`);
    assert.ok(asked.some(id => id.startsWith("grade_")), "and so are the grades");
    assert.equal(report.status, "picked", JSON.stringify(report));
    assert.ok(report.approval && report.pick);
    const decided = await person.api<{ model: string }>(`/api/runs/${jobId}/decision`, { method: "POST", body: JSON.stringify({ approved: true }) });
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    const tasks = (await person.api<{ name: string; currentModel: string }[]>("/api/tasks")).body;
    assert.equal(tasks.find(task => task.name === "app classifier")?.currentModel, report.pick.model, "switching in the app moves the task onto the pick");

    // MCP: the same task from a coding agent; it reads the whole report without a browser.
    const mcp = await person.tool("openmerit_recommend", { bundle: bundle("agent classifier"), environment: "acme/agent-only" });
    const mcpJob = mcp.data.job_id as string;
    const confirm = async (held: { data: Record<string, unknown>; text: string }) => {
      const confirmation = held.data.confirmation as { id: string } | undefined;
      assert.ok(confirmation, held.text);
      await person.api(`/api/confirmations/${confirmation.id}`, { method: "POST", body: JSON.stringify({ confirm: true }) });
    };
    const done = await waitFor(async () => {
      const value = await person.tool("openmerit_result", { job_id: mcpJob });
      const questions = (value.data.questions ?? []) as Question[];
      if (value.data.status === "needs_input" && questions.length) {
        const held = await person.tool("openmerit_answer", { job_id: mcpJob, answers: Object.fromEntries(questions.map(question => [question.id, answerFor(question)])) });
        if (questions.some(question => question.id.startsWith("grade_"))) await confirm(held);
      }
      return value;
    }, value => ["done", "failed", "stopped"].includes(String(value.data.status)), 180_000);
    assert.equal(done.data.status, "done", done.text);
    assert.match(done.text, new RegExp(`call openmerit_report with job_id "${mcpJob}"`));
    const full = await person.tool("openmerit_report", { job_id: mcpJob });
    assert.equal(full.isError, false, full.text);
    assert.match(full.text, /\| `openai\/gpt-5\.4` \|/, "the report lists every model measured, the current one too");
    const pick = (done.data.result as Run).pick!.model;
    assert.ok(full.text.includes(pick));
    assert.equal((await person.tool("openmerit_report", { job_id: "job_nope" })).isError, true);
    const approval = (done.data.result as Run).approval!;
    await confirm(await person.tool("openmerit_answer", { job_id: mcpJob, answers: { [approval.id]: true } }));
    const listed = await person.tool("openmerit_tasks", {});
    assert.match(listed.text, new RegExp(`agent classifier[^\\n]*${pick.replace(/[/.]/g, "\\$&")}`), listed.text);
  } finally { await stop(app); await models.close(); }
});
