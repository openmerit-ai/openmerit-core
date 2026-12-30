// The app's configuration, read once from the environment at startup. Every secret is optional so
// the app starts without it; the feature that needs it answers 503 until it is set.
import { homedir } from "node:os";
import { join } from "node:path";
import type { GitHubConfig } from "./github.ts";

export type Env = Record<string, string | undefined>;

export interface ClerkConfig {
  secretKey: string;
  publishableKey: string;
  /** Clerk's Frontend API, the OAuth issuer, such as https://clerk.openmerit.ai. */
  issuer: string;
  /** The audience every MCP access token must name: the MCP server resource registered in Clerk. */
  audience: string;
  /** Origins whose Clerk session tokens /api accepts. */
  authorizedParties: string[];
  /** Clerk's PEM public key, which verifies session tokens without fetching the JWKS. */
  jwtKey?: string;
}

export interface StripeConfig {
  secretKey: string;
  webhookSecret: string;
  /** The subscription price Checkout sells. */
  priceId: string;
  /** The Billing Meter event name that evaluations beyond the plan are reported to. */
  meterEvent: string;
  apiBase: string;
}

export interface Limits {
  jobsPerHour: number;
  concurrentJobs: number;
  /** Per-job cap on all spend, when the guardrails set none. */
  defaultJobBudgetUsd: number;
  /** Monthly cap on OpenMerit-paid spend, when the plan sets none. */
  monthlyCapUsd: number;
  /** Monthly cap on customer-paid spend, when the customer set none. */
  customerCapUsd: number;
  /** GitHub repositories an account can add, and reviews it can start in an hour. */
  repos: number;
  reviewsPerHour: number;
  /** Most a repository review's model calls may cost on OpenMerit's OpenRouter key; the review stops there. */
  reviewBudgetUsd: number;
  /** Calls and tool executions the OTLP endpoint takes per account and UTC day; past it, 429 until the next day. */
  traceCallsPerDay: number;
  /** Longest a repository review's model calls may take, after the clone. */
  reviewMinutes: number;
}

/**
 * Each member's own ChatGPT subscription (subscriptions.ts): the sign-in endpoint, the model that
 * writes a task's cases on it, and, for tests only, the model API's base URL.
 */
export interface SubscriptionsConfig {
  chatgpt: { authUrl: string; model: string; apiUrl: string | null };
}

/** Where analytics events go (analytics.ts). */
export interface PostHogConfig { token: string; host: string }

/**
 * `hosted` is openmerit.ai: Clerk sign-in, Stripe plans, a Rivet Cloud cluster. `self-hosted` is one person
 * on their own machine: one local token signs in, no plan is needed, and the engine runs locally in `dataDir`.
 */
export type Mode = "hosted" | "self-hosted";

export interface Config {
  mode: Mode;
  /** Self-hosted: where the local token and the engine's storage live. */
  dataDir: string;
  port: number;
  /** The interface the server listens on; self-hosted defaults to 127.0.0.1, hosted to every interface. */
  host: string | undefined;
  /** Where openmerit.ai's router sends /mcp and /api: the base of every URL the app writes. */
  publicUrl: string;
  /** The web app, app.openmerit.ai: report pages, billing and keys. */
  appUrl: string;
  clerk: ClerkConfig | null;
  stripe: StripeConfig | null;
  openrouter: { baseUrl: string; apiKey: string | null };
  /** AES-256 key that encrypts customer endpoint keys at rest. */
  keyEncryptionKey: Buffer | null;
  /** Lets customer endpoints use http:// and private hosts. Tests only. */
  allowPrivateEndpoints: boolean;
  limits: Limits;
  /**
   * Models on OpenMerit's OpenRouter key that write a task's cases, judge text answers and review a repository's code.
   * `secondJudge`, from another family than `judge`, compares answers on production calls when `judge`'s family is one being compared.
   */
  models: { caseWriter: string; judge: string; secondJudge: string; reviewer: string };
  /** GitHub's API and git host, the clone limits and the OpenMerit GitHub App (github.ts). */
  github: GitHubConfig;
  /** A job still queued or running this long without a job actor had its start fail, and is marked failed. */
  orphanAfterMs: number;
  /** A task with no openmerit_recommend call for this long is idle: its watch pauses until the next call. */
  idleAfterMs: number;
  /** Null without POSTHOG_PROJECT_TOKEN, and always self-hosted: no event is sent. */
  posthog: PostHogConfig | null;
  subscriptions: SubscriptionsConfig;
  /**
   * Where the trace store keeps an application's production traffic (src/traces): the Postgres at
   * OPENMERIT_CAPTURE_DATABASE_URL, else self-hosted a PGlite database in `directory`. Null hosted without
   * a database URL: the OTLP endpoint and ingest keys answer 503 until it is set.
   */
  traces: { databaseUrl: string } | { directory: string } | null;
}

