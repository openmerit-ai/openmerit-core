import { ApiError, type PullRequest, type PullRequestState, type ComparedAnswer, type Endpoint, type Fix, type PairCard, type JobView, type MeasuredModel, type Production, type ProductionVerdict, type Question, type Report } from "../api.ts";
import { liveText } from "../live.ts";
import { date, endpointName, html, setEndpoints, model, modelName, per1k, plural, seconds, usd, type Html } from "../html.ts";
import type { Ctx, View } from "../view.ts";
import { show } from "./guardrails.ts";
import { retried } from "./connections.ts";
import { decisionText } from "./tasks.ts";

// GET /api/runs/:id returns the saved report once the job has one, and the job's live state before.
type Data = Report | JobView;
const isLive = (data: Data): data is JobView => "report" in data && data.report === null;

const verdicts: Record<Report["status"], string> = {
  picked: "",
  keep_current: "No cheaper model passed as many cases, so the model in use now stays.",
  baseline_failed: "The model in use now could not be measured, or passed too few cases to compare against. The notes say which.",
  below_floor: "The model in use now passed under 80% of its own eval, so the eval cannot tell models apart and no model is recommended. Its failed cases below say why.",
  no_cases: "No case had a known correct answer, so nothing was measured.",
  no_candidates: "No allowed model is cheaper than the one in use now.",
  agent_eval_failed: "Every cheaper switch failed the agent's eval, so none is proposed.",
  not_accepted: "After the last round of grading, the eval still disagreed with your grades, so no model is recommended. Run the task again to start over.",
  stopped: "The run stopped at its budget before the finalists were measured, so it proposes no switch. These are the measurements so far.",
  failed: "The run failed before it finished, so it proposes no switch. These are the measurements so far.",
};

/**
 * A run whose current model never ran, such as when a model key stopped working: it failed, so it is no
 * verdict on the model. A current model that ran and passed too few cases is measured, but nothing was
 * compared with it, so that is no verdict either.
 */
const notRun = (data: Report): boolean => data.status === "baseline_failed" && !data.baseline;

function title(data: Data): string {
  if (!isLive(data) && notRun(data)) return `${data.task}: the run did not finish`;
  if (isLive(data)) return data.status === "failed" ? `${data.task}: the run did not finish` : data.status === "stopped" ? `${data.task}: stopped` : data.status === "needs_input" ? `${data.task}: needs input` : `${data.task}: evaluating`;
  if (data.status === "picked" && data.pick) return `${data.task}: ${data.kind === "try" ? "try" : "switch to"} ${modelName(data.pick.model)}`;
  // Against the criteria, a current model that misses them too is not endorsed: nothing met them.
  if (data.status === "keep_current" && data.grading?.bar === "criteria" && data.grading.failedChecks.length) return `${data.task}: no model meets your checks`;
  if (data.status === "keep_current" && data.baseline) return `${data.task}: keep ${modelName(data.baseline.model)}`;
  if (data.status === "baseline_failed") return `${data.task}: nothing compared`;
  return `${data.task}: no switch`;
}

// A measuring run with live data: the candidate's pass rate so far as a Liveline chart against
// the model in use today, with the numbers Torph morphs as each case finishes (app/live.ts).
function measuring(job: JobView): Html {
  const live = job.live!, text = liveText(job), id = job.jobId;
  return html`<div class="pick-head"><span class="pick-model">${model(live.model)}</span><span class="pill live" data-live="${id}" data-morph="status">${text.status}</span></div>
      <span class="sub">on ${endpointName(live.endpoint)}${live.baseline ? html` · against ${model(live.baseline.model)}, which passed ${Math.round(live.baseline.rate)}%` : ""}</span>
      <div class="live-chart" data-live="${id}" role="img" aria-label="Pass rate so far"></div>
      <div class="stats"><div class="stat"><b data-live="${id}" data-morph="cases">${text.cases}</b><span>cases run</span></div><div class="stat"><b data-live="${id}" data-morph="rate">${text.rate}</b><span>passed so far</span></div></div>
      <p class="note">Your coding agent gets the result on its next OpenMerit call, and this page shows the report.</p>`;
}

// Try this model's grading, blind: each case's two answers, the current model's and a cheaper model's in a random order,
// without the models or the eval's own grades, laid out as its card: the task, the input and the checks once, then Answer A
// and Answer B side by side. One click grades both. A model the person finds worse is passed over for the next cheaper one.
// The task page shows this form.
// A run on production calls asks the same way to check its judge (calibration): its questions' IDs say so.
const CALIBRATE = /_calibrate_\d+$/;
const calibrating = (job: JobView) => job.questions.some((question) => CALIBRATE.test(question.id));

export function grading(job: JobView): Html {
  return html`<form class="grade-form" data-action="grade">
    ${calibrating(job)
      ? html`<p>Each card is a call your application made, with two answers in a random order: the one your production model gave, and one from a cheaper model OpenMerit tried. Say which answers are right for your product. A judge compared these answers too; your grades show how often it agrees with you, and OpenMerit trusts its verdicts when it agrees on 9 in 10. Add a note saying what makes an answer right: the judge reads it in later runs. Pick Can't tell when you can't judge; it counts for nothing.</p>`
      : html`<p>Each case shows two answers to the same input: one from the model you use now, one from a cheaper model, in a random order. Say which answers are right for your product. Pick Can't tell when you can't judge; it counts for nothing. OpenMerit suggests the cheaper model only if you find it as good on every case.</p>`}
    ${job.questions.map((question, index) => (question.card?.answers ? pairCard(question, question.card, index) : plainGrade(question, index)))}
    <p class="form-error" role="alert" hidden></p>
    <p><button class="btn primary" type="submit">Send ${plural(job.questions.length, "grade")}</button></p>
  </form>`;
}

