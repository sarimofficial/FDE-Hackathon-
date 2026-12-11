// npm run stripe:setup: sets up Stripe (TEST MODE ONLY) for the production Worker, in one go.
//
// 1. The two paid plans as Stripe products with a monthly price each (Pro $19, Team $49), found again by their
//    lookup keys, so running this twice creates nothing new.
// 2. Their price IDs written into env.production's vars in wrangler.jsonc (price IDs are not secrets).
// 3. A webhook endpoint at <production>/stripe/webhook for the three events that change a plan. Stripe shows the
//    endpoint's signing secret only when it is created, so it goes straight into `wrangler secret put
//    STRIPE_WEBHOOK_SECRET --env production`, on wrangler's stdin, never printed.
// 4. The secret key itself into `wrangler secret put STRIPE_SECRET_KEY --env production`, the same way.
//
// It reads the key from .env.stripe (git-ignored; copy .env.stripe.example). It refuses a live key (sk_live_...).
// Run it after the first deploy (a secret needs the Worker to exist), then deploy again for the new vars.
//   --recreate-webhook   delete this URL's endpoint and make a new one (a new signing secret), e.g. after a leak
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const ROOT = new URL("../", import.meta.url);
const key = parseEnv(readFileSync(new URL(".env.stripe", ROOT), "utf8")).STRIPE_SECRET_KEY ?? "";
if (!key.startsWith("sk_test_")) {
  console.error("STRIPE_SECRET_KEY in .env.stripe must be a TEST-mode secret key (sk_test_...). Nothing was done.");
  process.exit(1);
}
const wranglerPath = new URL("wrangler.jsonc", ROOT);
const wranglerText = readFileSync(wranglerPath, "utf8");
const wranglerJson = JSON.parse(wranglerText.split("\n").filter((line) => !line.trim().startsWith("//")).join("\n"));
const base = wranglerJson.env.production.vars.BETTER_AUTH_URL;
const WEBHOOK_URL = `${base}/stripe/webhook`;
const EVENTS = ["checkout.session.completed", "customer.subscription.updated", "customer.subscription.deleted"];
const PLANS = [
  { id: "pro", name: "Stockroom Inventory Pro", cents: 1900, lookup: "stockroom_inventory_pro_monthly", varName: "STRIPE_PRICE_PRO" },
  { id: "team", name: "Stockroom Inventory Team", cents: 4900, lookup: "stockroom_inventory_team_monthly", varName: "STRIPE_PRICE_TEAM" },
];

async function stripe(method, path, params) {
  const body = params ? new URLSearchParams(params) : undefined;
  const url = `https://api.stripe.com/v1/${path}${method === "GET" && params ? `?${body}` : ""}`;
  const response = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/x-www-form-urlencoded" },
    body: method === "GET" ? undefined : body,
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`Stripe ${method} ${path}: ${response.status} ${json?.error?.message ?? ""}`);
  return json;
}

// 1. Products and prices.
const prices = {};
for (const plan of PLANS) {
  const found = await stripe("GET", "prices", { "lookup_keys[]": plan.lookup, active: "true" });
  let price = found.data[0];
  if (!price) {
    const product = await stripe("POST", "products", { name: plan.name, "metadata[plan]": plan.id });
    price = await stripe("POST", "prices", {
      product: product.id,
      currency: "usd",
      unit_amount: String(plan.cents),
      "recurring[interval]": "month",
      lookup_key: plan.lookup,
    });
    console.log(`created  ${plan.name}: ${price.id}`);
  } else {
    console.log(`found    ${plan.name}: ${price.id}`);
  }
  prices[plan.varName] = price.id;
}

// 2. The price IDs into env.production's vars (only the lines after "ENVIRONMENT": "production").
const marker = wranglerText.indexOf('"ENVIRONMENT": "production"');
if (marker < 0) throw new Error("wrangler.jsonc has no production section.");
let tail = wranglerText.slice(marker);
for (const [name, id] of Object.entries(prices)) tail = tail.replace(new RegExp(`"${name}": "[^"]*"`), `"${name}": "${id}"`);
writeFileSync(wranglerPath, wranglerText.slice(0, marker) + tail);
console.log("wrote the price IDs into env.production.vars in wrangler.jsonc");

// 3 and 4. Secrets, on wrangler's stdin.
const wrangler = fileURLToPath(new URL("node_modules/wrangler/bin/wrangler.js", ROOT));
function putSecret(name, value) {
  const result = spawnSync(process.execPath, [wrangler, "secret", "put", name, "--env", "production"], {
    cwd: fileURLToPath(ROOT),
    input: value,
    encoding: "utf8",
  });
  if (result.status !== 0) throw new Error(`wrangler secret put ${name} failed: ${(result.stderr || result.stdout).replaceAll(value, "***")}`);
  console.log(`set      ${name} on the production Worker`);
}

const endpoints = await stripe("GET", "webhook_endpoints", { limit: "100" });
const existing = endpoints.data.find((endpoint) => endpoint.url === WEBHOOK_URL);
if (existing && process.argv.includes("--recreate-webhook")) {
  await stripe("DELETE", `webhook_endpoints/${existing.id}`);
  console.log(`deleted  the old webhook endpoint ${existing.id}`);
}
if (existing && !process.argv.includes("--recreate-webhook")) {
  console.log(`found    webhook endpoint ${existing.id} for ${WEBHOOK_URL} (its secret is already set; --recreate-webhook for a new one)`);
} else {
  const params = { url: WEBHOOK_URL, description: "learn-mcp-step-21: plan changes" };
  EVENTS.forEach((event, index) => (params[`enabled_events[${index}]`] = event));
  const created = await stripe("POST", "webhook_endpoints", params);
  console.log(`created  webhook endpoint ${created.id} for ${WEBHOOK_URL}`);
  putSecret("STRIPE_WEBHOOK_SECRET", created.secret);
}
putSecret("STRIPE_SECRET_KEY", key);
console.log("Done. Deploy again (npm run deploy:production) so the Worker gets the price IDs.");
