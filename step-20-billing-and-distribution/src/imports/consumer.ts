// The Worker's queue() handler for the order-imports queue and its dead-letter queue (step 12).
//
// A queue delivers each message AT LEAST once, in batches, long after the tool call that sent it.
// So this code assumes three things: a message can arrive twice, the person who started the import
// may no longer be allowed to, and the body is not trusted just because our own tool wrote it.
//
// What happens to one message (processBatch):
//  1. The body is validated (src/imports/message.ts). A body that is not a valid message is
//     dropped: the same bytes would fail the same way, so a retry only wastes time.
//  2. The company and person are read from the TENANT ENVELOPE only. The company's database is
//     chosen by the same tenant router as every tool (D1 registry -> salesDatabaseFor), and every
//     statement then runs through forTenant, so row-level security limits it to that company.
//  3. The import is LOCKED (SELECT ... FOR UPDATE) and must belong to the envelope's company
//     (row-level security: another company's import does not exist here) and to the envelope's
//     person. Anything else is dropped, and writes nothing.
//  4. AUTHORITY AT RUN TIME: right before writing, the person's CURRENT membership and role are
//     read from D1 (the same table the tools check on every request). If they were removed, or are
//     no longer an admin, the import is marked refused, with the reason, and nothing is written.
//     Every later message of that import finds it refused and does nothing.
//  5. Each row is checked (checkRow), and the valid ones are written in one go (src/imports/
//     write-batch.ts). A bad row is recorded as failed, with a reason, and the batch carries on.
//
// IDEMPOTENT by import ID + row number: a row's order and its import_rows record are written in
// the same transaction, import_rows has the primary key (org_id, import_id, row_no), and rows that
// are already recorded are skipped. A message delivered twice, or retried after a crash, therefore
// never creates a second order. One message is one transaction: it is all recorded or not at all.
//
// RETRY or NOT (the rule): a problem that another attempt could fix is retried; a problem that
// would repeat is recorded or dropped, never retried.
//  - retry:  the database or D1 could not be reached (connection errors, timeouts, deadlocks), and
//            anything unexpected. After max_retries (wrangler.jsonc) Cloudflare moves the message
//            to the dead-letter queue, where processDeadLetter records its rows as failed.
//  - not:    an invalid message, an unknown import, a refused person, an invalid row, a customer
//            or product that does not exist. These are answered once.
import { z } from "zod";
import { todayInPakistan } from "../dates";
import { recordAudit } from "../audit";
import { currentRole } from "../identity";
import { backgroundRefusal, PLAN_ENDED_REASON } from "../billing/store";
import { errorKind } from "../safe-log";
import { tierOf } from "../tenancy/context";
import { salesDatabaseFor } from "../tenancy/router";
import { forTenant } from "../tenant";
import { quoted as quotedText } from "../untrusted";
import { ADVANCE_IMPORT_SQL, type ImportStatus, INSERT_FAILED_ROWS_SQL, LOCK_IMPORT_SQL, REFUSE_IMPORT_SQL, TERMINAL } from "./imports";
import { ImportMessage, isOrderImportsDlq, isOrderImportsQueue } from "./message";
import { type CheckedRow, type RowFailure, unrecordedRows, writeBatch } from "./write-batch";
import type { Client } from "pg";

export interface ConsumerDeps {
  db: D1Database; // Better Auth's tables: who is a member, with which role, and the tenant registry
  bindings: object; // the Worker's env: the Hyperdrive bindings the tenant router picks from
}

export type Outcome = { kind: "ack" | "retry"; note: string };

const MAX_REASON = 300; // import_rows.reason is limited to this (migration 0012)

export const GAVE_UP_REASON =
  "This row was not imported: its batch could not be saved after several tries because the database was not reachable. " +
  "It is safe to import this row again in a new import.";

// ---------- the queue() entry point ----------

export async function handleQueue(batch: MessageBatch<unknown>, deps: ConsumerDeps): Promise<void> {
  const work = isOrderImportsQueue(batch.queue) ? processBatch : isOrderImportsDlq(batch.queue) ? processDeadLetter : null;
  if (!work) {
    // A name in wrangler.jsonc that this code does not know: fail loudly, and keep the messages.
    console.error(`queue(): no handler for the queue "${batch.queue}"`);
    batch.retryAll();
    return;
  }
  // One message at a time: each is its own transaction, and one connection at a time is gentle on Neon.
  for (const message of batch.messages) {
    try {
      const outcome = await work(message.body, deps);
      console.log(JSON.stringify({ event: "order_import_message", queue: batch.queue, message: message.id, attempt: message.attempts, ...outcome }));
      if (outcome.kind === "retry") message.retry({ delaySeconds: retryDelay(message.attempts) });
      else message.ack();
    } catch (error) {
      // Not a known outcome, so possibly temporary: retry, and let the dead-letter queue catch it
      // if it keeps failing. The log gets the kind of error, never a message that could quote a row.
      console.error(`${batch.queue}: message ${message.id} failed on attempt ${message.attempts}: ${describe(error)}; will retry`);
      message.retry({ delaySeconds: retryDelay(message.attempts) });
    }
  }
}