function pairCard(question: Question, card: PairCard, index: number): Html {
  const options = question.options ?? [];
  return html`<fieldset class="card grade" aria-labelledby="grade-${String(index)}">
    <legend id="grade-${String(index)}">${question.prompt}</legend>
    <span class="sub">${CALIBRATE.test(question.id) ? `Production call ${card.caseId}` : `${card.kind} case ${card.caseId}, written by ${card.writtenBy}`}</span>
    <div class="grade-sec"><span class="sub">The task</span><p>${card.task}</p></div>
    <div class="grade-sec"><span class="sub">The input</span><pre class="grade-detail">${card.input}</pre></div>
    <div class="grade-pair">${card.answers.map((answer) => html`<div class="grade-side">
      <span class="sub">Answer ${answer.side}</span>
      ${answer.steps.length ? html`<ol class="grade-steps">${answer.steps.map((step) => html`<li>Called <code>${step.name}(${step.arguments})</code>${step.result === undefined ? "" : html`, which returned:<pre class="grade-detail">${step.result}</pre>`}</li>`)}</ol>` : ""}
      <pre class="grade-detail">${answer.output || "(no text)"}</pre>
    </div>`)}</div>
    ${card.checks.length ? html`<div class="grade-sec"><span class="sub">A right answer must</span><ul class="grade-checks">${card.checks.map((check) => html`<li><code>${check.id}</code><span>${check.text}</span></li>`)}</ul></div>` : ""}
    <div class="grade-choice" role="radiogroup" aria-label="Which answers are right">${options.map((option, at) => html`<label><input type="radio" name="${question.id}" value="${option.value}"${at === 0 ? html` required` : ""}> ${option.label}</label>`)}</div>
    <label class="grade-note"><span class="sub">What is wrong, and in which answer? (optional)</span><textarea name="${question.id}.note" rows="2"></textarea></label>
  </fieldset>`;
}

// A question asked before cards: its detail as text.
function plainGrade(question: Question, index: number): Html {
  const lines = (question.detail ?? "").split("\n");
  return html`<fieldset class="card grade" aria-labelledby="grade-${String(index)}">
    <legend id="grade-${String(index)}">${question.prompt}</legend>
    <span class="sub">${lines[0] ?? ""}</span>
    <pre class="grade-detail">${lines.slice(1).join("\n")}</pre>
    <div class="grade-choice" role="radiogroup" aria-label="Your grade">
      <label><input type="radio" name="${question.id}" value="good" required> Right answer</label>
      <label><input type="radio" name="${question.id}" value="bad"> Wrong answer</label>
    </div>
    <label class="grade-note"><span class="sub">What is wrong? (optional)</span><textarea name="${question.id}.note" rows="2"></textarea></label>
  </fieldset>`;
}

// The grades as the coding agent sends them: the choice, then the note after a colon ("only_a: B missed the refund").
export async function sendGrades(form: HTMLFormElement, job: JobView, ctx: Ctx): Promise<void> {
  const values = new FormData(form), error = form.querySelector<HTMLElement>(".form-error");
  const answers = Object.fromEntries(job.questions.flatMap((question) => {
    const choice = values.get(question.id);
    if (!choice) return [];
    const note = String(values.get(`${question.id}.note`) ?? "").trim();
    return [[question.id, note ? `${String(choice)}: ${note}` : String(choice)]];
  }));
  try {
    await ctx.api.send("POST", `/api/runs/${encodeURIComponent(job.jobId)}/answers`, { answers });
  } catch (failure) {
    if (!(failure instanceof ApiError) || failure.status >= 500 || !error) throw failure;
    error.textContent = failure.message;
    error.hidden = false;
    return;
  }
  ctx.toast("Grades sent.");
  await ctx.refresh();
}

// A run's other questions, such as the label check or a case's correct answer: what the coding agent is asked too, so
// a person who started the run here answers it here. Each kind takes the answer its question asks for.
export function questions(job: JobView): Html {
  return html`<form class="grade-form" data-action="answer">
    ${job.questions.map((question, index) => {
      const field = question.kind === "text"
        ? html`<textarea name="${question.id}" rows="4" required></textarea>`
        : question.kind === "confirm"
          ? html`<div class="grade-choice" role="radiogroup"><label><input type="radio" name="${question.id}" value="true" required> Yes</label><label><input type="radio" name="${question.id}" value="false"> No</label></div>`
          : question.kind === "multi"
            ? html`<div class="answer-options">${(question.options ?? []).map((option) => html`<label><input type="checkbox" name="${question.id}" value="${option.value}"${(Array.isArray(question.default) ? question.default : []).includes(option.value) ? html` checked` : ""}> <span>${option.label}</span></label>`)}</div>`
            : html`<div class="answer-options" role="radiogroup">${(question.options ?? []).map((option) => html`<label><input type="radio" name="${question.id}" value="${option.value}" required> <span>${option.label}</span></label>`)}</div>`;
      return html`<fieldset class="card grade" aria-labelledby="question-${String(index)}">
        <legend id="question-${String(index)}">${question.prompt}</legend>
        ${question.detail ? html`<pre class="grade-detail">${question.detail}</pre>` : ""}
        ${field}
        ${question.hint ? html`<span class="sub">${question.hint}</span>` : ""}
      </fieldset>`;
    })}
    <p class="form-error" role="alert" hidden></p>
    <p><button class="btn primary" type="submit">Send ${plural(job.questions.length, "answer")}</button></p>
  </form>`;
}

