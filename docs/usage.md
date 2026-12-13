# Using pipelinebyalex — from merge to first green run

Step-by-step for taking the central interpreter live and onboarding an app repo.
Architecture background: [`runtime-interpreter-plan.md`](./runtime-interpreter-plan.md).

---

## 0. Smoke-test inside this repo first (recommended)

Validate the machinery with **zero** cross-repo or secret setup. A reusable
workflow can be called by another workflow in the *same* repo, so:

1. Add a minimal `pba.yml` here with one trivial component (e.g. `test` → `echo ok`).
2. Add a self-test caller `.github/workflows/selftest.yml`:
   ```yaml
   name: selftest
   on: [push, workflow_dispatch]
   jobs:
     ci:
       uses: ./.github/workflows/pipeline.yml
       with:
         pba_ref: ${{ github.sha }}   # check out THIS commit's interpreter
       secrets: inherit
   ```
3. Push the branch and watch `plan → test → gates` run.

Because the caller and the interpreter are in the same repo, the default
`GITHUB_TOKEN` can read both — none of the §3 cross-repo issues apply. This
proves the interpreter and matrix fan-out work before any real repo points at it.

---

## 1. Merge the PR

`pipeline.yml` + the interpreter land on `main` of `pipelinebyalex`.

## 2. Tag `v1`

Callers pin `@v1`, and `pipeline.yml` re-checks-out the interpreter at `@v1`, so
the tag must exist:

```bash
git checkout main && git pull
git tag v1 && git push origin v1
```

Re-point it after future non-breaking changes:

```bash
git tag -f v1 && git push -f origin v1
```

## 3. Make the central repo reachable ⚠️ (most common first-run failure)

`pipeline.yml` checks out `AGY-LLC/pipelinebyalex` to get the interpreter. The
default `GITHUB_TOKEN` can **only read the calling repo**, so:

- **If `pipelinebyalex` is public** → works as-is. Simplest; it holds no secrets.
- **If private** → two things:
  1. Org → Settings → **Actions → General → Accessibility** → allow this repo's
     workflows to be used by other repos.
  2. Pass a token with read access to the checkout step. Add a PAT (or GitHub
     App token) as a secret and wire it in (see the optional `token` input note
     in the plan doc), e.g. `token: ${{ secrets.PBA_READ_TOKEN }}` on the
     "Checkout pba interpreter" step.

> Symptom if skipped: the **Checkout pba interpreter** step fails with a
> 404 / permission error.

## 4. Add secrets — org vs repo vs environment

Put each secret at the narrowest scope that fits. Shared *account* tokens go at
the org; anything unique to an app or an environment goes in the app repo.