// 10, 20, 40, 80 ... seconds, at most 5 minutes.
export function retryDelay(attempts: number): number {
  return Math.min(300, 10 * 2 ** Math.max(0, attempts - 1));
}

// Step 16: the error's kind only (src/safe-log.ts), never its message, which could quote a CSV value.
function describe(error: unknown): string {
  const pgError = error as { code?: unknown; constraint?: unknown };
  if (typeof pgError?.code === "string") return `Postgres error ${pgError.code}${typeof pgError.constraint === "string" ? ` (${pgError.constraint})` : ""}`;
  return errorKind(error);
}

// Step 16: the identity the dead-letter handler runs under. It acts for no person (it only records rows as failed).
export const DEAD_LETTER_IDENTITY = "service:imports-dead-letter";

// One audit row per message, in the same transaction as its writes: a batch acts for the person who started
// the import (their authority is re-checked right before), the dead-letter handler for its service identity.
function importAudit(actor: { kind: "person" | "service"; id: string }, tool: string, outcome: "ok" | "refused", requestId: string) {
  return { actorKind: actor.kind, actor: actor.id, clientId: null, tool, outcome, requestId };
}

// ---------- shared: validate, route, lock the import, check it is the envelope's ----------

interface LockedImport {
  created_by: string;
  status: ImportStatus;
  total_rows: number;
}

async function inLockedImport(
  raw: unknown,
  deps: ConsumerDeps,
  work: (pg: Client, locked: LockedImport, message: ImportMessage) => Promise<string>,
): Promise<Outcome> {
  const parsed = ImportMessage.safeParse(raw);
  if (!parsed.success) return { kind: "ack", note: "dropped: not a valid import message" };
  const message = parsed.data;
  const { orgId, userId } = message.envelope;
  // The company's database, by the tenant router. It fails closed: a dedicated company whose
  // binding is missing is never sent to the shared database.
  const route = salesDatabaseFor(deps.bindings, await tierOf(deps.db, orgId));
  if (!route.ok) return { kind: "retry", note: "the company's sales database is not available" };
  const note = await forTenant(
    route.connectionString,
    { orgId },
    async (pg) => {
      const locked = (await pg.query<LockedImport>(LOCK_IMPORT_SQL, [orgId, message.import_id])).rows[0];
      // Row-level security shows only this company's imports, so another company's import ID is "no such import".
      if (!locked) return "dropped: no such import in this company";
      if (locked.created_by !== userId) return "dropped: the envelope's person did not start this import";
      return work(pg, locked, message);
    },
    { readOnly: false },
  );
  return { kind: "ack", note };
}

// ---------- the order-imports queue ----------

// Why the person may no longer import, or null if they still may. Reads D1 NOW, not a role
// remembered from when the import started.
async function refusalReason(db: D1Database, userId: string, orgId: string): Promise<string | null> {
  const role = await currentRole(db, userId, orgId);
  if (role === null) {
    return "The person who started this import is no longer a member of the company. The remaining batches were not imported.";
  }
  if (role !== "admin") {
    return "The person who started this import is no longer a company admin, so they may not import orders. The remaining batches were not imported.";
  }
  return null;
}

export async function processBatch(raw: unknown, deps: ConsumerDeps): Promise<Outcome> {
  return inLockedImport(raw, deps, async (pg, locked, message) => {
    const { orgId, userId } = message.envelope;
    if (TERMINAL.includes(locked.status)) return `nothing to do: the import is already ${locked.status}`;

    const person = { kind: "person" as const, id: userId };
    // Step 20: the person's right AND the company's plan, both read now, before each batch.
    const refusal = (await refusalReason(deps.db, userId, orgId)) ?? (await backgroundRefusal(deps.bindings, orgId));
    if (refusal) {
      await pg.query(REFUSE_IMPORT_SQL, [orgId, message.import_id, refusal]);
      await recordAudit(pg, orgId, importAudit(person, "imports.batch", "refused", message.envelope.requestId));
      return refusal === PLAN_ENDED_REASON ? "refused: the company's plan no longer includes imports" : "refused: the person is no longer allowed to import orders";
    }

    // Rows an earlier delivery of this message already recorded are skipped; the rest are checked.
    const today = todayInPakistan();
    const checked: CheckedRow[] = [];
    const rejected: RowFailure[] = [];
    for (const row of await unrecordedRows(pg, orgId, message.import_id, message)) {
      const result = checkRow(row, message.columns, today);
      if (result.ok) checked.push(result.row);
      else rejected.push({ row_no: row.row_no, code: result.code, reason: result.reason });
    }
    const written = await writeBatch(pg, orgId, message.import_id, message, checked, rejected);
    await pg.query(ADVANCE_IMPORT_SQL, [orgId, message.import_id]);
    await recordAudit(pg, orgId, importAudit(person, "imports.batch", "ok", message.envelope.requestId));
    return `batch ${message.batch} written: ${written.created} created, ${written.failed} failed, ${written.alreadyRecorded} already recorded`;
  });
}