export async function sendAnswers(form: HTMLFormElement, job: JobView, ctx: Ctx): Promise<void> {
  const values = new FormData(form), error = form.querySelector<HTMLElement>(".form-error");
  const answers = Object.fromEntries(job.questions.flatMap((question): [string, string | string[] | boolean][] => {
    if (question.kind === "multi") return [[question.id, values.getAll(question.id).map(String)]];
    const value = values.get(question.id);
    if (value === null) return [];
    return [[question.id, question.kind === "confirm" ? value === "true" : String(value)]];
  }));
  try {
    await ctx.api.send("POST", `/api/runs/${encodeURIComponent(job.jobId)}/answers`, { answers });
  } catch (failure) {
    if (!(failure instanceof ApiError) || failure.status >= 500 || !error) throw failure;
    error.textContent = failure.message;
    error.hidden = false;
    return;
  }
  ctx.toast("Answers sent.");
  await ctx.refresh();
}

// Switch or keep: the person's decision on a run's proposed change, which the coding agent would otherwise send.
// Switching moves the task onto the pick; the code edit itself is the coding agent's, or a pull request's.
export const decisionButtons = (jobId: string): Html => html`<p class="task-actions" style="margin-top: 10px">
  <button class="btn primary" type="button" data-action="decide" data-job="${jobId}" data-approved="true">Switch</button>
  <button class="btn" type="button" data-action="decide" data-job="${jobId}" data-approved="false">Keep current model</button></p>`;

export async function decide(target: HTMLElement, ctx: Ctx): Promise<void> {
  const approved = target.dataset.approved === "true", jobId = target.dataset.job ?? "";
  const ok = await ctx.confirm(approved
    ? { title: "Switch to the recommended model?", body: "OpenMerit records your decision and measures the task on the new model from now on. When the task came from a repository the OpenMerit GitHub App can write to, it opens a pull request with the code edit; otherwise apply it yourself or ask your coding agent, which reads your decision.", confirm: "Switch" }
    : { title: "Keep the current model?", body: "OpenMerit records your decision. The task keeps its model and its watch.", confirm: "Keep" });
  if (!ok) return;
  await ctx.api.send("POST", `/api/runs/${encodeURIComponent(jobId)}/decision`, { approved });
  if (!approved) ctx.toast("Kept the current model.");
  else if (!(await openPullRequest(jobId, ctx))) ctx.toast("Switch recorded.");
  await ctx.refresh();
}

// Opens the switch's pull request as the OpenMerit GitHub App. False when there is none to open, which a switch does not
// need: no GitHub App key on this server, a task from no added repository, instructions-only guardrails, or no line to edit.
async function openPullRequest(jobId: string, ctx: Ctx): Promise<boolean> {
  try {
    // No toast: the refreshed Change card shows the approval and the open pull request where the person clicked, and a
    // toast would cover the models table below it.
    await ctx.api.send<{ pullRequest: PullRequest }>("POST", `/api/runs/${encodeURIComponent(jobId)}/pull-request`, {});
    return true;
  } catch (failure) {
    if (failure instanceof ApiError && (failure.status === 503 || (failure.status === 409 && /did not come from a repository|instructions only|no line to edit/.test(failure.message)))) return false;
    ctx.toast(`Switch recorded, but the pull request did not open: ${failure instanceof Error ? failure.message : String(failure)}`);
    return true;
  }
}

const again = () => html`<p style="margin-top: 10px"><button class="btn" type="button" data-action="rerun">Run again</button></p>`;

function live(job: JobView): Html {
  const progress = job.progress.planned ? `${job.progress.measured} of about ${job.progress.planned} measurements done` : `${plural(job.progress.measured, "measurement")} done`;
  const body = {
    queued: html`<span class="pill">Queued</span><p class="note">The run starts in a moment.</p>`,
    running: job.live ? measuring(job) : html`<span class="pill live">Evaluating</span><span class="sub">${job.phase.replace("_", " ")} · ${progress}</span><p class="note">Your coding agent gets the result on its next OpenMerit call, and this page shows the report.</p>`,
    needs_input: job.phase === "grading"
      ? html`<span class="pill warn">Waiting for your grades</span><p class="note">${plural(job.questions.length, "case")} to grade. <a href="/tasks/?task=${encodeURIComponent(job.taskId)}">Grade them on ${job.task}</a> or in your coding agent; the run continues once every case has a grade.</p>`
      : html`<span class="pill warn">Needs input</span><p class="note">${plural(job.questions.length, "question")}, such as a check of the test labels. <a href="/tasks/?task=${encodeURIComponent(job.taskId)}">Answer them on ${job.task}</a> or in your coding agent; the run continues once they are answered.</p>`,
    failed: html`<p>${job.error ?? "The run stopped before it could recommend a model."}</p>${again()}`,
    stopped: html`<p>The run was stopped${job.error ? `: ${job.error}` : "."}</p>${again()}`,
    done: html`<p>The run finished; its report is being saved. Reload in a moment.</p>`,
  }[job.status];
  return html`<div class="eyebrow" data-live="${job.jobId}" data-status="${job.status}"><a href="/">Runs</a><span>›</span><span>${job.jobId}</span><span>Started ${date(job.createdAt)}</span></div>
    <h1 class="title">${title(job)}</h1>
    <div class="card${job.status === "failed" ? " notice bad" : ""}" style="margin-top: 20px"${job.status === "failed" ? html` role="alert"` : ""}>${body}${job.notices.filter((notice) => notice !== job.error).map((notice) => html`<p class="note">${notice}</p>`)}</div>
    ${job.provisional ? html`<section aria-labelledby="provisional"><h2 id="provisional">Provisional Pick</h2><div class="card"><p>${model(job.provisional.model)} on ${endpointName(job.provisional.endpoint)}${job.provisional.estCostPerCallUsd !== null ? html` · about ${per1k(job.provisional.estCostPerCallUsd)} per 1,000 calls` : ""}</p><p class="note">${job.provisional.reason} Chosen from the catalogue before measuring.</p></div></section>` : ""}
`;
}

