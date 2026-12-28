// Traces: connecting the project's applications so their real model calls reach OpenMerit. It makes and
// revokes ingest keys (/api/ingest-keys), shows the OTLP address and how to send to it, and counts the
// records that arrived (/api/traces), looking again every few seconds while the page is open.
import { ApiError, type IngestKey, type Me } from "../api.ts";
import { ago, html, plural, type Html } from "../html.ts";
import type { View } from "../view.ts";
import { header, serverOrigin } from "./common.ts";

// records is null where the server keeps no traces (503).
interface Data { keys: IngestKey[]; records: number | null }

// A key is shown once, right after it is made; the page keeps it until it is left or reloaded.
let revealed: (IngestKey & { key: string }) | null = null;
let countTimer: ReturnType<typeof setTimeout> | undefined;
// Each look counts every record the project holds, which grows to millions on a busy project. So the page
// looks only while it is visible, and every 30 seconds, except while the count is still small: no records
// yet, or a key made in the last 5 minutes, when the first calls are arriving.
const SLOW_POLL_MS = 30_000, FAST_POLL_MS = 3000, NEW_KEY_MS = 5 * 60_000;
export const pollDelay = (records: number, keys: IngestKey[], now = Date.now()): number =>
  records === 0 || keys.some((key) => now - Date.parse(key.createdAt) < NEW_KEY_MS) ? FAST_POLL_MS : SLOW_POLL_MS;

// As the server checks: on openmerit.ai, ingest keys need a plan Stripe says is active or trialing.
const paid = (me: Pick<Me, "mode" | "plan">): boolean => me.mode === "self-hosted" || me.plan.status === "active" || me.plan.status === "trialing";
const otlp = (): string => `${serverOrigin()}/api/otlp/v1/traces`;

function setup(key: string): Html {
  return html`<p class="sub" style="margin: 14px 0 6px">1. Give the application's OpenTelemetry exporter the address and key, where it keeps its secrets:</p>
        <div class="diff"><div>OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=${otlp()}</div><div>OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer ${key}"</div></div>
        <p class="sub" style="margin: 14px 0 6px">2. Name each model call's task, and record its prompt and answer. With the Vercel AI SDK:</p>
        <div class="diff"><div>generateText({</div><div>  model, prompt,</div><div>  experimental_telemetry: { isEnabled: true, recordInputs: true, recordOutputs: true,</div><div>    metadata: { "openmerit.task": "support/triage" } },</div><div>})</div></div>
        <p class="note">OpenLLMetry, OpenInference and the OpenTelemetry GenAI instrumentations work too, as does <code>@openmerit/capture</code> for OpenAI and Anthropic clients.</p>`;
}

