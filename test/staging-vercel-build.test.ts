import { execFileSync, spawnSync } from "node:child_process";
import { deepEqual, doesNotMatch, equal, match, ok } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildPlan } from "../src/plan.js";
import { parseConfig } from "../src/schema.js";

const origin = "https://example.invalid/example/app.git";
const stagingRef = "refs/heads/staging";
const stagingOptions = { event: "push" };
const rawConfig = {
  version: 1,
  ci: { push: ["staging", "main"], pull_request: ["staging"] },
  targets: {
    "fly-staging": { type: "fly", app: "sample-stage", dir: "ai-service", environment: "staging" },
    "db-staging": { type: "prisma-migrate", dir: "server", environment: "staging" },
    "web-staging": { type: "vercel", target: "staging", environment: "staging", health: "https://stage.example.invalid/api/health" },
    "web-main": { type: "vercel", target: "production", environment: "production" },
  },
  deploy: {
    staging: { overlap_vercel_build: true, order: ["fly-staging", "db-staging", "web-staging"] },
    main: { order: ["web-main"] },
  },
};

function productionConfig() {
  const result = parseConfig({
    ...rawConfig,
    targets: {
      ...rawConfig.targets,
      "fly-main": { type: "fly", app: "sample-prod", dir: "ai-service", environment: "production" },
      "db-main": { type: "prisma-migrate", dir: "server", environment: "production" },
      "web-main": { ...rawConfig.targets["web-main"], health: "https://prod.example.invalid/api/health" },
    },
    deploy: { ...rawConfig.deploy, main: {
      overlap_vercel_build: true, order: ["fly-main", "db-main", "web-main"],
    } },
  });
  deepEqual(result.issues, []);
  ok(result.config);
  return result.config;
}

function config() {
  const result = parseConfig(rawConfig);
  deepEqual(result.issues, []);
  ok(result.config);
  return result.config;
}

test("Vercel build overlap applies to the staging push and retains the serial Sentry path", () => {
  const candidate = config();
  const reference = config();
  reference.deploy.staging!.overlap_vercel_build = false;

  const serial = buildPlan(reference, stagingRef, stagingOptions).deploy;
  const parallel = buildPlan(candidate, stagingRef, stagingOptions).deploy;
  equal(parallel.environment, serial.environment);
  equal(parallel.needs_db, serial.needs_db);
  match(parallel.script, /git clone --quiet --shared --no-checkout/);

  for (const [ref, event] of [["refs/heads/main", "push"], ["refs/pull/7/merge", "pull_request"], [stagingRef, "merge_group"]]) {
    const opts = { event, baseRef: "staging" };
    deepEqual(buildPlan(candidate, ref!, opts), buildPlan(reference, ref!, opts));
  }
  const sentryOptions = { ...stagingOptions, repository: "AGY-LLC/nisatsu", nisatsuStagingSentry: true };
  const sentry = buildPlan(candidate, stagingRef, sentryOptions).deploy;
  deepEqual(sentry, buildPlan(reference, stagingRef, sentryOptions).deploy);
  match(sentry.afterSentryBuild ?? "", /vercel deploy --prebuilt --target=staging/);
  doesNotMatch(sentry.script, /git clone/);
});

test("Vercel overlap requires a protected staging chain with both health checks", () => {
  for (const alter of [
    (raw: typeof rawConfig) => Object.assign(raw.deploy.main, { overlap_vercel_build: true }),
    (raw: typeof rawConfig) => raw.deploy.staging.order.reverse(),
    (raw: typeof rawConfig) => Object.assign(raw.targets["fly-staging"], { health: false }),
    (raw: typeof rawConfig) => Object.assign(raw.targets["web-staging"], { target: "production" }),
    (raw: typeof rawConfig) => Object.assign(raw.targets["web-staging"], { health: undefined }),
    (raw: typeof rawConfig) => Object.assign(raw.targets["web-staging"], { dir: "../elsewhere" }),
  ]) {
    const raw = structuredClone(rawConfig);
    alter(raw);
    ok(parseConfig(raw).issues.some((issue) => issue.severity === "error" && issue.path.endsWith(".overlap_vercel_build")));
  }
});

const stubHeader = [
  "#!/usr/bin/env bash",
  "set -euo pipefail",
  'record() { printf "%s\\n" "$1" >> "$TRACE_FILE"; }',
  'wait_for() {',
  '  for ((attempt=0; attempt<250; attempt++)); do',
  '    if grep -qxF "$1" "$TRACE_FILE"; then return; fi',
  "    sleep 0.02",
  "  done",
  '  printf "Missing fixture marker %s\\n" "$1" >&2',
  "  exit 50",
  "}",
].join("\n");

