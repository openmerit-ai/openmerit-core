// A job on a task's stored production calls, end to end on a self-hosted server: calls sent to the OTLP endpoint
// as an application's instrumentation sends them, then openmerit_recommend, which measures cheaper models on
// those calls with the selection method instead of writing an eval. Every model, the judge included, is the fake.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SpanStatusCode } from "@opentelemetry/api";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { bundle, caller, catalogue, fakeModels, LOCAL_TOKEN, startApp, stop, TICKETS, waitFor, writerCalls, type App } from "./helpers.ts";

/** `count` single calls of `task`, each in its own run, on the bundle's tickets; production answered each with its queue, capitalized and with a full stop. */
async function send(app: App, key: string, task: string, count: number): Promise<void> {
  const exporter = new InMemorySpanExporter(), provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  const tickets = Object.entries(TICKETS);
  for (let at = 0; at < count; at += 1) {
    const [ticket, queue] = tickets[at % tickets.length]!;
    const span = provider.getTracer("app").startSpan("chat gpt-5.4", { attributes: {
      "gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai", "gen_ai.request.model": "gpt-5.4", "openmerit.task": task,
      "gen_ai.system_instructions": JSON.stringify([{ type: "text", content: "You route support tickets." }]),
      "gen_ai.input.messages": JSON.stringify([{ role: "user", parts: [{ type: "text", content: `Ticket: ${ticket} (#${at})` }] }]),
      "gen_ai.output.messages": JSON.stringify([{ role: "assistant", parts: [{ type: "text", content: `${queue[0]!.toUpperCase()}${queue.slice(1)}.` }], finish_reason: "stop" }]),
    } });
    span.setStatus({ code: SpanStatusCode.OK });
    span.end();
  }
  await provider.forceFlush();
  const response = await fetch(`${app.url}/api/otlp/v1/traces`, { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: Buffer.from(JsonTraceSerializer.serializeRequest(exporter.getFinishedSpans())!) });
  assert.equal(response.status, 200, await response.text());
}

type Trial = { model: string; stage: string; judge: string; passed: boolean; losses: number; floor: number; counted: number; counts: Record<string, number> };
type Production = { method: string; runs: number; replayable: number; trials: Trial[] };
type Done = { status: string; notices: string[]; result: { status: string; reason: string; pick: { model: string; total: number; passes: number; savingPerCallUsd: number | null } | null; baseline: { model: string; total: number }; basedOn: string[]; edit: { edits: { after: string }[] }; production?: Production } };

test("a task with enough stored production calls is measured on them, with no eval written, and one with too few is measured on an eval", async () => {
  const models = await fakeModels();
  const app = await startApp({ models, env: { OPENMERIT_MODE: "self-hosted" } });
  try {
    const agent = caller(app, LOCAL_TOKEN);
    const key = (await agent.tool("openmerit_ingest_key", { name: "support-bot" })).data.key as string;
    await send(app, key, "ticket classifier", 30);
    await send(app, key, "ticket router", 5);

    const started = await agent.tool("openmerit_recommend", { bundle: bundle(), environment: "acme/support" });
    assert.equal(started.isError, false, started.text);
    const done = (await waitFor(() => agent.tool("openmerit_result", { job_id: started.data.job_id }), value => ["done", "failed", "stopped"].includes(String(value.data.status)), 180_000)).data as unknown as Done;
    const { result } = done;
    assert.equal(done.status, "done", JSON.stringify(done.notices));
    assert.equal(result.status, "picked", result.reason);
    assert.equal(writerCalls(models).length, 0, "no case was written: the stored calls are the cases");

    // The first candidate tried is the cheapest the catalogue rates as capable as gpt-5.4, which the fake answers right.
    const production = result.production!;
    assert.deepEqual([production.method, production.runs, production.replayable], ["pairwise-judge-v1", 30, 30]);
    const current = catalogue.models.find(item => item.id === "openai/gpt-5.4")!;
    const pick = catalogue.models.find(item => item.id === result.pick!.model)!;
    assert.ok(pick.eci! >= current.eci!, `${pick.id} is rated as capable as gpt-5.4`);
    assert.ok(result.pick!.savingPerCallUsd! > 0);
    // 15 calls screened, then the 15 unseen; production's "Billing." differs from a candidate's "billing", so each went to the judge, in both orders, and came out the same.
    assert.deepEqual(production.trials.map(trial => [trial.model, trial.stage, trial.passed, trial.counted, trial.losses, trial.floor, trial.counts]),
      [[result.pick!.model, "screen", true, 15, 0, 0, { same: 15 }], [result.pick!.model, "confirm", true, 15, 0, 0, { same: 15 }]]);
    assert.ok(production.trials.every(trial => !trial.judge.startsWith("openai/")), "the judge is from neither compared family");
    assert.ok(models.calls.filter(call => call.ticket === "judge").length >= 4 * 30, "every candidate answer and every rerun was judged twice");
    assert.deepEqual([result.pick!.passes, result.pick!.total, result.baseline.total], [30, 30, 30]);
    assert.match(result.reason, /sent 30 of your stored production calls, it lost 0 to production's answers/);
    assert.match(result.basedOn.join("\n"), /30 stored production calls of this task/);
    assert.equal(result.edit.edits.length, 1, "the code edit is proposed as for a run on an eval");

    // Five stored calls are too few: the run writes an eval and asks for its label check, and says why.
    const few = await agent.tool("openmerit_recommend", { bundle: bundle("ticket router"), environment: "acme/support" });
    const waiting = (await waitFor(() => agent.tool("openmerit_result", { job_id: few.data.job_id }), value => value.data.status === "needs_input")).data as unknown as Done;
    assert.ok(waiting.notices.some(notice => /has 5 runs of this task, 5 of them single calls .* needs 25, so this run measured on an eval/.test(notice)), JSON.stringify(waiting.notices));
  } finally { await stop(app); await models.close(); }
});
