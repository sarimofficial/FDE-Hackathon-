// Step 20: the two Stripe secrets (test mode), set with `wrangler secret put STRIPE_SECRET_KEY --env production` and
// `... STRIPE_WEBHOOK_SECRET ...` (scripts/stripe-setup.mjs does both). Optional on purpose: development and the tests
// run without them, and the code that needs them refuses ("Payments are not set up") when they are missing.
declare namespace Cloudflare {
  interface Env {
    STRIPE_SECRET_KEY?: string;
    STRIPE_WEBHOOK_SECRET?: string;
    FREE_MONTHLY_UNITS?: string; // optional demo setting, see applyFreeMonthlyUnits in plans.ts
  }
}
