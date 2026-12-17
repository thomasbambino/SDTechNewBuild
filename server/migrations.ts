// Boot-time schema migrations.
//
// Runs idempotent `ADD COLUMN IF NOT EXISTS` statements against the live
// database every time the server starts. This is deliberately lightweight —
// no versioning table, no up/down scripts — because the only kind of
// schema change we make from the app layer is additive. For destructive
// changes, use `drizzle-kit push` manually.
//
// Each statement MUST be safe to run repeatedly with no effect after the
// first time (that's what `IF NOT EXISTS` guarantees).

import postgres from "postgres";

const STATEMENTS: string[] = [
  // Stripe integration — see shared/schema.ts
  `ALTER TABLE clients       ADD COLUMN IF NOT EXISTS stripe_customer_id       TEXT`,
  `ALTER TABLE service_plans ADD COLUMN IF NOT EXISTS stripe_product_id        TEXT`,
  `ALTER TABLE service_plans ADD COLUMN IF NOT EXISTS stripe_price_id          TEXT`,
  `ALTER TABLE client_plans  ADD COLUMN IF NOT EXISTS stripe_subscription_id   TEXT`,
  `ALTER TABLE client_plans  ADD COLUMN IF NOT EXISTS stripe_status            TEXT`,
  `ALTER TABLE client_plans  ADD COLUMN IF NOT EXISTS current_period_end       TIMESTAMP`,
  `ALTER TABLE client_plans  ADD COLUMN IF NOT EXISTS cancel_at_period_end     BOOLEAN DEFAULT FALSE`,
  `ALTER TABLE client_plans  ADD COLUMN IF NOT EXISTS default_payment_method_id TEXT`,
  // Printable report opt-in for client notes — see shared/schema.ts
  `ALTER TABLE client_notes  ADD COLUMN IF NOT EXISTS is_printable             BOOLEAN DEFAULT FALSE`,
];

export async function runBootMigrations(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.warn("[migrations] DATABASE_URL not set — skipping");
    return;
  }
  // Short-lived dedicated connection so a hang here doesn't leak into the
  // app's connection pool. `max: 1` + `idle_timeout: 5` keeps it tiny.
  const sql = postgres(url, { max: 1, idle_timeout: 5 });
  try {
    for (const stmt of STATEMENTS) {
      try {
        await sql.unsafe(stmt);
      } catch (err: any) {
        // Don't abort boot on a migration failure — surface it loudly but
        // let the server come up. Missing columns will manifest as 500s on
        // the specific endpoints, which is more diagnosable than a dead
        // deploy.
        console.error(`[migrations] failed: ${stmt}\n  → ${err?.message || err}`);
      }
    }
    console.log(`[migrations] ran ${STATEMENTS.length} idempotent statements`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}
