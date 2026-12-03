# Step 00: Readiness Check, my results

**Done when:** all seven checks pass, and this file is committed, tagged `step-00-done` and pushed to my submission repo from GitHub Desktop.

## My setup

| Tool | Version |
| --- | --- |
| Node.js | v24.22.3. I started on v24.15.0, but the 2 Dec bootcamp update requires 24.22.1 or later, because the MCP Inspector won't start on older 24.x releases. My work laptop has no admin rights, so I installed the official Node zip (SHA-256 checked) in my user folder, and my PowerShell profile puts it first on PATH. |
| npm | 11.19.1 |
| git | 2.50.0 |
| Wrangler (`npx wrangler --version`) | 4.170.0 |

- **Submission repo:** `sarimofficial/FDE-Hackathon-`, cloned to my computer. It holds the full bootcamp with its git history, merged from `panaversity/learn-mcp`, and `upstream` points at `panaversity/learn-mcp`, so I can sync it like a fork.
- **Git and GitHub app:** GitHub Desktop.
- **Where Claude works:** the Code tab of Claude Desktop, opened on my repo's folder (`hackathon-notes`), in "ask permission" mode. Claude never commits or pushes.
- **Accounts:** Cloudflare and Neon accounts made only for the bootcamp.

## The seven checks

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Yes. I forked and cloned, and read this diff. GitHub Desktop kept opening the wrong local repo, so for this one commit I asked Claude to run the commit, tag and push commands with my git identity. | Nothing needed |
| 2. The terminal | Yes. All four tools print a version, and Node is 24.22.3. `$env:STOCKROOM_ENV` prints nothing in a new window, because the variable lived only in that PowerShell session. | Nothing needed |
| 3. Reading TypeScript | Yes, all three. (1) `ok: false` with the validation message, because 2.5 is not a whole number, so `fetch` never runs. (2) `fetch` returns a promise, and `await` waits for the response. (3) `ok: false`, "Stock service answered 404". | Nothing needed |
| 4. HTTP, JSON and APIs | Yes. Status 200, `content-type: application/json`, `default_branch` is `main`, and a missing repo gives 404. | Nothing needed |
| 5. SQL basics | Yes. One row: Karachi Foods, 500. `WHERE` removes the 50 order before grouping. `orders.customer_id` is a foreign key to the `customers.id` primary key. | Nothing needed |
| 6. Keeping secrets safe | Yes. Locally a secret goes in `.dev.vars` (lines 11 to 13 of `.gitignore`), and in production I set it with `wrangler secret put`. After a leak, rotate the key first. I did this for real: I pasted a Neon connection string into a chat by mistake, and reset that role's password straight away. | Nothing needed |
| 7. Working with Claude | Yes. The session was in ask-permission mode and I approved each command. The `build-mcp-server` skill said a remote server over HTTP (Streamable HTTP at `/mcp`). Claude explained what each of the three skills is for. Claude ran the Step 00 commit command at my request; I reviewed it. From Step 01 on, I commit myself. | Nothing needed |

## Reflection

- **What I learned:** Maine aaj seekha ke MCP kaise AI assistants ko real business applications aur data ke saath connect karta hai.
- **What was hard and how I got past it:** MCP architecture samajhna mushkil tha, lekin documentation aur examples dekh kar mujhe behtar understanding mili.
- **What I will learn next on my own:** Ab main khud TypeScript MCP server banana, tools implement karna aur Claude ke saath connect karna seekhunga.
