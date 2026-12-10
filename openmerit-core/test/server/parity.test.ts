// Every step of a run a person or a coding agent takes works from either side: a task taken from its first
// question to the switch through the web app's /api alone, and the same through MCP tools alone, where only
// what needs a person, grades, accepting an eval and the switch, waits on the confirm page. An eval draft is reviewed from either side too.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bundle, caller, CLERK, fakeModels, pairGrade, startApp, stop, subscribe, waitFor } from "./helpers.ts";

type Question = { id: string; kind: string; detail?: string };
type Run = { status: string; report?: null; questions?: Question[]; pick?: { model: string } | null; approval?: { id: string } | null };

/** What a person answers: a label check's queue, or a pair's grade as OpenMerit's fake grades its answers. */
const answerFor = (question: Question) => (question.id.startsWith("label_") ? "billing" : pairGrade(question.detail ?? ""));

test("a run goes from its label check to the switch through the web app alone, through MCP tools alone, and moving between them", async () => {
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

    // Both: one run moves between them. The label check is answered in the app, the agent finds the run from its
    // task list and sends the grades, and the switch is decided in the app.
    const handoff = (await person.tool("openmerit_recommend", { bundle: bundle("handoff classifier"), environment: "acme/handoff" })).data.job_id as string;
    const label = await waitFor(() => person.api<Run>(`/api/runs/${handoff}`), run => run.body.status === "needs_input");
    assert.ok(label.body.questions?.some(question => question.id === "label_example-7"), JSON.stringify(label.body.questions));
    await person.api(`/api/runs/${handoff}/answers`, { method: "POST", body: JSON.stringify({ answers: { "label_example-7": "billing" } }) });
    const found = await person.tool("openmerit_tasks", {});
    assert.match(found.text, new RegExp(`handoff classifier[^\\n]*call openmerit_result with job_id "${handoff}" to continue it`), found.text);
    const graded = await waitFor(async () => {
      const value = await person.tool("openmerit_result", { job_id: handoff });
      const open = (value.data.questions ?? []) as Question[];
      if (value.data.status === "needs_input" && open.length) await confirm(await person.tool("openmerit_answer", { job_id: handoff, answers: Object.fromEntries(open.map(question => [question.id, answerFor(question)])) }));
      return value;
    }, value => ["done", "failed", "stopped"].includes(String(value.data.status)), 180_000);
    assert.equal(graded.data.status, "done", graded.text);
    assert.equal((await person.api(`/api/runs/${handoff}/decision`, { method: "POST", body: JSON.stringify({ approved: false }) })).status, 200);
    assert.match((await person.tool("openmerit_tasks", {})).text, /handoff classifier[^\n]*declined/, "the agent sees the decision made in the app");

    // An eval is reviewed from either side too: the app opens a draft, the agent saves an edit to it, the app edits
    // further, and the agent's accept waits for the person to confirm the draft as it stood when the agent asked.
    type Eval = { accepted: { version: number; cases: { id: string; expected?: unknown }[]; source: string }; draft: { at: string; spec: Record<string, unknown>; cases: { id: string; expected?: unknown }[] } | null };
    const taskId = (await person.api<{ id: string; name: string }[]>("/api/tasks")).body.find(task => task.name === "agent classifier")!.id;
    const evalUrl = `/api/tasks/${taskId}/eval`;
    const v1 = (await person.api<Eval>(evalUrl)).body.accepted;
    assert.equal((await person.api(`${evalUrl}/revise`, { method: "POST" })).status, 200);
    const read = await person.tool("openmerit_eval", { task_id: taskId });
    const draft = read.data.draft as NonNullable<Eval["draft"]>;
    assert.match(read.text, new RegExp(`A draft of version ${v1.version + 1} waits for review \\(opened to revise\\)`), read.text);
    const dropped = draft.cases[0]!.id, trimmed = draft.cases.slice(1);
    const saved = await person.tool("openmerit_eval_draft", { task_id: taskId, action: "save", spec: draft.spec, cases: trimmed, base: draft.at });
    assert.equal(saved.isError, false, saved.text);
    assert.equal((await person.tool("openmerit_eval_draft", { task_id: taskId, action: "save", cases: draft.cases, base: draft.at })).isError, true, "a save on the copy the agent read before is refused");
    const inApp = (await person.api<Eval>(evalUrl)).body.draft!;
    assert.deepEqual(inApp.cases.map(item => item.id), trimmed.map(item => item.id), "the app shows the agent's save");
    const fixed = inApp.cases.map((item, index) => (index === 0 ? { ...item, expected: "account" } : item));
    assert.equal((await person.api(`${evalUrl}/draft`, { method: "PUT", body: JSON.stringify({ spec: inApp.spec, cases: fixed, base: inApp.at }) })).status, 200);
    const appSaved = (await person.tool("openmerit_eval", { task_id: taskId })).data.draft as NonNullable<Eval["draft"]>;
    // An accept takes the saved draft, which the person can read in the app, never cases only the agent has.
    const unsaved = await person.tool("openmerit_eval_draft", { task_id: taskId, action: "accept", cases: draft.cases, base: appSaved.at });
    assert.equal(unsaved.isError, true, unsaved.text);
    assert.equal((await person.tool("openmerit_eval_draft", { task_id: taskId, action: "accept", base: draft.at })).isError, true, "an accept of an outdated copy is refused before it reaches the person");
    // A save after the agent asked makes its accept fail when confirmed: the person never saw that draft.
    const outdated = await person.tool("openmerit_eval_draft", { task_id: taskId, action: "accept", base: appSaved.at });
    assert.equal((await person.api(`${evalUrl}/draft`, { method: "PUT", body: JSON.stringify({ base: appSaved.at }) })).status, 200);
    await confirm(outdated);
    const refused = await person.tool("openmerit_confirmation", { confirmation_id: (outdated.data.confirmation as { id: string }).id });
    assert.equal((refused.data.confirmation as { status: string }).status, "failed", refused.text);
    const current = (await person.tool("openmerit_eval", { task_id: taskId })).data.draft as NonNullable<Eval["draft"]>;
    const held = await person.tool("openmerit_eval_draft", { task_id: taskId, action: "accept", base: current.at });
    assert.equal((await person.api<Eval>(evalUrl)).body.accepted.version, v1.version, "nothing is accepted until the person confirms");
    await confirm(held);
    const v2 = (await person.api<Eval>(evalUrl)).body;
    assert.deepEqual([v2.accepted.version, v2.accepted.source, v2.draft], [v1.version + 1, "app", null]);
    assert.ok(!v2.accepted.cases.some(item => item.id === dropped), "the case the agent removed stays removed");
    assert.equal(v2.accepted.cases[0]!.expected, "account", "and the app's fix is accepted");
    // The other way: the agent opens a draft and the app discards it, which the agent sees.
    assert.equal((await person.tool("openmerit_eval_draft", { task_id: taskId, action: "revise" })).isError, false);
    assert.equal((await person.api(`${evalUrl}/draft`, { method: "DELETE" })).status, 200);
    assert.equal((await person.tool("openmerit_eval", { task_id: taskId })).data.draft, null);
  } finally { await stop(app); await models.close(); }
});