| Secret | Scope | Why |
|---|---|---|
| `FLY_API_TOKEN`, `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `EXPO_TOKEN` | **Org** secret | one account, shared by all repos |
| `VERCEL_PROJECT_ID` | **Repo** secret | unique per app |
| `DATABASE_URL`, `DIRECT_URL` | **Repo → Environment** secret (`staging` / `production`) | unique per app *and* per environment |

A CI-only repo (no deploy targets) needs no secrets at all.

### Environments (per app repo)

For each app repo that deploys:

1. Repo → **Settings → Environments → New environment**. Create `staging` and
   `production`. **The names must exactly match `target.environment` in that
   repo's `pba.yml`** — that string is what `pba plan` emits and the deploy job
   binds to (`environment:`).
2. In each environment → **Environment secrets**: add `DATABASE_URL` /
   `DIRECT_URL` with *that environment's* values. The deploy job uses unprefixed
   names (not `STAGING_DATABASE_URL`) precisely because the environment binding
   selects the right value.
3. Optional on `production`: **Protection rules** → required reviewers (manual
   approval before deploy) and "Deployment branches" limited to `main`.

This works because a reusable workflow runs in the **caller repo's context**, so
GitHub resolves the environment — its secrets *and* its approval rules — from the
app repo. `secrets: inherit` carries org/repo secrets; the `environment:`
binding carries the environment ones.

## 5. Onboard an app repo

Commit exactly two files to the app repo:

1. `.github/workflows/ci.yml` — the caller (copy from
   [`../examples/app-repo/.github/workflows/ci.yml`](../examples/app-repo/.github/workflows/ci.yml)):
   ```yaml
   name: CI
   on:
     push: { branches: [main, staging] }
     pull_request: { branches: [main, staging] }
   jobs:
     ci:
       uses: AGY-LLC/pipelinebyalex/.github/workflows/pipeline.yml@v1
       secrets: inherit
   ```
2. `pba.yml` — the repo's real pipeline (see
   [`../examples/app-repo/pba.yml`](../examples/app-repo/pba.yml)).

The caller's `on:` block selects when the reusable workflow runs. The `ci`
block in `pba.yml` sets triggers when generating a static workflow with
`pba generate`. The reusable `verify` job accepts a skipped job when its
planned matrix is empty.

The app repo must contain whatever the scripts call — `pnpm test`,
`pnpm run typecheck`, a `Dockerfile` for docker components, `prisma` scripts for
migrate targets, etc.

### Choose a runner for a check

Set `runner` on a component or gate to choose where it runs. Other checks
inherit `defaults.runner`. This example sends the script suites to the shared
PBA CI pool.

```yaml
gates:
  script-suites:
    type: command
    setup: node
    run: pnpm run test:scripts
    runner: [self-hosted, Linux, X64, pba-ci]
```

The runner group must grant access to the repository and the workflow that
defines the job. Use a scoped pilot to measure queue time and test duration.
GitHub queues jobs until a matching runner is available. Workflows that
require hosted fallback must route it explicitly. Node checks on the shared
pool use a runner-local pnpm store and install pnpm in their own job directory.
Docker tests run the image ID built by that job.

For multiple runner agents on one machine, check host-port usage before
routing jobs to that pool. Jobs that publish the same port, such as the
PostgreSQL service on port 5432, need separate hosts or serial execution.

### Verify a Docker build without loading images

If a Python component only uses its Docker images for CI, set
`docker.verify` to a Dockerfile stage that runs the suite. For example:

```yaml
docker:
  targets: [production]
  verify: ci-verification
```

PBA builds the configured targets with BuildKit's cache-only output. It
runs the verification stage with that stage's cache disabled, so the test
command executes on every run. The `docker.test` option runs a suite in a
loaded image. Deployment builds its release image separately.

### Reuse Docker dependency layers on GitHub-hosted runners

A component with `docker.verify` can also name an intermediate dependency
stage in `docker.dependency_cache`. Keep application source, tests, and secrets
out of that stage. Populate it with dependencies that the production and
verification targets both use.

```yaml
docker:
  targets: [production]
  verify: ci-verification
  dependency_cache: base