function verdict(item: MeasuredModel, pick: string | null, near: boolean): Html {
  if (item.role === "baseline") return html`<span class="pill tag">In use now</span>`;
  if (near) return html`<span class="pill warn">Near miss</span>`;
  if (item.model === pick) return html`<span class="pill good">Picked</span>`;
  if (item.status === "unavailable") return html`<span class="pill warn">Unavailable</span>`;
  if (item.status === "screened_out") return html`<span class="pill">Screened out</span>`;
  return item.qualified ? html`<span class="pill good">Qualifies</span>` : html`<span class="pill bad">Below the bar</span>`;
}

function pickCard(report: Report): Html {
  const pick = report.pick, base = report.baseline;
  if (!pick) return base
    ? html`<div class="card"><div class="pick-head"><span class="pick-model">${model(base.model)}</span><span class="pill tag">In use now</span></div><span class="sub">${endpointName(base.endpoint)}</span>
        <div class="stats"><div class="stat"><b>${base.passes}/${base.total}</b><span>${report.production ? "as good when sent again" : "cases passed"}</span></div><div class="stat"><b>${per1k(base.costPerCallUsd)}</b><span>per 1,000 calls</span></div>${report.production ? "" : html`<div class="stat"><b>${seconds(base.latencyMs)}</b><span>mean latency</span></div>`}</div></div>`
    : html`<div class="card"><p>${verdicts[report.status]}</p></div>`;
  const measured = report.candidates.find((item) => item.model === pick.model && item.endpoint === pick.endpoint);
  const vs = (value: string): Html => (base ? html`<br>${modelName(base.model)}: ${value}` : html``);
  return html`<div class="card">
        <div class="pick-head"><span class="pick-model">${model(pick.model)}</span><span class="pill good">${report.kind === "try" ? "Try this model" : "Recommended"}</span></div>
        <span class="sub">${endpointName(pick.endpoint)} · <code>${pick.endpointModel}</code></span>
        <div class="stats">
          <div class="stat"><b>${pick.passes}/${pick.total}</b><span>${report.production ? "production calls as good" : "cases passed"}${vs(base ? `${base.passes}/${base.total}` : "–")}</span></div>
          <div class="stat"><b>${per1k(pick.costPerCallUsd)}</b><span>per 1,000 calls${vs(per1k(base?.costPerCallUsd ?? null))}</span></div>
          ${report.production ? "" : html`<div class="stat"><b>${seconds(measured?.latencyMs ?? null)}</b><span>mean latency${vs(seconds(base?.latencyMs ?? null))}</span></div>`}
        </div>
        ${pick.savingPerCallUsd && pick.savingPerCallUsd > 0 ? html`<p class="note">It saves about ${per1k(pick.savingPerCallUsd)} per 1,000 calls${pick.paybackCalls ? `, so this run's cost is repaid after about ${pick.paybackCalls.toLocaleString("en-US")} calls` : ""}.</p>` : ""}
        ${report.grading?.bar === "criteria" && report.grading.summary ? html`<p class="note">${report.grading.summary}</p>` : ""}
        ${report.kind === "try" ? html`<p class="note">It is the first model OpenMerit tried that did as well as ${base ? modelName(base.model) : "the model in use now"}, not necessarily the cheapest that could. Run the task again to search every model.</p>` : ""}
      </div>`;
}

