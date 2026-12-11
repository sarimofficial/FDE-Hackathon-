// The tenant router (TENANCY.md, section 4): the ONE place that turns a tenant
// context into an inventory database connection.
//
// - Shared tier: the shared Hyperdrive config (env.HYPERDRIVE), shared tables with
//   forced row-level security.
// - Dedicated tier: the Hyperdrive config named in the company's registry row (for
//   example env.HYPERDRIVE_ENTERPRISE), pointing at that company's own database.
//
// Either way the caller then goes through forTenant (src/tenant.ts), which sets the
// company for one transaction, so the tools never know which tier they are on.
//
// It FAILS CLOSED: a dedicated company whose binding is missing, misnamed or not a
// Hyperdrive config gets a clear error, and is never sent to the shared database.
import type { TenantContext } from "./context";

// Only names of this shape are ever looked up, so a registry row cannot point a
// company at another kind of binding (DB, a secret, a variable).
const BINDING = /^HYPERDRIVE_[A-Z0-9_]+$/;

export type Route = { ok: true; connectionString: string } | { ok: false; message: string };

const UNAVAILABLE =
  "Your company's inventory database is not available on this server right now. Nothing was read or changed. Contact Stockroom support.";

function connectionStringOf(binding: unknown): string | null {
  const value = (binding as { connectionString?: unknown } | undefined)?.connectionString;
  return typeof value === "string" && value !== "" ? value : null;
}

// bindings is the Worker's env. Typed loosely on purpose: a dedicated binding is
// chosen by name at run time, and checked here before it is used.
export function inventoryDatabaseFor(bindings: object, ctx: Pick<TenantContext, "tier" | "databaseBinding">): Route {
  const env = bindings as Record<string, unknown>;
  if (ctx.tier === "shared") {
    const shared = connectionStringOf(env.HYPERDRIVE);
    return shared ? { ok: true, connectionString: shared } : { ok: false, message: UNAVAILABLE };
  }
  const name = ctx.databaseBinding;
  if (!name || !BINDING.test(name) || !Object.hasOwn(env, name)) return { ok: false, message: UNAVAILABLE };
  const dedicated = connectionStringOf(env[name]);
  return dedicated ? { ok: true, connectionString: dedicated } : { ok: false, message: UNAVAILABLE };
}
