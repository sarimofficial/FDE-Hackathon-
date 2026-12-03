import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

type ToolResult = {
  isError?: boolean;
  // The shape depends on the tool, so the tests read only the fields they check.
  structuredContent?: Record<string, unknown>;
  content: { text: string }[];
};

// Sends one tools/call request to the Worker's /mcp endpoint and returns the tool result.
async function callTool(name: string, args: Record<string, unknown>, id = 1): Promise<ToolResult> {
  const response = await exports.default.fetch(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  expect(response.status).toBe(200);
  const body = await response.text();
  // The handler may answer as plain JSON or as one server-sent event ("data: {...}").
  const json = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
  const message = JSON.parse(json) as { id: number; result: ToolResult };
  expect(message.id).toBe(id);
  return message.result;
}

describe("notes tools", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const created = await callTool("create_note", {
      account: "Karachi Foods",
      text: "Called Ali, wants a price list on Friday.",
    });
    expect(created.isError).toBeFalsy();
    const noteId = created.structuredContent!.id as string;

    const read = await callTool("get_note", { id: noteId });
    expect(read.structuredContent).toMatchObject({ account: "Karachi Foods", text: "Called Ali, wants a price list on Friday." });

    const listed = await callTool("list_notes", { account: "karachi" });
    const ids = (listed.structuredContent!.notes as { id: string }[]).map((note) => note.id);
    expect(ids).toContain(noteId);

    const deleted = await callTool("delete_note", { id: noteId });
    expect(deleted.structuredContent).toEqual({ id: noteId, deleted: true });

    const gone = await callTool("get_note", { id: noteId });
    expect(gone.isError).toBe(true);
    expect(gone.content[0].text).toContain("list_notes");
  });

  it("keeps 20 concurrent saves apart", async () => {
    const accounts = Array.from({ length: 20 }, (_, i) => `Account ${i + 1}`);
    const results = await Promise.all(
      accounts.map((account, i) => callTool("create_note", { account, text: `Note for ${account}` }, i + 1)),
    );
    results.forEach((result, i) => {
      expect(result.structuredContent).toMatchObject({ account: accounts[i], text: `Note for ${accounts[i]}` });
    });
    expect(new Set(results.map((result) => result.structuredContent!.id)).size).toBe(20);
  });

  it("gives a recoverable error for an unknown note", async () => {
    const result = await callTool("delete_note", { id: crypto.randomUUID() });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Call list_notes");
  });

  it("turns invalid input into errors the model can act on", async () => {
    const badId = await callTool("get_note", { id: "abc" });
    expect(badId.isError).toBe(true);
    expect(badId.content[0].text).toContain("call list_notes");

    const tooMany = await callTool("list_notes", { limit: 500 });
    expect(tooMany.isError).toBe(true);
    expect(tooMany.content[0].text).toContain("limit");

    const emptyAccount = await callTool("create_note", { account: "  ", text: "Wants samples." });
    expect(emptyAccount.isError).toBe(true);
    expect(emptyAccount.content[0].text).toContain("account");
  });

  it("answers 404 outside /mcp", async () => {
    const response = await exports.default.fetch(new Request("https://example.com/"));
    expect(response.status).toBe(404);
  });
});
