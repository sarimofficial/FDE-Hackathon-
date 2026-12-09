// Applies the numbered SQL files in db/migrations/ to Neon, once each and in order.
//
//   npm run db:migrate        (reads MIGRATION_DATABASE_URL from .env.migrate)
//
// It runs on my computer, never in the Worker, and connects as the database owner
// through Neon's DIRECT address (no "-pooler"), because it takes a session lock.
//
// Rules it enforces:
// - Each file runs in its own transaction: a file that fails changes nothing.
// - public.schema_migrations records each file that ran and its checksum.
// - A file that already ran and was edited afterwards stops the run. Never edit an
//   applied migration: add a new numbered file instead.
// - An advisory lock stops two runs from migrating the same database at once.
// - Migration files must not contain their own BEGIN or COMMIT.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import pg from "pg";

const DEFAULT_DIR = fileURLToPath(new URL("../db/migrations/", import.meta.url));
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;
const LOCK_KEY = "stockroom_migrations";

export async function migrate(connectionString, { dir = DEFAULT_DIR, log = console.log } = {}) {
  const client = new pg.Client({ connectionString });
  client.on("error", (error) => console.error("Postgres connection error:", error.message));
  await client.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1))", [LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename   text PRIMARY KEY,
        checksum   text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);
    const { rows } = await client.query("SELECT filename, checksum FROM public.schema_migrations");
    const applied = new Map(rows.map((row) => [row.filename, row.checksum]));

    const files = (await readdir(dir)).filter((name) => FILE_NAME.test(name)).sort();
    let ran = 0;
    for (const file of files) {
      // Git on Windows may turn LF into CRLF; the checksum ignores that difference.
      const sql = (await readFile(join(dir, file), "utf8")).replace(/\r\n/g, "\n");
      const checksum = createHash("sha256").update(sql).digest("hex");
      if (applied.has(file)) {
        if (applied.get(file) !== checksum) {
          throw new Error(`${file} was edited after it ran. Put the change in a new migration file instead.`);
        }
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO public.schema_migrations (filename, checksum) VALUES ($1, $2)", [file, checksum]);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`${file} failed and was rolled back: ${error.message}`);
      }
      log(`applied  ${file}`);
      ran += 1;
    }
    log(ran === 0 ? "Up to date: no new migrations." : `Done: ${ran} migration(s) applied.`);
    return ran;
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext($1))", [LOCK_KEY]).catch(() => undefined);
    await client.end();
  }
}

// Run from the command line (not when imported by the tests).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.env.MIGRATION_DATABASE_URL;
  if (!url) {
    console.error("MIGRATION_DATABASE_URL is not set. Copy .env.migrate.example to .env.migrate and fill it in.");
    process.exit(1);
  }
  // URL.canParse never throws, so a bad value is never echoed (it may hold a password).
  if (!URL.canParse(url) || !/^postgres(ql)?:$/.test(new URL(url).protocol)) {
    console.error("MIGRATION_DATABASE_URL is not a postgresql:// URL. Paste Neon's 'Copy snippet' value after the = sign, on one line.");
    process.exit(1);
  }
  if (new URL(url).hostname.includes("-pooler")) {
    console.error("Use Neon's direct address for migrations (turn off 'Connection pooling' in Neon's Connect dialog).");
    process.exit(1);
  }
  try {
    await migrate(url);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
