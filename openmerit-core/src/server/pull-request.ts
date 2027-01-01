// The pull request that applies a switch a person approved: the run's one-line edits, committed as the OpenMerit
// GitHub App on a branch of its own, `openmerit/<job ID>`, and opened against the default branch. GitHub keeps the
// pull request; OpenMerit finds it again by that branch, so nothing about it is stored here. The app signs in with
// its private key and asks for a token limited to the one repository and to Contents and Pull requests: write, which
// the repository's owner grants when they install the app or accept its new permissions. Nothing runs from the
// repository: OpenMerit reads each edited file through the API, replaces the model's string literal and commits it.
import { createSign } from "node:crypto";
import type { Edit, JobResult } from "../job/report.ts";

export interface GitHubAppConfig {
  /** The app's ID, from its settings page. */
  id: string;
  /** The app's private key, PEM. */
  privateKey: string;
}

export interface PullRequestView { number: number; url: string; state: "open" | "closed" | "merged"; branch: string }

export interface PullRequestInput {
  /** owner/name. */
  repo: string;
  jobId: string;
  title: string;
  body: string;
  edits: readonly Edit[];
}

type Fetch = typeof fetch;
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export const branchFor = (jobId: string) => `openmerit/${jobId}`;

const base64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

/** The app's own token: a JWT signed with its private key, valid for nine minutes (GitHub allows ten), backdated a minute for clock skew. */
export function appJwt(app: GitHubAppConfig, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60;
  const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({ iat, exp: iat + 600, iss: app.id }))}`;
  return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(app.privateKey.replace(/\\n/g, "\n"), "base64url")}`;
}

/** A GitHub REST client for one token. Errors become one sentence a person can act on. */
function client(apiUrl: string, token: string, fetcher: Fetch) {
  return async (method: string, path: string, body?: unknown): Promise<{ status: number; data: unknown } | null> => {
    try {
      const response = await fetcher(`${apiUrl}${path}`, {
        method,
        headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "OpenMerit", authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(15_000),
      });
      const text = await response.text();
      return { status: response.status, data: text ? JSON.parse(text) as unknown : null };
    } catch { return null; }
  };
}

const UNREACHABLE = "GitHub could not be reached. Try again in a moment.";
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? value as Record<string, unknown> : {});

/**
 * A token for one repository, as the app's installation on its owner: Contents and Pull requests write. The error
 * says what the owner must do when the app is not installed there or they have not accepted the write permissions.
 */
export async function repoToken(app: GitHubAppConfig, apiUrl: string, repo: string, fetcher: Fetch = fetch): Promise<Result<string>> {
  const asApp = client(apiUrl, appJwt(app), fetcher);
  const found = await asApp("GET", `/repos/${repo}/installation`);
  if (!found) return { ok: false, error: UNREACHABLE };
  if (found.status === 401) return { ok: false, error: "GitHub refused the OpenMerit GitHub App's key: check OPENMERIT_GITHUB_APP_ID and OPENMERIT_GITHUB_APP_PRIVATE_KEY." };
  if (found.status === 404) return { ok: false, error: `The OpenMerit GitHub App is not installed on ${repo}. Install it on the repository to let OpenMerit open pull requests.` };
  const id = record(found.data).id;
  if (found.status !== 200 || typeof id !== "number") return { ok: false, error: `GitHub answered ${found.status} looking up the OpenMerit GitHub App on ${repo}.` };
  const name = repo.split("/")[1]!;
  const issued = await asApp("POST", `/app/installations/${id}/access_tokens`, { repositories: [name], permissions: { contents: "write", pull_requests: "write" } });
  if (!issued) return { ok: false, error: UNREACHABLE };
  const token = record(issued.data).token;
  // GitHub refuses a token with permissions the installation was not granted.
  if (issued.status === 422 || issued.status === 403) return { ok: false, error: `The OpenMerit GitHub App can only read ${repo}. An owner of ${repo.split("/")[0]} needs to accept its request for Contents and Pull requests write access, in the app's installation settings on GitHub.` };
  if (issued.status !== 201 || typeof token !== "string") return { ok: false, error: `GitHub answered ${issued.status} for a token to ${repo}.` };
  return { ok: true, value: token };
}

/**
 * Whether a GitHub user token can push to the repository: a pull request is opened for a member only when they could
 * push the change themselves, so adding someone else's public repository to a project gets them no pull request there.
 */
