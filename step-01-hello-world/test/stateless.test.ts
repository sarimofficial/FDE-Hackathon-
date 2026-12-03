import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

// Sends one tools/call request to the Worker's /mcp endpoint and returns the JSON-RPC message.
async function callTool(id: number, name: string, args: Record<string, unknown>) {
  const response = await exports.default.fetch(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    }),
  );
  expect(response.status).toBe(200);
  const body = await response.text();
  // The handler may answer as plain JSON or as one server-sent event ("data: {...}").
  const json = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data: "))!.slice(6);
  return JSON.parse(json) as {
    id: number;
    result: { isError?: boolean; structuredContent?: { greeting?: string }; content: { text: string }[] };
  };
}

describe("stateless /mcp server", () => {
  it("keeps 20 concurrent greet calls apart", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);
    const replies = await Promise.all(names.map((name, i) => callTool(i + 1, "greet", { name })));

    replies.forEach((reply, i) => {
      expect(reply.id).toBe(i + 1);
      expect(reply.result.isError).toBeFalsy();
      expect(reply.result.structuredContent?.greeting).toBe(`Hello, ${names[i]}! Welcome to Stockroom.`);
    });
  });

  it("returns a recoverable error for an unknown time zone", async () => {
    const reply = await callTool(1, "get_time", { timezone: "Mars/Base" });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0].text).toContain("Unknown time zone");
  });

  it("answers 404 outside /mcp", async () => {
    const response = await exports.default.fetch(new Request("https://example.com/"));
    expect(response.status).toBe(404);
  });
});
