# Techmanion HTTP Monitor

## Project context

This is a single-endpoint monitoring dashboard for the Techmanion full-stack take-home. Use TypeScript, React, TanStack Query for REST reads, a reducer for the live list, Vite with the Cloudflare plugin, Hono on Workers, and one SQLite-backed Durable Object. The Worker checks `https://httpbin.org/anything` every five minutes via Cloudflare Cron. Save each result before broadcasting over hibernating WebSockets. Keep `/api/v1` history and detail routes, opaque cursor catch-up, and manual local Cron verification. Consult the spec before changing contracts or architecture.

Read `SPEC.md`, `tasks/plan.md`, and the relevant entries in `tasks/todo.md` before implementing. These are local planning files intentionally ignored by Git. A fresh clone or linked worktree will need the copies from the primary assessment checkout or paths provided by the supervising agent. Read them from that location and keep a single local task checklist. Keep the shared instructions, project README, source, migrations, lockfile, and example environment configuration in version control.

## Bootstrap and feature branches

- The initial baseline is the one local `main` bootstrap. Follow Task 1, review the diff, and verify the dashboard shell, Worker, and build before treating it as the base. Agree the GitHub repository with the owner before the first push.
- After bootstrap, branch from current `origin/main` for each feature or fix. Use short-lived `feat/<scope>`, `fix/<scope>`, or `chore/<scope>` branches. Use one linked worktree per concurrent implementation branch and give each worker clear file ownership. For slices with shared files or data contracts, run them in dependency order.
- Commit tested, focused changes with messages that explain the intent. Update published branches with additional commits. If a branch needs current `main`, merge `origin/main` into the feature branch and run verification again.
- Once authorized for the designated GitHub repository, the supervisor can push feature branches and open draft PRs against `main`. Record scope, verification, and outstanding risks in the PR description. Promote the PR for review after independent review and CI are green.

## Feature implementation loop

1. **Assign one ready slice.** The supervisor selects an authorized task whose dependencies are complete. Give the background worker the task ID, scoped spec and acceptance criteria, base SHA, worktree, file ownership, and exact verification commands. Keep application patches, test writing, and fixes with the assigned agents. The supervisor may inspect diffs, reproduce failures, and coordinate Git and PR handoffs.
2. **Implement and verify.** The worker runs the relevant checks in its worktree and returns the head SHA, changed files, command results, and gaps. Use a separate testing agent for independent test design or smoke checks when useful. The supervisor confirms the evidence refers to the current head before sending it to review.
3. **Review, repair, and repeat.** A fresh, read-only reviewer checks the current head against `origin/main` and the acceptance criteria. Review correctness, regressions and missing tests, and cover security, accessibility, or browser behavior where the diff warrants it. Report actionable findings with file and line references. On a failed check or blocking finding, send the worker the exact failure, relevant output, or finding. Rerun the failed check after the fix, re-review the new head, and run the full quality gate before handing it off.
4. **Hand off the verified PR.** Record the task ID, final head SHA, verification commands and outcomes, CI URL, review findings and resolutions, and remaining gaps in the PR description. Before a PR exists, keep a short checkpoint in the primary checkout's local checklist with the branch, head, completed checks, and next action. Only the supervisor updates this checkpoint. A fresh agent should be able to resume from the record without relying on a prior chat.
5. **Wait for the owner.** When the accepted behavior, independent review, and required CI are confirmed for the current PR head, send its URL to the owner and stop at GitHub approval. If the head changes, prior evidence and approval cannot authorize it. Rerun checks, review the new head, and request approval again. The owner performs the merge.

Advance the loop when a worker reports a result, a check finishes, a reviewer raises a finding, or the owner makes a decision. Use bounded polling only to wait for an already-running check. If a blocker recurs after a different scoped attempt and progress stalls, required access is missing, or independent review is unavailable, report the last failure, attempts, and what is needed to resume. The supervising agent stays in the supervision role.

## Skills and checks

Discover and read the installed skill instructions before use. Match skills to the task. Use `git-workflow-and-versioning` for Git and PR operations, `incremental-implementation` and `test-driven-development` for changes, and `code-review-and-quality` for independent review. Use `pr-review` if installed for PR review. Add `frontend-ui-engineering`, `browser-testing-with-devtools`, `api-and-interface-design`, `ci-cd-and-automation`, or `debugging-and-error-recovery` when the work calls for them. Report the skills used and any unavailable verification.

Once available, run the relevant focused Vitest project and the quality checks before handing off a PR. Run `npm ci` from a clean checkout when verifying the full gate.

```sh
npm run lint
npm run format:check
npx wrangler types
npm run typecheck
npm run test -- --coverage
npm run build
git diff --check
```

The monitor is the comprehensively tested core component. Use deterministic HTTP fixtures, local `workerd` for Worker and Durable Object integration, `jsdom` for React, and Istanbul coverage. Gate 90% lines and branches for the monitor only. Test schema constraints, save-before-broadcast, and multi-page reconnect recovery. Keep the browser and actual deployed Cron smoke checks in the README.

## Do not

- Do not add AI co-author trailers, agent or session trailers, AI attribution footers, or generated-by badges to commits or PRs. Inspect the complete commit message and PR body before pushing. Preserve any disclosure the assessment explicitly requires in its designated place.
- Do not force-push, including with `--force-with-lease`, rewrite published history, discard someone else's changes, or bypass required checks.
- Do not commit directly to `main` after the baseline, merge a PR, enable auto-merge, or submit the assessment on the owner's behalf. Use repository protection and required CI checks where available. Repository settings changes require the owner's direction.
- Do not force-add the ignored planning files, local credentials, Worker state, or build output. Keep `.dev.vars.example` free of secrets and tracked.
- Do not weaken quality gates, skip or suppress failures to pass CI, or treat a failed or unrun check as passing. Keep optional AI enhancements outside V1 until the owner approves a follow-up scope.

## Workflow references

- [Codex project instructions](https://learn.chatgpt.com/docs/agent-configuration/agents-md) and [Claude Code instruction imports](https://code.claude.com/docs/en/memory)
- [Git worktrees](https://git-scm.com/docs/git-worktree) and [GitHub protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