export async function canPush(token: string, apiUrl: string, repo: string, fetcher: Fetch = fetch): Promise<Result<boolean>> {
  const meta = await client(apiUrl, token, fetcher)("GET", `/repos/${repo}`);
  if (!meta) return { ok: false, error: UNREACHABLE };
  if (meta.status === 401) return { ok: false, error: "GitHub refused your GitHub connection: connect GitHub again on Account settings." };
  if (meta.status === 404) return { ok: true, value: false };
  if (meta.status !== 200) return { ok: false, error: `GitHub answered ${meta.status} for ${repo}.` };
  const permissions = record(record(meta.data).permissions);
  return { ok: true, value: permissions.push === true || permissions.maintain === true || permissions.admin === true };
}

/** A quoted string in code, as change.ts finds one: double, single or backtick quotes, with escapes. */
const LITERAL = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
/** A model ID as a run writes it, with an optional provider prefix. */
const MODEL_ID = /^[\w.:/@+-]{1,200}$/;

/** Whether `after` is `before` with exactly one string literal's text replaced by a model ID, in the same quotes, and nothing else changed. */
function swapsOneModel(before: string, after: string): boolean {
  const parts = (text: string) => ({ literals: [...text.matchAll(LITERAL)].map(match => match[0]), rest: text.split(LITERAL).filter((_, index) => index % 3 === 0) });
  const a = parts(before), b = parts(after);
  if (a.literals.length !== b.literals.length || a.rest.join("\u0000") !== b.rest.join("\u0000")) return false;
  const changed = a.literals.flatMap((literal, index) => (literal === b.literals[index] ? [] : [index]));
  if (changed.length !== 1) return false;
  const from = a.literals[changed[0]!]!, to = b.literals[changed[0]!]!;
  return from[0] === to[0] && MODEL_ID.test(to.slice(1, -1));
}

/**
 * The run's edits a pull request may commit: each changes one string literal on its line to a model ID, in the same
 * quotes, leaving the rest of the line as it was, at a plain path inside the repository; duplicates are dropped.
 * Anything else is refused, so the change can be nothing but a model name, whatever the run's code references said.
 */
