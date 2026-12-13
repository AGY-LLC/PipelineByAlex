import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { buildPlan } from "../src/plan.js";
import { selectRunnerJobs } from "../src/runner-mode.js";
import { parseConfig } from "../src/schema.js";
import { shareComponentCheckout, shareGateCheckout } from "../src/shared-checkout.js";

function fixture() {
  const { config, issues } = parseConfig({
    version: 1,
    ci: { push: ["staging"], pull_request: ["staging"] },
    gates: {
      history: {
        type: "command",
        full_history: true,
        on: ["pull_request"],
        run: "export PBA_TEST_CHECK_PRIVATE=sentinel\nfalse\necho unreachable",
      },
      source: {
        type: "command",
        run: 'test -z "${PBA_TEST_CHECK_PRIVATE:-}"\necho second-check-ran',
      },
      "with-env": { type: "command", environment: "staging", run: "true" },
      "other-runner": { type: "command", runner: "ubuntu-24.04", run: "true" },
    },
  });
  assert.ok(config, JSON.stringify(issues));
  return config;
}

test("shared checkout runs every eligible check in its own shell and fails if any fail", () => {
  const config = fixture();
  const plan = buildPlan(config, "refs/pull/1/merge", { event: "pull_request", baseRef: "staging" });
  const entries = shareGateCheckout(config, plan.gates, '["history", "source"]');
  assert.deepEqual(entries.map(({ id }) => id), ["with-env", "other-runner", "source-checks"]);
  const shared = entries.at(-1)!;
  assert.equal(shared.fetch_depth, 0);
  const check = spawnSync("bash", ["-c", shared.script], { encoding: "utf8" });
  assert.equal(check.status, 1);
  assert.match(check.stderr, /history failed/);
  assert.match(check.stdout, /::group::history[\s\S]*::group::source[\s\S]*second-check-ran/);
  assert.doesNotMatch(check.stdout, /unreachable/);
});

test("shared checkout preserves normal filtering and defaults", () => {
  const config = fixture();
  const plan = buildPlan(config, "refs/heads/staging", { event: "push" });
  assert.equal(shareGateCheckout(config, plan.gates), plan.gates);
  assert.equal(shareGateCheckout(config, plan.gates, '["history", "source"]'), plan.gates);
  const result = spawnSync("bash", ["-c", plan.gates.find(({ id }) => id === "source")!.script], { encoding: "utf8" });
  assert.equal(result.status, 0);
});

test("shared checkout rejects invalid entries, environments and mixed runners", () => {
  const config = fixture();
  const { gates } = buildPlan(config, "refs/heads/staging");
  assert.throws(() => shareGateCheckout(config, gates, '["source", "source"]'), /duplicate/);
  assert.throws(() => shareGateCheckout(config, gates, '["unknown"]'), /no environment: unknown/);
  assert.throws(() => shareGateCheckout(config, gates, '["source", "with-env"]'), /no environment: with-env/);
  assert.throws(() => shareGateCheckout(config, gates, '["source", "other-runner"]'), /same runner/);
  assert.throws(() => shareGateCheckout(config, gates, '[1]'), /JSON array/);
});

test("laptop Node gates share one checkout while hosted fallback runs them individually", () => {
  const raw = {
    version: 1,
    ci: {
      laptop_pool: {
        gates: ["bundle", "licenses"],
        runner_labels: { bundle: "slot-one", licenses: "slot-one" },
        shared_checkout_gates: ["bundle", "licenses"],
      },
    },
    gates: {
      bundle: { type: "command", setup: "node", install: false, run: "echo bundle-ran; exit 1" },
      licenses: { type: "command", setup: "node", install: false, run: "echo licenses-ran" },
    },
  };
  const { config, issues } = parseConfig(raw);
  assert.ok(config, JSON.stringify(issues));
  const plan = buildPlan(config, "refs/pull/1/merge", { event: "pull_request", baseRef: "staging" });
  const select = (mode: string) => selectRunnerJobs(plan, mode, config.defaults.runner, config.ci.laptop_pool);
  const laptop = select("pool-only");
  const combined = shareGateCheckout(config, laptop.gates, undefined, "pool-only");
  assert.deepEqual(combined.map(({ id }) => id), ["laptop-checks"]);
  const job = combined[0]!;
  assert.deepEqual(job.runner, ["self-hosted", "Linux", "X64", "pba-ci", "slot-one"]);
  assert.equal(job.setup, "node");
  assert.equal(job.local_pnpm_store, true);
  const result = spawnSync("bash", ["-c", job.script], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /bundle-ran[\s\S]*licenses-ran/);
  assert.match(result.stderr, /bundle failed/);
  assert.throws(() => shareGateCheckout(config, [
    laptop.gates[0]!, { ...laptop.gates[1]!, runner: ["self-hosted", "pba-ci", "slot-two"] },
  ], undefined, "pool-only"), /same runner/);

  const fallback = select("pool-on-hosted");
  assert.equal(shareGateCheckout(config, fallback.gates, undefined, "pool-on-hosted"), fallback.gates);
  const unselected = parseConfig({
    ...raw,
    ci: { laptop_pool: { ...raw.ci.laptop_pool, shared_checkout_gates: ["bundle", "unknown"] } },
  });
  assert.equal(unselected.issues[0]?.path, "ci.laptop_pool.shared_checkout_gates");
});

