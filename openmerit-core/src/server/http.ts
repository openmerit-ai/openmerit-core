// A fetch-style handler served on node:http, for the app (app.ts) and the ingest process (ingest-server.ts).
// It loads nothing else, so the ingest process starts without the Rivet registry and its actors.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type Handler = (request: Request) => Promise<Response>;

/**
 * Serves `handler` on `port`. Each request's body is read whole before the handler sees it. With
 * `maxBytes`, a larger body is answered 413 without being kept, once it has been read and dropped: an
 * answer sent while the client is still uploading reaches it as a reset connection, which OTLP exporters
 * would retry. A client that disconnects, or a handler that throws, ends only its own request.
 */
export function serve(handler: Handler, port: number, host?: string, maxBytes?: number): Promise<Server> {
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    // Node destroys the request once its body has been read, so this marks whether the client left mid-upload.
    let read = false;
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += (chunk as Buffer).length;
        if (maxBytes === undefined || size <= maxBytes) chunks.push(chunk as Buffer);
      }
      read = true;
      if (maxBytes !== undefined && size > maxBytes) {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: `A request may hold at most ${maxBytes / 1024 / 1024} MB.` }));
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      const method = req.method ?? "GET";
      const request = new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, { method, headers, ...(method === "GET" || method === "HEAD" ? {} : { body: Buffer.concat(chunks) }) });
      const response = await handler(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (error) {
      // Unanswered, an error here would end the process. A client that left mid-upload needs no answer.
      if (!read) { res.destroy(); return; }
      console.error(`${req.method} ${req.url} failed:`, error);
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "OpenMerit hit an internal error. Try again." }));
    }
  });
  return new Promise(resolve => server.listen(port, host, () => resolve(server)));
}