```

GitHub-hosted Linux jobs pass the cache directly to every declared build target
and the verification target in one Docker Bake invocation. BuildKit rebuilds
missing layers and always executes the verification stage. A successful
verification on a protected branch push can publish the dependency stage to
the repository's Actions cache. If the cache builder cannot start, PBA runs the
same targets with the ordinary Docker commands. Laptop runners use their own
Docker daemon and local layers.

### Run short source checks in one job

For the reusable pipeline, pass `shared_checkout_gates` as a JSON list of
command gate IDs under the caller job's `with` inputs.

```yaml
shared_checkout_gates: '["repository-files", "secret-scan"]'
```

Use checks that read the checkout, have `setup: none`, use the same runner,
and have no bound GitHub Environment. Each applicable check gets its own
shell and log section. The job checks out full history if any selected
check needs it. Every check runs and the job fails if any check fails.

### Reuse completed merge-queue checks on staging

Repositories that use a merge queue can reuse revision-only checks when GitHub
pushes the same verified commit to staging. Add the checks to
`ci.reuse_merge_group.components` and `ci.reuse_merge_group.gates` by ID. Gates
that read a deployed environment or depend on the push event belong in the
staging run.

In your CI caller, add a separate `ubuntu-slim` job with `actions: read` for
a staging push. Call `AGY-LLC/pipelinebyalex/.github/actions/verify-merge-group`
in that job. Pin the action, the reusable pipeline, and their `pba_ref` inputs
to the same commit. Pass the action's `run_id` output to the reusable pipeline
as `verified_merge_group_run`. Let the CI call run when the evidence job is
skipped or fails, and pass an empty input in those cases.

The action requires a successful `ci / verify` from the same workflow,
repository, staging queue, base commit, head commit, and pipeline revision.
Unavailable evidence triggers full CI. The staging run still records its own
`ci / verify` before the existing deployment job. Pull requests, merge
groups, and main pushes run all their configured checks.

A command gate that reads lockfiles can use `setup: node`, `install: false`,
and `cache: false` to set up Node and pnpm without restoring a package store.

### Automatic GitHub-hosted fallback

CI-only callers can use `.github/workflows/ci-with-runner-fallback.yml`.
Keep the caller job ID `ci` so the aggregate check stays `ci / verify`.
Set the caller's CI job permissions to `actions: write` and `contents: read`.
The routing job needs the write permission to dispatch and cancel its own
attempt. The test workflows run with read access.

Add a `workflow_dispatch` string input named `pba_laptop_context` to
the repository's `.github/workflows/ci.yml`. On a bot dispatch, call
`pipeline.yml` as a job named `pba-pool` with `runner_mode: pool-only`
and the dispatch input as `dispatched_context`. Pin the two workflows
and their `pba_ref` inputs to the same commit. Keep ordinary checks and
deploy jobs on their normal events, and put the attempt in its own
concurrency group.

Set `dispatch_ref` to a branch with that entry point. The attempt checks
out the original CI commit, including a synthetic PR merge commit. Only
portable checks explicitly labeled `pba-ci` enter the laptop pool.
Use a GitHub-hosted Ubuntu default runner for the fallback. Choose checks
with no GitHub Environment, database service, or dependency on the event
payload. Fork PRs use GitHub-hosted checks.

To keep a check's hosted runner while offering it to the laptop, add its
ID under `ci.laptop_pool.gates` or `ci.laptop_pool.components`. The configured
runner runs the check in ordinary CI and when the managed attempt falls back.
This also lets a repository use managed laptop checks for pull requests and
the standard hosted pipeline for branch pushes with deployment.

```yaml
gates:
  app-unit:
    type: command
    dir: app
    setup: node
    runner: ubuntu-24.04-arm
    run: pnpm test

ci:
  laptop_pool:
    gates: [app-unit]
    runner_labels:
      app-unit: laptop-slot-2
```

Use the optional `runner_labels` mapping to assign selected checks to
specific slots. Each label is required in addition to the pool labels in
laptop CI. Ordinary CI and hosted fallback use their configured runner.

When selected command gates use the same slot, list them under
`ci.laptop_pool.shared_checkout_gates` to run their scripts in one laptop
job. Use gates that can share a checkout and have `setup: node` or
`setup: none`. The shared job sets up Node when any gate needs it. Each gate
runs in its own shell and any failed gate fails the job. Hosted fallback runs
the individual gates with their original setup and runners.

Use `shared_checkout_with_component` to run Node command gates in the same
laptop job as a Node or Python Docker component. Select the component and
gates in the laptop pool and give them the same runner label. The job runs
the component first and reports each gate's result in its own log group.
The Docker job uses the laptop's Docker daemon and sets up Node for the gates.
Hosted fallback schedules the original jobs independently and uses the
Docker dependency cache when configured.

```yaml
ci:
  laptop_pool:
    components: [app]
    gates: [app-unit]
    runner_labels:
      app: laptop-slot-2
      app-unit: laptop-slot-2
    shared_checkout_with_component:
      app: [app-unit]
