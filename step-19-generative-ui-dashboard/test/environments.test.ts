// Step 18: the three environments in wrangler.jsonc (ENVIRONMENTS.md).
//
// The tenant-isolation promise for this step is that staging and production share no tenant data and no
// settings. Every place a company's data or settings can live is a binding: D1 (sign-ins, companies, the tenant
// registry), KV (the settings cache), Hyperdrive (the Neon branch), the queues and the Workflow (background work
// carrying a company's envelope), and the Durable Objects (which belong to their Worker, so a different Worker
// name is enough). So these tests read wrangler.jsonc and fail if any of them is shared, or if a deployed
// environment still has a placeholder ID or is missing a binding the code needs.
import { describe, expect, inject, it } from "vitest";

const ENVIRONMENTS = inject("wranglerEnvironments");
const { development, staging, production } = ENVIRONMENTS;
const DEPLOYED = { staging, production };

type Config = typeof staging;

// Every identifier of a resource that could hold a company's data or settings.
function resources(config: Config): string[] {
  return [
    `worker:${config.name}`,
    `url:${config.vars.BETTER_AUTH_URL}`,
    ...config.kv_namespaces.map((kv) => `kv:${kv.id}`),
    ...config.d1_databases.flatMap((d1) => [`d1:${d1.database_name}`, `d1:${d1.database_id}`]),
    ...config.hyperdrive.map((hyperdrive) => `hyperdrive:${hyperdrive.id}`),
    ...config.queues.producers.map((producer) => `queue:${producer.queue}`),
    ...config.queues.consumers.flatMap((consumer) => [`queue:${consumer.queue}`, ...(consumer.dead_letter_queue ? [`queue:${consumer.dead_letter_queue}`] : [])]),
    ...config.workflows.map((workflow) => `workflow:${workflow.name}`),
  ];
}

// The bindings the code reads (src/index.ts), by kind.
function bindings(config: Config) {
  return {
    kv: config.kv_namespaces.map((kv) => kv.binding).sort(),
    d1: config.d1_databases.map((d1) => d1.binding).sort(),
    hyperdrive: config.hyperdrive.map((hyperdrive) => hyperdrive.binding).sort(),
    durableObjects: config.durable_objects.bindings.map((binding) => `${binding.name}:${binding.class_name}`).sort(),
    producers: config.queues.producers.map((producer) => producer.binding).sort(),
    workflows: config.workflows.map((workflow) => `${workflow.binding}:${workflow.class_name}`).sort(),
    ai: config.ai?.binding,
    version: config.version_metadata?.binding,
    vars: Object.keys(config.vars).sort(),
    secrets: [...(config.secrets?.required ?? [])].sort(),
  };
}

describe("the environments in wrangler.jsonc", () => {
  it("staging and production share no Worker, address, D1, KV, Hyperdrive config, queue or Workflow", () => {
    const shared = resources(staging).filter((resource) => resources(production).includes(resource));
    expect(shared).toEqual([]);
  });

  it("development shares nothing with staging or production either", () => {
    const deployed = [...resources(staging), ...resources(production)];
    expect(resources(development).filter((resource) => deployed.includes(resource))).toEqual([]);
  });

  it.each(Object.entries(DEPLOYED))("%s has every binding, variable and secret the code needs, the same as development", (_name, config) => {
    expect(bindings(config)).toEqual(bindings(development));
  });

  it.each(Object.entries(DEPLOYED))("%s has a real ID for every resource, or (staging only) the documented not-provisioned marker", (name, config) => {
    const ids = [...config.kv_namespaces.map((kv) => kv.id), ...config.d1_databases.map((d1) => d1.database_id), ...config.hyperdrive.map((h) => h.id)];
    // Step 19 never provisioned staging (ENVIRONMENTS.md says so), so its IDs carry one named marker that makes
    // `deploy:staging` fail loudly. Production must always have real IDs.
    const realId = /^[0-9a-f]{32}$|^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    const allowed = name === "staging" ? new RegExp(`${realId.source}|^staging-not-provisioned-in-step-19$`) : realId;
    for (const id of ids) expect(id).toMatch(allowed);
  });

  it("each environment names itself, and only production is called production", () => {
    expect(development.vars.ENVIRONMENT).toBe("development");
    expect(staging.vars.ENVIRONMENT).toBe("staging");
    expect(production.vars.ENVIRONMENT).toBe("production");
    expect(staging.name).toBe("learn-mcp-step-19-staging");
    expect(production.name).toBe("learn-mcp-step-19");
  });

  it("the deployed addresses are https and end at the Worker's own name; development stays on this computer", () => {
    expect(staging.vars.BETTER_AUTH_URL).toMatch(/^https:\/\/learn-mcp-step-19-staging\./);
    expect(production.vars.BETTER_AUTH_URL).toMatch(/^https:\/\/learn-mcp-step-19\./);
    expect(development.vars.BETTER_AUTH_URL).toMatch(/^http:\/\/localhost:/);
  });

  it("development's IDs are not real, so a deploy without --env cannot reach a real database", () => {
    for (const d1 of development.d1_databases) expect(d1.database_id).toMatch(/^local-/);
    for (const kv of development.kv_namespaces) expect(kv.id).toMatch(/^local-/);
    for (const hyperdrive of development.hyperdrive) expect(hyperdrive.id).toMatch(/^local-/);
  });
});
