import { env, exports } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/server";

type ToolResult = {
  isError?: boolean;
  // The shape depends on the tool, so the tests read only the fields they check.
  structuredContent?: Record<string, unknown>;
  content: { text: string }[];
};

function mcpRequest(id: number, method: string, params: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://example.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

// Sends one JSON-RPC request to /mcp and returns the reply (result or error).
async function rpc<T>(method: string, params: unknown, id = 1): Promise<{ id: number; result?: T; error?: { code: number; message: string } }> {
  const response = await exports.default.fetch(mcpRequest(id, method, params));
  expect(response.status).toBe(200);
  const body = await response.text();
  // The handler may answer as plain JSON or as one server-sent event ("data: {...}").
  const json = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
  const message = JSON.parse(json);
  expect(message.id).toBe(id);
  return message;
}

async function callTool(name: string, args: Record<string, unknown>, id = 1): Promise<ToolResult> {
  const reply = await rpc<ToolResult>("tools/call", { name, arguments: args }, id);
  return reply.result!;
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

  it("stores tags in lowercase without repeats and filters by tag", async () => {
    const tagged = await callTool("create_note", { account: "Tag Test Traders", text: "Asked for a discount.", tags: ["Pricing", "pricing", "follow-up"] });
    expect(tagged.structuredContent!.tags).toEqual(["pricing", "follow-up"]);
    await callTool("create_note", { account: "Tag Test Traders", text: "Delivery was late.", tags: ["delivery"] });

    const pricing = await callTool("list_notes", { account: "tag test", tag: "pricing" });
    const previews = (pricing.structuredContent!.notes as { preview: string }[]).map((note) => note.preview);
    expect(previews).toEqual(["Asked for a discount."]);

    const badTag = await callTool("create_note", { account: "Tag Test Traders", text: "x", tags: ["not a tag!"] });
    expect(badTag.isError).toBe(true);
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
});

describe("note resources", () => {
  it("lists each note at note://{id} and reads it as text", async () => {
    const created = await callTool("create_note", { account: "Lahore Traders", text: "Wants 50 cartons of tea samples.", tags: ["samples"] });
    const uri = `note://${created.structuredContent!.id}`;

    const list = await rpc<{ resources: { uri: string; title: string }[] }>("resources/list", {});
    expect(list.result!.resources).toContainEqual(expect.objectContaining({ uri, title: "Lahore Traders: Wants 50 cartons of tea samples." }));

    const read = await rpc<{ contents: { uri: string; text: string }[] }>("resources/read", { uri });
    expect(read.result!.contents[0].uri).toBe(uri);
    expect(read.result!.contents[0].text).toContain("Account: Lahore Traders");
    expect(read.result!.contents[0].text).toContain("Tags: samples");
    expect(read.result!.contents[0].text).toContain("Wants 50 cartons of tea samples.");
  });

  it("answers resource-not-found for an unknown or malformed note", async () => {
    const unknown = await rpc("resources/read", { uri: `note://${crypto.randomUUID()}` });
    expect(unknown.error).toBeDefined();
    const malformed = await rpc("resources/read", { uri: "note://abc" });
    expect(malformed.error).toBeDefined();
  });

  it("accepts a subscriptions/listen stream for resource list changes", async () => {
    // subscriptions/listen exists only in the 2026-07-28 protocol, which every
    // request marks with this per-request _meta envelope (no initialize handshake)
    // and matching MCP-Protocol-Version and Mcp-Method headers.
    const envelope = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "notes-test", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    };
    const listen = await exports.default.fetch(
      mcpRequest(
        99,
        "subscriptions/listen",
        { _meta: envelope, notifications: { resourcesListChanged: true } },
        { "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "subscriptions/listen" },
      ),
    );
    expect(listen.status).toBe(200);
    const reader = listen.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("notifications/subscriptions/acknowledged");
    await reader.cancel();
    // The list_changed message itself is checked with curl against `npm run dev`
    // (see NOTES.md): in this test runtime one request may not write into another
    // request's stream, so the next test checks the hook that sends it instead.
  });

  it("signals a change when a note is created or deleted, not when one is read", async () => {
    let changes = 0;
    const handler = createMcpHandler(() => createServer(env.NOTES, () => changes++), { route: "/mcp" });
    const call = async (id: number, name: string, args: Record<string, unknown>) => {
      const body = await (await handler.fetch(mcpRequest(id, "tools/call", { name, arguments: args }))).text();
      return JSON.parse(body.slice(body.indexOf("{"))).result as ToolResult;
    };

    const created = await call(1, "create_note", { account: "Hook Test", text: "Counts as a change." });
    expect(changes).toBe(1);
    await call(2, "get_note", { id: created.structuredContent!.id });
    await call(3, "list_notes", {});
    expect(changes).toBe(1);
    await call(4, "delete_note", { id: created.structuredContent!.id });
    expect(changes).toBe(2);
  });
});

describe("summarize_notes prompt", () => {
  it("is listed and builds a message that uses the notes tools", async () => {
    const prompts = await rpc<{ prompts: { name: string }[] }>("prompts/list", {});
    expect(prompts.result!.prompts.map((prompt) => prompt.name)).toContain("summarize_notes");

    const withTag = await rpc<{ messages: { role: string; content: { text: string } }[] }>("prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "Pricing" },
    });
    const text = withTag.result!.messages[0].content.text;
    expect(withTag.result!.messages[0].role).toBe("user");
    expect(text).toContain('list_notes with tag "pricing"');
    expect(text).toContain("note://{id}");

    const allNotes = await rpc<{ messages: { content: { text: string } }[] }>("prompts/get", { name: "summarize_notes", arguments: {} });
    expect(allNotes.result!.messages[0].content.text).toContain("of every account");
  });
});

it("answers 404 outside /mcp", async () => {
  const response = await exports.default.fetch(new Request("https://example.com/"));
  expect(response.status).toBe(404);
});
