# @openmerit/capture

Records your application's model calls for [OpenMerit](https://openmerit.ai), so it can measure cheaper models on your real traffic. Wrap your OpenAI or Anthropic client once per task. Each call made through it is sent to your OpenMerit server in the background: the request and the answer as the provider sent them, the task, and the timing.

The package has no dependencies and adds about 4 KB to a minified, gzipped bundle. It runs in Node.js 20 and later, Bun, Deno and Cloudflare Workers. It never throws into your application, and it returns what the client returns, unchanged.

```sh
npm install @openmerit/capture
```

## Capture a task's calls

Make an ingest key for the project with `openmerit ingest-key --name "<app> production"`, and give the application the server's URL and the key:

```sh
OPENMERIT_URL=http://localhost:7330
OPENMERIT_INGEST_KEY=omi_...
```

```ts
import OpenAI from "openai";
import { createCapture } from "@openmerit/capture";

const capture = createCapture();
const triage = capture.wrapOpenAI(new OpenAI(), { task: "support/triage" });

const answer = await triage.chat.completions.create({ model: "gpt-5-mini", messages });
```

`task` is the call site's `agent/task`, as OpenMerit's inventory names it. Wrap the same client again for another task; wrapping is cheap.

- `wrapOpenAI` captures `chat.completions.create`, `parse` and `stream`. It works with OpenAI-compatible providers, such as OpenRouter or Groq, through the OpenAI client; the server names the provider from the client's `baseURL`.
- `wrapAnthropic` captures `messages.create` and `messages.stream`.
- Streamed calls are captured when the stream ends, `tee()` and `toReadableStream()` included. A stream the application stops reading early is kept with what it read, marked `cancelled`, so it is not taken for a finished answer. A stream nobody reads is not captured.
- Clients from `withOptions()` are captured too. A call read with `asResponse()`, which hands the application the raw HTTP response, is not.

Run `openmerit captures` to check that calls arrive with their prompts, answers and task.

The OpenAI Responses API, embeddings and other SDKs are not captured yet. For the Vercel AI SDK, point its OpenTelemetry export at the server's `/api/otlp/v1/traces` instead, with `experimental_telemetry: { isEnabled: true, metadata: { "openmerit.task": "support/triage" } }`.

## Feedback

Send what your users said or did about an answer, by the call's ID:

```ts
await capture.feedback({ callId: capture.callId(answer)!, kind: "explicit", name: "thumbs", value: false, comment: "Wrong order" });
```

`kind` is `explicit` (thumbs, a rating, a comment) or `implicit` (an edit, a regeneration, a retry, an acceptance). An edit can carry `editedText`, the text the answer was changed to. `callId` also takes a stream, or `messages.stream()`'s result.

## Serverless and scripts

Calls are sent together about once a second, at most two requests at a time; if the server is slow or down, up to 32 MB of calls wait and the oldest are dropped past that. Before a function or script ends, send what is left. `flush()` also waits, up to 30 seconds, for streams the application is still reading, such as one piped into a Worker's response:

```ts
await capture.flush();
// In a Cloudflare Worker, after the response is sent: ctx.waitUntil(capture.flush());
```

## Options

```ts
createCapture({
  url: "http://localhost:7330",       // default: OPENMERIT_URL
  key: "omi_...",                      // default: OPENMERIT_INGEST_KEY
  mask: ({ request, response }) => ({ request: scrub(request), response: scrub(response) }),
  interval: 1000,                       // ms between sends
  onError: error => log(error),         // default: the first failure, with console.warn
});
```

In a Cloudflare Worker without `nodejs_compat`, there is no `process.env`: pass `url` and `key` from the Worker's `env`.

`mask` changes a call before it leaves the application, for example to remove personal data. It gets copies, so changing them changes nothing the application sees. The server also removes secrets, such as API keys, before it stores anything. Without a URL or key, nothing is captured and the package warns once.
