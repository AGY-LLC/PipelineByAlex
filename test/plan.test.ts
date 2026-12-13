import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../src/schema.js";
import { buildPlan } from "../src/plan.js";
import { buildCiWorkflow } from "../src/emit/ci.js";

function cfg() {
  const { config } = parseConfig({
    version: 1,
    defaults: { node: 24, pnpm: "10.12.4", python: "3.11" },
    components: {
      server: {
        dir: "server",
        language: "node",
        steps: ["install", "typecheck", "test"],
        env: { test: { NODE_ENV: "test" } },
      },
      ai: { dir: "ai", language: "python", docker: { targets: ["production", "test"], test: "test" } },
    },
    gates: {
      audit: { type: "pnpm-audit", level: "high", dirs: ["server"] },
      drift: { type: "prisma-drift", dir: "server" },
    },
    ci: { push: ["main", "staging"], pull_request: ["main"] },
    targets: {
      "fly-prod": { type: "fly", app: "my-app", dir: "ai", environment: "production" },
      "migrate-prod": { type: "prisma-migrate", dir: "server", environment: "production" },
      "web-prod": { type: "vercel", mode: "cli", prod: true },
    },
    deploy: {
      main: { needs_ci: ["server"], order: ["fly-prod", "migrate-prod", "web-prod"] },
    },
  });
  return config!;
}

test("components matrix has one entry per component with right setup", () => {
  const plan = buildPlan(cfg(), "refs/heads/main");
  const ids = plan.components.map((c) => c.id);
  assert.deepEqual(ids.sort(), ["ai", "server"]);
  assert.equal(plan.components.find((c) => c.id === "server")!.setup, "node");
  assert.equal(plan.components.find((c) => c.id === "ai")!.setup, "none"); // docker
});

test("node component script honors steps + test env", () => {
  const server = buildPlan(cfg(), "refs/heads/main").components.find((c) => c.id === "server")!;
  assert.match(server.script, /pnpm install --frozen-lockfile/);
  assert.match(server.script, /pnpm run typecheck/);
  assert.doesNotMatch(server.script, /pnpm run lint/); // lint not in steps
  assert.match(server.script, /export NODE_ENV="test"/);
  assert.match(server.script, /pnpm test/);
});

test("defaults.pnpm threads into the matrix + deploy for action-setup", () => {
  const plan = buildPlan(cfg(), "refs/heads/main");
  assert.equal(plan.components.find((c) => c.id === "server")!.pnpm, "10.12.4");
  assert.equal(plan.gates.find((g) => g.id === "audit")!.pnpm, "10.12.4");
  // Omitted defaults.pnpm → "" so action-setup falls back to packageManager.
  const noPin = buildPlan({ ...cfg(), defaults: { ...cfg().defaults, pnpm: undefined } }, "refs/heads/main");
  assert.equal(noPin.components.find((c) => c.id === "server")!.pnpm, "");
});

test("docker python component builds + runs the test image", () => {
  const ai = buildPlan(cfg(), "refs/heads/main").components.find((c) => c.id === "ai")!;
  assert.match(ai.script, /docker build --target production/);
  assert.match(ai.script, /docker run --rm ai:test/);
});

test("Docker checks sharing an agent host run the image built by the current job", () => {
  const { config } = parseConfig({
    version: 1,
    ci: { push: ["main"] },
    components: {
      ai: {
        dir: "ai-service",
        language: "python",
        runner: ["self-hosted", "Linux", "X64", "pba-ci"],
        docker: { targets: ["production"], test: "test" },
      },
    },
  });
  assert.ok(config);
  const script = buildPlan(config, "refs/heads/main").components[0]?.script ?? "";
  assert.ok(script.includes("docker build --target 'test' --iidfile \"$RUNNER_TEMP/pba-test-image\" 'ai-service'"));
  assert.ok(script.includes("docker run --rm \"$(cat \"$RUNNER_TEMP/pba-test-image\")\""));
  const job = buildCiWorkflow(config).jobs.ai;
  assert.ok(job && "steps" in job);
  assert.match(String(job.steps.find((step) => step.name === "Build test image")?.run), /--iidfile/);
  assert.match(String(job.steps.find((step) => step.name === "Run tests in image")?.run), /pba-test-image/);
});

