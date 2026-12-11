// The CSV side of bulk_import_orders (step 12): what the TOOL checks before anything is queued.
//
// The tool checks only the shape of the file: a known header, at least one row and the size
// limits. Each row's values (is it a real email, a whole quantity, a known product?) are
// checked later by the queue consumer (src/imports/consumer.ts), which records every bad row
// with a reason. So the tool answers in a second even for a thousand rows, and every row,
// good or bad, ends up in the import's status.
//
// The CSV travels inside the tool call, through the model's context, so it must stay small:
// MAX_CSV_BYTES and MAX_ROWS keep one import to at most 20 queue messages. The limit is in BYTES
// (not characters) so that all 20 messages together stay under the queue's 256 KB limit for one
// sendBatch call, whatever alphabet the file uses: 90,000 bytes of values plus about 85 bytes of
// JSON around each of at most 1,000 rows is about 175 KB.
import { quoted } from "../untrusted";

export const MAX_CSV_BYTES = 90_000;
export const MAX_ROWS = 1000;
export const BATCH_SIZE = 50; // rows per queue message
// Longer values are cut to one character over the consumer's own limit, so the consumer still
// refuses them, but a message can never grow past the queue's 128 KB limit.
export const MAX_VALUE_CHARS = 201;

// One row = one order with one product line.
export const REQUIRED_COLUMNS = ["customer_email", "product", "quantity"] as const;
export const OPTIONAL_COLUMNS = ["order_date"] as const;
const KNOWN = new Set<string>([...REQUIRED_COLUMNS, ...OPTIONAL_COLUMNS]);
export const HEADER_HELP =
  "The first row must be a header with the columns customer_email, product and quantity, and optionally order_date " +
  "(YYYY-MM-DD; empty means today), in any order. Each row after it is one order for one product.";

// A data row as it travels in a queue message: the raw text of each column, checked by the
// consumer. row_no is the row's number as a spreadsheet shows it (the header is row 1).
export interface CsvRow {
  row_no: number;
  customer_email: string;
  product: string;
  quantity: string;
  order_date: string;
  // How many values the row had; the consumer refuses a row whose count does not match the header.
  values: number;
}

export type ParsedCsv = { ok: true; columns: number; rows: CsvRow[] } | { ok: false; message: string };

// Splits CSV text into records (RFC 4180): commas between values, quotes around a value that
// holds a comma, a quote ("" inside quotes) or a line break, and \n, \r\n or \r between records.
function records(text: string): { ok: true; records: string[][] } | { ok: false; line: number } {
  const out: string[][] = [];
  let record: string[] = [];
  let value = "";
  let quoted = false;
  let line = 1;
  let quoteLine = 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          value += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        if (ch === "\n") line++;
        value += ch;
      }
      continue;
    }
    if (ch === '"' && value === "") {
      quoted = true;
      quoteLine = line;
    } else if (ch === ",") {
      record.push(value);
      value = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      record.push(value);
      out.push(record);
      record = [];
      value = "";
      line++;
    } else {
      value += ch;
    }
  }
  if (quoted) return { ok: false, line: quoteLine };
  if (value !== "" || record.length > 0) {
    record.push(value);
    out.push(record);
  }
  return { ok: true, records: out };
}

const isBlank = (record: string[]) => record.every((value) => value.trim() === "");
const columnName = (value: string) => value.trim().toLowerCase().replace(/[\s-]+/g, "_");
const cut = (value: string | undefined) => (value ?? "").trim().slice(0, MAX_VALUE_CHARS);

export function parseOrdersCsv(text: string): ParsedCsv {
  const bytes = new TextEncoder().encode(text).length;
  if (bytes > MAX_CSV_BYTES) {
    return { ok: false, message: `The CSV is ${bytes} bytes; the limit is ${MAX_CSV_BYTES}. Split it into smaller imports.` };
  }
  const split = records(text.replace(/^﻿/, "")); // a byte-order mark from Excel is not part of the header
  if (!split.ok) return { ok: false, message: `A value that starts with a quote on line ${split.line} never ends. Close the quote and try again.` };

  // The header is the first record that is not blank.
  const all = split.records;
  const headerIndex = all.findIndex((record) => !isBlank(record));
  if (headerIndex === -1) return { ok: false, message: `The CSV is empty. ${HEADER_HELP}` };
  const header = all[headerIndex]!.map(columnName);

  const duplicate = header.find((name, index) => header.indexOf(name) !== index);
  if (duplicate) return { ok: false, message: `The header names the column ${quoted(duplicate, 40)} twice. ${HEADER_HELP}` };
  const unknown = header.filter((name) => !KNOWN.has(name));
  if (unknown.length > 0) {
    return { ok: false, message: `The header has unknown column(s): ${unknown.slice(0, 5).map((name) => quoted(name, 40)).join(", ")}. ${HEADER_HELP}` };
  }
  const missing = REQUIRED_COLUMNS.filter((name) => !header.includes(name));
  if (missing.length > 0) return { ok: false, message: `The header is missing ${missing.join(", ")}. ${HEADER_HELP}` };

  const at = (record: string[], name: string) => cut(record[header.indexOf(name)]);
  const rows: CsvRow[] = [];
  for (let index = headerIndex + 1; index < all.length; index++) {
    const record = all[index]!;
    if (isBlank(record)) continue; // an empty line counts as a row number but is not imported
    rows.push({
      row_no: index + 1,
      customer_email: at(record, "customer_email"),
      product: at(record, "product"),
      quantity: at(record, "quantity"),
      order_date: header.includes("order_date") ? at(record, "order_date") : "",
      values: record.length,
    });
  }
  if (rows.length === 0) return { ok: false, message: "The CSV has a header but no rows to import." };
  if (rows.length > MAX_ROWS) {
    return { ok: false, message: `The CSV has ${rows.length} rows; one import takes at most ${MAX_ROWS}. Split it into smaller imports.` };
  }
  return { ok: true, columns: header.length, rows };
}

// Rows in groups of BATCH_SIZE, one group per queue message.
export function inBatches<T>(rows: T[], size = BATCH_SIZE): T[][] {
  const batches: T[][] = [];
  for (let start = 0; start < rows.length; start += size) batches.push(rows.slice(start, start + size));
  return batches;
}