test("a laptop gate with no toolchain setup can share a Node checkout", () => {
  const { config, issues } = parseConfig({
    version: 1,
    ci: {
      laptop_pool: {
        gates: ["docker", "licenses"],
        shared_checkout_gates: ["docker", "licenses"],
      },
    },
    gates: {
      docker: { type: "command", setup: "none", full_history: true, run: "echo docker-ran" },
      licenses: { type: "command", setup: "node", dir: "src", install: false, run: "echo licenses-ran" },
    },
  });
  assert.deepEqual(issues, []);
  assert.ok(config);
  const plan = buildPlan(config, "refs/pull/1/merge", { event: "pull_request" });
  const laptop = selectRunnerJobs(plan, "pool-only", config.defaults.runner, config.ci.laptop_pool);
  const [job] = shareGateCheckout(config, laptop.gates, undefined, "pool-only");
  assert.equal(job?.setup, "node");
  assert.equal(job?.local_pnpm_store, true);
  assert.equal(job?.cache_path, "src/pnpm-lock.yaml");
  assert.equal(job?.fetch_depth, 0);
  const result = spawnSync("bash", ["-c", job!.script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /docker-ran[\s\S]*licenses-ran/);

  const fallback = selectRunnerJobs(plan, "pool-on-hosted", config.defaults.runner, config.ci.laptop_pool);
  assert.deepEqual(shareGateCheckout(config, fallback.gates, undefined, "pool-on-hosted").map(({ id, setup }) => [id, setup]),
    [["docker", "none"], ["licenses", "node"]]);
});

const componentRaw = {
  version: 1,
  ci: {
    laptop_pool: {
      components: ["app"],
      gates: ["app-unit"],
      runner_labels: { app: "slot-two", "app-unit": "slot-two" },
      shared_checkout_with_component: { app: ["app-unit"] },
    },
  },
  components: {
    app: {
      dir: "app",
      language: "node",
      steps: ["install", "typecheck", "lint", "test"],
      env: { test: { PBA_TEST_CHECK_PRIVATE: "component-only" } },
    },
  },
  gates: {
    "app-unit": {
      dir: "app",
      type: "command",
      setup: "node",
      full_history: true,
      on: ["pull_request"],
      run: [
        'test -f node_modules/check',
        'test -z "$DATABASE_URL" && test -z "$DIRECT_URL"',
        'test "$SHADOW_DATABASE_URL" = "shadow-fixture"',
        'test "$BASE_REF" = "staging"',
        'test "$MERGE_GROUP_BASE_SHA" = "base-fixture"',
        'test -z "${PBA_TEST_CHECK_PRIVATE:-}"',
        'echo app-unit-ran',
        'test "${FAIL_APP_UNIT:-0}" = 0',
      ].join("\n"),
    },
    other: { type: "command", run: "true" },
  },
};

function componentFixture() {
  const { config, issues } = parseConfig(componentRaw);
  assert.ok(config, JSON.stringify(issues));
  return config;
}

test("an app component and its command gate share the checkout with their original environments", (t) => {
  const config = componentFixture();
  const plan = buildPlan(config, "refs/pull/1/merge", { event: "pull_request", baseRef: "staging" });
  const laptop = selectRunnerJobs(plan, "pool-only", config.defaults.runner, config.ci.laptop_pool);
  const grouped = shareComponentCheckout(config, laptop, "pool-only");
  assert.deepEqual(grouped.gates.map(({ id }) => id), []);
  assert.equal(grouped.components.length, 1);
  const job = grouped.components[0]!;
  assert.equal(job.id, "app");
  assert.equal(job.fetch_depth, 0);
  assert.deepEqual(job.runner, ["self-hosted", "Linux", "X64", "pba-ci", "slot-two"]);

  const work = mkdtempSync(join(tmpdir(), "pba-shared-component-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  mkdirSync(join(work, "app"));
  writeFileSync(join(work, "pnpm"), [
    "#!/bin/bash",
    "set -eu",
    'case "$*" in',
    '  "install --frozen-lockfile")',
    '    if [ "$DATABASE_URL" = "component-fixture" ]; then mkdir -p node_modules; touch node_modules/check;',
    '    else test -f node_modules/check; fi ;;',
    '  "run typecheck") test -f node_modules/check; echo typecheck-ran ;;',
    '  "run lint") echo lint-ran ;;',
    '  "test") test "$PBA_TEST_CHECK_PRIVATE" = "component-only"; echo component-test-ran ;;',
    '  *) exit 2 ;;',
    'esac',
  ].join("\n") + "\n", { mode: 0o755 });

  const workflow = parse(readFileSync(".github/workflows/pipeline.yml", "utf8")) as {
    jobs: {
      test: { steps: Array<{ env?: Record<string, string>; run?: string; with?: Record<string, string> }> };
      gates: { env: Record<string, string> };
    };
  };
  const componentStep = workflow.jobs.test.steps.find((step) => step.env?.PBA_SCRIPT_B64);
  assert.ok(componentStep?.run);
  for (const key of ["SHADOW_DATABASE_URL", "BASE_REF", "MERGE_GROUP_BASE_SHA"]) {
    assert.equal(componentStep.env?.[`PBA_GATE_${key}`], workflow.jobs.gates.env[key]);
  }
  assert.ok(workflow.jobs.test.steps.some((step) =>
    step.with?.["fetch-depth"] === "${{ matrix.component.fetch_depth }}",
  ));

  const run = (failGate: boolean) => spawnSync("bash", ["-e", "-c", componentStep.run!], {
    encoding: "utf8",
    cwd: work,
    env: {
      PATH: [work, process.env.PATH].join(delimiter),
      RUNNER_TEMP: work,
      DATABASE_URL: "component-fixture",
      DIRECT_URL: "component-direct-fixture",
      PBA_GATE_SHADOW_DATABASE_URL: "shadow-fixture",
      PBA_GATE_BASE_REF: "refs/heads/staging",
      PBA_GATE_MERGE_GROUP_BASE_SHA: "base-fixture",
      PBA_SCRIPT_B64: Buffer.from(job.script).toString("base64"),
      FAIL_APP_UNIT: failGate ? "1" : "0",
    },
  });
  const passed = run(false);
  assert.equal(passed.status, 0, passed.stderr);
  assert.match(passed.stdout, /typecheck-ran[\s\S]*lint-ran[\s\S]*component-test-ran[\s\S]*app-unit-ran/);
  const failed = run(true);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /app-unit failed/);
});

test("component grouping respects event filtering, hosted fallback, and the assigned runner", () => {
  const config = componentFixture();
  const plan = buildPlan(config, "refs/pull/1/merge", { event: "pull_request", baseRef: "staging" });
  for (const mode of ["as-configured", "without-pool", "pool-on-hosted"]) {
    const jobs = selectRunnerJobs(plan, mode, config.defaults.runner, config.ci.laptop_pool);
    assert.equal(shareComponentCheckout(config, jobs, mode), jobs);
  }
  const push = buildPlan(config, "refs/heads/staging", { event: "push" });
  const laptopPush = selectRunnerJobs(push, "pool-only", config.defaults.runner, config.ci.laptop_pool);
  assert.equal(shareComponentCheckout(config, laptopPush, "pool-only"), laptopPush);
  const laptopPr = selectRunnerJobs(plan, "pool-only", config.defaults.runner, config.ci.laptop_pool);
  assert.throws(() => shareComponentCheckout(config, {
    ...laptopPr,
    gates: [{ ...laptopPr.gates[0]!, runner: ["self-hosted", "pba-ci", "slot-one"] }],
  }, "pool-only"), /same runner/);
});

test("a laptop Docker component uses its daemon and shares a checkout with Node gates", (t) => {
  const { config, issues } = parseConfig({
    version: 1,
    defaults: { node: 24, pnpm: "10.34.9" },
    ci: {
      laptop_pool: {
        components: ["ai"],
        gates: ["scripts", "licenses"],
        runner_labels: { ai: "slot-one", scripts: "slot-one", licenses: "slot-one" },
        shared_checkout_with_component: { ai: ["scripts", "licenses"] },
      },
    },
    components: {
      ai: { dir: "ai", language: "python", docker: {
        targets: ["production"], verify: "ci-verification", dependency_cache: "dependencies",
      } },
    },
    gates: {
      scripts: { type: "command", setup: "node", install: false, full_history: true, run: "echo scripts-ran" },
      licenses: { type: "command", setup: "node", install: false, run: "echo licenses-ran" },
    },
  });
  assert.ok(config, JSON.stringify(issues));
  const options = { event: "pull_request", baseRef: "staging" };
  const plan = buildPlan(config, "refs/pull/1/merge", options);
  const fallback = selectRunnerJobs(plan, "pool-on-hosted", config.defaults.runner, config.ci.laptop_pool);
  assert.equal(shareComponentCheckout(config, fallback, "pool-on-hosted"), fallback);
  assert.equal(fallback.components[0]?.docker_cache?.stage, "dependencies");
  assert.deepEqual(fallback.gates.map(({ id }) => id), ["scripts", "licenses"]);

  const laptopPlan = buildPlan(config, "refs/pull/1/merge", { ...options, managedLaptopAttempt: true });
  const laptop = selectRunnerJobs(laptopPlan, "pool-only", config.defaults.runner, config.ci.laptop_pool);
  const grouped = shareComponentCheckout(config, laptop, "pool-only");
  assert.deepEqual(grouped.components.map(({ id }) => id), ["ai"]);
  assert.deepEqual(grouped.gates, []);
  const job = grouped.components[0]!;
  assert.equal(job.docker_cache, undefined);
  assert.equal(job.setup, "node");
  assert.equal(job.local_pnpm_store, true);
  assert.equal(job.node, "24");
  assert.equal(job.pnpm, "10.34.9");
  assert.equal(job.fetch_depth, 0);
  assert.deepEqual(job.runner, ["self-hosted", "Linux", "X64", "pba-ci", "slot-one"]);

  const work = mkdtempSync(join(tmpdir(), "pba-shared-docker-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  writeFileSync(join(work, "docker"), [
    "#!/bin/bash",
    'printf "%s\\n" "$*"',
    '[ "$6" != "ci-verification" ] || exit 42',
    "",
  ].join("\n"), { mode: 0o755 });
  const result = spawnSync("bash", ["-c", job.script], {
    encoding: "utf8",
    env: {
      PATH: [work, process.env.PATH].join(delimiter),
      PBA_GATE_SHADOW_DATABASE_URL: "",
      PBA_GATE_BASE_REF: "staging",
      PBA_GATE_MERGE_GROUP_BASE_SHA: "",
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^ai failed/m);
  assert.match(result.stdout, /--target production ai[\s\S]*--target ci-verification --no-cache-filter ci-verification ai[\s\S]*scripts-ran[\s\S]*licenses-ran/);
});

test("component grouping rejects database services and duplicate or ineligible gates", () => {
  const group = (gates: string[]) => ({
    laptop_pool: { ...componentRaw.ci.laptop_pool, shared_checkout_with_component: { app: gates } },
  });
  const withDb = parseConfig({
    ...componentRaw,
    components: { app: { ...componentRaw.components.app, services: { postgres: true } } },
  });
  assert.match(withDb.issues[0]?.message ?? "", /without a database service/);
  const withEnvironment = parseConfig({
    ...componentRaw,
    gates: { ...componentRaw.gates, "app-unit": { ...componentRaw.gates["app-unit"], environment: "staging" } },
  });
  assert.match(withEnvironment.issues[0]?.message ?? "", /without an environment/);
  const repeated = parseConfig({ ...componentRaw, ci: group(["app-unit", "app-unit"]) });
  assert.match(repeated.issues[0]?.message ?? "", /already shares a checkout/);
  const unselected = parseConfig({ ...componentRaw, ci: group(["other"]) });
  assert.match(unselected.issues[0]?.message ?? "", /selected in the laptop pool/);
});
