# A bad tool and a good tool

Both tools delete one account note. The bad one is in `src/bad-tool.ts` and is **not** offered by the live server; the good one is `delete_note` in `src/server.ts`.

## What the model sees

The model never reads the code. It sees only what `tools/list` returns, and the result of a call. This is what the bad tool actually returns (checked in the Workers runtime):

```json
{ "name": "remove",
  "inputSchema": { "type": "object", "properties": { "x": { "type": "string" } }, "required": ["x"] } }
```

and, for an ID that does not exist: `{ "isError": true, "content": [{ "type": "text", "text": "fail" }] }`.

The good tool shows a title, a description, a described `id` that must be a UUID, an output schema and four annotations.

## Side by side

| | Bad: `remove` | Good: `delete_note` |
| --- | --- | --- |
| Name | No user says "remove x"; claude.ai searches tool names for the user's words, so it may never be found | Uses the user's words: "delete" and "note" |
| Description | None. The model must guess what it removes | Says what it deletes, that it cannot be undone, and to call `list_notes` for the ID |
| Input | `x`, any string | `id`, a UUID, described as "as returned by create_note or list_notes" |
| Bad input | Accepted, then fails at run time | Rejected first: "Not a note ID. Note IDs are UUIDs: call list_notes to see them." |
| Annotations | None, so the host must assume the worst for every call | `destructiveHint: true` (the host asks the user to confirm), `readOnlyHint: false`, `idempotentHint: true` |
| Not found | "fail" | "No note has the ID … Call list_notes to see the IDs of the saved notes." |
| Success | "ok", no ID | `{ id, deleted: true }` plus a sentence naming the note |
| Safety | `x` is used as the raw KV key, so a caller can delete any key in the namespace | Always deletes `note:<id>`, so only notes can be deleted |

## Why the good version gets called correctly more often

1. **It gets found.** A model, or a client that loads tools on demand, matches the user's request ("delete the Karachi Foods note") to tool names and descriptions. `delete_note` matches; `remove` with no description does not.
2. **It gets called with the right arguments.** "A UUID from list_notes" tells the model to look up the ID first. With `x: string` the model may pass the account name, the note text or anything else.
3. **Mistakes become next steps.** Each error says what to do (call `list_notes`), so the model can fix the call itself. "fail" is a dead end, and the model can only guess or give up.
4. **The host can protect the user.** The destructive hint makes Claude and ChatGPT ask before deleting. With no annotations the host knows nothing about the risk.
5. **The result can be reported.** Returning the ID lets the model tell the user exactly which note went, and use it in a follow-up.
