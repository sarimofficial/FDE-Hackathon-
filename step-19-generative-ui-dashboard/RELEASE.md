# Release checklist

> **Step 19:** there is no staging environment in this step (`ENVIRONMENTS.md`), so a release is: the tests and the
> architecture check (`.github/workflows/step-19-ci.yml`), `npm run evals:dashboard`, then
> `npm run deploy:production`, then the manual pass in Claude and ChatGPT. The staging steps below are step 18's.

How a change reaches Stockroom's customers: staging first, a gate, a person's approval, then production, gradually
when the change is risky, with a rollback ready. The environments are in `ENVIRONMENTS.md`, the logs and traces in
`OBSERVABILITY.md`, and the manual pass in each AI app in `TEST-PLAN.md`.

## 1. Before the release

- [ ] **Version.** Pick the number by what clients see (`CHANGELOG.md` explains major, minor and patch). Change it
      in `package.json` and in `createServer` in `src/server.ts`, together.
- [ ] **Changelog.** Add the version and date at the top of `CHANGELOG.md`: what changed for the user, in a line
      each, and anything an admin must do.
- [ ] **Migrations are backward compatible.** A rollback changes the Worker code only: D1 and Neon migrations, KV
      data, Durable Object storage and queue messages stay as they are. So a migration must work with the old
      code too ("expand, then contract"): add a column or table in one release, start using it in the next, and
      drop the old one only in a release after that. No release renames or drops something the version before it
      still reads.
- [ ] **Durable Object class changes go alone.** A change to `migrations` in `wrangler.jsonc` (a new, renamed or
      deleted class) cannot be rolled back past, so it ships in a release of its own, with no other change.
- [ ] **CI is green** on the commit: the architecture check, the typecheck, the cross-tenant suite and every other
      test (`.github/workflows/step-18-ci.yml`).
- [ ] **Staging has the release and passed the gate:**
  - [ ] `npm run staging:isolation`: all cross-tenant checks pass against the deployed staging Worker.
  - [ ] `npm run evals:staging`: neither part's pass rate drops below `evals/baseline.json`.
- [ ] **Security pass** (the [MCP security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices)
      and `SECURITY.md`): no new tool takes a company or user ID; new write tools have the right annotations, scope
      and confirmation; nothing new is logged that should not be; no secret in the diff (`git diff` for `.dev.vars`,
      `.env`, keys).
- [ ] **Someone is around for an hour after** the release, to watch and to roll back.

## 2. The release

**The usual way: CI.** Merge to `main`. CI deploys to staging and runs the gate; the production job then waits for
a reviewer of the `production` environment to approve it in GitHub (**Actions → the run → Review deployments**).
It applies the D1 migration, the Neon migrations (when the `PRODUCTION_MIGRATION_DATABASE_URL` secret is set),
deploys the new version to all traffic and checks that `/mcp` answers 401 without a token.

**A gradual rollout, for a risky change.** The new version gets a small share of requests first, so a problem
reaches few people:

```powershell
npm run release:upload -- --tag v1.2.0 --message "1.2.0: what changed"
```

That prints the new **Worker Version ID** and changes no traffic yet. Look up the version that is live now:

```powershell
npm run release:status
```

Then send 10% to the new version (replace the two IDs) and watch for 15 minutes (section 3):

```powershell
npm run release:deploy -- NEW_ID@10% OLD_ID@90% -y --message "1.2.0 rollout: 10%"
```

To try the new version yourself before more people get it, send a request with the header
`Cloudflare-Workers-Version-Overrides: learn-mcp-step-19="NEW_ID"`. Then 50%, and finally 100%:

```powershell
npm run release:deploy -- NEW_ID@100% -y --message "1.2.0 rollout: 100%"
```

Durable Objects follow the split differently: each object is given one version when the deployment is made and keeps
it until the next deployment, so one person's draft (`UserState`) runs on one version for the whole stage.

## 3. What to watch after each release

In **Workers & Pages → learn-mcp-step-19 → Observability**, for the first hour, and at each rollout stage:

| Watch | Query | Roll back when |
| --- | --- | --- |
| Tool errors by version | `event = tool_call` and `outcome` in `failed`, `error`, grouped by `versionId` | the new version's `failed` share is above the old one's, or any `failed` that was not there before |
| Sign-in and scope | `outcome = refused` by `versionId`; HTTP 401 and 403 counts on `/mcp` | refusals jump: a scope or token check broke, so users cannot work |
| Speed | `durationMs` (p95) by `tool` and `versionId`; the `neon.transaction` span in Traces | p95 more than doubles for a tool |
| Background work | `queue_batch` with `outcome` not `ok`; messages in `learn-mcp-step-19-order-imports-dlq`; `events_sweep` | new messages in the dead-letter queue, or batches failing |
| Reports | the `learn-mcp-step-19-sales-report` Workflow's failed instances (Workers & Pages → Workflows) | a run fails at a step that worked before |
| Isolation | anything in `audit_failed`, and the cross-tenant suite on staging | **any** sign of one company seeing another's data: roll back first, then investigate |
| Errors outside tools | `method_failed`, uncaught exceptions in the Worker's logs | a new error appears |

## 4. Rollback

One command puts the previous version back on all traffic within seconds:

```powershell
npm run release:rollback -- OLD_ID --message "Rollback: what went wrong"
```

Without `OLD_ID` it goes to the version uploaded before the latest one. During a gradual rollout, moving the old
version back to 100% (`npm run release:deploy -- OLD_ID@100% -y`) does the same. Then:

- [ ] Check `/mcp` still answers 401 without a token, and one read tool works in Claude.
- [ ] Write in `CHANGELOG.md` that the version was rolled back, and why.
- [ ] Fix the problem on staging, and release again as a new patch version.

**What a rollback cannot undo:** the database. A migration that already ran stays (section 1 is why each must
work with the old code), and so does data the bad version wrote. Cloudflare also refuses a rollback past a Durable
Object class change, or to a version whose KV namespace, queue or other binding has since been deleted.

## 5. Practice run, 11 Dec 2026

Version 1.0.1 (a version bump only, `CHANGELOG.md`) went to production with a gradual rollout and was then rolled back
on purpose. Production was `ae94dc80-ad6a-4254-9623-cdf4488abb5e` (1.0.0).

| Time (UTC) | Command | Result |
| --- | --- | --- |
| 08:47:59 | `wrangler versions upload --env production --tag v1.0.1` | version `7dfe736e-ca82-484e-80ed-a3dbc9e01870` uploaded, no traffic |
| 08:48:11 | `wrangler versions deploy 7dfe736e…@10% ae94dc80…@90%` | 10% on 1.0.1; six requests to `/mcp` all answered 401 (as they should, with no token) |
| 08:48, during the 10% stage | a request pinned to 1.0.1 with `Cloudflare-Workers-Version-Overrides` | `/mcp` 401, the OAuth metadata 200: the new version serves |
| 08:48:32 | `wrangler versions deploy 7dfe736e…@100%` | 1.0.1 on all traffic |
| 08:48:48 | `wrangler rollback ae94dc80… --message "Practice rollback to 1.0.0"` | **6 seconds**; `deployments status` shows `ae94dc80…` at 100%, and `/mcp` answers 401 |
| 08:49:04 | `wrangler versions deploy 7dfe736e…@100%` | rolled forward again, so production matches the code in this folder |

`wrangler deployments list --env production` keeps the whole history, with each message. The lesson: the
rollback itself is the easy part (one command, seconds); the work is in section 1, keeping every migration usable by
the version before it, because the database does not roll back.