test("gates: audit + prisma-drift, drift needs db", () => {
  const plan = buildPlan(cfg(), "refs/heads/main");
  const drift = plan.gates.find((g) => g.id === "drift")!;
  assert.equal(drift.needs_db, true);
  assert.match(drift.script, /db:migrate:drift-check/);
  assert.match(plan.gates.find((g) => g.id === "audit")!.script, /pnpm audit --prod --audit-level high/);
});

test("deploy plan: matching ref → ordered chain + environment", () => {
  const d = buildPlan(cfg(), "refs/heads/main").deploy;
  assert.equal(d.enabled, true);
  assert.equal(d.needs_db, false);
  assert.equal(d.environment, "production");
  // order preserved: fly before migrate before vercel
  const fly = d.script.indexOf("Deploy my-app to Fly");
  const migrate = d.script.indexOf("Migrate database");
  const vercel = d.script.indexOf("Deploy to Vercel");
  assert.ok(fly >= 0 && migrate > fly && vercel > migrate);
  assert.doesNotMatch(d.script, /Prepare deployment dependencies/);
});

test("dependency preparation overlaps Fly and gates migrations and Vercel on both results", (t) => {
  const config = cfg();
  config.deploy.staging = { ...config.deploy.main!, prepare_dependencies: true };
  const { script } = buildPlan(config, "refs/heads/staging", { event: "push" }).deploy;
  assert.equal(script.match(/pnpm install --frozen-lockfile/g)?.length, 1);
  assert.equal(script.match(/npm install --global vercel@55\.0\.0/g)?.length, 1);

  const commands = `
    wait_for() {
      for (( attempt=0; attempt<100; attempt++ )); do
        if [[ -e "$1" ]]; then return 0; fi
        sleep 0.02
      done
      return 97
    }
    docker() {
      echo fly-started
      touch "$FIXTURE/fly-started"
      wait_for "$FIXTURE/install-started" || return
      echo fly-deployed
    }
    pnpm() {
      if [[ "$1" == install ]]; then
        wait_for "$FIXTURE/fly-started" || return
        echo prisma-install
        touch "$FIXTURE/install-started"
        [[ "$FAULT" != install ]] || return 23
      else
        echo "$2"
      fi
    }
    npm() { echo vercel-install; }
    curl() {
      echo fly-health
      [[ "$FAULT" != fly ]] || return 28
    }
    vercel() { echo "vercel $1"; }
  `;
  for (const [fault, status] of [["none", 0], ["install", 23], ["fly", 28]] as const) {
    const root = mkdtempSync(join(tmpdir(), "pba-deploy-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "server"));
    const result = spawnSync("bash", ["-c", commands + script], {
      cwd: root, encoding: "utf8", timeout: 5000,
      env: { PATH: process.env.PATH, FAULT: fault, FIXTURE: root, VERCEL_TOKEN: "fixture" },
    });
    if (result.error) throw result.error;
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.match(result.stdout, /fly-started[\s\S]*prisma-install[\s\S]*fly-deployed/);
    if (status === 0) {
      assert.match(result.stdout, /fly-health[\s\S]*db:migrate:deploy[\s\S]*db:migrate:status[\s\S]*vercel pull[\s\S]*vercel build[\s\S]*vercel deploy/);
      assert.match(result.stdout, /vercel-install[\s\S]*db:migrate:deploy/);
    } else {
      assert.doesNotMatch(result.stdout, /db:migrate:deploy|vercel pull/);
    }
  }
});

test("dependency preparation uses separate Fly and Prisma workspaces", () => {
  const config = cfg();
  config.deploy.main!.prepare_dependencies = true;
  config.targets["fly-prod"]!.dir = ".";
  const { script } = buildPlan(config, "refs/heads/main", { event: "push" }).deploy;
  assert.doesNotMatch(script, /Prepare deployment dependencies/);
  assert.match(script, /Deploy my-app to Fly[\s\S]*Migrate database[\s\S]*pnpm install --frozen-lockfile/);
});

test("vercel target: production uses --prod, custom env uses --target", () => {
  const base = { needs_ci: [], on: "push" as const };
  const config = {
    version: 1 as const,
    name: "app",
    ci: { push: ["main", "staging"], pull_request: [], tags: [], cancelInProgress: true },
    defaults: { runner: "ubuntu-latest", node: 22, python: "3.11" },
    components: {},
    gates: {},
    smoke: {},
    targets: {
      "web-prod": { type: "vercel" as const, mode: "cli" as const, dir: "server", target: "production", environment: "production", prod: true },
      "web-staging": { type: "vercel" as const, mode: "cli" as const, dir: "server", target: "staging", environment: "staging", prod: true },
    },
    deploy: {
      main: { ...base, order: ["web-prod"] },
      staging: { ...base, order: ["web-staging"] },
    },
  };
  const prod = buildPlan(config as never, "refs/heads/main").deploy.script;
  assert.match(prod, /npm install --global vercel@55\.0\.0/);
  assert.doesNotMatch(prod, /vercel@latest/);
  assert.match(prod, /vercel build --prod /);
  assert.match(prod, /vercel deploy --prebuilt --prod /);
  assert.match(prod, /pull --yes --environment=production/);

  const staging = buildPlan(config as never, "refs/heads/staging").deploy.script;
  assert.match(staging, /vercel build --target=staging /);
  assert.match(staging, /vercel deploy --prebuilt --target=staging /);
  assert.match(staging, /pull --yes --environment=staging/);
  assert.equal(buildPlan(config as never, "refs/heads/main").deploy.needs_db, false);
});

test("deploy plan: non-deploy ref → disabled, empty script", () => {
  const d = buildPlan(cfg(), "refs/heads/feature-x").deploy;
  assert.equal(d.enabled, false);
  assert.equal(d.needs_db, false);
  assert.equal(d.environment, "");
  assert.equal(d.script, "");
});

test("matrices serialize to valid JSON (workflow uses fromJSON)", () => {
  const plan = buildPlan(cfg(), "refs/heads/main");
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(plan.components)));
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(plan.gates)));
});