// Try this model's before and after: each case's input, the answer of the model in use now and the cheaper model's side by
// side, each marked with the judge's grade and, where the person graded it, theirs. Cases where the two differ come first;
// those where both passed and nobody graded them fold away.
function beforeAndAfter(report: Report): Html {
  const compared = report.comparison;
  if (!compared?.rows.length) return html``;
  const passed = (key: "current" | "candidate") => compared.rows.filter((row) => row[key].pass).length;
  const quiet = (row: (typeof compared.rows)[number]) => row.current.pass && row.candidate.pass && !row.current.graded && !row.candidate.graded;
  const marks = (side: ComparedAnswer) => html`<span class="pill ${side.pass ? "good" : "bad"}">Judge: ${side.pass ? "passed" : "failed"}</span>${side.graded ? html` <span class="pill ${side.graded === "good" ? "good" : "bad"}">You: ${side.graded === "good" ? "right" : "wrong"}</span>` : ""}`;
  const row = (item: (typeof compared.rows)[number]) => html`<div class="compare-row">
      <span class="sub">${item.kind} case ${item.caseId}</span>
      <pre class="grade-detail">${item.input}</pre>
      <div class="grade-pair">${([["Before", compared.current, item.current], ["After", compared.candidate, item.candidate]] as const).map(([label, name, side]) => html`<div class="grade-side">
        <span class="sub">${label}: ${modelName(name)}</span><div class="compare-marks">${marks(side)}</div>
        <pre class="grade-detail">${side.output || "(no text)"}</pre>${side.reason && !side.pass ? html`<p class="note">${side.reason}</p>` : ""}
      </div>`)}</div>
    </div>`;
  const shown = compared.rows.filter((item) => !quiet(item)), folded = compared.rows.filter(quiet);
  return html`<section aria-labelledby="before-after">
      <h2 id="before-after">Before and After</h2>
      <div class="card">
        <p>${modelName(compared.current)} passed ${passed("current")} of ${compared.rows.length} cases, ${modelName(compared.candidate)} ${passed("candidate")}.${report.agreement ? ` The judge agreed with your grades on ${report.agreement.agreed} of ${report.agreement.total} answers.` : ""}</p>
        ${shown.map(row)}
        ${folded.length ? html`<details class="compare-more"><summary>${plural(folded.length, "more case")} where both passed</summary>${folded.map(row)}</details>` : ""}
      </div>
    </section>`;
}

// How far the verdict can be trusted, and what limits it; older reports and runs without a verdict have none.
function confidence(report: Report): Html {
  const found = report.confidence;
  if (!found) return html``;
  const pill = { high: "good", medium: "warn", low: "bad" }[found.level], label = { high: "High", medium: "Medium", low: "Low" }[found.level];
  return html`<section aria-labelledby="confidence">
      <h2 id="confidence">How Much to Trust It</h2>
      <div class="card"><p><span class="pill ${pill}">${label} confidence</span></p>
        ${found.reasons.length ? found.reasons.map((reason) => html`<p class="note">${prose(reason)}</p>`) : html`<p class="note">It rests on real cases, graded by your own eval, expected answers or a judge a person checked.</p>`}
        ${found.next ? html`<p style="margin-top: 10px">${found.next}</p>` : ""}</div>
    </section>`;
}

// The button that fixes a notice: rerun, raise the budget and rerun, open the page that fixes it, or copy
// what the coding agent should do, for the fixes only it can make. data-fix is the fix's index.
function fixButton(fix: Fix, index: number): Html {
  switch (fix.kind) {
    case "raise_budget": return html`<button class="btn" type="button" data-action="fix" data-fix="${String(index)}">Raise budget to ${usd(fix.budgetUsd)} and rerun</button>`;
    case "rerun": return html`<button class="btn" type="button" data-action="fix" data-fix="${String(index)}">Run again</button>`;
    case "open": return html`<a class="btn" href="${fix.path}">${fix.label}</a>`;
    case "ask_agent": return html`<button class="btn" type="button" data-action="fix" data-fix="${String(index)}">Copy prompt for your agent</button>`;
  }
}

// The cloud app's notices that only describe the search's routine bookkeeping. Every other
// notice, such as a budget stop, challengers left unmeasured or an agent-eval warning, changes
// how to read the result and is shown under Notes.
const routine = [/catalogue models? without an ECI left out/, /no capability index, so .* measured as challengers/];
export const notes = (notices: string[]): string[] => notices.filter((notice) => !routine.some((pattern) => pattern.test(notice)));

/** The cloud app's sentences mark model IDs and code with backticks, as in its Markdown report. */
const prose = (text: string): Html[] => text.split("`").map((part, index) => (index % 2 ? html`<code>${part}</code>` : html`${part}`));

function change(report: Report): Html {
  const { edits, instructions } = report.edit;
  if (report.status === "baseline_failed") return html`<div><h2>Change</h2><p class="note">No code change: no model was compared with the one in use now. The notes say why.</p></div>`;
  if (!edits.length && !instructions) return html`<div><h2>Change</h2><p class="note">No code change: keep the model in use now.</p></div>`;
  return html`<div>
        <h2>Change</h2>
        ${edits.map((edit) => html`<div class="diff" role="img" aria-label="Code change in ${edit.file}" style="margin-bottom: 10px">
          <div class="file">${edit.file}:${edit.line}</div>
          <div class="del">- ${edit.before}</div>
          <div class="add">+ ${edit.after}</div>
        </div>`)}
        ${instructions ? html`<div class="card notice"><p>${prose(instructions)}</p></div>` : ""}
        ${report.decision ? html`<p style="margin-top: 10px"><span class="pill ${report.decision.decision === "approved" ? "good" : "tag"}">${report.decision.decision === "approved" ? "Approved" : "Declined"}</span> <span class="sub">${decisionText(report.decision)}</span></p>${pullRequestLine(report)}`
          : report.approval ? html`<p class="note">Decide here or in your coding agent. Switching records the new model for the task; your coding agent, or you, applies the code edit.</p>${decisionButtons(report.jobId)}` : html`<p class="note">Your coding agent received this change with the result.</p>`}
      </div>`;
}

