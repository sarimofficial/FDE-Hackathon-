import { env, exports } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import { createMetadataFetch, MetadataFetchError } from "../src/cimd-fetch";
import type { Caller, Role } from "../src/identity";
import { createServer } from "../src/server";

const BASE = "http://localhost:8787";

type ToolResult = {
  isError?: boolean;
  // The shape depends on the tool, so the tests read only the fields they check.
  structuredContent?: Record<string, unknown>;
  content: { text: string }[];
};
type RpcReply<T> = { id: number; result?: T; error?: { code: number; message: string } };

// ---------- Test people and companies, written straight into the test D1 ----------

async function addCompany(name: string): Promise<string> {
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)')
    .bind(id, name, `test-${id}`, new Date().toISOString())
    .run();
  return id;
}

async function addPerson(name: string, orgId: string, role: Role): Promise<Caller> {
  const userId = crypto.randomUUID();
  const now = new Date().toISOString();
  await env.DB.prepare(
    'INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?)',
  )
    .bind(userId, name, `${userId}@example.com`, now, now)
    .run();
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), orgId, userId, role, now)
    .run();
  return { userId, orgId, role };
}

// ---------- Calling the MCP server as one verified caller ----------
// In production src/index.ts verifies the token and builds the caller; here the
// test plays that part, so each test can act as a different person.

function mcpRequest(id: number, method: string, params: unknown, url = "https://example.com/mcp"): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

function as(caller: Caller, onChange: () => void = () => {}) {
  const handler = createMcpHandler(() => createServer(env.NOTES, env.DB, caller, onChange), { route: "/mcp" });
  async function rpc<T>(method: string, params: unknown, id = 1): Promise<RpcReply<T>> {
    const response = await handler.fetch(mcpRequest(id, method, params));
    expect(response.status).toBe(200);
    const body = await response.text();
    // The handler may answer as plain JSON or as one server-sent event ("data: {...}").
    const json = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
    return JSON.parse(json);
  }
  async function tool(name: string, args: Record<string, unknown>, id = 1): Promise<ToolResult> {
    return (await rpc<ToolResult>("tools/call", { name, arguments: args }, id)).result!;
  }
  return { rpc, tool };
}

async function newPerson(role: Role = "admin", orgId?: string): Promise<Caller> {
  return addPerson(`Person ${role}`, orgId ?? (await addCompany("Test Company")), role);
}

// ---------- The notes tools, as in steps 2 and 3, now per user ----------

describe("notes tools", () => {
  it("creates, reads, lists and deletes a note", async () => {
    const me = as(await newPerson());
    const created = await me.tool("create_note", { account: "Karachi Foods", text: "Called Ali, wants a price list on Friday." });
    expect(created.isError).toBeFalsy();
    const noteId = created.structuredContent!.id as string;

    const read = await me.tool("get_note", { id: noteId });
    expect(read.structuredContent).toMatchObject({ account: "Karachi Foods", text: "Called Ali, wants a price list on Friday." });

    const listed = await me.tool("list_notes", { account: "karachi" });
    expect((listed.structuredContent!.notes as { id: string }[]).map((note) => note.id)).toContain(noteId);

    const deleted = await me.tool("delete_note", { id: noteId });
    expect(deleted.structuredContent).toEqual({ id: noteId, deleted: true });
    const gone = await me.tool("get_note", { id: noteId });
    expect(gone.isError).toBe(true);
    expect(gone.content[0].text).toContain("list_notes");
  });

  it("stores the note under the caller's company and user in KV", async () => {
    const caller = await newPerson();
    const created = await as(caller).tool("create_note", { account: "Key Check", text: "Where am I stored?" });
    const key = `org:${caller.orgId}:user:${caller.userId}:note:${created.structuredContent!.id}`;
    expect(await env.NOTES.get(key)).not.toBeNull();
  });

  it("stores tags in lowercase without repeats and filters by tag", async () => {
    const me = as(await newPerson());
    const tagged = await me.tool("create_note", { account: "Tag Test Traders", text: "Asked for a discount.", tags: ["Pricing", "pricing", "follow-up"] });
    expect(tagged.structuredContent!.tags).toEqual(["pricing", "follow-up"]);
    await me.tool("create_note", { account: "Tag Test Traders", text: "Delivery was late.", tags: ["delivery"] });
    const pricing = await me.tool("list_notes", { tag: "pricing" });
    expect((pricing.structuredContent!.notes as { preview: string }[]).map((note) => note.preview)).toEqual(["Asked for a discount."]);
    expect((await me.tool("create_note", { account: "x", text: "x", tags: ["not a tag!"] })).isError).toBe(true);
  });

  it("keeps 20 concurrent saves apart", async () => {
    const me = as(await newPerson());
    const accounts = Array.from({ length: 20 }, (_, i) => `Account ${i + 1}`);
    const results = await Promise.all(accounts.map((account, i) => me.tool("create_note", { account, text: `Note for ${account}` }, i + 1)));
    results.forEach((result, i) => expect(result.structuredContent).toMatchObject({ account: accounts[i] }));
    expect(new Set(results.map((result) => result.structuredContent!.id)).size).toBe(20);
  });

  it("turns invalid input into errors the model can act on", async () => {
    const me = as(await newPerson());
    expect((await me.tool("get_note", { id: "abc" })).content[0].text).toContain("call list_notes");
    expect((await me.tool("list_notes", { limit: 500 })).content[0].text).toContain("limit");
    expect((await me.tool("create_note", { account: "  ", text: "Wants samples." })).content[0].text).toContain("account");
    expect((await me.tool("delete_note", { id: crypto.randomUUID() })).content[0].text).toContain("Call list_notes");
  });

  it("signals a change when a note is created or deleted, not when one is read", async () => {
    let changes = 0;
    const me = as(await newPerson(), () => changes++);
    const created = await me.tool("create_note", { account: "Hook Test", text: "Counts as a change." });
    await me.tool("get_note", { id: created.structuredContent!.id });
    await me.tool("list_notes", {});
    expect(changes).toBe(1);
    await me.tool("delete_note", { id: created.structuredContent!.id });
    expect(changes).toBe(2);
  });
});

