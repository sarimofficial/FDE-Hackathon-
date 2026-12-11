# Observability: how to see what the server is doing

Step 17 makes every tool call show up in three places that link to each other by one request ID:

| Where | What it holds | Kept for |
| --- | --- | --- |
| **Workers Logs** (Cloudflare dashboard) | one JSON line per tool call, plus queue, event and error lines | the plan's log retention |
| **Traces** (Cloudflare dashboard) | the timing of each call: the tool, its database transaction, queue sends, Workflow starts | the plan's trace retention |
| **`audit_log` table** (Neon, step 16) | who called which tool for which company, and how it ended | until deleted (the business record) |

Logs and traces are switched on in `wrangler.jsonc` (`observability.logs` and `observability.traces`, both sampling every request, `head_sampling_rate: 1`). At today's volume that costs nothing extra; if traffic grows, lower the trace rate first and keep logs at 1.

## The tool-call log line

`src/observability.ts` writes it from one place, the `registerTool` wrapper in `src/server.ts`, so no tool can forget it:

```json
{"event":"tool_call","tool":"add_to_draft","orgId":"…","userId":"…","requestId":"…","clientId":"…","tier":"shared","durationMs":412,"outcome":"ok","environment":"production","versionId":"7dfe736e-…"}
```

| Field | Meaning |
| --- | --- |
| `tool` | the tool name |
| `orgId`, `userId` | the company and person, from the verified token (never from tool input) |
| `requestId` | the same ID as the `audit_log` row and the trace's `stockroom.request_id` attribute |
| `clientId` | the OAuth client app (the token's `azp`), so Claude and ChatGPT calls can be told apart |
| `tier` | `shared` or `dedicated` (the enterprise database) |
| `durationMs` | wall time of the whole call, including the database |
| `outcome` | `ok`, `error` (the tool returned an error the model can read), `refused` (missing scope), `confirmation_needed`, `cancelled`, `rate_limited`, or `failed` (an unexpected throw) |
| `environment`, `versionId` | step 18: `staging` or `production`, and the Worker version that served the call (the `CF_VERSION_METADATA` binding), so during a gradual rollout the old and new versions can be compared, and after a rollback the log shows which version wrote each line |
| `errorType` | only when something went wrong: `insufficient_scope`, `tool_error`, or the error class name for a throw |

**Never logged:** tool arguments and results (they hold customer emails, names, CSV text), tokens, `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY` and connection strings. `test/observability.test.ts` calls `add_to_draft` with a customer email and a product name and checks that neither appears in the line, and that the line has exactly the fields above. A `failed` line goes to `console.error`, so it shows as an error in the dashboard; everything else is `console.log`.

Other lines the Worker writes: `queue_batch` (one per queue batch: queue, message count, duration, outcome), `order_import_message`, `event_delivery`, `events_sweep`, `rate_limited`, `audit_failed`, `method_failed` and `mcp_error`. They follow the same rule: IDs and counts, never personal data.

## Traces and the custom spans

Cloudflare traces the Worker's own work (the request, `fetch` calls, KV, Durable Object and D1 calls) automatically. `inSpan()` in `src/observability.ts` adds spans around the work it cannot see inside:

| Span | Where | Attributes |
| --- | --- | --- |
| `tool <name>` | `src/server.ts`, every tool call | `mcp.tool.name`, `mcp.tool.read_only`, `stockroom.org_id`, `stockroom.request_id`, `stockroom.tier`, `stockroom.outcome`, `stockroom.error_type` |
| `neon.transaction` | `src/tenant.ts` (`forTenant`, the only place that opens a transaction) | `db.system.name=postgresql`, `db.transaction.read_only`, `stockroom.org_id` |
| `queue.send` | `src/server.ts` (bulk import), `src/events/publish.ts` (events and the outbox sweep) | `messaging.system=cloudflare_queues`, `messaging.destination.name`, `messaging.batch.message_count` |
| `queue.consume` | `src/index.ts`, the queue handler | the same messaging attributes, with the real queue name |
| `workflow.create` | `src/server.ts`, starting a sales report | `workflow.binding=SALES_REPORT`, `workflow.instance_id` |

A span that throws gets `error=true`, and the error is rethrown unchanged. If the runtime has no tracing API (an older local runtime, a unit test), `inSpan` just runs the work, so observability can never break a tool.

## Where to look in the dashboard

**Workers & Pages → learn-mcp-step-18 → Observability.**

- **Events (logs).** Useful queries in the query builder:
  - every call to one tool: `event = tool_call` and `tool = list_orders`
  - everything that went wrong: `event = tool_call` and `outcome` is not `ok`
  - one company's calls: `orgId = <id>` (the support case "my order didn't save")
  - one request end to end: `requestId = <id>`, then open the same ID in the trace view and in `audit_log`
  - Claude against ChatGPT: group `event = tool_call` by `clientId`
  - a release against the one before (step 18): group `event = tool_call` and `outcome` is not `ok` by `versionId` (see `RELEASE.md`)
- **Traces.** Open a trace for a slow call: the `tool <name>` span shows the whole call, and the `neon.transaction` span inside it shows how much of that was the database (on the free Neon branch, most of it).
- **Metrics.** Requests, errors, CPU time and wall time for the Worker, and the queue and Workflow pages for backlog and retries.

## What to watch

- `outcome = failed` above zero: a bug or an outage. The error class is in `errorType`.
- A jump in `refused`: a client was connected with too few scopes.
- A jump in `rate_limited` for one `userId`: a runaway client or a script.
- `durationMs` and the `neon.transaction` span growing together: the database is the bottleneck (cold start or a slow query), not the Worker.

## Following one call end to end

1. A user reports a problem and gives the time. Search the logs for their `orgId` around that time.
2. Take the `requestId` from the `tool_call` line.
3. Open the trace with that `stockroom.request_id` to see where the time went.
4. Find the `audit_log` row with that `request_id` (`list_recent_events` shows the business events; the audit rows are in Neon) to confirm who it was and through which client app.