const number = (value: string | undefined, fallback: number) => (value && Number.isFinite(Number(value)) ? Number(value) : fallback);

/** The Frontend API host a Clerk publishable key encodes: `pk_live_<base64("clerk.openmerit.ai$")>`. */
export function clerkIssuer(publishableKey: string): string {
  const encoded = publishableKey.split("_")[2] ?? "";
  const host = Buffer.from(encoded, "base64").toString("utf8").replace(/\$$/, "");
  if (!/^[a-z0-9.-]+$/i.test(host)) throw new Error("CLERK_PUBLISHABLE_KEY is not a Clerk publishable key");
  return `https://${host}`;
}

export function loadConfig(env: Env = process.env): Config {
  const mode: Mode = env.OPENMERIT_MODE === "self-hosted" ? "self-hosted" : "hosted";
  if (env.OPENMERIT_MODE && env.OPENMERIT_MODE !== mode) throw new Error(`OPENMERIT_MODE must be hosted or self-hosted, not ${env.OPENMERIT_MODE}`);
  const port = number(env.PORT ?? env.RIVET_PORT, 8080);
  const local = `http://localhost:${port}`;
  const publicUrl = (env.OPENMERIT_PUBLIC_URL ?? (mode === "self-hosted" ? local : "https://openmerit.ai")).replace(/\/$/, "");
  const appUrl = (env.OPENMERIT_APP_URL ?? (mode === "self-hosted" ? local : "https://app.openmerit.ai")).replace(/\/$/, "");
  // Self-hosted signs in with its local token and needs no plan, so it ignores Clerk and Stripe settings.
  const clerk = mode === "hosted" && env.CLERK_SECRET_KEY && env.CLERK_PUBLISHABLE_KEY ? {
    secretKey: env.CLERK_SECRET_KEY,
    publishableKey: env.CLERK_PUBLISHABLE_KEY,
    issuer: clerkIssuer(env.CLERK_PUBLISHABLE_KEY),
    audience: env.OPENMERIT_MCP_AUDIENCE || `${publicUrl}/mcp`,
    authorizedParties: [appUrl, ...(env.OPENMERIT_EXTRA_ORIGINS?.split(",").map(item => item.trim()).filter(Boolean) ?? [])],
    ...(env.CLERK_JWT_KEY ? { jwtKey: env.CLERK_JWT_KEY } : {}),
  } : null;
  const stripe = mode === "hosted" && env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET && env.STRIPE_PRICE_ID ? {
    secretKey: env.STRIPE_SECRET_KEY,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    priceId: env.STRIPE_PRICE_ID,
    meterEvent: env.STRIPE_METER_EVENT ?? "openmerit_evaluation",
    apiBase: (env.STRIPE_API_BASE ?? "https://api.stripe.com").replace(/\/$/, ""),
  } : null;
  const keyEncryptionKey = env.OPENMERIT_KEY_ENCRYPTION_KEY ? Buffer.from(env.OPENMERIT_KEY_ENCRYPTION_KEY, "base64") : null;
  if (keyEncryptionKey && keyEncryptionKey.length !== 32) throw new Error("OPENMERIT_KEY_ENCRYPTION_KEY must be 32 bytes, base64-encoded (openssl rand -base64 32)");
  const dataDir = env.OPENMERIT_DATA_DIR || join(env.OPENMERIT_HOME || join(homedir(), ".openmerit"), "server");
  return {
    mode, port, dataDir,
    host: env.OPENMERIT_HOST || (mode === "self-hosted" ? "127.0.0.1" : undefined),
    publicUrl, appUrl, clerk, stripe, keyEncryptionKey,
    openrouter: { baseUrl: (env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1").replace(/\/$/, ""), apiKey: env.OPENROUTER_API_KEY || null },
    allowPrivateEndpoints: env.OPENMERIT_ALLOW_PRIVATE_ENDPOINTS === "1",
    limits: {
      jobsPerHour: number(env.OPENMERIT_JOBS_PER_HOUR, 20),
      concurrentJobs: number(env.OPENMERIT_CONCURRENT_JOBS, 3),
      defaultJobBudgetUsd: number(env.OPENMERIT_JOB_BUDGET_USD, 5),
      monthlyCapUsd: number(env.OPENMERIT_MONTHLY_CAP_USD, 100),
      customerCapUsd: number(env.OPENMERIT_CUSTOMER_CAP_USD, 100),
      repos: number(env.OPENMERIT_REPOS, 20),
      reviewsPerHour: number(env.OPENMERIT_REVIEWS_PER_HOUR, 20),
      reviewBudgetUsd: number(env.OPENMERIT_REVIEW_BUDGET_USD, 2),
      reviewMinutes: number(env.OPENMERIT_REVIEW_MINUTES, 15),
      traceCallsPerDay: number(env.OPENMERIT_TRACE_CALLS_PER_DAY, 100_000),
    },
    github: {
      apiUrl: (env.OPENMERIT_GITHUB_API_URL || "https://api.github.com").replace(/\/$/, ""),
      gitUrl: (env.OPENMERIT_GITHUB_URL || "https://github.com").replace(/\/$/, ""),
      maxBytes: number(env.OPENMERIT_REPO_MAX_MB, 200) * 1024 * 1024,
      cloneTimeoutMs: number(env.OPENMERIT_REPO_CLONE_SECONDS, 120) * 1000,
      // An empty OPENMERIT_GITHUB_APP_SLUG turns the GitHub App way of adding a repository off; a self-hosted server has no Clerk GitHub sign-in.
      appSlug: mode === "hosted" ? (env.OPENMERIT_GITHUB_APP_SLUG ?? "openmeritai").trim() || null : null,
      // Both set: Switch opens a pull request as the app. A self-hosted server can use a GitHub App of its own.
      // The key may continue in OPENMERIT_GITHUB_APP_PRIVATE_KEY_2: a Rivet secret holds at most 1024 bytes, and a GitHub App's key is about 1700.
      app: env.OPENMERIT_GITHUB_APP_ID?.trim() && env.OPENMERIT_GITHUB_APP_PRIVATE_KEY?.trim() ? { id: env.OPENMERIT_GITHUB_APP_ID.trim(), privateKey: (env.OPENMERIT_GITHUB_APP_PRIVATE_KEY + (env.OPENMERIT_GITHUB_APP_PRIVATE_KEY_2 ?? "")).trim() } : null,
    },
    subscriptions: {
      chatgpt: {
        authUrl: (env.OPENMERIT_OPENAI_AUTH_URL || "https://auth.openai.com").replace(/\/$/, ""),
        model: env.OPENMERIT_CODEX_SUBSCRIPTION_MODEL || "gpt-5.6-terra",
        apiUrl: env.OPENMERIT_CODEX_API_URL || null,
      },
    },
    models: { caseWriter: env.OPENMERIT_CASE_WRITER_MODEL || "anthropic/claude-sonnet-5.5", judge: env.OPENMERIT_JUDGE_MODEL || "anthropic/claude-sonnet-5.5", secondJudge: env.OPENMERIT_SECOND_JUDGE_MODEL || "google/gemini-4-carbon", reviewer: env.OPENMERIT_REVIEWER_MODEL || "anthropic/claude-sonnet-5.5" },
    orphanAfterMs: number(env.OPENMERIT_ORPHAN_AFTER_MS, 2 * 60 * 1000),
    idleAfterMs: number(env.OPENMERIT_IDLE_DAYS, 30) * 24 * 60 * 60 * 1000,
    traces: env.OPENMERIT_CAPTURE_DATABASE_URL ? { databaseUrl: env.OPENMERIT_CAPTURE_DATABASE_URL } : mode === "self-hosted" ? { directory: join(dataDir, "traces") } : null,
    posthog: mode === "hosted" && env.POSTHOG_PROJECT_TOKEN ? { token: env.POSTHOG_PROJECT_TOKEN, host: (env.POSTHOG_HOST || "https://us.i.posthog.com").replace(/\/$/, "") } : null,
  };
}

/** Where a person confirms a coding agent's critical request: the web app's confirm page, which a self-hosted server serves itself. */
export const confirmUrl = (config: Pick<Config, "appUrl">, id: string): string =>
  `${config.appUrl}/confirm/?id=${encodeURIComponent(id)}`;
