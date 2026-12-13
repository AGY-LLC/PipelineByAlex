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

function runFixture(failure: "none" | "fly-health" | "build" | "migration" | "revision") {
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
    git(seed, "init", "-q", "-b", "staging");
    git(seed, ...identity, "commit", "-qm", "Base", "--allow-empty");
    mkdirSync(join(seed, "ai-service"));
    mkdirSync(join(seed, "server"));
    writeFileSync(join(seed, "ai-service", "app.txt"), "fly source\n");
    writeFileSync(join(seed, "server", "source.txt"), "verified source\n");
    git(seed, "add", ".");
    git(seed, ...identity, "commit", "-qm", "Fixture");
    git(root, "clone", "--quiet", "--no-local", "--depth=1", "--branch", "staging", seed, source);
    git(source, "remote", "set-url", "origin", origin);
    equal(git(source, "rev-parse", "--is-shallow-repository"), "true");
    const sha = git(source, "rev-parse", "HEAD");
    writeFileSync(join(source, "previous-build.txt"), "untracked\n");

    stub("npm", ['test "$1/$2" = install/--global', "record vercel-install"]);
    stub("docker", ['test "$PWD" = "$PRIMARY_CHECKOUT"', "record fly-start", "wait_for build-start"]);
    stub("curl", [
      'case "$*" in',
      "  *sample-stage.fly.dev*)",
      '    if [ "$FAIL_FIXTURE" = fly-health ]; then record fly-failed; exit 51; fi',
      "    record fly-healthy ;;",
      "  *stage.example.invalid*) record web-health ;;",
      "  *) exit 52 ;;",
      "esac",
    ]);
    stub("pnpm", [
      'test "$PWD" = "$PRIMARY_CHECKOUT/server"',
      'case "$*" in',
      '  "install --frozen-lockfile") record prisma-install ;;',
      '  "run db:migrate:deploy")',
      '    if [ "$FAIL_FIXTURE" = migration ]; then record migration-failed; exit 53; fi',
      "    record migration ;;",
      '  "run db:migrate:status") record migration-status ;;',
      "  *) exit 54 ;;",
      "esac",
    ]);
    stub("vercel", [
      'test "$PWD" != "$PRIMARY_CHECKOUT"',
      'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
      'test "$(git symbolic-ref --short HEAD)" = staging',
      'test "$(git remote get-url origin)" = "$FIXTURE_ORIGIN"',
      'test "$(cat server/source.txt)" = "verified source"',
      "test ! -e previous-build.txt",
      'case "$*" in',
      '  "pull --yes --environment=staging "*) record vercel-pull ;;',
      '  "build --target=staging "*)',
      "    record build-start",
      "    wait_for fly-start",
      '    if [ "$FAIL_FIXTURE" = build ]; then record build-failed; exit 55; fi',
      "    mkdir -p .vercel/output",
      '    printf "%s\\n" "$GITHUB_SHA" > .vercel/output/fixture',
      "    record build-ready ;;",
      '  "deploy --prebuilt --target=staging "*)',
      '    test "$(cat .vercel/output/fixture)" = "$GITHUB_SHA"',
      "    record vercel-deploy ;;",
      "  *) exit 56 ;;",
      "esac",
    ]);

    const candidate = config();
    candidate.deploy.staging!.prepare_dependencies = true;
    const { script } = buildPlan(candidate, stagingRef, stagingOptions).deploy;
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