// ---- new gate capabilities ------------------------------------------------

function gatesCfg(gates: Record<string, unknown>) {
  const { config } = parseConfig({
    version: 1,
    components: { server: { dir: "server", language: "node" } },
    ci: { push: ["main", "staging"], pull_request: ["main", "staging"] },
    gates,
  });
  return config!;
}

test("gate runner overrides appear in both the runtime matrix and static workflow", () => {
  const pool = ["self-hosted", "Linux", "X64", "pba-ci"];
  const config = gatesCfg({
    scripts: { type: "command", setup: "node", run: "pnpm run test:scripts", runner: pool },
    audit: { type: "pnpm-audit", dirs: ["server"], runner: "ubuntu-24.04" },
    drift: { type: "prisma-drift", dir: "server", runner: pool },
    default: { type: "command", run: "true" },
  });
  const expected = {
    scripts: pool,
    audit: "ubuntu-24.04",
    drift: pool,
    default: config.defaults.runner,
  };
  const plan = buildPlan(config, "refs/heads/main");
  assert.deepEqual(Object.fromEntries(plan.gates.map(({ id, runner }) => [id, runner])), expected);

  assert.equal(plan.gates.find((gate) => gate.id === "scripts")?.local_pnpm_store, true);
  assert.equal(plan.gates.find((gate) => gate.id === "audit")?.local_pnpm_store, undefined);
  const workflow = buildCiWorkflow(config);
  const scripts = workflow.jobs.scripts;
  assert.ok(scripts && "steps" in scripts);
  assert.ok(scripts.steps.some((step) => step.name === "Use runner-local pnpm store"));
  assert.deepEqual(scripts.steps.find((step) => step.name === "Setup pnpm")?.with, {
    dest: "${{ runner.temp }}/setup-pnpm",
  });
  assert.deepEqual(scripts.steps.find((step) => step.name === "Setup Node")?.with, {
    "node-version": 22,
    "package-manager-cache": false,
  });
  for (const [id, runner] of Object.entries(expected)) {
    const job = workflow.jobs[id];
    assert.ok(job && "runs-on" in job);
    assert.deepEqual(job["runs-on"], runner);
  }
});

