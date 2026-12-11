# Changelog

Every production release of the Stockroom sales server (`learn-mcp-step-18`). Versions follow semantic versioning:
a **major** version breaks something a client relies on (a tool removed or renamed, an argument made required), a
**minor** version adds something (a tool, a widget, an optional argument), and a **patch** fixes something without
changing what clients see. The version is in `package.json` and the server's name and version in `src/server.ts`, and
each Worker version uploaded for a release carries the same tag (`--tag v1.0.1`). How to release: `RELEASE.md`.

## 1.0.1, 11 Dec 2026

- **Practice release.** No change to tools or data: the version number only, released with a gradual rollout
  (10%, then 100%) and then rolled back on purpose to practise the rollback (`RELEASE.md`, "Practice run").

## 1.0.0, 11 Dec 2026

- **First production release**, from step 17's server: 29 tools, 4 widgets, the shared monthly-sales-review skill and per-company playbooks, the Durable Objects, queues,
  Workflow and events, on staging and production environments that share nothing.
- **Environments.** `wrangler.jsonc` has development (local only), `staging` and `production`, each with its own
  Worker, D1, KV, queues, Workflow, Hyperdrive configs, Neon branch and secrets (`ENVIRONMENTS.md`).
- **Logs** carry `environment` and `versionId` on every tool call, so a log line names the release that wrote it.
- **CI/CD.** Tests on every push; a push to main deploys to staging, runs the live cross-tenant suite and the eval
  against staging, then waits for approval before production (`.github/workflows/step-18-ci.yml`).