function runFixture(
  failure: "none" | "fly-health" | "build" | "migration" | "revision" | "pending" | "timeout" | "changed",
  branch: "staging" | "main" = "staging",
) {
  const root = mkdtempSync(join(tmpdir(), "pba-vercel-overlap-"));
  const seed = join(root, "seed");
  const source = join(root, "primary checkout");
  const bin = join(root, "bin");
  const runner = join(root, "runner temp");
  const trace = join(root, "trace");
  for (const dir of [seed, bin, runner]) mkdirSync(dir);
  writeFileSync(trace, "");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const stub = (name: string, steps: string[]) =>
    writeFileSync(join(bin, name), [stubHeader, ...steps, ""].join("\n"), { mode: 0o755 });
  try {
    const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];
    git(seed, "init", "-q", "-b", branch);
    git(seed, ...identity, "commit", "-qm", "Base", "--allow-empty");
    mkdirSync(join(seed, "ai-service"));
    mkdirSync(join(seed, "server"));
    writeFileSync(join(seed, "ai-service", "app.txt"), "fly source\n");
    writeFileSync(join(seed, "server", "source.txt"), "verified source\n");
    git(seed, "add", ".");
    git(seed, ...identity, "commit", "-qm", "Fixture");
    git(root, "clone", "--quiet", "--no-local", "--depth=1", "--branch", branch, seed, source);
    git(source, "remote", "set-url", "origin", origin);
    equal(git(source, "rev-parse", "--is-shallow-repository"), "true");
    const sha = git(source, "rev-parse", "HEAD");
    writeFileSync(join(source, "previous-build.txt"), "untracked\n");

    stub("npm", ['test "$1/$2" = install/--global', "record vercel-install"]);
    stub("docker", [
      'test "$PWD" = "$PRIMARY_CHECKOUT"', "record fly-start",
      'case "$FAIL_FIXTURE" in',
      "  pending) wait_for status-pending ;;",
      "  timeout) wait_for status-timeout ;;",
      "  *) wait_for build-start ;;",
      "esac",
    ]);
    stub("curl", [
      'case "$*" in',
      "  *sample-stage.fly.dev*|*sample-prod.fly.dev*)",
      '    if [ "$FAIL_FIXTURE" = fly-health ]; then record fly-failed; exit 51; fi',
      "    record fly-healthy ;;",
      "  *stage.example.invalid*|*prod.example.invalid*) record web-health ;;",
      "  *) exit 52 ;;",
      "esac",
    ]);
    stub("pnpm", [
      'test "$PWD" = "$PRIMARY_CHECKOUT/server"',
      'case "$*" in',
      '  "install --frozen-lockfile") record prisma-install ;;',
      '  "run db:migrate:deploy")',
      '    if [ "$FAIL_FIXTURE" = migration ]; then record migration-failed; exit 53; fi',
      '    if [ "$FAIL_FIXTURE" = changed ] || [ "$FAIL_FIXTURE" = pending ]; then echo "Applied a migration.";',
      `    else echo 'No pending migrations to apply.'; fi`,
      "    record migration ;;",
      '  "run db:migrate:status")',
      '    if grep -qxF migration "$TRACE_FILE"; then record migration-status;',
      '    elif [ "$FAIL_FIXTURE" = pending ]; then record status-pending; exit 1;',
      '    else record status-current; fi ;;',
      "  *) exit 54 ;;",
      "esac",
    ]);
    stub("timeout", [
      'test "$1" = 15s', "shift",
      'if [ "$FAIL_FIXTURE" = timeout ]; then record status-timeout; exit 124; fi',
      'exec "$@"',
    ]);
    stub("vercel", [
      'if [ "$FIXTURE_BRANCH" = staging ]; then test "$PWD" != "$PRIMARY_CHECKOUT"; fi',
      'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
      'test "$(git symbolic-ref --short HEAD)" = "$FIXTURE_BRANCH"',
      'test "$(git remote get-url origin)" = "$FIXTURE_ORIGIN"',
      'test "$(cat server/source.txt)" = "verified source"',
      'if [ "$PWD" != "$PRIMARY_CHECKOUT" ]; then test ! -e previous-build.txt; fi',
      'case "$*" in',
      '  "pull --yes --environment=$FIXTURE_ENVIRONMENT "*) record vercel-pull ;;',
      '  "build $FIXTURE_VERCEL_FLAG "*)',
      "    record build-start",
      "    wait_for fly-start",
      '    if [ "$FAIL_FIXTURE" = build ]; then record build-failed; exit 55; fi',
      '    if [ "$FIXTURE_BRANCH" = main ]; then',
      '      if [ "$PWD" = "$PRIMARY_CHECKOUT" ]; then record build-primary; else record build-isolated; fi',
      "    fi",
      "    mkdir -p .vercel/output",
      '    printf "%s\\n" "$GITHUB_SHA" > .vercel/output/fixture',
      "    record build-ready ;;",
      '  "deploy --prebuilt $FIXTURE_VERCEL_FLAG "*)',
      '    test "$(cat .vercel/output/fixture)" = "$GITHUB_SHA"',
      '    if [ "$FIXTURE_BRANCH" = main ]; then',
      '      if [ "$PWD" = "$PRIMARY_CHECKOUT" ]; then record publish-primary; else record publish-isolated; fi',
      "    fi",
      "    record vercel-deploy ;;",
      "  *) exit 56 ;;",
      "esac",
    ]);

    const candidate = branch === "main" ? productionConfig() : config();
    candidate.deploy[branch]!.prepare_dependencies = true;
    const { script } = buildPlan(candidate, `refs/heads/${branch}`, stagingOptions).deploy;
    const result = spawnSync("bash", ["-c", script], {
      cwd: source,
      timeout: 12_000,
      encoding: "utf8",
      env: {
        PATH: bin + ":" + process.env.PATH,
        GITHUB_SHA: failure === "revision" ? "0".repeat(40) : sha,
        RUNNER_TEMP: runner,
        PRIMARY_CHECKOUT: git(source, "rev-parse", "--show-toplevel"),
        TRACE_FILE: trace,
        FIXTURE_ORIGIN: origin,
        FIXTURE_BRANCH: branch,
        FIXTURE_ENVIRONMENT: branch === "main" ? "production" : "staging",
        FIXTURE_VERCEL_FLAG: branch === "main" ? "--prod" : "--target=staging",
        FAIL_FIXTURE: failure,
        VERCEL_TOKEN: "fixture",
      },
    });
    if (result.error) throw result.error;
    const events = readFileSync(trace, "utf8").trim().split("\n").filter(Boolean);
    deepEqual(readdirSync(runner), [], "the temporary checkout was removed");
    return { events, result };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("Fly and Vercel start concurrently and publish the prebuilt tree after migrations", () => {
  const { events, result } = runFixture("none");
  equal(result.status, 0, result.stderr);
  const install = events.indexOf("prisma-install");
  ok(install > events.indexOf("fly-healthy") && events.includes("fly-healthy"));
  ok(install > events.indexOf("build-ready") && events.includes("build-ready"));
  deepEqual(events.slice(install), ["prisma-install", "migration", "migration-status", "vercel-deploy", "web-health"]);
});

test("staging misses or failures stop the release before Vercel publishes", () => {
  const failures = [
    ["fly-health", "fly-failed"],
    ["build", "build-failed"],
    ["migration", "migration-failed"],
    ["revision", null],
  ] as const;
  for (const [failure, marker] of failures) {
    const { events, result } = runFixture(failure);
    ok(result.status !== 0, failure);
    ok(!events.includes("vercel-deploy") && !events.includes("web-health"), failure);
    if (failure !== "migration") ok(!events.includes("prisma-install"), failure);
    if (marker) ok(events.includes(marker), failure);
    else deepEqual(events, []);
  }
});

test("production overlaps the exact checkout's build when migrations are current", () => {
  const { events, result } = runFixture("none", "main");
  equal(result.status, 0, result.stderr);
  ok(events.indexOf("status-current") < events.indexOf("build-start"));
  ok(events.indexOf("build-start") < events.indexOf("fly-healthy"));
  ok(events.indexOf("build-ready") < events.indexOf("migration"));
  deepEqual(events.slice(events.indexOf("migration")), [
    "migration", "migration-status", "publish-isolated", "vercel-deploy", "web-health",
  ]);
  equal(events.filter((event) => event === "prisma-install").length, 1);
  equal(events.filter((event) => event === "vercel-install").length, 1);
});

test("production builds after migration if status is uncertain or the migration actually changes the database", () => {
  for (const scenario of ["pending", "timeout", "changed"] as const) {
    const { events, result } = runFixture(scenario, "main");
    equal(result.status, 0, result.stderr);
    equal(events.includes("build-isolated"), scenario === "changed", scenario);
    deepEqual(events.slice(events.indexOf("migration-status")), [
      "migration-status", "vercel-pull", "build-start", "build-primary", "build-ready",
      "publish-primary", "vercel-deploy", "web-health",
    ], scenario);
  }
});

test("production retains the publishing gates if Fly, prebuilding, or migration fails", () => {
  for (const failure of ["fly-health", "build", "migration", "revision"] as const) {
    const { events, result } = runFixture(failure, "main");
    ok(result.status !== 0, failure);
    ok(!events.includes("vercel-deploy") && !events.includes("web-health"), failure);
    ok(!events.includes("migration-status"), failure);
    if (failure === "revision") deepEqual(events, []);
  }
});