test("command gate: full_history → fetch_depth 0; default gates stay shallow", () => {
  const config = gatesCfg({
    "append-only": {
      type: "command",
      setup: "none",
      install: false,
      on: ["pull_request"],
      full_history: true,
      run: 'sh scripts/check.sh "origin/${BASE_REF}"',
    },
  });
  const g = buildPlan(config, "refs/pull/1/merge", { event: "pull_request", baseRef: "main" }).gates;
  const ao = g.find((x) => x.id === "append-only")!;
  assert.equal(ao.fetch_depth, 0);
  assert.equal(ao.environment, "");
});

test("command gate: on/base filtering by event", () => {
  const config = gatesCfg({
    "append-only": { type: "command", on: ["pull_request"], run: "true" },
    preflight: { type: "command", base: ["staging"], environment: "staging", setup: "node", run: "true" },
  });
  // push → both PR-scoped gates excluded
  const push = buildPlan(config, "refs/heads/staging", { event: "push" }).gates.map((x) => x.id);
  assert.deepEqual(push.sort(), []);
  // PR into main → append-only yes, preflight (base staging) no
  const prMain = buildPlan(config, "refs/pull/1/merge", { event: "pull_request", baseRef: "main" }).gates.map((x) => x.id);
  assert.deepEqual(prMain.sort(), ["append-only"]);
  // PR into staging → both
  const prStaging = buildPlan(config, "refs/pull/1/merge", { event: "pull_request", baseRef: "staging" }).gates.map((x) => x.id);
  assert.deepEqual(prStaging.sort(), ["append-only", "preflight"]);
});

test("a merge group runs the same gates as a pull request into its target", () => {
  const config = gatesCfg({
    default: { type: "command", run: "true" },
    "pr-only": { type: "command", on: ["pull_request"], run: "true" },
    "push-only": { type: "command", on: ["push"], run: "true" },
    "staging-only": { type: "command", base: ["staging"], run: "true" },
    "main-only": { type: "command", base: ["main"], run: "true" },
  });
  const pr = buildPlan(config, "refs/pull/1/merge", {
    event: "pull_request",
    baseRef: "staging",
  });
  const queued = buildPlan(config, "refs/heads/gh-readonly-queue/staging/pr-1", {
    event: "merge_group",
    baseRef: "refs/heads/staging",
  });
  assert.deepEqual(queued.components, pr.components);
  assert.deepEqual(queued.gates.map((gate) => gate.id).sort(), ["default", "pr-only", "staging-only"]);
  assert.deepEqual(queued.gates, pr.gates);
  assert.throws(() => buildPlan(config, "refs/heads/gh-readonly-queue/staging/pr-1", {
    event: "merge_group",
  }), /requires a target branch/);
});

test("a merge group cannot deploy even when its ref matches a deploy branch", () => {
  const plan = buildPlan(cfg(), "refs/heads/main", { event: "merge_group", baseRef: "main" });
  assert.equal(plan.deploy.enabled, false);
  assert.equal(plan.deploy.script, "");
});