export function checkedEdits(edits: readonly Edit[]): Result<Edit[]> {
  const seen = new Set<string>(), kept: Edit[] = [];
  for (const edit of edits) {
    const file = edit.file.replace(/^\.\//, "");
    const parts = file.split("/");
    if (!file || file.startsWith("/") || parts.some(part => !part || part === "." || part === "..")) return { ok: false, error: `${edit.file} is not a path inside the repository.` };
    if (!swapsOneModel(edit.before, edit.after)) return { ok: false, error: `The change on ${file}:${edit.line} is not one quoted model name replacing another, so OpenMerit opens no pull request for it. Apply it yourself or ask your coding agent.` };
    const key = JSON.stringify([file, edit.line, edit.before, edit.after]);
    if (!seen.has(key)) { seen.add(key); kept.push({ ...edit, file }); }
  }
  return { ok: true, value: kept };
}

function view(data: unknown, branch: string): PullRequestView | null {
  const pr = record(data);
  if (typeof pr.number !== "number" || typeof pr.html_url !== "string") return null;
  return { number: pr.number, url: pr.html_url, state: pr.merged_at ? "merged" : pr.state === "closed" ? "closed" : "open", branch };
}

/** The pull request on the job's branch, open or not; null when there is none. */
export async function findPullRequest(app: GitHubAppConfig, apiUrl: string, repo: string, jobId: string, fetcher: Fetch = fetch): Promise<Result<PullRequestView | null>> {
  const token = await repoToken(app, apiUrl, repo, fetcher);
  if (!token.ok) return token;
  return find(client(apiUrl, token.value, fetcher), repo, branchFor(jobId));
}

async function find(gh: ReturnType<typeof client>, repo: string, branch: string): Promise<Result<PullRequestView | null>> {
  const listed = await gh("GET", `/repos/${repo}/pulls?state=all&per_page=1&head=${encodeURIComponent(`${repo.split("/")[0]}:${branch}`)}`);
  if (!listed) return { ok: false, error: UNREACHABLE };
  if (listed.status !== 200 || !Array.isArray(listed.data)) return { ok: false, error: `GitHub answered ${listed.status} listing ${repo}'s pull requests.` };
  return { ok: true, value: listed.data.length ? view(listed.data[0], branch) : null };
}

/**
 * Applies one file's edits: each replaces the model's literal on its line, or, when the line has moved since the
 * review, its one occurrence in the file. Null with the reason when a literal is missing or appears more than once.
 */
export function applyEdits(path: string, text: string, edits: readonly Edit[]): Result<string> {
  const lines = text.split("\n"), rewritten = new Set<number>();
  for (const edit of edits) {
    const at = edit.line - 1;
    if (lines[at]?.split(edit.before).length === 2) { lines[at] = lines[at]!.replace(edit.before, () => edit.after); rewritten.add(at); continue; }
    // An earlier edit in this call already wrote this one's model on the same line.
    if (rewritten.has(at) && lines[at]!.includes(edit.after)) continue;
    const holding = lines.flatMap((line, index) => (line.split(edit.before).length === 2 ? [index] : []));
    const count = lines.reduce((sum, line) => sum + line.split(edit.before).length - 1, 0);
    if (count === 1 && holding.length === 1) { lines[holding[0]!] = lines[holding[0]!]!.replace(edit.before, () => edit.after); rewritten.add(holding[0]!); continue; }
    return { ok: false, error: count ? `${path} names ${edit.before} ${count} times now, so OpenMerit cannot tell which to change. Apply the edit yourself or ask your coding agent.` : `${path} no longer has ${edit.before} on the default branch: the code changed since the review. Run the task again, or apply the change yourself.` };
  }
  return { ok: true, value: lines.join("\n") };
}

/**
 * Opens the pull request, or returns the one already on the job's branch, so asking again is safe: a branch left by
 * an earlier attempt that failed before its pull request gets the pull request now.
 */
export async function openPullRequest(app: GitHubAppConfig, apiUrl: string, input: PullRequestInput, fetcher: Fetch = fetch): Promise<Result<PullRequestView>> {
  if (!input.edits.length) return { ok: false, error: "This change has no line to edit: the model is not a string in the code, so there is nothing for a pull request to change." };
  const edits = checkedEdits(input.edits);
  if (!edits.ok) return edits;
  const token = await repoToken(app, apiUrl, input.repo, fetcher);
  if (!token.ok) return token;
  const gh = client(apiUrl, token.value, fetcher), repo = input.repo, branch = branchFor(input.jobId);
  const existing = await find(gh, repo, branch);
  if (!existing.ok) return existing;
  if (existing.value) return { ok: true, value: existing.value };

  const meta = await gh("GET", `/repos/${repo}`);
  if (!meta) return { ok: false, error: UNREACHABLE };
  const base = record(meta.data).default_branch;
  if (meta.status !== 200 || typeof base !== "string") return { ok: false, error: `GitHub answered ${meta.status} for ${repo}.` };

  const ours = await gh("GET", `/repos/${repo}/git/ref/heads/${branch}`);
  if (!ours) return { ok: false, error: UNREACHABLE };
  if (ours.status === 404) {
    const head = await gh("GET", `/repos/${repo}/git/ref/heads/${base.split("/").map(encodeURIComponent).join("/")}`);
    const headSha = record(record(head?.data).object).sha;
    if (!head || head.status !== 200 || typeof headSha !== "string") return { ok: false, error: head ? `GitHub answered ${head.status} for ${repo}'s ${base} branch.` : UNREACHABLE };
    const headCommit = await gh("GET", `/repos/${repo}/git/commits/${headSha}`);
    const baseTree = record(record(headCommit?.data).tree).sha;
    if (!headCommit || headCommit.status !== 200 || typeof baseTree !== "string") return { ok: false, error: headCommit ? `GitHub answered ${headCommit.status} for ${repo}'s latest commit.` : UNREACHABLE };

    const byFile = new Map<string, Edit[]>();
    for (const edit of edits.value) byFile.set(edit.file, [...(byFile.get(edit.file) ?? []), edit]);
    const tree: { path: string; mode: string; type: "blob"; content: string }[] = [], originals = new Map<string, string>();
    for (const [path, edits] of byFile) {
      const file = await gh("GET", `/repos/${repo}/contents/${path.split("/").map(encodeURIComponent).join("/")}?ref=${headSha}`);
      if (!file) return { ok: false, error: UNREACHABLE };
      const content = record(file.data).content;
      if (file.status === 200 && record(file.data).type !== "file") return { ok: false, error: `${path} is not a plain file on ${repo}'s ${base} branch, so OpenMerit leaves it alone. Apply the change yourself.` };
      if (file.status === 404) return { ok: false, error: `${path} is not on ${repo}'s ${base} branch any more. Run the task again, or apply the change yourself.` };
      if (file.status !== 200 || typeof content !== "string") return { ok: false, error: `GitHub answered ${file.status} for ${path}.` };
      const original = Buffer.from(content, "base64").toString("utf8");
      originals.set(path, original);
      const changed = applyEdits(path, original, edits);
      if (!changed.ok) return changed;
      tree.push({ path, mode: "100644", type: "blob", content: changed.value });
    }
    if (tree.every(item => item.content === originals.get(item.path))) return { ok: false, error: `${repo}'s ${base} branch already has this change, so there is nothing for a pull request to change.` };
    const made = await gh("POST", `/repos/${repo}/git/trees`, { base_tree: baseTree, tree });
    const treeSha = record(made?.data).sha;
    if (!made || made.status !== 201 || typeof treeSha !== "string") return { ok: false, error: made ? `GitHub answered ${made.status} writing the change.` : UNREACHABLE };
    const commit = await gh("POST", `/repos/${repo}/git/commits`, { message: input.title, tree: treeSha, parents: [headSha] });
    const commitSha = record(commit?.data).sha;
    if (!commit || commit.status !== 201 || typeof commitSha !== "string") return { ok: false, error: commit ? `GitHub answered ${commit.status} committing the change.` : UNREACHABLE };
    const ref = await gh("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: commitSha });
    // 422: another request made the branch meanwhile; its pull request, or the one this one opens, is the same change.
    if (!ref || (ref.status !== 201 && ref.status !== 422)) return { ok: false, error: ref ? `GitHub answered ${ref.status} creating the branch ${branch}.` : UNREACHABLE };
  } else if (ours.status !== 200) return { ok: false, error: `GitHub answered ${ours.status} for the branch ${branch}.` };

  const opened = await gh("POST", `/repos/${repo}/pulls`, { title: input.title, head: branch, base, body: input.body, maintainer_can_modify: true });
  if (!opened) return { ok: false, error: UNREACHABLE };
  if (opened.status === 422) {
    const again = await find(gh, repo, branch);
    if (again.ok && again.value) return { ok: true, value: again.value };
  }
  const made = opened.status === 201 ? view(opened.data, branch) : null;
  return made ? { ok: true, value: made } : { ok: false, error: `GitHub answered ${opened.status} opening the pull request.` };
}

const per1k = (usd: number | null) => (usd === null ? "unknown" : `$${(usd * 1000).toFixed(2)}`);

/** The pull request's title and description: the switch, what it rests on, the edits and the run that has the evidence. */
export function pullRequestText(input: { task: string; result: Pick<JobResult, "baseline" | "pick" | "confidence" | "production" | "edit">; runUrl: string; decidedBy: string | null }): { title: string; body: string } {
  const { result } = input, pick = result.pick!, current = result.baseline?.model ?? "the current model";
  // Each model's result in its own column, worded as the run page words it.
  const base = result.baseline;
  const quality = result.production
    ? [base ? `${base.passes}/${base.total} as good when sent again` : "unknown", `${pick.passes}/${pick.total} production calls as good`]
    : [base ? `${base.passes}/${base.total} cases passed` : "unknown", `${pick.passes}/${pick.total} cases passed`];
  const body = [
    `OpenMerit measured cheaper models on **${input.task}**${input.decidedBy ? `, and ${input.decidedBy} chose to switch` : ""}.`,
    "",
    `| | ${current} | ${pick.model} |`,
    "|---|---|---|",
    `| Per 1,000 calls | ${per1k(result.baseline?.costPerCallUsd ?? null)} | ${per1k(pick.costPerCallUsd)} |`,
    `| Quality | ${quality[0]} | ${quality[1]} |`,
    ...(result.confidence ? ["", `Confidence: **${result.confidence.level}**.${result.confidence.reasons.length ? ` ${result.confidence.reasons.join(" ")}` : ""}`] : []),
    "",
    "Changes:",
    ...result.edit.edits.map(edit => `- \`${edit.file}:${edit.line}\`: \`${edit.before}\` → \`${edit.after}\``),
    "",
    `The run and its evidence: ${input.runUrl}`,
  ].join("\n");
  return { title: `Switch ${input.task} from ${current} to ${pick.model}`, body };
}
