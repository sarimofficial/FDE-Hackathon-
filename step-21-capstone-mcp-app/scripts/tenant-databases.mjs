// Every inventory database on a Neon branch, and who may connect to it.
// The same list is used by db:tenants, db:migrate:all, db:app-role and db:hyperdrive.
//
// - The SHARED database holds every company (shared tables, forced RLS).
// - DEDICATED is empty: Stockroom Inventory has no enterprise tier yet (NOTES.md says why: none of its first
//   customers asks for a database of their own). The tenant router and these scripts still handle one, so adding
//   an enterprise customer later is an entry here, a binding in wrangler.jsonc and a registry row, not a rewrite.
//
// None of this is secret: database, role, binding and config names. Passwords live
// only in Hyperdrive and in git-ignored files.
export const SHARED = {
  database: "neondb",
  role: "stockroom_app",
  binding: "HYPERDRIVE",
  config: "learn-mcp-step-21-inventory",
};

export const DEDICATED = [];

export const ALL = [SHARED, ...DEDICATED];

// The names go into SQL as identifiers (CREATE DATABASE cannot take a $1 parameter),
// so they are checked here against a strict pattern first.
const NAME = /^[a-z][a-z0-9_]{0,62}$/;
for (const tenant of ALL) {
  if (!NAME.test(tenant.database) || !NAME.test(tenant.role)) throw new Error(`Unsafe name in ${JSON.stringify(tenant)}`);
}

// The same server and login, pointed at another database.
export function onDatabase(url, database) {
  const copy = new URL(url);
  copy.pathname = `/${database}`;
  return copy;
}