test("a lockfile-only command gate can skip the package store cache", () => {
  const { config, issues } = parseConfig({
    version: 1,
    ci: {},
    gates: {
      lockfile: { type: "command", setup: "node", install: false, cache: false, run: "node audit.mjs" },
      test: { type: "command", setup: "node", run: "pnpm test" },
    },
  });
  assert.ok(config);
  assert.deepEqual(issues, []);
  const plan = buildPlan(config, "refs/heads/staging");
  assert.equal(plan.gates[0]?.cache_path, "");
  assert.doesNotMatch(plan.gates[0]!.script, /pnpm install/);
  assert.match(plan.gates[0]!.script, /node audit.mjs/);
  assert.equal(plan.gates[1]?.cache_path, "./pnpm-lock.yaml");

  const job = buildCiWorkflow(config).jobs.lockfile!;
  assert.ok("steps" in job);
  const setupNode = job.steps.find(({ name }) => name === "Setup Node");
  assert.deepEqual(setupNode?.with, { "node-version": config.defaults.node });
});

test("command gate: environment binds + multi-dir installs", () => {
  const config = gatesCfg({
    preflight: { type: "command", base: ["staging"], environment: "staging", setup: "node", run: "sh scripts/preflight.sh" },
    licenses: { type: "command", setup: "node", dir: "server", installs: ["server", "app"], run: "pnpm run gen:licenses:check" },
  });
  const g = buildPlan(config, "refs/pull/1/merge", { event: "pull_request", baseRef: "staging" }).gates;
  const pre = g.find((x) => x.id === "preflight")!;
  assert.equal(pre.environment, "staging");
  const lic = g.find((x) => x.id === "licenses")!;
  assert.match(lic.script, /cd "server" && pnpm install/);
  assert.match(lic.script, /cd "app" && pnpm install/);
  assert.match(lic.script, /cd "server" && pnpm run gen:licenses:check/);
});

test("no event context → every gate included (local/test runs)", () => {
  const config = gatesCfg({
    "append-only": { type: "command", on: ["pull_request"], run: "true" },
    preflight: { type: "command", base: ["staging"], run: "true" },
  });
  const ids = buildPlan(config, "refs/heads/main").gates.map((x) => x.id);
  assert.deepEqual(ids.sort(), ["append-only", "preflight"]);
});

// ---- smoke suites ---------------------------------------------------------

test("smoke suite: self-hosted runner, env exports, suite filter", () => {
  const { config } = parseConfig({
    version: 1,
    ci: { push: ["main"], pull_request: [] },
    smoke: {
      "staging-acceptance": {
        runner: ["self-hosted", "macOS"],
        setup: "node",
        install: true,
        environment: "staging",
        env: { MAESTRO_FLOW_DIR: ".maestro/acceptance" },
        run: "maestro test $MAESTRO_FLOW_DIR",
      },
      "api-smoke": { run: 'curl -fsSL "$STAGING_API_URL/api/health"' },
      "node-preflight": { dir: "server", setup: "node", install: false, run: "node --version" },
    },
  });
  const all = buildPlan(config!, "refs/heads/main").smoke;
  assert.deepEqual(all.map((s) => s.id).sort(), ["api-smoke", "node-preflight", "staging-acceptance"]);

  const acc = all.find((s) => s.id === "staging-acceptance")!;
  assert.deepEqual(acc.runner, ["self-hosted", "macOS"]);
  assert.equal(acc.environment, "staging");
  assert.equal(acc.install, true);
  assert.equal(acc.cache_path, "./pnpm-lock.yaml");
  assert.match(acc.script, /pnpm install --frozen-lockfile/);
  assert.match(acc.script, /export MAESTRO_FLOW_DIR="\.maestro\/acceptance"/);
  assert.match(acc.script, /maestro test \$MAESTRO_FLOW_DIR/);

  const preflight = all.find((s) => s.id === "node-preflight")!;
  assert.equal(preflight.install, false);
  assert.equal(preflight.cache_path, "");
  assert.doesNotMatch(preflight.script, /pnpm install/);

  // --suite filter keeps only the named suite
  const one = buildPlan(config!, "refs/heads/main", { suite: "api-smoke" }).smoke;
  assert.deepEqual(one.map((s) => s.id), ["api-smoke"]);
  assert.equal(one[0]!.install, false);
});

