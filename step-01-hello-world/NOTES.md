# Step 01: Hello World, my notes

**Live MCP URL:** https://learn-mcp-step-01.mrsarimofficial.workers.dev/mcp

A minimal remote MCP server on Cloudflare Workers with two tools, `greet` and `get_time`, served over Streamable HTTP at `/mcp`. No auth yet.

## How it works

- `src/index.ts` creates the MCP handler **once**, with Cloudflare's stateless `createMcpHandler` (`agents/mcp/server`). Requests to `/mcp` go to it; every other path returns 404.
- `src/server.ts` has the factory `createServer()`. The handler calls it on **every request**, so each request gets a new `McpServer` (MCP SDK v2, `@modelcontextprotocol/server`) and nothing is shared between requests or users.
- Inputs and outputs are Zod 4 schemas wrapped in `z.object(...)`. Both tools are marked `readOnlyHint: true`; `greet` is also idempotent, `get_time` is not (the time changes).
- `get_time` returns a recoverable error (`isError: true` with a suggestion) for an unknown time zone instead of throwing.

## Run, test and deploy

From this folder (Node 24.22.1 or later):

```powershell
npm install
npm run typecheck   # wrangler types && tsc (TypeScript 7, type-check only)
npm test            # Vitest in the Workers runtime
npm run dev         # local server on http://localhost:8787/mcp
npm run deploy      # publishes learn-mcp-step-01 to my Cloudflare account
```

**Local check with the MCP Inspector:** run `npx @modelcontextprotocol/inspector@2.17.0`, set Transport to **Streamable HTTP** and the URL to `http://localhost:8787/mcp`, connect, then list and call the tools.

## Evidence (3 Dec 2026)

| Check | Result |
| --- | --- |
| `tsc` | Passed, exit 0 |
| `npm test` | 3 of 3 passed: 20 concurrent `greet` calls each got their own name back; an unknown time zone gives `isError`; `/` gives 404 |
| `npm audit --omit=dev` | 0 vulnerabilities |
| Deploy | `learn-mcp-step-01`, version `add37c72-5db5-4582-8c9b-de29714da765`, on my bootcamp Cloudflare account |
| Live `/mcp` | `tools/list` returns both tools; `greet` and `get_time` answer; `/` returns 404 |
| Claude | Added as a custom connector in claude.ai (no sign-in); Claude listed `get_time` and `greet` as read-only. Asked it to greet Sarim: after I approved the tool, it called `greet` with `{"name": "Sarim"}` and got "Hello, Sarim! Welcome to Stockroom." See `claude.png` |
| ChatGPT | Connected as a custom MCP server (Plugins, no auth) in my personal ChatGPT. Asked `@learn-mcp-step-01` to greet Sarim: it called `greet` and replied "Hello, Sarim! Welcome to Stockroom." See `chatgpt.png` |

**Commit:** GitHub Desktop kept showing the wrong local repo, so for this commit I asked Claude to run the commit, tag and push commands with my git identity. I review the pushed commit on GitHub.

**Why the factory matters:** if one `McpServer` were created at module level and shared, concurrent requests would collide on its single transport connection, and from Step 4 on, one user's or company's context could reach another caller's request: a cross-tenant leak.

## Reflection

- **What I learned:** Aaj maine seekha ke MCP Server AI tools ko connect karne aur unke through tasks perform karne mein help karta hai. Maine deployment aur Claude aur ChatGPT connections ka workflow bhi samjha.
- **What was hard and how I got past it:** Cloudflare mein wrong account aur GitHub Desktop mein repository mix-up ki wajah se difficulty hui, lekin correct account aur repository verify karke issue solve kiya.
- **What I will learn next on my own:** Main MCP servers, AI integrations aur deployment ko independently practice karunga aur apne AI projects mein implement karna seekhunga.
