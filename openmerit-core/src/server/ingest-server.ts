// The ingest process: the trace endpoint (/api/otlp/v1/traces) and feedback (/api/feedback) on their own,
// so a burst of traces does not slow jobs, MCP or the web app, and ingest can run as several copies behind
// a load balancer that sends those two paths here. It holds no state of its own: every copy writes to the
// Postgres OPENMERIT_CAPTURE_DATABASE_URL names, which the app's server also reads, and the app's server
// keeps syncing imports and expiring old traces. PGlite lives inside one process, so it cannot be shared.
// Run it with `openmerit server ingest`, or `node ingest-server.ts` (dist/server/ingest-server.js installed).
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { loadConfig, type Config } from "./config.ts";
import { serve, type Handler } from "./http.ts";
import { handleFeedback, handleOtlp, MAX_OTLP_BYTES, tracesFrom, type OpenTraces } from "./ingest.ts";
import { traceLimits, type TraceLimits } from "./trace-limits.ts";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The ingest routes, and /health, which a load balancer checks. Any other path is not here. */
export function ingestHandler(traces: OpenTraces, limits: TraceLimits): Handler {
  return async request => {
    const path = new URL(request.url).pathname;
    try {
      if (path === "/health") return json(200, { ok: true, role: "ingest" });
      if (path === "/api/otlp/v1/traces") return await handleOtlp(request, traces, limits);
      if (path === "/api/feedback") return await handleFeedback(request, traces, limits);
      return json(404, { error: "This is OpenMerit's ingest process: it takes only /api/otlp/v1/traces and /api/feedback." });
    } catch (error) {
      console.error(`${request.method} ${path} failed:`, error);
      return json(500, { error: "OpenMerit hit an internal error. Try again." });
    }
  };
}

/** Starts the ingest process on `config.port`; throws when the configuration names no shared Postgres. */
export async function startIngest(config: Config): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  if (!config.traces || !("databaseUrl" in config.traces)) {
    throw new Error("The ingest process writes to a Postgres the app's server also reads: set OPENMERIT_CAPTURE_DATABASE_URL on both. Without one, the app's server takes traces itself.");
  }
  const traces = tracesFrom(config, { upkeep: false });
  if (!traces) throw new Error("The configuration names no trace store.");
  // Opened now, so a wrong URL or a database that is down shows at start, not on the first export.
  const open = await traces();
  const server = await serve(ingestHandler(traces, traceLimits(config)), config.port, config.host, MAX_OTLP_BYTES);
  // Requests under way finish, for up to ten seconds, so one stalled upload cannot hold a stop; then the database closes.
  const close = async () => {
    const closed = new Promise<void>(resolve => server.close(() => resolve()));
    server.closeIdleConnections();
    const deadline = setTimeout(() => server.closeAllConnections(), 10_000);
    await closed;
    clearTimeout(deadline);
    await open.store.close();
  };
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close };
}

if (import.meta.main) {
  const config = loadConfig();
  try {
    const { close } = await startIngest(config);
    console.log(`OpenMerit ingest on ${config.host ?? ""}:${config.port}`);
    // A container stops with SIGTERM, a terminal with Ctrl-C, which may arrive twice (to this process and from
    // `openmerit server ingest`): the first stops it, and later ones wait for that.
    let stopping = false;
    for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      close().then(() => process.exit(0), () => process.exit(1));
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