test("smoke matrix serializes to valid JSON", () => {
  const { config } = parseConfig({
    version: 1,
    ci: { push: ["main"], pull_request: [] },
    smoke: { e2e: { runner: "self-hosted", run: "echo ok" } },
  });
  const smoke = buildPlan(config!, "refs/heads/main").smoke;
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(smoke)));
  assert.equal(smoke[0]!.runner, "self-hosted");
});

test("prisma-migrate render_sql prints the pending diff before applying", () => {
  const { config } = parseConfig({
    version: 1,
    components: { server: { dir: "server", language: "node" } },
    ci: { push: ["staging"], pull_request: [] },
    targets: {
      "migrate-staging": { type: "prisma-migrate", dir: "server", environment: "staging", render_sql: true },
    },
    deploy: { staging: { needs_ci: ["server"], order: ["migrate-staging"] } },
  });
  const d = buildPlan(config!, "refs/heads/staging", { event: "push" }).deploy;
  assert.equal(d.needs_db, true);
  const diffIdx = d.script.indexOf("prisma migrate diff");
  const deployIdx = d.script.indexOf("db:migrate:deploy");
  assert.ok(diffIdx >= 0 && deployIdx > diffIdx, "diff must render before deploy");
});

const sentryOptions = {
  repository: "AGY-LLC/nisatsu",
  event: "push",
  nisatsuStagingSentry: true,
};
function stagingSentryConfig() {
  const config = cfg();
  config.targets["migrate-staging"] = { type: "prisma-migrate", dir: "server", environment: "staging", render_sql: false };
  config.targets["web-staging"] = {
    type: "vercel", mode: "cli", dir: ".", target: "staging", prod: false,
    environment: "staging", health: "https://test.nisatsu.app/api/health",
  };
  config.deploy.staging = { on: "push", needs_ci: ["server"], order: ["migrate-staging", "web-staging"] };
  return config;
}

test("Sentry opt-in splits only the Nisatsu staging deployment around Vercel build", () => {
  const plan = buildPlan(stagingSentryConfig(), "refs/heads/staging", sentryOptions).deploy;
  assert.equal(plan.environment, "staging");
  assert.equal(plan.needs_db, false);
  assert.match(plan.script, /Migrate database[\s\S]*vercel pull --yes --environment=staging/);
  assert.doesNotMatch(plan.script, /vercel build|vercel deploy|SENTRY/);
  assert.ok(plan.afterSentryBuild);
  assert.match(plan.afterSentryBuild, /vercel deploy --prebuilt --target=staging/);
  assert.match(plan.afterSentryBuild, /https:\/\/test\.nisatsu\.app\/api\/health/);
  assert.doesNotMatch(plan.afterSentryBuild, /vercel pull|vercel build|Migrate database|SENTRY/);
});

test("Sentry opt-in has no effect for no opt-in, other repos, non-push events, and main", () => {
  const config = stagingSentryConfig();
  for (const opts of [
    {}, { ...sentryOptions, nisatsuStagingSentry: false },
    { ...sentryOptions, repository: "AGY-LLC/daydump" },
    { ...sentryOptions, event: "pull_request" },
  ]) {
    const plan = buildPlan(config, "refs/heads/staging", opts).deploy;
    assert.equal(plan.afterSentryBuild, undefined);
    assert.match(plan.script, /vercel build --target=staging/);
  }
  assert.equal(buildPlan(config, "refs/heads/main", sentryOptions).deploy.afterSentryBuild, undefined);
});

test("dependency preparation supports the split staging Vercel build", () => {
  const config = stagingSentryConfig();
  config.targets["fly-staging"] = { ...config.targets["fly-prod"]!, environment: "staging" };
  config.deploy.staging!.order.unshift("fly-staging");
  config.deploy.staging!.prepare_dependencies = true;
  const plan = buildPlan(config, "refs/heads/staging", sentryOptions).deploy;
  assert.equal(plan.script.match(/npm install --global vercel/g)?.length, 1);
  assert.match(plan.script, /Deployment dependencies ready[\s\S]*db:migrate:deploy[\s\S]*vercel pull/);
  assert.doesNotMatch(plan.script, /vercel build|vercel deploy/);
  assert.match(plan.afterSentryBuild ?? "", /vercel deploy --prebuilt --target=staging/);
});

