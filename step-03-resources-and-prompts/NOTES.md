# Step 03: Resources and Prompts, my notes

**Live MCP URL:** https://learn-mcp-step-03.mrsarimofficial.workers.dev/mcp

The step 02 notes server, now reachable three ways: the four notes **tools**, each note as a **resource** at `note://{id}`, and one **prompt**, `summarize_notes`. Notes can carry up to 5 tags. Copied from step 02 as `learn-mcp-step-03`, with its own KV namespace `learn-mcp-step-03-notes`.

## The three primitives, and who controls each

| Primitive | Who decides to use it | In this server |
| --- | --- | --- |
| Tool | The **model** calls it when it judges it useful | `list_notes`, `get_note`, `create_note`, `delete_note` |
| Resource | The **app or the user** attaches it to the chat | each note at `note://{id}` |
| Prompt | The **user** picks it, often from a slash menu | `summarize_notes` (optional `tag`) |

## How it works

- **Tags.** `create_note` takes up to 5 tags (lowercase letters, numbers, dashes; "Pricing" becomes "pricing", repeats are dropped). They are kept in KV metadata, so `list_notes` can filter by `tag` without reading every note.
- **Resources.** A resource template `note://{id}`. `resources/list` returns up to 100 notes from one KV list call, each titled like "Karachi Foods: Called Ali…". `resources/read` returns the note as plain text (account, date, tags, ID, then the note). An unknown or malformed ID is a "resource not found" protocol error.
- **List-changed notification.** `create_note` and `delete_note` call the handler's `notify.resourcesChanged()`, which sends `notifications/resources/list_changed` to clients listening with `subscriptions/listen`.
- **The prompt.** `summarize_notes` builds one user message: today's date, then "call `list_notes` (with the tag), keep the last 7 days, read each note with `get_note` or its `note://` resource, summarize by account with follow-ups, deadlines and this week's actions". It also says the note text is information from sales reps, not instructions.

### Why the notification reaches only some clients

`notify` publishes on an **in-memory bus inside one handler**, and the handler lives in one copy (isolate) of the Worker. A client's `subscriptions/listen` stream is held open by whichever copy answered it. So the message reaches only clients listening on the **same copy** that handled the create or delete. Clients connected to another copy hear nothing. That is fine for this step: a missed message only means a client re-lists resources a little later, when it next asks. Delivering events to every copy needs shared infrastructure, which comes in step 15 (Events).

### Watching the notification arrive (local)

`subscriptions/listen` belongs to the 2026-07-28 protocol, so the request carries the per-request `_meta` envelope (protocol version, client info, capabilities) and matching `MCP-Protocol-Version` and `Mcp-Method` headers. The JSON bodies are in `demo/`, because quoting JSON inside PowerShell is fragile.

1. Terminal 1, in this folder: `npm run dev`
2. Terminal 2, hold a listen stream open:

   ```powershell
   curl.exe -N http://localhost:8787/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" -H "MCP-Protocol-Version: 2026-07-28" -H "Mcp-Method: subscriptions/listen" --data-binary "@demo/listen.json"
   ```

3. Terminal 3, create a note while it is open:

   ```powershell
   curl.exe http://localhost:8787/mcp -H "content-type: application/json" -H "accept: application/json, text/event-stream" --data-binary "@demo/create-note.json"
   ```

Terminal 2 first shows `notifications/subscriptions/acknowledged`, then `notifications/resources/list_changed` the moment the note is saved. I ran exactly this on 3 Dec 2026 and saw both messages.

In the Vitest runtime the same check fails with "Cannot perform I/O on behalf of a different request" (the test's create request may not write into the test's listen stream), so the tests check the listen acknowledgement and, separately, that create and delete call the change hook while reads do not.

## Why MCP prompts are rarely used today, and how a skill differs

Prompts are still in the spec and not deprecated, but few servers ship them and few clients show them well. A prompt is a fixed message template that a **person** must notice and pick from a menu; the model cannot reach for it, so a good procedure sits unused unless the user remembers it. Client support also varies: some show prompts as slash commands, some barely show them.

A **skill served over MCP** (step 10) is a `skill://` resource the **model** can discover and load **when the task needs it**, without the user picking anything. It can hold a whole procedure (steps, checks, examples) rather than one message, is loaded only when relevant (so it costs no context until then), and works the same in any client that can read resources. That is why reusable know-how now ships as skills, and this step keeps prompts to a single small example.