// ---------- Isolation: the point of this step ----------

describe("each user sees only their own notes", () => {
  it("another user in the same company cannot read, list, attach or delete my note", async () => {
    const orgId = await addCompany("Shared Company");
    const alice = as(await addPerson("Alice", orgId, "admin"));
    const bob = as(await addPerson("Bob", orgId, "member"));
    const created = await alice.tool("create_note", { account: "Secret Account", text: "Alice's private note." });
    const noteId = created.structuredContent!.id as string;

    expect((await bob.tool("get_note", { id: noteId })).isError).toBe(true);
    expect((await bob.tool("delete_note", { id: noteId })).isError).toBe(true);
    const bobsList = await bob.tool("list_notes", {});
    expect((bobsList.structuredContent!.notes as { id: string }[]).map((note) => note.id)).not.toContain(noteId);
    const bobsResources = await bob.rpc<{ resources: { uri: string }[] }>("resources/list", {});
    expect(bobsResources.result!.resources.map((resource) => resource.uri)).not.toContain(`note://${noteId}`);
    expect((await bob.rpc("resources/read", { uri: `note://${noteId}` })).error).toBeDefined();

    // Alice still has it: Bob's delete did nothing.
    expect((await alice.tool("get_note", { id: noteId })).isError).toBeFalsy();
  });

  it("the same user in another company does not see the first company's notes", async () => {
    const work = await newPerson("admin");
    const otherOrg = await addCompany("Second Company");
    // Same user ID, different company: a different key prefix.
    await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), otherOrg, work.userId, "member", new Date().toISOString())
      .run();
    const created = await as(work).tool("create_note", { account: "Company One Account", text: "Company one only." });
    const inOther = as({ ...work, orgId: otherOrg, role: "member" });
    expect((await inOther.tool("get_note", { id: created.structuredContent!.id })).isError).toBe(true);
  });
});

// ---------- Roles ----------