test("Sentry opt-in fails planning before deploy if the target or Environment changes", () => {
  const config = stagingSentryConfig();
  config.targets["migrate-staging"]!.environment = "production";
  assert.throws(() => buildPlan(config, "refs/heads/staging", sentryOptions), /staging GitHub Environment/);
  config.targets["migrate-staging"]!.environment = "staging";
  config.deploy.staging!.order.reverse();
  assert.throws(() => buildPlan(config, "refs/heads/staging", sentryOptions), /final web-staging CLI target/);
});

test("cache-only Docker verification builds production and executes a fresh test stage", () => {
  const { config } = parseConfig({
    version: 1,
    ci: { push: ["main"] },
    components: {
      ai: {
        dir: "ai-service",
        language: "python",
        docker: { targets: ["production"], verify: "ci-verification" },
      },
    },
  });
  assert.ok(config);
  const production = "docker buildx build --progress=plain --output=type=cacheonly --target 'production' 'ai-service'";
  const verify = "docker buildx build --progress=plain --output=type=cacheonly --target 'ci-verification' --no-cache-filter 'ci-verification' 'ai-service'";
  const script = buildPlan(config, "refs/heads/main").components[0]?.script;
  assert.equal(script, ["set -euo pipefail", production, verify].join("\n"));

  const job = buildCiWorkflow(config).jobs.ai;
  assert.ok(job && "steps" in job);
  assert.ok(String(job.steps.find((step) => step.name === "Build production image")?.run).includes(production));
  assert.equal(job.steps.find((step) => step.name === "Run BuildKit verification")?.run, verify);
});

test("cache-only Docker verification rejects an ambiguous test route", () => {
  const { config, issues } = parseConfig({
    version: 1,
    ci: { push: ["main"] },
    components: {
      ai: { dir: "ai", language: "python", docker: { test: "test", verify: "verify" } },
    },
  });
  assert.equal(config, undefined);
  assert.ok(issues.some((issue) => issue.path === "components.ai.docker.verify"));
});

test("staging reuses only opted-in checks that ran in the verified merge group", () => {
  const config = stagingSentryConfig();
  config.gates.offline = {
    type: "command", name: "Offline", setup: "none", dir: ".", install: false,
    full_history: false, run: "true",
  };
  config.gates["staging-push"] = {
    ...config.gates.offline, on: ["push"],
  };
  config.gates["deployed-staging"] = {
    ...config.gates.offline, environment: "staging",
  };
  config.ci.reuse_merge_group = {
    components: ["server"],
    gates: ["offline", "staging-push", "deployed-staging"],
  };
  const defaultStaging = buildPlan(config, "refs/heads/staging", { event: "push" });
  const reuseStaging = buildPlan(config, "refs/heads/staging", {
    event: "push", verifiedMergeGroupRun: "12345",
  });
  assert.deepEqual(reuseStaging.components, defaultStaging.components.filter(({ id }) => id !== "server"));
  assert.deepEqual(reuseStaging.gates, defaultStaging.gates.filter(({ id }) => id !== "offline"));
  assert.deepEqual(reuseStaging.deploy, defaultStaging.deploy);
  assert.equal(reuseStaging.deploy.enabled, true);
});

test("missing or invalid merge-group evidence leaves the full staging plan", () => {
  const config = stagingSentryConfig();
  config.ci.reuse_merge_group = { components: ["server"], gates: [] };
  const expected = buildPlan(config, "refs/heads/staging", { event: "push" });
  for (const verifiedMergeGroupRun of [undefined, "", "0", "not-a-run"]) {
    assert.deepEqual(buildPlan(config, "refs/heads/staging", { event: "push", verifiedMergeGroupRun }), expected);
  }
});