// The approved switch's pull request: a link with its state, or the button that opens it (again) with GitHub's reason.
function pullRequestLine(report: Report): Html {
  const state = report.pullRequest;
  if (!state) return html``;
  if (state.pr) {
    const label = { open: "Open", merged: "Merged", closed: "Closed" }[state.pr.state];
    return html`<p class="note"><span class="pill ${state.pr.state === "merged" ? "good" : "tag"}">${label}</span> <a href="${state.pr.url}" target="_blank" rel="noopener">Pull request #${state.pr.number}</a> applies this change.</p>`;
  }
  return html`<p class="note">${state.error ? html`${state.error} ` : "No pull request applies this change. Unless your coding agent already applied it, OpenMerit can open one. "}<button class="btn" type="button" data-action="pullRequest">Open a pull request</button></p>`;
}

// The failed run's card: why the current model could not run, and the button that starts the task again.
function failedRun(data: Report, admin: boolean): Html {
  const why = (data.fixes ?? []).find((fix) => fix.kind === "rerun")?.notice ?? notes(data.notices).at(-1) ?? verdicts.baseline_failed;
  const button = admin ? html`<p style="margin-top: 10px"><button class="btn" type="button" data-action="rerun">Run again</button></p>` : "";
  return html`<div class="card notice bad" role="alert" style="margin-top: 20px"><p>The run did not finish: ${prose(why)}</p><p class="note">Nothing was compared, so this is no verdict on the model in use now.</p>${button}</div>`;
}

const VERDICT_TEXT: Record<ProductionVerdict, string> = {
  better: "better than production's", worse: "worse than production's, in both orders", contested: "contested: the verdict followed the order",
  same: "as good as production's", unjudged: "not judged", failed: "no answer",
};

// A run on stored production calls: what it read, how each cheaper model did against the current model's own rerun,
// how the judge compared with the person, and the calls it did not find the same, with the candidate's answer.
function production(data: Report, run: Production): Html {
  const current = data.baseline ? modelName(data.baseline.model) : "the model in use now";
  const judges = [...new Set(run.trials.map((trial) => modelName(trial.judge)))];
  const calibration = run.calibration;
  const differing = run.trials.flatMap((trial) => trial.verdicts.filter((item) => item.verdict !== "same" && item.verdict !== "unjudged").map((item) => ({ trial, item })));
  return html`<section aria-labelledby="production">
    <h2 id="production">Measured on Your Production Calls</h2>
    <div class="stack">
    <div class="card">
      <p class="note">OpenMerit sent ${plural(run.replayable, "stored call")} of this task to cheaper models, one at a time, and ${judges.length ? `had ${judges.join(" and ")}` : "had a judge"} compare each answer with the one production gave, shown both ways round. A model qualifies when it loses no more calls than ${current} lost when sent them again.${run.multiCall || run.refused ? ` ${[run.refused ? `${plural(run.refused, "call")} could not be sent again` : "", run.multiCall ? `${plural(run.multiCall, "run")} of more than one call ${run.multiCall === 1 ? "was" : "were"} left out` : ""].filter(Boolean).join("; ")}.` : ""}</p>
      ${calibration ? html`<p class="note">${calibration.source === "this_run"
        ? `You graded ${plural(calibration.agreement.total, "call")} without knowing which answer was which. The judge agreed with you on ${calibration.agreement.agreed}.`
        : `The judge${calibration.instructions ? `, reading ${plural(calibration.instructions, "note")} from your grades,` : ""} agreed with your earlier grades on ${calibration.agreement.agreed} of ${plural(calibration.agreement.total, "call")}.`}${calibration.missedOnPick ? ` You found the pick worse on ${plural(calibration.missedOnPick, "call")} it counted as no worse.` : ""}</p>` : ""}
    </div>
    <div class="tablewrap">
      <table>
        <thead><tr><th>Model</th><th>Round</th><th class="num">Lost</th><th class="num">${data.baseline ? `${modelName(data.baseline.model)} lost` : "Rerun lost"}</th><th>Verdicts</th><th>Result</th></tr></thead>
        <tbody>
          ${run.trials.map((trial) => html`<tr class="${data.pick && trial.model === data.pick.endpointModel ? "picked" : ""}">
            <td>${model(trial.model)}<span class="sub">judged by ${modelName(trial.judge)}</span></td>
            <td>${trial.stage === "screen" ? "Screen" : "Confirm"}<span class="sub">${plural(trial.counted, "call")}</span></td>
            <td class="num">${trial.losses}</td>
            <td class="num">${trial.floor}</td>
            <td>${Object.entries(trial.counts).map(([key, count]) => `${count} ${key}`).join(", ")}</td>
            <td>${trial.passed ? "Held up" : trial.losses > trial.floor ? "Lost more" : "Judge unsure"}</td>
          </tr>`)}
        </tbody>
      </table>
    </div>
    ${differing.length ? html`<details class="card">
      <summary>${plural(differing.length, "call")} the judge did not find the same</summary>
      ${differing.map(({ trial, item }) => html`<div class="row"><span>${model(trial.model)} on call <code>${item.inputId}</code><span class="sub">${VERDICT_TEXT[item.verdict]}${item.reason ? ` · ${item.reason}` : ""}</span>${item.answer ? html`<pre class="grade-detail">${item.answer}</pre>` : ""}</span></div>`)}
    </details>` : ""}
    </div>
  </section>`;
}

