# Release checklist

> **Deployed on 11 Dec 2026.** Staging and production run on the new Cloudflare account (`ENVIRONMENTS.md`). CI (`.github/workflows/step-21-ci.yml`) runs the architecture check and the tests on every push but
> deploys nothing, so every release below is run by hand from this computer.

How a change reaches Stockroom Inventory's customers: CI green, staging first, the staging gate, then production,
gradually when the change is risky, with a rollback ready. The environments are in `ENVIRONMENTS.md`, the logs and
traces in `OBSERVABILITY.md`.

## 1. Before the release

- [ ] **Version.** Pick the number by what clients see (`CHANGELOG.md` explains major, minor and patch). Change it
      in `package.json` and in `createServer` in `src/server.ts`, together.
- [ ] **Changelog.** Add the version and date at the top of `CHANGELOG.md`: what changed for the user, in a line
      each, and anything an admin must do.
- [ ] **Migrations are backward compatible.** A rollback changes the Worker code only: D1 and Neon migrations, KV
      data and Durable Object storage stay as they are. So a migration must work with the old code too ("expand,
      then contract"): add a column or table in one release, start using it in the next, and drop the old one only
      in a release after that. No release renames or drops something the version before it still reads.
- [ ] **Durable Object class changes go alone.** A change to `migrations` in `wrangler.jsonc` (a new, renamed or
      deleted class) cannot be rolled back past, so it ships in a release of its own, with no other change.
- [ ] **CI is green** on the commit: the architecture check, the typecheck, the cross-tenant suite (`test/tenancy/`)
      and every other test.
- [ ] **Staging has the release and passed the gate:**
  - [ ] Staging migrations: `npm run db:migrate:staging` (D1) and `npm run db:migrate:all:staging` (Neon), then
        `npm run deploy:staging`.
  - [ ] `npm run staging:isolation`: all cross-tenant checks pass against the deployed staging Worker.
  - [ ] `npm run evals:staging`: neither part's pass rate drops below `evals/baseline.json`. The baseline is empty
        until the first reviewed run, and until then the gate refuses to decide: fill it from that run's results.
- [ ] **Security pass** (the [MCP security best practices](https://modelcontextprotocol.io/docs/2026-07-28/tutorials/security/security_best_practices)
      and `SECURITY.md`): no new tool takes a company or user ID; new write tools have the right annotations, scope
      and confirmation; nothing new is logged that should not be; no secret in the diff (`git diff` for `.dev.vars`,
      `.env`, keys).
- [ ] **Someone is around for an hour after** the release, to watch and to roll back.

## 2. The release

**The usual way.** After the gate, apply production's migrations (`npm run db:migrate:remote` for D1,
`npm run db:migrate:all:deploy` for Neon), then `npm run deploy:production`, which deploys the new version to all
traffic. Check that `/mcp` answers 401 without a token, then do a short manual pass in Claude and in ChatGPT: one
read tool with its screen (the stock table), one write (a small purchase order), and `get_my_plan`.

**A gradual rollout, for a risky change.** The new version gets a small share of requests first, so a problem
reaches few people:

```powershell
npm run release:upload -- --tag v1.1.0 --message "1.1.0: what changed"
```

That prints the new **Worker Version ID** and changes no traffic yet. Look up the version that is live now:

```powershell
npm run release:status
```

Then send 10% to the new version (replace the two IDs) and watch for 15 minutes (section 3):

```powershell
npm run release:deploy -- NEW_ID@10% OLD_ID@90% -y --message "1.1.0 rollout: 10%"
```

To try the new version yourself before more people get it, send a request with the header
`Cloudflare-Workers-Version-Overrides: learn-mcp-step-21="NEW_ID"`. Then 50%, and finally 100%:

```powershell
npm run release:deploy -- NEW_ID@100% -y --message "1.1.0 rollout: 100%"
```

Durable Objects follow the split differently: each object is given one version when the deployment is made and keeps
it until the next deployment, so one person's rate limits (`UserState`) and one company's usage counter
(`CompanyUsage`) run on one version for the whole stage.

## 3. What to watch after each release

In **Workers & Pages → learn-mcp-step-21 → Observability**, for the first hour, and at each rollout stage:

| Watch | Query | Roll back when |
| --- | --- | --- |
| Tool errors by version | `event = tool_call` and `outcome` in `failed`, `error`, grouped by `versionId` | the new version's `failed` share is above the old one's, or any `failed` that was not there before |
| Sign-in and scope | `outcome = refused` and `errorType = insufficient_scope` by `versionId`; HTTP 401 and 403 counts on `/mcp` | refusals jump: a scope or token check broke, so users cannot work |
| Plans and billing | `errorType = plan_limit` and `event = plan_check_failed` by `versionId`; `event = stripe_webhook` with `outcome = error` | companies refused below their limit, any `plan_check_failed`, or webhook errors that were not there before |
| Speed | `durationMs` (p95) by `tool` and `versionId`; the `neon.transaction` span in Traces | p95 more than doubles for a tool |
| Isolation | anything in `audit_failed`, and the cross-tenant checks on staging | **any** sign of one company seeing another's data: roll back first, then investigate |
| Errors outside tools | `mcp_error`, `checkout_failed`, uncaught exceptions in the Worker's logs | a new error appears |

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
Object class change, or to a version whose KV namespace or other binding has since been deleted.

## 5. Practice run: to do after the first deploy

Not done yet for this server. Once production runs 1.0.0, practise once: upload a version bump (1.0.1, no other
change) with `release:upload`, send it 10%, then 100%, roll back to 1.0.0 with `release:rollback`, and roll forward
again so production matches the code. Record the times, the version IDs and how long the rollback took here, from
`wrangler deployments list --env production`, and add 1.0.1 to `CHANGELOG.md`. The lesson to check: the rollback
itself is one command; the work is in section 1, keeping every migration usable by the version before it, because
the database does not roll back.