export const tracesView: View<Data> = {
  async load({ api }) {
    const [keys, records] = await Promise.all([
      api.get<IngestKey[]>("/api/ingest-keys").catch((failure: unknown): IngestKey[] => { if (failure instanceof ApiError && failure.status === 503) return []; throw failure; }),
      api.get<{ calls: number }>("/api/traces").then((answer) => answer.calls, (failure: unknown) => { if (failure instanceof ApiError && failure.status === 503) return null; throw failure; }),
    ]);
    if (revealed && !keys.some((key) => key.id === revealed?.id)) revealed = null;
    return { keys, records };
  },
  bind(root, { api }, { keys, records }) {
    // While a key exists, the count looks again, so the first calls show as they arrive.
    clearTimeout(countTimer);
    if (records === null || !keys.length) return;
    let calls = records;
    const tick = async () => {
      if (!root.isConnected) return;
      if (document.visibilityState === "visible") {
        const next = await api.get<{ calls: number }>("/api/traces").then((answer) => answer.calls, () => null);
        const count = root.querySelector<HTMLElement>("[data-records]"), note = root.querySelector<HTMLElement>("[data-records-note]");
        if (next !== null && count && note) {
          calls = next;
          count.textContent = calls.toLocaleString("en-US");
          note.textContent = calls ? "Arriving now. Scout measures models on these calls." : "Waiting for the first call. It shows here a few seconds after the application sends it.";
        }
      }
      if (root.isConnected) countTimer = setTimeout(() => void tick(), pollDelay(calls, keys));
    };
    countTimer = setTimeout(() => void tick(), pollDelay(calls, keys));
  },
  render({ keys, records }, { me }) {
    const admin = me.role === "admin";
    if (records === null) {
      return html`${header(me, "Traces", "Send your application's model calls to OpenMerit, so Scout measures models on the calls it really makes.")}
    <div class="card notice warn" role="status"><p>This server keeps no traces. Its operator sets <code>OPENMERIT_CAPTURE_DATABASE_URL</code> to a Postgres database to turn them on.</p></div>`;
    }
    return html`${header(me, "Traces", "Send your application's model calls to OpenMerit, so Scout measures models on the calls it really makes, not only on test cases.", [plural(keys.length, "ingest key")])}
    <section aria-labelledby="received">
      <h2 id="received">Received</h2>
      <div class="card">
        <div class="row"><span><span class="big" data-records>${records.toLocaleString("en-US")}</span><span class="sub" data-records-note>${records ? "Model calls and tool executions stored for this project. Scout measures models on these calls." : keys.length ? "Waiting for the first call. It shows here a few seconds after the application sends it." : "No calls yet. Make an ingest key below, or ask your coding agent to connect the application."}</span></span><span class="sub" style="white-space: nowrap">Kept 90 days</span></div>
      </div>
    </section>
    <section aria-labelledby="agent">
      <h2 id="agent">Connect With Your Coding Agent</h2>
      <div class="card">
        <p>Ask the coding agent that has OpenMerit, in the application's repository:</p>
        <div class="diff"><div>Send this app's model calls to OpenMerit</div></div>
        <p class="note">It makes an ingest key, puts it with the app's secrets, adds the exporter and names each call's task, then checks that a call arrived. It can also import from Langfuse or Braintrust instead.</p>
      </div>
    </section>
    <section aria-labelledby="keys">
      <h2 id="keys">Ingest Keys</h2>
      ${paid(me) ? "" : html`<div class="card notice warn" role="status" style="margin: 0 0 24px"><p>Traces need an active plan. ${keys.length ? "Your keys stay listed, but OpenMerit refuses what they send. " : ""}<a href="/plan/">Choose a plan</a> to make a key.</p></div>`}
      ${revealed ? html`<div class="card" style="margin-bottom: 12px" data-revealed>
        <p><b>${revealed.name}</b>: copy this key now. OpenMerit keeps only its last four characters and never shows it again.</p>
        <div class="diff"><div>${revealed.key}</div></div>
        ${setup(revealed.key)}
      </div>` : ""}
      ${keys.length ? html`<div class="card">${keys.map((key) => html`<div class="row"><span>${key.name}<span class="sub">Ending ${key.last4} · made ${ago(key.createdAt)}</span></span>${admin ? html`<button class="btn danger" type="button" data-action="revoke" data-id="${key.id}" aria-label="Revoke ${key.name}">Revoke</button>` : html`<span class="sub">Admins revoke keys</span>`}</div>`)}</div>` : html`<div class="card"><p class="sub">No ingest keys yet.</p></div>`}
      <form class="card form" data-action="make" autocomplete="off" style="margin-top: 12px">
        <label>Key name
          <input name="name" type="text" required maxlength="100" spellcheck="false" placeholder="reputation-prod">
          <span class="sub">The app or environment that sends with it. Sends go to <code>${otlp()}</code>, up to 100,000 calls a day for the organization.</span>
        </label>
        <p class="form-error" role="alert" hidden></p>
        <p><button class="btn primary" type="submit"${paid(me) ? "" : html` disabled`}>Make key</button></p>
      </form>
    </section>`;
  },
  actions: {
    async make(form, _data, { api, refresh }) {
      if (!(form instanceof HTMLFormElement)) return;
      const error = form.querySelector<HTMLElement>(".form-error");
      try {
        revealed = await api.send<IngestKey & { key: string }>("POST", "/api/ingest-keys", { name: String(new FormData(form).get("name") ?? "").trim() });
      } catch (failure) {
        if (!(failure instanceof ApiError) || (failure.status !== 400 && failure.status !== 402) || !error) throw failure;
        error.textContent = failure.message;
        error.hidden = false;
        return;
      }
      await refresh();
    },
    async revoke(target, { keys }, { api, refresh, toast, confirm }) {
      const key = keys.find((item) => item.id === target.dataset.id);
      if (!key || !await confirm({ title: `Revoke ${key.name}?`, body: "OpenMerit refuses what the application sends with it from now on. The calls it already sent stay stored.", confirm: "Revoke key", danger: true })) return;
      await api.send("DELETE", `/api/ingest-keys/${key.id}`);
      if (revealed?.id === key.id) revealed = null;
      await refresh();
      toast(`${key.name} revoked.`);
    },
  },
};
