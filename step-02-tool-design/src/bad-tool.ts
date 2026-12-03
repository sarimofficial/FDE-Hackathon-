import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// ⚠️ DELIBERATELY BAD: a badly designed version of delete_note, kept only for
// the comparison in tool-design-comparison.md. createServer() never calls this,
// so the live server does not offer it. Do not copy this pattern.
export function registerBadDeleteTool(server: McpServer, notes: KVNamespace): void {
  server.registerTool(
    // Vague name: nothing says what is removed, and no user says "remove x".
    "remove",
    {
      // No title, no description and no annotations, so the model has to guess
      // what this does and the host must assume it is the riskiest kind of tool.
      // Loose schema: any string, with a name that means nothing.
      inputSchema: z.object({ x: z.string() }),
    },
    async ({ x }) => {
      // The raw input is used as the KV key, so a caller can delete any key in
      // the namespace, not just notes.
      if ((await notes.get(x)) === null) {
        // An opaque failure: the model learns nothing about how to recover.
        throw new Error("fail");
      }
      await notes.delete(x);
      // "ok" with no ID: the model cannot tell the user what was deleted.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
