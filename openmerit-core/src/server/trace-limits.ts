// What bounds the traces an account keeps on a server that pays for their storage: on the hosted server, an
// active plan, and on every server, a daily cap on the calls the OTLP endpoint takes per account. Both live in
// the trace database, beside the ingest keys, so the ingest process (ingest-server.ts), which has no Rivet
// client to ask the account actor, enforces them too. The app's server records each account's plan there,
// when a key is made, when Stripe reports a change, and every hour (refreshPlans).
import type { Config } from "./config.ts";
import type { Database } from "../traces/store.ts";

export const LIMITS_SCHEMA = [
  // An account counts as paid until `until`; the app's server renews it while the plan stays active.
  "CREATE TABLE IF NOT EXISTS openmerit.paid_accounts (account_id text PRIMARY KEY, until timestamptz NOT NULL)",
  "CREATE TABLE IF NOT EXISTS openmerit.daily_calls (account_id text NOT NULL, day date NOT NULL, calls bigint NOT NULL, PRIMARY KEY (account_id, day))",
];

/** `plan`: the plan page when traces need an active plan (hosted), else null. `callsPerDay`: the OTLP endpoint's cap per account and UTC day. */
export interface TraceLimits { plan: string | null; callsPerDay: number }

export const traceLimits = (config: Pick<Config, "mode" | "appUrl" | "limits">): TraceLimits => ({
  plan: config.mode === "hosted" ? `${config.appUrl}/plan/` : null,
  callsPerDay: config.limits.traceCallsPerDay,
});

/** Plan statuses that count as paid, as the account actor's planRefusal counts them. */
const ACTIVE_PLAN = new Set(["active", "trialing"]);
export const isActive = (plan: { status: string } | null) => !!plan && ACTIVE_PLAN.has(plan.status);

/** A record outlives two hourly refreshes, so one refresh that fails does not cut a paying account off. */
const PAID_FOR = "3 hours";

export const unpaid = (plan: string) => `This account has no active OpenMerit plan, which keeping traces on openmerit.ai needs. Subscribe at ${plan}, then try again.`;

/** Records whether the account has an active plan. */
export async function notePlan(database: Database, accountId: string, paid: boolean): Promise<void> {
  if (paid) await database.query(`INSERT INTO openmerit.paid_accounts (account_id, until) VALUES ($1, now() + interval '${PAID_FOR}')
    ON CONFLICT (account_id) DO UPDATE SET until = excluded.until`, [accountId]);
  else await database.query("DELETE FROM openmerit.paid_accounts WHERE account_id = $1", [accountId]);
}

/** Records the account's plan, which the account actor gave, and says why it cannot add traces, or null. */
export async function planRefused(database: Database, accountId: string, limits: TraceLimits, plan: { status: string } | null): Promise<string | null> {
  if (!limits.plan) return null;
  await notePlan(database, accountId, isActive(plan));
  return isActive(plan) ? null : unpaid(limits.plan);
}

/** Deletes the account's plan record and call counts, for an account that is deleted. */
export async function forgetAccount(database: Database, accountId: string): Promise<void> {
  await database.query("DELETE FROM openmerit.paid_accounts WHERE account_id = $1", [accountId]);
  await database.query("DELETE FROM openmerit.daily_calls WHERE account_id = $1", [accountId]);
}

export async function hasPlan(database: Database, accountId: string): Promise<boolean> {
  return (await database.query("SELECT 1 FROM openmerit.paid_accounts WHERE account_id = $1 AND until > now()", [accountId])).length > 0;
}

/**
 * Records the plan of every account with an ingest key or an import, and drops call counts older than a
 * week. `paid` asks the account actor; an account it cannot answer for keeps its record, which runs out
 * on its own if the actor keeps failing.
 */
export async function refreshPlans(database: Database, paid: (accountId: string) => Promise<boolean>): Promise<void> {
  const accounts = await database.query<{ account_id: string }>("SELECT account_id FROM openmerit.ingest_keys UNION SELECT account_id FROM openmerit.imports");
  for (const { account_id } of accounts) {
    let active: boolean;
    try { active = await paid(account_id); } catch (error) { console.error(`Reading the plan of ${account_id} for traces failed:`, error); continue; }
    await notePlan(database, account_id, active);
  }
  await database.query("DELETE FROM openmerit.daily_calls WHERE day < $1::date - 7", [today()]);
}

const today = () => new Date().toISOString().slice(0, 10);

/** The calls the account has sent today, UTC. */
export async function callsToday(database: Database, accountId: string): Promise<number> {
  const [row] = await database.query<{ calls: string | number }>("SELECT calls FROM openmerit.daily_calls WHERE account_id = $1 AND day = $2::date", [accountId, today()]);
  return Number(row?.calls ?? 0);
}

export async function countCalls(database: Database, accountId: string, calls: number): Promise<void> {
  if (calls > 0) await database.query(`INSERT INTO openmerit.daily_calls (account_id, day, calls) VALUES ($1, $2::date, $3)
    ON CONFLICT (account_id, day) DO UPDATE SET calls = openmerit.daily_calls.calls + excluded.calls`, [accountId, today(), calls]);
}

/** Seconds until the next UTC day, when the cap resets. */
export const untilTomorrow = () => Math.ceil((Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate() + 1) - Date.now()) / 1000);
