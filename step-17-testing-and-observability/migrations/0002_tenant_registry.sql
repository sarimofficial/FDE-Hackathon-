-- The tenant registry: which isolation tier each company is on (TENANCY.md, section 3).
-- It lives in D1, beside Better Auth's "organization" table, because the server must
-- know a company's tier BEFORE it can choose which sales database to open.
--
-- No row means the company is on the shared tier (shared tables with row-level
-- security, through the HYPERDRIVE binding). A dedicated company names the Worker
-- binding of its own Hyperdrive config; the server never builds that name from input.
CREATE TABLE "tenant" (
  "organizationId" TEXT NOT NULL PRIMARY KEY REFERENCES "organization" ("id") ON DELETE CASCADE,
  "tier" TEXT NOT NULL CHECK ("tier" IN ('shared', 'dedicated')),
  "databaseBinding" TEXT,
  "createdAt" DATE NOT NULL,
  -- IS NOT NULL is spelled out: a CHECK whose result is NULL passes in SQLite, and
  -- NULL GLOB '...' is NULL, so without it a dedicated company could have no binding.
  CHECK (
    ("tier" = 'shared' AND "databaseBinding" IS NULL)
    OR ("tier" = 'dedicated' AND "databaseBinding" IS NOT NULL AND "databaseBinding" GLOB 'HYPERDRIVE_[A-Z0-9_]*')
  )
);