// ---------- the dead-letter queue ----------

// A message lands here after max_retries failed attempts. Its rows were never written, so record each
// as failed, which lets the import finish instead of waiting for rows that will never arrive. It
// creates no order and uses no one's authority, so there is no role to re-check; it still needs the
// import to belong to the envelope's company and person, like every other message.
export async function processDeadLetter(raw: unknown, deps: ConsumerDeps): Promise<Outcome> {
  return inLockedImport(raw, deps, async (pg, locked, message) => {
    const { orgId } = message.envelope;
    if (TERMINAL.includes(locked.status)) return `nothing to do: the import is already ${locked.status}`;
    const todo = await unrecordedRows(pg, orgId, message.import_id, message);
    if (todo.length > 0) {
      await pg.query(INSERT_FAILED_ROWS_SQL, [
        orgId,
        message.import_id,
        todo.map((row) => row.row_no),
        todo.map(() => "gave_up"),
        todo.map(() => GAVE_UP_REASON),
      ]);
    }
    await pg.query(ADVANCE_IMPORT_SQL, [orgId, message.import_id]);
    await recordAudit(pg, orgId, importAudit({ kind: "service", id: DEAD_LETTER_IDENTITY }, "imports.dead_letter", "ok", message.envelope.requestId));
    return `dead letter: batch ${message.batch}, ${todo.length} row(s) marked failed`;
  });
}

// ---------- one row ----------

type Row = ImportMessage["rows"][number];
type Checked = { ok: true; row: CheckedRow } | { ok: false; code: string; reason: string };

const Email = z.email().max(200);
// A value from the file, kept short in reasons. The shared quoted() (src/untrusted.ts) also removes the hidden
// characters, so a CSV value cannot fake a line break or hide text in a reason the model reads.
const quoted = (value: string) => quotedText(value, 60);
const bad = (code: string, reason: string): Checked => ({ ok: false, code, reason: reason.slice(0, MAX_REASON) });
const EARLIEST_DATE = "2000-01-01"; // an order older than this is a typo, and keeps the date inside what Postgres accepts

// Checks one CSV row. These are the same limits as create_order's input schema, applied here
// because the tool only checked the file's shape. Whatever passes is something the database accepts.
export function checkRow(row: Row, columns: number, today: string): Checked {
  if (row.values !== columns) return bad("wrong_column_count", `The row has ${row.values} value(s) but the header has ${columns} column(s).`);
  if (!Email.safeParse(row.customer_email).success) {
    return bad("bad_email", row.customer_email === "" ? "customer_email is empty." : `customer_email ${quoted(row.customer_email)} is not a valid email address.`);
  }
  if (row.product === "") return bad("bad_product", "product is empty.");
  if (row.product.length > 100) return bad("bad_product", "product is longer than 100 characters.");
  const quantity = /^\d{1,4}$/.test(row.quantity) ? Number(row.quantity) : NaN;
  if (!(quantity >= 1 && quantity <= 1000)) {
    return bad("bad_quantity", `quantity ${quoted(row.quantity)} is not a whole number from 1 to 1000.`);
  }
  let date = today;
  if (row.order_date !== "") {
    const real = /^\d{4}-\d{2}-\d{2}$/.test(row.order_date) && !Number.isNaN(Date.parse(row.order_date));
    // Date.parse accepts 2026-02-31 as 3 March, so the date must also survive a round trip.
    if (!real || new Date(Date.parse(row.order_date)).toISOString().slice(0, 10) !== row.order_date) {
      return bad("bad_date", `order_date ${quoted(row.order_date)} is not a real date like 2026-11-01.`);
    }
    if (row.order_date < EARLIEST_DATE) return bad("bad_date", `order_date ${row.order_date} is before ${EARLIEST_DATE}.`);
    if (row.order_date > today) return bad("future_date", `order_date ${row.order_date} is in the future (today is ${today}).`);
    date = row.order_date;
  }
  return { ok: true, row: { row_no: row.row_no, customerEmail: row.customer_email, product: row.product, quantity, orderDate: date } };
}
