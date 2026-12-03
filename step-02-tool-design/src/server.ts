import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// Stockroom's account notes: what a sales rep learned about a customer account.
// Notes live in Workers KV under "note:<id>". Each key also carries a little
// metadata (account, preview, date) so list_notes can answer from one KV list
// call without reading every note.

const KEY_PREFIX = "note:";
const PREVIEW_LENGTH = 80;

// One schema per shape gives the TypeScript type, the runtime check and the
// JSON Schema the model sees.
// The SDK turns a failed check into a recoverable isError result; this message
// tells the model where a valid ID comes from instead of only "Invalid UUID".
const NoteId = z
  .uuid({ error: "Not a note ID. Note IDs are UUIDs: call list_notes to see them." })
  .describe("The note's ID, as returned by create_note or list_notes.");

const Note = z.object({
  id: z.string(),
  account: z.string().describe("The customer account the note is about."),
  text: z.string().describe("The full note, as the sales rep wrote it."),
  createdAt: z.string().describe("When the note was saved, in ISO 8601 (UTC)."),
});
type Note = z.infer<typeof Note>;

const NoteSummary = z.object({
  id: z.string(),
  account: z.string(),
  preview: z.string().describe(`The first ${PREVIEW_LENGTH} characters of the note.`),
  createdAt: z.string(),
});
type NoteMeta = Omit<z.infer<typeof NoteSummary>, "id">;

// A recoverable error: the model reads the text and can try something else.
function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

const notFound = (id: string) =>
  toolError(`No note has the ID "${id}". Call list_notes to see the IDs of the saved notes.`);

// Called once per request. The only shared state is the KV namespace passed in.
export function createServer(notes: KVNamespace): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "1.0.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List saved customer account notes: each note's ID, account name, a short preview and the date it was saved. " +
        "Optionally only notes for one account. Returns at most `limit` notes; if `nextCursor` comes back, pass it as " +
        "`cursor` to see more. To read a note's full text, use get_note with its ID.",
      inputSchema: z.object({
        account: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe('Only notes whose account name contains this text, ignoring case, for example "karachi".'),
        limit: z.number().int().min(1).max(50).default(20).describe("How many notes to look at, 1 to 50."),
        cursor: z.string().max(1024).optional().describe("The nextCursor from an earlier list_notes call."),
      }),
      outputSchema: z.object({
        notes: z.array(NoteSummary),
        nextCursor: z.string().optional().describe("Present when more notes may exist."),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ account, limit, cursor }) => {
      // One KV list call per tool call: the free plan allows 1,000 list operations a day.
      const page = await notes.list<NoteMeta>({ prefix: KEY_PREFIX, limit, cursor });
      const filter = account?.toLowerCase();
      const found = page.keys
        .filter((key) => key.metadata && (!filter || key.metadata.account.toLowerCase().includes(filter)))
        .map((key) => ({ id: key.name.slice(KEY_PREFIX.length), ...key.metadata! }));
      const nextCursor = page.list_complete ? undefined : page.cursor;

      const more = nextCursor ? " More notes may exist: call list_notes again with the cursor." : "";
      const summary =
        found.length === 0
          ? `No notes found${account ? ` for accounts matching "${account}"` : ""}.${more}`
          : `Found ${found.length} note(s).${more}`;
      // The note fields are user-written data, so they go out as JSON, never as instructions.
      return {
        content: [{ type: "text", text: `${summary}\n${JSON.stringify(found, null, 2)}` }],
        structuredContent: { notes: found, ...(nextCursor ? { nextCursor } : {}) },
      };
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Read an account note",
      description:
        "Read one customer account note in full by its ID. If you do not have the ID, call list_notes first.",
      inputSchema: z.object({ id: NoteId }),
      outputSchema: Note,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const note = await notes.get<Note>(KEY_PREFIX + id, "json");
      if (!note) return notFound(id);
      return {
        content: [{ type: "text", text: JSON.stringify(note, null, 2) }],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Save an account note",
      description:
        "Save a new note about a customer account, for example what a sales rep agreed on a call " +
        '("called Ali at Karachi Foods, wants a price list on Friday"). Returns the new note with its ID. ' +
        "Each call saves a separate note, so call it once per note.",
      inputSchema: z.object({
        account: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .describe('The customer account the note is about, for example "Karachi Foods".'),
        text: z.string().trim().min(1).max(2000).describe("The note itself, up to 2,000 characters."),
      }),
      outputSchema: Note,
      // Not idempotent: calling it twice saves two notes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ account, text }) => {
      const note: Note = { id: crypto.randomUUID(), account, text, createdAt: new Date().toISOString() };
      const metadata: NoteMeta = { account, preview: text.slice(0, PREVIEW_LENGTH), createdAt: note.createdAt };
      await notes.put(KEY_PREFIX + note.id, JSON.stringify(note), { metadata });
      return {
        content: [
          {
            type: "text",
            // KV is eventually consistent, so say so instead of letting the model think the save failed.
            text: `Saved note ${note.id} for ${account}. It can take up to a minute to appear in list_notes everywhere.`,
          },
        ],
        structuredContent: note,
      };
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Delete one customer account note by its ID. The note is removed for good and cannot be restored. " +
        "To find the ID, call list_notes.",
      inputSchema: z.object({ id: NoteId }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      // Destructive, so hosts ask the user to confirm. Idempotent: deleting twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      const key = KEY_PREFIX + id;
      if ((await notes.get(key)) === null) return notFound(id);
      await notes.delete(key);
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    },
  );

  return server;
}
