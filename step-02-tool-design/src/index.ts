import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler holds no request data:
// for every request it calls the factory to build a fresh McpServer, which
// reads and writes notes through the NOTES KV binding, never through memory.
const mcpHandler = createMcpHandler(() => createServer(env.NOTES), { route: "/mcp" });

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }
    return new Response("Not found. The MCP endpoint is /mcp.", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
