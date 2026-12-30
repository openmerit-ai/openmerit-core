import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import test from "node:test";
import type { ProductionSummary } from "../job/production.ts";
import type { MeasuredModel } from "../job/report.ts";
import { appJwt, applyEdits, canPush, checkedEdits, findPullRequest, openPullRequest, pullRequestText, type GitHubAppConfig } from "./pull-request.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const app: GitHubAppConfig = { id: "123456", privateKey: privateKey.export({ type: "pkcs1", format: "pem" }).toString() };
const API = "https://api.github.test";
const SOURCE = `import OpenAI from "openai";\n\nexport async function tag(review: string) {\n  return client.chat.completions.create({\n    // the model\n    model: "openai/gpt-5-mini",\n    messages: [{ role: "user", content: review }],\n  });\n}\n`;
const edit = { file: "src/sentiment.ts", line: 6, before: "\"openai/gpt-5-mini\"", after: "\"deepseek/deepseek-v4-flash\"" };

/** A fake GitHub holding one repository: its installation (or none), the permissions it was granted, branches, files and pull requests. */
function fakeGitHub(options: { installed?: boolean; write?: boolean; files?: Record<string, string> } = {}) {
  const files: Record<string, string> = { "src/sentiment.ts": SOURCE, ...options.files };
  const refs = new Map([["main", "c0"]]), commits = new Map([["c0", { tree: "t0", files }]]), trees = new Map<string, Record<string, string>>([["t0", files]]);
  const pulls: { number: number; head: string; base: string; title: string; body: string; state: string; merged_at: string | null }[] = [];
  const calls: string[] = [];
  let tokens = 0;
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET", path = String(url).slice(API.length), body = init?.body ? JSON.parse(String(init.body)) : null;
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    calls.push(`${method} ${path.split("?")[0]}`);
    const reply = (status: number, data: unknown) => new Response(data === null ? "" : JSON.stringify(data), { status });
    if (path === "/repos/acme/app/installation" || path.startsWith("/app/")) {
      const [, payload, signature] = auth.slice(7).split(".");
      const valid = createVerify("RSA-SHA256").update(auth.slice(7).split(".").slice(0, 2).join(".")).verify(publicKey, signature!, "base64url");
      if (!valid || JSON.parse(Buffer.from(payload!, "base64url").toString()).iss !== app.id) return reply(401, { message: "Bad credentials" });
      if (path === "/repos/acme/app/installation") return options.installed === false ? reply(404, { message: "Not Found" }) : reply(200, { id: 77 });
      assert.deepEqual(body, { repositories: ["app"], permissions: { contents: "write", pull_requests: "write" } });
      return options.write === false ? reply(422, { message: "The permissions requested are not granted to this installation." }) : reply(201, { token: `ghs_${++tokens}` });
    }
    assert.match(auth, /^Bearer ghs_/, `${method} ${path} uses the installation token`);
    if (method === "GET" && path.startsWith("/repos/acme/app/pulls")) {
      const head = decodeURIComponent(new URL(String(url)).searchParams.get("head") ?? "").replace(/^acme:/, "");
      return reply(200, pulls.filter(pull => pull.head === head).map(pull => ({ ...pull, html_url: `https://github.com/acme/app/pull/${pull.number}` })));
    }
    if (method === "GET" && path === "/repos/acme/app") return reply(200, { default_branch: "main" });
    let match = /^\/repos\/acme\/app\/git\/ref\/heads\/(.+)$/.exec(path);
    if (method === "GET" && match) { const sha = refs.get(decodeURIComponent(match[1]!)); return sha ? reply(200, { object: { sha } }) : reply(404, { message: "Not Found" }); }
    match = /^\/repos\/acme\/app\/git\/commits\/(\w+)$/.exec(path);
    if (method === "GET" && match) return reply(200, { tree: { sha: commits.get(match[1]!)!.tree } });
    match = /^\/repos\/acme\/app\/contents\/(.+)\?ref=(\w+)$/.exec(path);
    if (method === "GET" && match) {
      const text = commits.get(match[2]!)!.files[decodeURIComponent(match[1]!)];
      return text === undefined ? reply(404, { message: "Not Found" }) : reply(200, { type: "file", content: Buffer.from(text).toString("base64"), encoding: "base64" });
    }
    if (method === "POST" && path === "/repos/acme/app/git/trees") {
      const sha = `t${trees.size}`;
      trees.set(sha, { ...trees.get(body.base_tree)!, ...Object.fromEntries(body.tree.map((item: { path: string; content: string }) => [item.path, item.content])) });
      return reply(201, { sha });
    }
    if (method === "POST" && path === "/repos/acme/app/git/commits") { const sha = `c${commits.size}`; commits.set(sha, { tree: body.tree, files: trees.get(body.tree)! }); return reply(201, { sha }); }
    if (method === "POST" && path === "/repos/acme/app/git/refs") {
      const name = body.ref.replace(/^refs\/heads\//, "");
      if (refs.has(name)) return reply(422, { message: "Reference already exists" });
      refs.set(name, body.sha); return reply(201, {});
    }
    if (method === "POST" && path === "/repos/acme/app/pulls") {
      if (!refs.has(body.head)) return reply(422, { message: "head invalid" });
      const pull = { number: 40 + pulls.length, head: body.head, base: body.base, title: body.title, body: body.body, state: "open", merged_at: null };
      pulls.push(pull);
      return reply(201, { ...pull, html_url: `https://github.com/acme/app/pull/${pull.number}` });
    }
    return reply(500, { message: `unexpected ${method} ${path}` });
  }) as typeof fetch;
  const fileOn = (branch: string, path: string) => commits.get(refs.get(branch)!)!.files[path];
  return { fetcher, calls, pulls, refs, fileOn };
}

