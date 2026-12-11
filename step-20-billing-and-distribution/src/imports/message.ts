// What travels on the order-imports queue (step 12): one message per batch of up to 50 CSV rows,
// wrapped in the step 7 tenant envelope (company, person, request).
//
// The consumer never trusts a message because it came from our own producer: it validates the
// body again (a queue can be sent to by anything holding its binding, and the body outlives the
// request that made it), refuses an unsafe company or user ID, and re-checks the person's
// authority before it writes (src/imports/consumer.ts).
import { z } from "zod";
import { isTenantPart, type TenantEnvelope } from "../tenancy/names";
import { BATCH_SIZE, type CsvRow, inBatches, MAX_ROWS, MAX_VALUE_CHARS } from "./csv";

// The step number is in the queue names on purpose: a queue has one consumer, so a later step that
// copies this config with the same names would take this step's messages.
// Step 18: each environment has its own queues too (learn-mcp-step-20-dev-…, learn-mcp-step-20-staging-…,
// learn-mcp-step-20-…), so the consumer recognises a queue by the END of its name, and one build of the
// code runs in every environment. test/imports.test.ts checks every environment in wrangler.jsonc.
export const ORDER_IMPORTS_SUFFIX = "-order-imports";
export const ORDER_IMPORTS_DLQ_SUFFIX = "-order-imports-dlq";
// Production's names, used by the tests as an example of each kind.
export const ORDER_IMPORTS_QUEUE = `learn-mcp-step-20${ORDER_IMPORTS_SUFFIX}`;
export const ORDER_IMPORTS_DLQ = `learn-mcp-step-20${ORDER_IMPORTS_DLQ_SUFFIX}`;

export function isOrderImportsQueue(name: string): boolean {
  return name.startsWith("learn-mcp-step-20") && name.endsWith(ORDER_IMPORTS_SUFFIX);
}

export function isOrderImportsDlq(name: string): boolean {
  return name.startsWith("learn-mcp-step-20") && name.endsWith(ORDER_IMPORTS_DLQ_SUFFIX);
}

const Part = z.string().refine(isTenantPart, { error: "Not a safe company or user ID." });
const Value = z.string().max(MAX_VALUE_CHARS);

export const ImportMessage = z.object({
  kind: z.literal("order-import-batch"),
  // The tenant envelope. The consumer reads the company and person ONLY from here.
  envelope: z.object({ orgId: Part, userId: Part, requestId: z.string().min(1).max(128) }),
  import_id: z.uuid(),
  batch: z.number().int().min(1).max(Math.ceil(MAX_ROWS / BATCH_SIZE)), // 1-based
  columns: z.number().int().min(1).max(4), // how many columns the CSV header had
  rows: z
    .array(
      z.object({
        row_no: z.number().int().min(2).max(MAX_ROWS * 2), // blank lines count as rows in the file
        customer_email: Value,
        product: Value,
        quantity: Value,
        order_date: Value,
        values: z.number().int().min(0).max(1000),
      }),
    )
    .min(1)
    .max(BATCH_SIZE),
});
export type ImportMessage = z.infer<typeof ImportMessage>;

// One message per batch of rows. The envelope comes from the verified tenant context. The tool always
// uses the default size; the tests pass a smaller one to get several messages from a few rows.
export function messagesFor(envelope: TenantEnvelope, importId: string, columns: number, rows: CsvRow[], size = BATCH_SIZE): ImportMessage[] {
  return inBatches(rows, size).map((batch, index) => ({
    kind: "order-import-batch" as const,
    envelope: { orgId: envelope.orgId, userId: envelope.userId, requestId: envelope.requestId },
    import_id: importId,
    batch: index + 1,
    columns,
    rows: batch,
  }));
}