describe("list_company_members (admin only)", () => {
  it("lists the members of the admin's own company", async () => {
    const orgId = await addCompany("Role Company");
    const admin = await addPerson("Asma Admin", orgId, "admin");
    await addPerson("Muneeb Member", orgId, "member");
    await newPerson("admin"); // someone in another company, who must not appear

    const result = await as(admin).tool("list_company_members", {});
    expect(result.isError).toBeFalsy();
    const members = result.structuredContent!.members as { name: string; role: string }[];
    expect(members).toEqual([
      expect.objectContaining({ name: "Asma Admin", role: "admin" }),
      expect.objectContaining({ name: "Muneeb Member", role: "member" }),
    ]);
  });

  it("refuses a member with a clear 403-style error", async () => {
    const member = await newPerson("member");
    const result = await as(member).tool("list_company_members", {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("403");
    expect(result.content[0].text).toContain("admin");
  });
});

// ---------- The resource and the prompt from step 3 ----------

describe("note resources and the prompt", () => {
  it("lists each of my notes at note://{id} and reads it as text", async () => {
    const me = as(await newPerson());
    const created = await me.tool("create_note", { account: "Lahore Traders", text: "Wants 50 cartons of tea samples.", tags: ["samples"] });
    const uri = `note://${created.structuredContent!.id}`;
    const list = await me.rpc<{ resources: { uri: string; title: string }[] }>("resources/list", {});
    expect(list.result!.resources).toContainEqual(expect.objectContaining({ uri, title: "Lahore Traders: Wants 50 cartons of tea samples." }));
    const read = await me.rpc<{ contents: { text: string }[] }>("resources/read", { uri });
    expect(read.result!.contents[0].text).toContain("Tags: samples");
    expect((await me.rpc("resources/read", { uri: "note://abc" })).error).toBeDefined();
  });

  it("builds the summarize_notes message", async () => {
    const me = as(await newPerson());
    const prompt = await me.rpc<{ messages: { content: { text: string } }[] }>("prompts/get", { name: "summarize_notes", arguments: { tag: "Pricing" } });
    expect(prompt.result!.messages[0].content.text).toContain('list_notes with tag "pricing"');
  });
});

// ---------- The Worker over HTTP: sign-in is required ----------

describe("the protected /mcp endpoint", () => {
  it("answers 401 with discovery info when no token is sent", async () => {
    const response = await exports.default.fetch(mcpRequest(1, "tools/list", {}, `${BASE}/mcp`));
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain("resource_metadata=");
  });

  it("rejects a token it did not issue", async () => {
    const request = mcpRequest(1, "tools/list", {}, `${BASE}/mcp`);
    request.headers.set("authorization", "Bearer not-a-real-token");
    expect((await exports.default.fetch(request)).status).toBe(401);
  });

  it("publishes the protected-resource and authorization-server metadata", async () => {
    const resource = await (await exports.default.fetch(`${BASE}/.well-known/oauth-protected-resource/mcp`)).json<Record<string, unknown>>();
    expect(resource.resource).toBe(`${BASE}/mcp`);
    expect(resource.authorization_servers).toEqual([expect.stringContaining(BASE)]);

    const server = await (await exports.default.fetch(`${BASE}/.well-known/oauth-authorization-server/api/auth`)).json<Record<string, unknown>>();
    expect(server.client_id_metadata_document_supported).toBe(true);
    expect(server.registration_endpoint).toBeDefined(); // the DCR fallback
    expect(server.code_challenge_methods_supported).toContain("S256");
  });

  it("gives a new account a personal company with the user as admin", async () => {
    const email = `new-${crypto.randomUUID()}@example.com`;
    const response = await exports.default.fetch(`${BASE}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ name: "Sana", email, password: "a-long-test-password" }),
    });
    expect(response.status).toBe(200);
    const row = await env.DB.prepare(
      'SELECT m."role" AS role, o."name" AS company FROM "member" m JOIN "user" u ON u."id" = m."userId" ' +
        'JOIN "organization" o ON o."id" = m."organizationId" WHERE u."email" = ?',
    )
      .bind(email)
      .first<{ role: string; company: string }>();
    expect(row).toEqual({ role: "admin", company: "Sana's company" });
  });

  it("serves the sign-in page with a strict content security policy", async () => {
    const response = await exports.default.fetch(`${BASE}/sign-in`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await response.text()).toContain("/api/auth");
  });

  it("answers 404 elsewhere", async () => {
    expect((await exports.default.fetch(`${BASE}/`)).status).toBe(404);
  });
});

// ---------- The Client ID Metadata Document fetcher ----------

describe("client metadata fetcher", () => {
  const stub = (status: number) => async () => new Response(status === 304 ? null : "{}", { status });

  it("refuses every redirect status", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      await expect(createMetadataFetch(stub(status))("https://client.example/oauth/client.json")).rejects.toBeInstanceOf(MetadataFetchError);
    }
  });

  it("passes 304 Not Modified and 200 through", async () => {
    expect((await createMetadataFetch(stub(304))("https://client.example/oauth/client.json")).status).toBe(304);
    expect((await createMetadataFetch(stub(200))("https://client.example/oauth/client.json")).status).toBe(200);
  });

  it("asks fetch not to follow redirects", async () => {
    let seen: RequestInit | undefined;
    await createMetadataFetch(async (_url, init) => {
      seen = init;
      return new Response("{}");
    })("https://client.example/oauth/client.json");
    expect(seen?.redirect).toBe("manual");
  });

  it("refuses http, IP addresses, localhost and credentials", async () => {
    const fetcher = createMetadataFetch(stub(200));
    for (const url of ["http://client.example/c.json", "https://127.0.0.1/c.json", "https://[::1]/c.json", "https://localhost/c.json", "https://u:p@client.example/c.json"]) {
      await expect(fetcher(url)).rejects.toBeInstanceOf(MetadataFetchError);
    }
  });
});
