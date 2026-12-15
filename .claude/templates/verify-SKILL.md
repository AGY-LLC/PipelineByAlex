---
name: verify
description: "Run the project's local verification before committing, including lint, typecheck and tests in affected workspaces."
---

# verify

Invoke `/verify` to run local checks. The project's CI and configured Git hooks
provide automatic enforcement.

Use the project verification command when the app provides one. Otherwise run
the `lint`, `typecheck` and `test` scripts that each touched workspace's
`package.json` defines, with the package manager the root lockfile names:
`pnpm -C <dir> run <script>` (not `--filter`, which exits 0 when nothing
matches), `npm --prefix <dir> run <script>` or another manager's
equivalent. A change to root config, the lockfile or the workspace list
touches every workspace. Report absent scripts as unconfigured. A script
required by the project's CI must be present and run. The feature loop runs
the applicable E2E suites.

Any failure stops the commit: fix the cause, never skip, weaken or delete a
test (hard rule in `docs/DECISIONS.md`). A suite that can't start or skips
itself for an environment reason (no local database) is reported as not run,
never as green. Report each command and its result in one line.