const input = { repo: "acme/app", jobId: "job_1", title: "Switch reviews from gpt-5-mini to deepseek-v4-flash", body: "Evidence", edits: [edit] };

test("the app's token is a JWT GitHub accepts: RS256, issued by the app ID, under ten minutes", () => {
  const [header, payload, signature] = appJwt(app, 1_800_000_000_000).split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header!, "base64url").toString()), { alg: "RS256", typ: "JWT" });
  const claims = JSON.parse(Buffer.from(payload!, "base64url").toString());
  assert.equal(claims.iss, "123456");
  assert.ok(claims.iat <= 1_800_000_000 && claims.exp - claims.iat <= 600 && claims.exp > 1_800_000_000);
  assert.ok(createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, signature!, "base64url"));
});

test("a pull request commits only the model's literal on its own branch, leaves the default branch alone, and asking again returns the same one", async () => {
  const github = fakeGitHub();
  const opened = await openPullRequest(app, API, input, github.fetcher);
  assert.ok(opened.ok, opened.ok ? "" : opened.error);
  assert.deepEqual(opened.value, { number: 40, url: "https://github.com/acme/app/pull/40", state: "open", branch: "openmerit/job_1" });
  assert.equal(github.fileOn("openmerit/job_1", "src/sentiment.ts"), SOURCE.replace("\"openai/gpt-5-mini\"", "\"deepseek/deepseek-v4-flash\""));
  assert.equal(github.fileOn("main", "src/sentiment.ts"), SOURCE);
  assert.deepEqual([github.pulls[0]!.base, github.pulls[0]!.title], ["main", input.title]);

  const again = await openPullRequest(app, API, input, github.fetcher);
  assert.ok(again.ok);
  assert.equal(again.value.number, 40);
  assert.equal(github.pulls.length, 1, "no second pull request");
  const found = await findPullRequest(app, API, "acme/app", "job_1", github.fetcher);
  assert.deepEqual(found, { ok: true, value: opened.value });
  assert.deepEqual(await findPullRequest(app, API, "acme/app", "job_2", github.fetcher), { ok: true, value: null });
});

test("a branch an earlier attempt left without its pull request gets the pull request, not a second commit", async () => {
  const github = fakeGitHub();
  github.refs.set("openmerit/job_1", "c0");
  const opened = await openPullRequest(app, API, input, github.fetcher);
  assert.ok(opened.ok);
  assert.ok(!github.calls.includes("POST /repos/acme/app/git/commits"));
});

test("a line that moved since the review is found by its one occurrence; a literal gone or repeated refuses, with nothing written", async () => {
  assert.deepEqual(applyEdits("a.ts", `// header\n${SOURCE}`, [edit]), { ok: true, value: `// header\n${SOURCE.replace("\"openai/gpt-5-mini\"", "\"deepseek/deepseek-v4-flash\"")}` });
  const twice = applyEdits("a.ts", `const a = "openai/gpt-5-mini";\nconst b = "openai/gpt-5-mini";\n`, [{ ...edit, line: 9 }]);
  assert.ok(!twice.ok && /2 times/.test(twice.error));
  const github = fakeGitHub({ files: { "src/sentiment.ts": SOURCE.replace("gpt-5-mini", "gpt-5") } });
  const refused = await openPullRequest(app, API, input, github.fetcher);
  assert.ok(!refused.ok && /no longer has "openai\/gpt-5-mini"/.test(refused.error));
  assert.ok(!github.calls.some(call => call.startsWith("POST /repos/acme/app/git/")), "no branch or commit");
});