test("merge-group evidence cannot affect pull requests, the queue or a main push", () => {
  const config = stagingSentryConfig();
  config.ci.reuse_merge_group = { components: ["server"], gates: ["audit"] };
  for (const options of [
    { ref: "refs/pull/12/merge", event: "pull_request", baseRef: "staging" },
    { ref: "refs/heads/gh-readonly-queue/staging/pr-12", event: "merge_group", baseRef: "staging" },
    { ref: "refs/heads/main", event: "push" },
  ]) {
    const { ref, ...context } = options;
    assert.deepEqual(buildPlan(config, ref, { ...context, verifiedMergeGroupRun: "12345" }), buildPlan(config, ref, context));
  }
});

test("PR reuse keeps history and staging deploy checks while reusing selected CI on the matching queue tree", () => {
  const config = stagingSentryConfig();
  config.gates.jest = {
    type: "command", name: "Jest", setup: "node", dir: "server",
    install: true, full_history: false, run: "pnpm run test:unit",
  };
  config.gates.history = { ...config.gates.jest, full_history: true };
  config.ci.reuse_pull_request = { base: "staging", components: ["server"], gates: ["jest"] };
  config.ci.reuse_merge_group = { components: ["server"], gates: ["jest"] };

  const tree = "a".repeat(40);
  const ref = "refs/heads/gh-readonly-queue/staging/pr-12-" + "b".repeat(40);
  const queue = { event: "merge_group", baseRef: "refs/heads/staging", checkoutTree: tree };
  const full = buildPlan(config, ref, queue);
  const reused = buildPlan(config, ref, { ...queue, verifiedPullRequestTree: tree });
  assert.deepEqual(full.components.map(({ id }) => id), ["server", "ai"]);
  assert.deepEqual(reused.components.map(({ id }) => id), ["ai"]);
  assert.deepEqual(reused.gates, full.gates.filter(({ id }) => id !== "jest"));
  assert.ok(reused.gates.some(({ id }) => id === "history"));
  assert.deepEqual(reused.smoke, full.smoke);
  assert.deepEqual(reused.deploy, full.deploy);
  assert.equal(reused.deploy.enabled, false);

  for (const absent of [undefined, "", "b".repeat(40), "0".repeat(40)]) {
    assert.deepEqual(buildPlan(config, ref, { ...queue, verifiedPullRequestTree: absent }), full);
  }
  const otherBase = { ...queue, baseRef: "refs/heads/main" };
  assert.deepEqual(buildPlan(config, ref, { ...otherBase, verifiedPullRequestTree: tree }),
                   buildPlan(config, ref, otherBase));

  const pr = buildPlan(config, "refs/pull/12/merge", { ...queue, event: "pull_request", verifiedPullRequestTree: tree });
  assert.equal(pr.canAttestPullRequest, true);
  assert.deepEqual(pr.components, full.components);
  assert.deepEqual(pr.gates, full.gates);

  const push = buildPlan(config, "refs/heads/staging", { event: "push", verifiedMergeGroupRun: "12345" });
  assert.equal(push.canAttestPullRequest, undefined);
  assert.ok(push.gates.some(({ id }) => id === "history"));
  assert.deepEqual(push.deploy, buildPlan(config, "refs/heads/staging", { event: "push" }).deploy);
  assert.equal(push.deploy.enabled, true);
});

test("PR reuse rejects unknown checks, typed gates, environments, and full-history gates", () => {
  const { issues } = parseConfig({
    version: 1,
    gates: {
      audit: { type: "pnpm-audit", dirs: ["server"] },
      deployed: { type: "command", environment: "staging", run: "true" },
      history: { type: "command", full_history: true, run: "true" },
    },
    ci: { reuse_pull_request: { base: "staging", components: ["missing"], gates: ["audit", "deployed", "history", "unknown"] } },
  });
  assert.ok(issues.some(({ path, message }) => path === "ci.reuse_pull_request.components" && message.includes("missing")));
  for (const id of ["audit", "deployed", "history", "unknown"]) {
    assert.ok(issues.some(({ path, message }) => path === "ci.reuse_pull_request.gates" && message.includes(id)), id);
  }
});