function report(data: Report, admin: boolean): Html {
  if (notRun(data)) {
    const shown = notes(data.notices).filter((notice) => !(data.fixes ?? []).some((fix) => fix.kind === "rerun" && fix.notice === notice));
    return html`<div class="eyebrow"><a href="/">Runs</a><span>›</span><span>${data.jobId}</span><span>Started ${date(data.createdAt)}</span></div>
    <h1 class="title">${title(data)}</h1>
    ${failedRun(data, admin)}
    ${shown.length ? html`<section aria-labelledby="notes"><h2 id="notes">Notes</h2><div class="card">${shown.map((notice) => html`<div class="row note-row"><span>${prose(notice)}</span></div>`)}</div></section>` : ""}`;
  }
  const models = [data.baseline, ...data.candidates].filter((item): item is MeasuredModel => item !== null);
  const pick = data.pick?.model ?? null;
  const from = Object.entries(data.guardrails.from);
  const misses = data.nearMisses ?? [];
  const shown = notes(data.notices);
  const near = (item: MeasuredModel) => item.role === "candidate" && misses.some((miss) => miss.model === item.model && miss.endpoint === item.endpoint);
  return html`<div class="eyebrow"><a href="/">Runs</a><span>›</span><span>${data.jobId}</span><span>Measured ${date(data.createdAt)}</span></div>
    <h1 class="title">${title(data)}</h1>
    ${beforeAndAfter(data)}
    <div class="pick">${pickCard(data)}${change(data)}</div>
    ${confidence(data)}

    ${models.length ? html`<section aria-labelledby="compare">
      <h2 id="compare">Models Compared</h2>
      <div class="tablewrap">
        <table>
          <thead><tr><th>Model</th><th class="num">Passed</th><th class="num">Per 1,000 calls</th>${data.production ? "" : html`<th class="num">Latency</th>`}<th>Result</th></tr></thead>
          <tbody>
            ${models.map((item) => html`<tr class="${item.role === "baseline" ? "current" : item.model === pick ? "picked" : ""}">
              <td>${model(item.model)}<span class="sub">${endpointName(item.endpoint)}${item.funding === "customer" ? " · your key" : ""}${item.inCatalogue ? "" : " · placed by measurement only"}${item.note ? ` · ${item.note}` : ""}</span></td>
              <td class="num">${item.status === "unavailable" ? "–" : `${item.passes}/${item.total}`}</td>
              <td class="num">${per1k(item.costPerCallUsd)}${item.costIsEstimate && item.costPerCallUsd !== null ? html`<span class="sub">estimate</span>` : ""}</td>
              ${data.production ? "" : html`<td class="num">${seconds(item.latencyMs)}</td>`}
              <td>${verdict(item, pick, near(item))}</td>
            </tr>`)}
          </tbody>
        </table>
      </div>
    </section>` : ""}

    ${data.production ? production(data, data.production) : ""}

    ${misses.length && data.baseline ? html`<section aria-labelledby="near-misses">
      <h2 id="near-misses">Near Misses</h2>
      <div class="card">
        <p>${plural(misses.length, "model")} missed ${modelName(data.baseline.model)}'s ${data.baseline.passes}/${data.baseline.total} by at most one case per run, so ${misses.length === 1 ? "it does" : "they do"} not qualify. A rerun may place ${misses.length === 1 ? "it" : "them"} either side of the bar.</p>
        ${misses.map((item) => html`<div class="row"><span>${model(item.model)}<span class="sub">${endpointName(item.endpoint)} · ${item.passes}/${item.total} passed · ${per1k(item.costPerCallUsd)} per 1,000 calls${item.cheaperThanCurrent === true ? " · cheaper than now" : item.cheaperThanCurrent === false ? " · not cheaper than now" : ""}</span></span></div>`)}
      </div>
    </section>` : ""}

    ${data.failedCases?.length && data.baseline ? html`<section aria-labelledby="failed-cases">
      <h2 id="failed-cases">Cases ${modelName(data.baseline.model)} Failed</h2>
      <div class="card">
        ${(data.baselineByKind?.length ?? 0) > 1 ? html`<p class="note">Passed by kind of case: ${data.baselineByKind!.map((rate) => `${rate.kind} ${rate.passes}/${rate.total}`).join(", ")}.</p>` : ""}
        ${data.failedCases.map((item) => html`<div class="row"><span>${item.caseId}<span class="sub">${item.kind} · ${item.reason}</span></span></div>`)}
      </div>
    </section>` : ""}

    ${data.grading ? html`<section aria-labelledby="grading">
      <h2 id="grading">Your Grades</h2>
      <div class="card"><p>${data.grading.accepted ? `You accepted the eval${data.grading.rounds ? ` after ${plural(data.grading.rounds, "round")} of grading` : ""}.` : "You did not accept the eval."}${data.grading.bar === "criteria" ? ` ${data.grading.barSet ? `In round ${data.grading.barSet.round} you graded the answer${data.grading.barSet.cases.length === 1 ? "" : "s"} of the model in use now to ${data.grading.barSet.cases.join(", ")} as wrong, so every` : "Every"} model was measured against the eval's checks, and the cheapest that meets them is recommended, even when it costs more.` : ""}</p>
        ${data.grading.bar === "criteria" && data.grading.summary && !data.pick ? html`<p class="note">${data.grading.summary}</p>` : ""}</div>
    </section>` : ""}

    ${data.basedOn?.length ? html`<section aria-labelledby="based-on">
      <h2 id="based-on">Based On</h2>
      <div class="card">${data.basedOn.map((line) => html`<p class="note">${prose(line)}</p>`)}</div>
    </section>` : ""}

    ${data.agentEval ? html`<section aria-labelledby="agent-eval">
      <h2 id="agent-eval">Agent Eval</h2>
      <div class="card">${data.agentEval.status === "missing"
        ? html`<p>${data.agentEval.warning ?? "The agent has no eval, so the switch was not checked against it."}</p>`
        : html`<p>${data.agentEval.passed ? "Passed" : "Failed"}${data.agentEval.baseline ? `: with its current models the agent passed ${data.agentEval.baseline.passes}/${data.agentEval.baseline.total}` : ""}.</p>${data.agentEval.tried.map((item) => html`<p class="sub">${modelName(item.model)}: ${item.passes}/${item.total} · ${item.passed ? "passed" : "failed"}</p>`)}`}</div>
    </section>` : ""}

    ${from.length || data.guardrails.rejected.length ? html`<section aria-labelledby="rules">
      <h2 id="rules">Guardrails</h2>
      <div class="card">
        ${from.map(([key, level]) => html`<div class="row"><span><span class="pill tag">${level}</span> <code>${key}</code></span><span>${show(key, (data.guardrails.effective as Record<string, unknown>)[key])}</span></div>`)}
        ${data.guardrails.rejected.map((item) => html`<p class="note">Not applied: <code>${item.key}</code> at the ${item.level} level, which ${item.reason}.</p>`)}
      </div>
    </section>` : ""}

    ${shown.length ? html`<section aria-labelledby="notes">
      <h2 id="notes">Notes</h2>
      <div class="card">${shown.map((notice) => {
        const index = (data.fixes ?? []).findIndex((fix) => fix.notice === notice);
        return html`<div class="row note-row"><span>${prose(notice)}</span>${index >= 0 ? fixButton(data.fixes![index]!, index) : ""}</div>`;
      })}</div>
    </section>` : ""}`;
}