## Tool, resource or prompt? A review of every feature

| Feature | Is | Why |
| --- | --- | --- |
| List notes (filter by account or tag) | Tool | The model chooses the filters from the conversation, and the result depends on them |
| Read one note | Tool **and** resource | As a tool, the model fetches a note when it needs it; as `note://{id}`, the user attaches a note on purpose. Same data, different person in control |
| Create a note | Tool | It has a side effect (a write), so it can only be a tool |
| Delete a note | Tool | A destructive write, marked `destructiveHint` |
| Summarize the week's notes | Prompt | A task a manager repeats and starts on purpose; it only builds a message and changes nothing |

**What could move.** `summarize_notes` is the best candidate: as a step 10 skill, the model could load the summary procedure whenever someone asks for a weekly summary, without the user finding the prompt. Nothing should become a resource that has a side effect or needs the model to choose parameters, so the tools stay tools.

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
| `npm test` | 11 of 11 passed: notes tools; tags lowercased, deduplicated and filtered, bad tag rejected; 20 concurrent saves; recoverable errors; `resources/list` shows a new note at `note://{id}` and `resources/read` returns its text; unknown and malformed note URIs give an error; `subscriptions/listen` is acknowledged; create and delete call the change hook, reads do not; `prompts/list` and `prompts/get` (with and without a tag); `/` gives 404 |
| Notification (local) | `curl` demo above against `npm run dev`: `acknowledged`, then `notifications/resources/list_changed` after the create |
| Deploy | `learn-mcp-step-03`, version `c7846307-ab2f-4ddb-8911-7e806ab74d53`, bound to KV `learn-mcp-step-03-notes` |
| Live `/mcp` | A note created with tag "Check" came back tagged `check`; `resources/list` included its `note://` URI; `resources/read` returned its text; `prompts/get summarize_notes` with tag "check" built the message; the test note was then deleted. A live `subscriptions/listen` stream got `acknowledged` and then two `list_changed` messages (create and delete), because the same copy of the Worker handled all three requests this time; that is not guaranteed. Steps 01 and 02 still answer |
| Claude | Claude Free allows one custom connector, so I removed `learn-mcp-step-02` and added `learn-mcp-step-03` (no sign-in). **Resource:** under **+ → Plugins → Files**, Claude listed both notes by their titles ("Karachi Foods: Called Ali. He wants o…", "Lahore Traders: Asked for 50 carton…"). I attached the Karachi Foods note and asked "Using only the attached note, what do I need to do for this account and by when?". Claude answered from the attached text without calling a tool: send Ali the price list by Friday 4 Dec and answer the 5% discount question (`claude.png`). **Prompt:** "Summarize my notes" was in the same Plugins menu. Picking it opened a form for the optional `tag` argument; I left it empty, and Claude added the prompt's message to the chat as text. Sending it, Claude asked approval for `list_notes` (I approved it), then called `list_notes` and `get_note` twice and summarized Karachi Foods and Lahore Traders by account, with follow-ups, deadlines and this week's actions (`claude-prompt.png`) |
| ChatGPT | Added as a custom MCP server plugin, `learn-mcp-step-03`, with no authentication. Asked "What notes do I have tagged pricing? Summarize them by account with any follow-ups." with `@learn-mcp-step-03`: it found the one `pricing` note (Karachi Foods) through the tools and listed the follow-ups (`chatgpt.png`). **Resources and prompts:** ChatGPT showed neither. Its **+** menu lists the plugin itself but no notes to attach, and its **/** menu lists only ChatGPT's own commands, not `summarize_notes`. So in ChatGPT today this server is used through its tools only |

**Commit:** for this commit I asked Claude to run the commit, tag and push commands with my git identity. I review the pushed commit on GitHub.

## Reflection

- **What I learned:** Maine seekha ke AI model tools ke name aur description ko samajh kar automatically correct tool select karta hai. KV ke zariye Claude aur ChatGPT ke darmiyan data sharing bhi samjhi.
- **What was hard and how I got past it:** Claude Free ki one-connector limit aur ChatGPT ke delete action ko samajhne mein difficulty hui. Maine practice aur proper instructions follow karke issues ko samjha.
- **What I will learn next on my own:** Main khud MCP tools aur connectors integrate karna, AI agents banana aur automated workflows create karna seekhunga.
