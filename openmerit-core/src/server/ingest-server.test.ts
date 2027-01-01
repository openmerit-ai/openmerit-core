// The ingest process run as its own process, as `openmerit server ingest` and a container run it, against a
// Postgres: here a PGlite behind a socket, which takes one connection at a time, so the test and the
// process use the database in turn. No network beyond localhost.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { serve } from "./http.ts";
import { createIngestKey, opener } from "./ingest.ts";
import { notePlan } from "./trace-limits.ts";
import { postgres, type StoredCall } from "../traces/index.ts";

const freePort = async () => {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as { port: number };
  probe.close();
  return port;
};
const scope = { accountId: "account", projectId: "default" };
const span = (id: string) => ({
  traceId: "0af7651916cd43dd8448eb211c80319c", spanId: id, name: "chat gpt-5", startTimeUnixNano: `${Date.now()}000000`, endTimeUnixNano: `${Date.now() + 1000}000000`,
  attributes: Object.entries({ "gen_ai.operation.name": "chat", "gen_ai.provider.name": "openai", "gen_ai.request.model": "gpt-5", "openmerit.task": "support/triage" }).map(([key, value]) => ({ key, value: { stringValue: value } })),
});

test("the ingest process stores traces and feedback in the shared Postgres, takes nothing else, and stops cleanly", async () => {
  const behind = await PGlite.create(), socket = new PGLiteSocketServer({ db: behind, port: 0, host: "127.0.0.1" });
  await socket.start();
  const url = `postgres://postgres@${socket.getServerConn()}/postgres`;
  try {
    // The app's server makes the key and records the account's plan, which the process, hosted, reads; here a
    // store on the same database, closed before the process opens it.
    const app = await opener(() => postgres(url), null)();
    const { key } = await createIngestKey(app, scope, "app", "user");
    await notePlan(app.database, scope.accountId, true);
    await app.store.close();

    const port = await freePort(), base = `http://127.0.0.1:${port}`;
    const child = spawn(process.execPath, [fileURLToPath(new URL("./ingest-server.ts", import.meta.url))], {
      env: { ...process.env, OPENMERIT_CAPTURE_DATABASE_URL: url, PORT: String(port), OPENMERIT_HOST: "127.0.0.1", OPENMERIT_TELEMETRY: "0" }, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    try {
      for (let waited = 0; !(await fetch(`${base}/health`).then(response => response.ok, () => false)); waited += 100) {
        assert.ok(waited < 20_000 && child.exitCode === null, `the ingest process did not start: ${output}`);
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const auth = { authorization: `Bearer ${key}`, "content-type": "application/json" };
      assert.equal((await fetch(`${base}/api/otlp/v1/traces`, { method: "POST", headers: auth, body: JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span("b7ad6b7169203331")] }] }] }) })).status, 200);
      assert.deepEqual(await (await fetch(`${base}/api/feedback`, { method: "POST", headers: auth, body: JSON.stringify({ id: "f1", callId: "b7ad6b7169203331", kind: "explicit", name: "thumbs", value: true }) })).json(), { stored: 1, rejected: [] });
      assert.equal((await fetch(`${base}/mcp`, { method: "POST" })).status, 404, "the app's routes are not here");
      assert.equal((await fetch(`${base}/api/otlp/v1/traces`, { method: "POST", headers: auth, body: new Uint8Array(9 * 1024 * 1024) })).status, 413, "a body past 8 MB is refused");

      // An exporter that gives up partway through an upload ends only its own request.
      const dropped = connect(port, "127.0.0.1");
      await once(dropped, "connect");
      dropped.write(`POST /api/otlp/v1/traces HTTP/1.1\r\nhost: localhost\r\nauthorization: Bearer ${key}\r\ncontent-type: application/x-protobuf\r\ncontent-length: 1000\r\n\r\nabc`);
      await new Promise(resolve => setTimeout(resolve, 200));
      dropped.destroy();
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.ok((await fetch(`${base}/health`)).ok && child.exitCode === null, `it still runs after a client dropped its upload: ${output}`);

      child.kill("SIGTERM");
      const [code] = await once(child, "exit") as [number | null];
      assert.equal(code, 0, `it stops cleanly on SIGTERM: ${output}`);
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }

    // The socket takes one connection at a time and may still be closing the process's.
    let after: Awaited<ReturnType<ReturnType<typeof opener>>> | null = null;
    for (let tries = 0; !after; tries++) {
      try { after = await opener(() => postgres(url), null)(); } catch (error) { if (tries >= 20) throw error; await new Promise(resolve => setTimeout(resolve, 200)); }
    }
    try {
      assert.deepEqual((await after.store.calls(scope)).map(call => [call.id, (call as StoredCall).attributes["openmerit.task"]]), [["b7ad6b7169203331", "support/triage"]]);
      assert.deepEqual((await after.store.feedback(scope, { calls: ["b7ad6b7169203331"] })).map(item => item.id), ["f1"]);
    } finally { await after.store.close(); }
  } finally { await socket.stop(); await behind.close(); }
});

test("the ingest process refuses to start without a shared Postgres", async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./ingest-server.ts", import.meta.url))], {
    env: { ...process.env, OPENMERIT_CAPTURE_DATABASE_URL: "", OPENMERIT_MODE: "self-hosted", PORT: String(await freePort()) }, stdio: ["ignore", "ignore", "pipe"],
  });
  let error = "";
  child.stderr.on("data", chunk => { error += chunk; });
  const [code] = await once(child, "exit") as [number | null];
  assert.equal(code, 1);
  assert.match(error, /set OPENMERIT_CAPTURE_DATABASE_URL/);
});

test("a route that throws gets a 500 answer, not a reset connection", async () => {
  const server = await serve(async () => { throw new Error("route failed"); }, 0, "127.0.0.1", 1024);
  const { port } = server.address() as { port: number };
  const logged = console.error;
  console.error = () => {};
  try {
    for (const init of [{ method: "GET" }, { method: "POST", body: "{}" }]) assert.equal((await fetch(`http://127.0.0.1:${port}/`, init)).status, 500);
  } finally { console.error = logged; server.close(); }
});