```

Use `combine_test_shards` when a Node component's test command supports both
numbered shards and a full suite. The laptop keeps the primary component's
steps and installs once before testing the full suite. Ordinary CI and hosted
fallback keep the original numbered shards and their configured runners.

```yaml
ci:
  laptop_pool:
    components: [app, app-jest-2]
    runner_labels:
      app: laptop-slot-2
      app-jest-2: laptop-slot-2
    combine_test_shards:
      app:
        shards: [app-jest-2]
        selector: APP_JEST_SHARD
        full_value: full
```

Configure the primary and additional components in the same directory.
Their `env.test.APP_JEST_SHARD` values must cover `1/2` and `2/2`, and
the rest of the test environment must match. Give each additional shard
`steps: [install, test]`. The repository's test command must run the
entire suite when the selector is `full`.

The workflow starts ordinary hosted checks while waiting for the laptop.
It cancels unavailable attempts and runs the selected checks on GitHub.
A failed check command on the laptop fails CI. The wrapper performs
verification, and the caller can gate deployment on its aggregate result.

If the selected checks can queue behind one another, set `laptop_slots`
to the number of distinct laptop runners that must start work within the
pickup window. Additional checks can then wait for a slot within the same
completion deadline. The default requires every selected check to get a
runner during pickup.

Pass `shared_checkout_gates` to apply the same grouping to hosted checks
and to jobs that fall back to GitHub. Laptop checks run individually.

### Reuse CI after a staging deployment

For a reusable pipeline with a protected `staging` to `main` release flow,
`ci.reuse_staging` can list component and gate IDs whose results depend on
the source tree and pipeline configuration. Keep live audits and checks that
compare against the target branch in the normal promotion plan. Jobs bound to
GitHub Environments always use the normal plan.

In the caller, run the pinned
`.github/actions/verify-staging-promotion` action for same-repository promotion
PRs and main pushes. Give that job read access to Actions, checks, contents,
and pull requests. Pass its `evidence` output as `verified_staging_evidence`
to the reusable pipeline, and use the same immutable PBA revision for all
three pins. Keep the caller eligible when the evidence job is skipped or
unsuccessful so the full CI plan remains available.

The verifier checks the proposed or merged tree against a successful
`staging` push, its `ci / verify` and `ci / deploy` jobs, and the exact
configuration recorded by verification. A main push also needs the merged
promotion PR for the pushed commit. The normal aggregate CI check and
deployment run through the same workflow. The first staging run with the
new pin records the evidence for later promotions.

### Per-app secret checklist

Before the first deploy run, make sure this repo can see the secrets *its*
`pba.yml` needs (see §4 for where each lives):

- [ ] The account tokens its deploy targets use (`FLY_API_TOKEN`, `VERCEL_TOKEN`
      + `VERCEL_ORG_ID`, `EXPO_TOKEN`) are org secrets **scoped to this repo**
      (or "All repositories"). A CI-only repo needs none.
- [ ] `VERCEL_PROJECT_ID` repo secret — only if it deploys to Vercel (unique per app).
- [ ] An Environment per `target.environment` in its `pba.yml`, each with that
      environment's `DATABASE_URL` + `DIRECT_URL` — only if it has deploy targets.

## 6. Watch it run

- **Feature branch / PR** → `plan`, `test`, `gates` run; `deploy` is skipped.
- **Push/merge to `main`** → `deploy` runs the ordered chain, and only if
  `test` + `gates` are green (a red check blocks it).
- The `plan` job log prints the matrices derived from `pba.yml` — the quickest
  way to confirm the interpreter read the config correctly.

### Prepare dependencies during a Fly deploy

Set `prepare_dependencies: true` in a reusable workflow’s `deploy.<branch>`
entry if its chain starts with a Fly target. The deploy job installs the
selected Prisma workspaces’ dependencies and the pinned Vercel CLI while
Fly deploys. The job waits for the Fly target and the install before it
runs migrations or deploys the rest of the chain. Use separate directories
for Fly’s build context and the Prisma workspaces. The Prisma install scripts
must be able to run before the Fly service becomes healthy.

### Build Vercel while Fly deploys to staging

In a reusable workflow, `deploy.staging.overlap_vercel_build: true` starts the
Vercel CLI build during the leading Fly deploy. Use the ordered Fly, Prisma,
and Vercel CLI targets in the `staging` environment, with health checks for Fly
and the web app. The web target must point to Vercel’s `staging` environment.
Use this setting for builds that can finish before the new services or database
schema are live.

The build uses a separate checkout of the exact staging revision. The deploy job
waits for a successful build and the Fly health check, then applies and checks
migrations, publishes the prebuilt output, and checks the deployed web app. This
setting takes precedence over `prepare_dependencies`. The isolated Nisatsu
Sentry build uses its existing sequence.

---

## First-run troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `Checkout pba interpreter` fails (404 / perms) | private central repo, default token can't read it | §3 — make public, or pass a read token |
| `plan` ok but `test` matrix empty / job skipped | no `components` in `pba.yml`, or `components == '[]'` | add components |
| component job fails on `pnpm: not found` | component `setup` not `node` but script uses pnpm | check `language`/`docker` in `pba.yml` |
| deploy never runs on `main` | ref doesn't match a `deploy.<branch>` key, or a check failed | confirm a `deploy.main` block; check `test`/`gates` results |
| migrate step can't connect to DB | `DATABASE_URL`/`DIRECT_URL` not set on the bound Environment | §4 — add Environment secrets |
| `plan` dies in ~10s: `Multiple versions of pnpm specified` / `ERR_PNPM_BAD_PM_VERSION` | the `plan` job runs with the caller repo's root as cwd; an older central pinned a bare `version:` on `pnpm/action-setup`, which collides with a caller that has a root `packageManager` (callers with no root `package.json`, e.g. growthbyalex, were immune — which is why it slipped through) | fixed in `v1`: the plan job now reads pnpm from the interpreter's own `.pba-tool/package.json` and never touches the caller's manifest. Re-point your caller at `@v1` and re-run. (Do **not** delete your repo's `packageManager` to dodge it.) |
| `@v1` not found | tag never pushed | §2 |

## Reuse PR checks on the same merge-queue source tree

Select checks that depend only on the source tree, locked dependencies, and
local test fixtures. Use command gates without a GitHub Environment or full
history for this selection.

```yaml
ci:
  reuse_pull_request:
    base: staging
    components: [server, app, marketing]
    gates: [server-jest-1, server-jest-2]
```

Pin the caller job named `ci` to `.github/workflows/pipeline-pr-ci-reuse.yml`
for merge groups and same-repository pull requests that run on GitHub.
Use `.github/workflows/pipeline-pr-ci-with-runner-fallback.yml` for
same-repository PRs routed through the laptop, passing the same workflow and
interpreter pin. For signed reuse with the laptop, point `dispatch_ref`
at the PR’s protected base branch. The complete hosted and laptop or
fallback result must pass before a GitHub-hosted job signs it.

Both callers need `contents: read`, `attestations: write`, and
`id-token: write`. The laptop caller also needs `actions: write` for
dispatch. The reusable workflows grant signing permission only to isolated
verification jobs. Keep branch pushes on the ordinary `pipeline.yml`
deployment path.

The merge queue reuses declared checks when a signed, passing
same-repository PR matches the checkout tree, base commit, PR number,
and pinned PipelineByAlex revision. Receipts expire after 24 hours.
Checks outside the selection run on the queue candidate. A changed tree
or base, an expired receipt, or unavailable evidence runs the full plan.
