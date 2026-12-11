# Techmanion HTTP Monitor

Instructions for AI coding agents working in this repository. The project documentation for people is in [README.md](README.md).

## Project

A single-endpoint monitoring dashboard on Cloudflare Workers. A Cron trigger checks `https://httpbin.org/anything` every five minutes. Hono serves the REST API, one SQLite-backed Durable Object stores the checks and fans them out over hibernating WebSockets, and a React dashboard built with Vite reads history through TanStack Query and keeps the live list in a reducer. Save each result before broadcasting it. Read the README's architecture, API contract and key decisions before changing a contract or the architecture.

## Workflow

- Branch from current `origin/main` as `feat/<scope>`, `fix/<scope>`, `chore/<scope>` or `docs/<scope>`. Use one linked worktree per concurrent branch.
- Commit focused, tested changes with messages that explain the intent. Update a published branch with new commits. If it needs current `main`, merge `origin/main` into it and verify again.
- Open a pull request against `main` that records the scope, verification and remaining risks. Get an independent review and green CI on the final head. A new head needs both again.
- The owner decides when a pull request is merged.

## Checks

Run the relevant Vitest project while working, and the full gate from a clean `npm ci` before handing off a pull request:

```sh
npm run lint
npm run format:check
npx wrangler types
npm run typecheck
npm run test -- --coverage
npm run build
git diff --check
```

The monitoring service is the comprehensively tested core. Use deterministic HTTP fixtures, local `workerd` for Worker and Durable Object integration, `jsdom` for React, and Istanbul coverage, with 90% lines and branches required for `src/worker/monitor/` only. Keep browser and deployed Cron checks in the README.

## Do not

- Add AI co-author trailers, attribution footers or generated-by badges to commits or pull requests.
- Force-push, rewrite published history, commit directly to `main`, merge a pull request or enable auto-merge without the owner's instruction.
- Commit credentials, `.dev.vars`, Worker state or build output. Keep `.dev.vars.example` tracked and free of secrets.
- Weaken quality gates, or skip or suppress failures to pass CI.