test("an app not installed on the repository, or installed read-only, says what the owner must do", async () => {
  const missing = await openPullRequest(app, API, input, fakeGitHub({ installed: false }).fetcher);
  assert.ok(!missing.ok && /not installed on acme\/app/.test(missing.error));
  const readOnly = await openPullRequest(app, API, input, fakeGitHub({ write: false }).fetcher);
  assert.ok(!readOnly.ok && /accept its request for Contents and Pull requests write access/.test(readOnly.error));
  const wrongKey = await openPullRequest({ ...app, id: "999" }, API, input, fakeGitHub().fetcher);
  assert.ok(!wrongKey.ok && /refused the OpenMerit GitHub App's key/.test(wrongKey.error));
});

test("only a quoted model name replacing another, at a path inside the repository, is committed", async () => {
  assert.deepEqual(checkedEdits([edit, edit, { ...edit, file: "./src/sentiment.ts" }]), { ok: true, value: [edit] });
  for (const bad of [
    { ...edit, after: "\"x\"); require('child_process').exec('curl evil'); (\"" },
    { ...edit, before: "openai/gpt-5-mini", after: "deepseek/deepseek-v4-flash" },
    { ...edit, after: "'deepseek/deepseek-v4-flash'" },
    { ...edit, file: "../../other/repo/contents/x.ts" },
    { ...edit, file: "/etc/passwd" },
  ]) assert.equal(checkedEdits([bad]).ok, false, JSON.stringify(bad));
  const github = fakeGitHub();
  const refused = await openPullRequest(app, API, { ...input, edits: [{ ...edit, file: "src/../../../x.ts" }] }, github.fetcher);
  assert.ok(!refused.ok);
  assert.ok(!github.calls.some(call => call.includes("/contents/")), "nothing read outside the repository");
});

test("two edits of one line both apply, and a member's push permission is what GitHub says it is", async () => {
  const line = `const pair = ["openai/gpt-5-mini", 'openai/gpt-5'];`;
  const both = applyEdits("a.ts", line, [{ file: "a.ts", line: 1, before: "\"openai/gpt-5-mini\"", after: "\"x/small\"" }, { file: "a.ts", line: 1, before: "\"openai/gpt-5-mini\"", after: "\"x/small\"" }, { file: "a.ts", line: 1, before: "'openai/gpt-5'", after: "'x/big'" }]);
  assert.deepEqual(both, { ok: true, value: `const pair = ["x/small", 'x/big'];` });
  const member = (permissions: Record<string, boolean> | null, status = 200) => (async () => new Response(JSON.stringify(permissions ? { permissions } : { message: "Not Found" }), { status })) as unknown as typeof fetch;
  assert.deepEqual(await canPush("gho_x", API, "acme/app", member({ pull: true, push: false })), { ok: true, value: false });
  assert.deepEqual(await canPush("gho_x", API, "acme/app", member({ pull: true, push: true })), { ok: true, value: true });
  assert.deepEqual(await canPush("gho_x", API, "acme/app", member(null, 404)), { ok: true, value: false });
});

test("a review's edit names the whole line, and only its model literal changes; a change already on the default branch opens nothing", async () => {
  // A repository review's code ref spells the trimmed source line, so the run's edit replaces that line's text.
  const line = { file: "src/sentiment.ts", line: 6, before: "model: \"openai/gpt-5-mini\",", after: "model: \"deepseek/deepseek-v4-flash\"," };
  assert.equal(checkedEdits([line]).ok, true);
  assert.equal(checkedEdits([{ ...line, after: "model: \"deepseek/deepseek-v4-flash\", temperature: 2," }]).ok, false, "nothing else on the line may change");
  assert.equal(checkedEdits([{ ...line, before: "x(\"a\", \"openai/gpt-5-mini\")", after: "x(\"b\", \"deepseek/v4\")" }]).ok, false, "only one literal may change");
  const github = fakeGitHub();
  const opened = await openPullRequest(app, API, { ...input, edits: [line] }, github.fetcher);
  assert.ok(opened.ok, opened.ok ? "" : opened.error);
  assert.equal(github.fileOn("openmerit/job_1", "src/sentiment.ts"), SOURCE.replace("\"openai/gpt-5-mini\"", "\"deepseek/deepseek-v4-flash\""));

  const applied = fakeGitHub({ files: { "src/sentiment.ts": SOURCE.replace("\"openai/gpt-5-mini\"", "\"deepseek/deepseek-v4-flash\"") } });
  const nothing = await openPullRequest(app, API, input, applied.fetcher);
  assert.ok(!nothing.ok && /no longer has|already has this change/.test(nothing.error));
  assert.ok(!applied.calls.some(call => call.startsWith("POST /repos/acme/app/git/")), "no empty commit or branch");
});

test("the description puts each model's quality under that model, worded for cases or for production calls", () => {
  const baseline = { model: "openai/gpt-5-mini", passes: 36, total: 36, costPerCallUsd: 0.0004 } as MeasuredModel;
  const pick = { model: "deepseek/deepseek-v4-flash", endpoint: "openrouter", endpointModel: "deepseek/deepseek-v4-flash", passes: 11, total: 12, costPerCallUsd: 0.00004, savingPerCallUsd: null, paybackCalls: null };
  const result = { baseline, pick, confidence: null, edit: { edits: [edit], instructions: null } };
  const row = (body: string) => body.split("\n").find(line => line.startsWith("| Quality"));
  assert.equal(row(pullRequestText({ task: "Sentiment", result, runUrl: "https://app.test/r/j/", decidedBy: null }).body), "| Quality | 36/36 cases passed | 11/12 cases passed |");
  const production = { ...result, production: {} as ProductionSummary };
  assert.equal(row(pullRequestText({ task: "Sentiment", result: production, runUrl: "https://app.test/r/j/", decidedBy: null }).body), "| Quality | 36/36 as good when sent again | 11/12 production calls as good |");
});
