# Step 02: Designing Good Tools, my notes

**Live MCP URL:** https://learn-mcp-step-02.mrsarimofficial.workers.dev/mcp

Stockroom's account notes for sales reps, as four MCP tools stored in Cloudflare Workers KV. Copied from step 01 and renamed to `learn-mcp-step-02`, so step 01 stays live.

## How it works

- `src/index.ts` creates the MCP handler once. For each request the factory builds a fresh `McpServer` and hands it the `NOTES` KV binding (read with `import { env } from "cloudflare:workers"`). No note is ever kept in the Worker's memory, because Cloudflare runs many copies of the Worker and may stop any of them.
- `src/server.ts` has the four tools. Notes are stored under `note:<uuid>`. Each key also carries metadata (account, an 80-character preview, the date), so `list_notes` answers with one KV list call instead of reading every note; the free plan allows 1,000 list calls a day.
- KV namespace: `learn-mcp-step-02-notes`, used by this step only.

| Tool | Does | Annotations |
| --- | --- | --- |
| `list_notes` | IDs, account, preview and date; optional account filter, `limit` 1 to 50, `cursor` for more | read-only |
| `get_note` | One note in full by its UUID | read-only |
| `create_note` | Saves a note (`account` up to 100 characters, `text` up to 2,000) and returns its ID | write, not idempotent |
| `delete_note` | Deletes a note by its UUID | destructive, idempotent |

- **Errors the model can act on.** A failed input check comes back as `isError` naming the field (for a bad ID: "Not a note ID. Note IDs are UUIDs: call list_notes to see them."). An unknown ID says to call `list_notes`.
- **Untrusted output.** Note text is written by users, so tools return it as JSON data, never as instructions.
- **Bad versus good.** `src/bad-tool.ts` is a deliberately bad `remove` tool (not offered by the server). `tool-design-comparison.md` compares it with `delete_note`.

## Run, test and deploy

```powershell
npm install
npm run typecheck   # wrangler types && tsc
npm test            # Vitest in the Workers runtime, with a local KV
npm run dev         # http://localhost:8787/mcp
npm run deploy
```

## Evidence (3 Dec 2026)

| Check | Result |
| --- | --- |
| `tsc` | Passed, exit 0 |
| `npm test` | 5 of 5 passed: create, read, list, delete and not-found; 20 concurrent saves stay apart with unique IDs; unknown ID gives a recoverable error; bad ID, too-big limit and blank account give `isError`; `/` gives 404 |
| Deploy | `learn-mcp-step-02`, version `79fe1a6b-34b4-4187-909f-0cf4397d2eb7`, bound to KV `learn-mcp-step-02-notes` |
| Live `/mcp` | `tools/list` shows the 4 tools with their hints; a test note was created, read and deleted; a bad ID gives the helpful error; `/` gives 404; step 01 still answers |
| Claude | Added as a custom connector (no sign-in). Claude sorted the tools by their annotations: read-only `get_note`, `list_notes`; write/delete `create_note`, `delete_note`. Asked "What notes do I have for Karachi Foods?" with no tool name: Claude searched for "customer account notes", called `list_notes` with `{"account": "Karachi Foods"}` (after I approved it), then `get_note`, and found the note I had saved from ChatGPT, because both clients use the same KV. See `claude.png` |
| ChatGPT | Added as a custom MCP server (no auth). Five prompts in my own words, with no tool names: two new notes were saved (`create_note`), "What notes do I have for Karachi Foods?" found the one note (`list_notes`), "Show me the full Lahore Traders note" showed it in full, and "Delete the Lahore Traders note" listed then deleted the right note (`list_notes`, then `delete_note`). ChatGPT did not ask me to confirm the delete, even though it is marked destructive: annotations are hints, not a guard. See `chatgpt.png` |

**Commit:** for this commit I asked Claude to run the commit, tag and push commands with my git identity. I review the pushed commit on GitHub.

## Reflection

- **What I learned:** Maine seekha ke AI model tool ke name aur description ko samajh kar automatically suitable tool select karta hai. Saath hi KV ke through Claude aur ChatGPT ke darmiyan data share kiya ja sakta hai.
- **What was hard and how I got past it:** Claude Free mein one-connector limit aur ChatGPT ke bina confirmation delete karne ka issue samajhna mushkil tha. Practice aur instructions follow karke isay samjha.
- **What I will learn next on my own:** Main khud MCP tools create karna, connectors integrate karna aur AI agents ke through automated workflows banana practice karunga.