export const runView: View<Data> = {
  async load({ api, id }) {
    // The endpoints name each endpoint ID's provider; the report still shows without them. A run is
    // asked for again while the cloud app wakes after a deploy, as Connections does.
    const [data, endpoints] = await Promise.all([retried(() => api.get<Data>(`/api/runs/${encodeURIComponent(id ?? "")}`)), api.get<Endpoint[]>("/api/endpoints").catch((): Endpoint[] => [])]);
    setEndpoints(endpoints);
    // An approved switch with lines to edit: its pull request, which GitHub keeps. A server without the GitHub App (503) or a
    // task from no added repository (409) has none to show; any other refusal is shown, with the button to try again.
    if (!isLive(data) && data.decision?.decision === "approved" && data.edit.edits.length) {
      const found = await api.get<{ pullRequest: PullRequest | null }>(`/api/runs/${encodeURIComponent(data.jobId)}/pull-request`)
        .then((got): PullRequestState => ({ pr: got.pullRequest, error: null }))
        .catch((failure: unknown): PullRequestState | undefined => (failure instanceof ApiError && (failure.status === 503 || failure.status === 409) ? undefined : { pr: null, error: failure instanceof Error ? failure.message : String(failure) }));
      if (found) data.pullRequest = found;
    }
    return data;
  },
  title,
  render: (data, { me }) => (isLive(data) ? live(data) : report(data, me.role === "admin")),
  actions: {
    async decide(target, _data, ctx) {
      await decide(target, ctx);
    },
    async pullRequest(_target, data, ctx) {
      if (isLive(data)) return;
      await openPullRequest(data.jobId, ctx);
      await ctx.refresh();
    },
    // Run again, or raise the task's budget per job and run again: both spend, so both confirm first.
    async rerun(_target, data, ctx) {
      await rerun(data, null, ctx);
    },
    async fix(target, data, ctx) {
      const fix = isLive(data) ? undefined : data.fixes?.[Number(target.dataset.fix)];
      if (!fix) return;
      if (fix.kind === "ask_agent") {
        await navigator.clipboard.writeText(fix.prompt);
        return ctx.toast("Copied. Paste it into your coding agent.");
      }
      if (fix.kind === "raise_budget" || fix.kind === "rerun") await rerun(data, fix.kind === "raise_budget" ? fix.budgetUsd : null, ctx);
    },
  },
};

async function rerun(data: Data, budgetUsd: number | null, ctx: Ctx): Promise<void> {
  const now = isLive(data) ? undefined : data.guardrails.effective.budgetUsd;
  const ok = await ctx.confirm(budgetUsd === null
    ? { title: "Run again", body: `Runs ${data.task} again on the bundle its coding agent last sent. It counts as one evaluation on your plan.`, confirm: "Run again" }
    : { title: "Raise the budget and run again", body: `Sets ${data.task}'s budget per job to ${usd(budgetUsd)}${now === undefined ? "" : `, up from ${usd(now)}`}, then runs it again. The run spends up to ${usd(budgetUsd)} on model calls and counts as one evaluation on your plan.`, confirm: "Raise and run again" });
  if (!ok) return;
  const started = await ctx.api.send<{ jobId: string }>("POST", `/api/runs/${encodeURIComponent(data.jobId)}/rerun`, budgetUsd === null ? {} : { budgetUsd });
  ctx.go(`/r/${started.jobId}/`);
}
