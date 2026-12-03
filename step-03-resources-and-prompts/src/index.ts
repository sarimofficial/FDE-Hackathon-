import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler holds no request data:
// for every request it calls the factory to build a fresh McpServer, which
// reads and writes notes through the NOTES KV binding, never through memory.
const mcpHandler = createMcpHandler(() => createServer(env.NOTES, notesChanged), { route: "/mcp" });

// Sends notifications/resources/list_changed after a note is created or deleted.
// The handler publishes it on an in-memory bus, so it reaches only clients whose
// subscriptions/listen stream is open on this same copy of the Worker. Clients
// on other copies re-list resources when they next need them.
function notesChanged(): void {
  mcpHandler.notify.resourcesChanged();
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
