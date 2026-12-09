// Every sales database on a Neon branch, and who may connect to it (TENANCY.md, §2-4).
// The same list is used by db:tenants, db:migrate:all, db:app-role and db:hyperdrive.
//
// - The SHARED database holds every shared-tier company (shared tables, forced RLS).
// - Each DEDICATED database holds one enterprise company. It has the same tables and
//   the same forced RLS, but its own login role and its own Hyperdrive config, and
//   only that role may connect to it. A leaked password opens one database, not all.
//
// None of this is secret: database, role, binding and config names. Passwords live
// only in Hyperdrive and in git-ignored files.
export const SHARED = {
  database: "neondb",
  role: "stockroom_app",
  binding: "HYPERDRIVE",
  config: "learn-mcp-step-09-sales",
};

export const DEDICATED = [
  {
    database: "stockroom_enterprise",
    role: "stockroom_enterprise_app",
    binding: "HYPERDRIVE_ENTERPRISE",
    config: "learn-mcp-step-09-enterprise",
  },
];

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
