# Observability: how to see what the server is doing

Every tool call shows up in three places that link to each other by one request ID:

| Where | What it holds | Kept for |
| --- | --- | --- |
| **Workers Logs** (Cloudflare dashboard) | one JSON line per tool call, plus billing, rate-limit and error lines | the plan's log retention |
| **Traces** (Cloudflare dashboard) | the timing of each call: the tool and its database transactions | the plan's trace retention |
| **`audit_log` table** (Neon, migration `0004_audit_log.sql`) | who called which tool for which company, and how it ended | until deleted (the business record) |

Logs and traces are switched on in `wrangler.jsonc` (`observability.logs` and `observability.traces`, both sampling every request, `head_sampling_rate: 1`), and staging and production inherit that. At the expected volume that costs nothing extra; if traffic grows, lower the trace rate first and keep logs at 1. Staging and production have been deployed since 11 Dec 2026 (`ENVIRONMENTS.md`), so each Worker's logs and traces show in its Observability tab in the Cloudflare dashboard.

## The tool-call log line

`src/observability.ts` writes it from one place, the `registerTool` wrapper in `src/server.ts`, so no tool can forget it:

```json
{"event":"tool_call","tool":"create_purchase_order","orgId":"…","userId":"…","requestId":"…","clientId":"…","tier":"shared","durationMs":412,"outcome":"ok","environment":"production","versionId":"…"}
```

| Field | Meaning |
| --- | --- |
| `tool` | the tool name |
| `orgId`, `userId` | the company and person, from the verified token (never from tool input) |
| `requestId` | the same ID as the `audit_log` row and the trace's `stockroom.request_id` attribute |
| `clientId` | the OAuth client app (the token's `azp`), so Claude and ChatGPT calls can be told apart |
| `tier` | always `shared` today: the capstone has no dedicated databases |
| `durationMs` | wall time of the whole call, including the database |
| `outcome` | `ok`, `error` (the tool returned an error the model can read), `refused` (missing scope, or the plan's monthly limit), `confirmation_needed`, `cancelled`, `rate_limited`, or `failed` (an unexpected throw) |
| `environment`, `versionId` | `development`, `staging` or `production`, and the Worker version that served the call (the `CF_VERSION_METADATA` binding), so during a gradual rollout the old and new versions can be compared, and after a rollback the log shows which version wrote each line |
| `errorType` | only when something went wrong: `insufficient_scope`, `plan_limit`, `tool_error`, or the error class name for a throw |

**Never logged:** tool arguments and results (they hold supplier emails and phones, names and notes), tokens, `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY`, the Stripe secrets and connection strings. `test/observability.test.ts` checks that a call's personal data does not appear in the line, and that the line has exactly the fields above. A `failed` line goes to `console.error`, so it shows as an error in the dashboard; everything else is `console.log`.

Other lines the Worker writes: `rate_limited` (the rest of a flood after the first audited refusal), `plan_check_failed` (the plan or the usage count could not be read, so the call was refused), `audit_failed`, `mcp_error` (the SDK refused a confirmation's `requestState`, with the reason), `stripe_webhook` (event type and ID, company and outcome: `applied`, `duplicate`, `older`, `ignored`, `unknown_company` or `error`) and `checkout_failed`. They follow the same rule: IDs and counts, never personal data. Database errors log only the Postgres error code and constraint name.

## Traces and the custom spans

Cloudflare traces the Worker's own work (the request, `fetch` calls, KV, Durable Object and D1 calls) automatically. `inSpan()` in `src/observability.ts` adds spans around the work it cannot see inside:

| Span | Where | Attributes |
| --- | --- | --- |
| `tool <name>` | `src/server.ts`, every tool call | `mcp.tool.name`, `mcp.tool.read_only`, `stockroom.org_id`, `stockroom.request_id`, `stockroom.tier`, `stockroom.outcome`, `stockroom.error_type` |
| `neon.transaction` | `src/tenant.ts` (`forTenant`, the only place that opens a transaction, and the webhook's company lookup) | `db.system.name=postgresql`, `db.transaction.read_only`, `stockroom.org_id` (or `stockroom.lookup` for the webhook's lookup) |

A span that throws gets `error=true`, and the error is rethrown unchanged. If the runtime has no tracing API (an older local runtime, a unit test), `inSpan` just runs the work, so observability can never break a tool.

## Where to look in the dashboard

**Workers & Pages → learn-mcp-step-21 → Observability** (staging: `learn-mcp-step-21-staging`).

- **Events (logs).** Useful queries in the query builder:
  - every call to one tool: `event = tool_call` and `tool = show_stock`
  - everything that went wrong: `event = tool_call` and `outcome` is not `ok`
  - one company's calls: `orgId = <id>` (the support case "my purchase order didn't save")
  - one request end to end: `requestId = <id>`, then open the same ID in the trace view and in `audit_log`
  - Claude against ChatGPT: group `event = tool_call` by `clientId`
  - a release against the one before: group `event = tool_call` and `outcome` is not `ok` by `versionId` (see `RELEASE.md`)
  - payments: `event = stripe_webhook`, grouped by `outcome`
- **Traces.** Open a trace for a slow call: the `tool <name>` span shows the whole call, and the `neon.transaction` spans inside it show how much of that was the database (the tool's own work and its audit row).
- **Metrics.** Requests, errors, CPU time and wall time for the Worker.

## What to watch

- `outcome = failed` above zero: a bug or an outage. The error class is in `errorType`.
- A jump in `refused` with `errorType = insufficient_scope`: a client was connected with too few scopes.
- A jump in `errorType = plan_limit`: companies reaching their monthly units (time to talk about an upgrade, or a limit set too low).
- A jump in `rate_limited` for one `userId`: a runaway client or a script.
- `stripe_webhook` with `outcome = error` (Neon unreachable; Stripe retries) or many `unknown_company` (the webhook may be pointed at the wrong environment).
- `durationMs` and the `neon.transaction` spans growing together: the database is the bottleneck (cold start or a slow query), not the Worker.

## Following one call end to end

1. A user reports a problem and gives the time. Search the logs for their `orgId` around that time.
2. Take the `requestId` from the `tool_call` line.
3. Open the trace with that `stockroom.request_id` to see where the time went.
4. Find the `audit_log` row with that `request_id` (no tool reads the audit log; query it in Neon's SQL editor as the owner) to confirm who it was and through which client app.
