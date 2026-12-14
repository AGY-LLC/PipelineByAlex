import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { ciContext, selectRunnerJobs } from "../src/runner-mode.js";
import { buildPlan, combineLaptopTestShards, type MatrixEntry, type Plan } from "../src/plan.js";
import { parseConfig } from "../src/schema.js";

const sha = "a".repeat(40);
const context = { sha, event: "pull_request", ref: "refs/pull/1/merge" };

type LaptopAttempt = { runId: number; startedAt: number };
type Request = (method: string, path: string, body?: unknown, signal?: AbortSignal) => Promise<unknown>;
const { routeLaptop, repositoryActionsRequest } = await import(new URL("../scripts/route-laptop.mjs", import.meta.url).href) as {
  repositoryActionsRequest(apiUrl: string, repository: string, token: string): Request;
  routeLaptop(options: {
    request: Request;
    ref?: string;
    context: typeof context;
    now: () => number;
    pause: (ms: number) => Promise<void>;
    pickupMs: number;
    completionMs: number;
    observationMs?: number;
    stopAfterPickup?: boolean;
    laptopSlots?: number;
    attempt?: LaptopAttempt;
  }): Promise<{ outcome: string; attempt?: LaptopAttempt }>;
};

function attempt(jobResponses: unknown[][], laptopSlots = 0) {
  let time = 0;
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const result = routeLaptop({
    async request(method, path, body) {
      calls.push({ method, path, body });
      if (path.endsWith("/dispatches")) return { workflow_run_id: 42 };
      if (method === "GET") return { jobs: jobResponses.shift() ?? [] };
    },
    ref: "feature",
    context,
    now: () => time,
    async pause(ms) { time += ms; },
    pickupMs: 8_000,
    completionMs: 20_000,
    laptopSlots,
  });
  return { result, calls };
}

const laptop = { name: "pba-pool / test", labels: ["self-hosted", "pba-ci"], status: "in_progress" };
const proof = { name: "pba-pool / verify " + sha, status: "completed", conclusion: "success" };

test("accepts only the dispatched attempt's aggregate proof for the original merge commit", async () => {
  const { result, calls } = attempt([[laptop], [laptop, proof]]);
  assert.equal((await result).outcome, "passed");
  assert.deepEqual(calls[0]?.body, { ref: "feature", inputs: { pba_laptop_context: JSON.stringify(context) } });
  assert.ok(calls.slice(1).every(({ path }) => path.startsWith("runs/42/attempts/1/jobs")));
  const wrong = attempt([[{ ...proof, name: "pba-pool / verify " + "b".repeat(40) }]]);
  assert.equal((await wrong.result).outcome, "fallback");
});

test("cancels a partially assigned attempt before retrying the selection on GitHub", async () => {
  const jobs = [laptop, { ...laptop, status: "queued" }];
  const { result, calls } = attempt([jobs, jobs, jobs]);
  assert.equal((await result).outcome, "fallback");
  assert.deepEqual(calls.at(-1), { method: "POST", path: "runs/42/cancel", body: undefined });
});

test("two distinct laptop slots can run a third queued check", async () => {
  const first = { ...laptop, runner_id: 73 };
  const second = { ...laptop, name: "pba-pool / gates", runner_id: 74 };
  const third = { ...laptop, name: "pba-pool / bundle", status: "queued" };
  const { result, calls } = attempt([
    [first, second, third],
    [],
    [first, third],
    [{ ...first, status: "completed" }, second, { ...third, status: "in_progress", runner_id: 73 }],
    [proof],
  ], 2);
  assert.equal((await result).outcome, "passed");
  assert.equal(calls.filter(({ method }) => method === "GET").length, 5);
  assert.equal(calls.some(({ path }) => path.endsWith("/cancel")), false);
});

test("a completed check and a running check on one runner count as one slot", async () => {
  const jobs = [
    { ...laptop, status: "completed", runner_id: 73 },
    { ...laptop, name: "pba-pool / gates", runner_id: 73 },
    { ...laptop, name: "pba-pool / bundle", status: "queued" },
  ];
  const { result, calls } = attempt([jobs, jobs, jobs], 2);
  assert.equal((await result).outcome, "fallback");
  assert.equal(calls.filter(({ method }) => method === "GET").length, 3);
  assert.equal(calls.at(-1)?.path, "runs/42/cancel");
});

test("accepts the exact aggregate proof visible at the completion deadline", async () => {
  const completed = { ...laptop, status: "completed", conclusion: "success" };
  const { result, calls } = attempt([
    ...Array.from({ length: 5 }, () => [completed]),
    [completed, proof],
  ]);
  assert.equal((await result).outcome, "passed");
  assert.equal(calls.filter(({ method }) => method === "GET").length, 6);
  assert.equal(calls.some(({ path }) => path.endsWith("/cancel")), false);
});

test("cancels an opted-in queue after one last read at its deadline", async () => {
  const jobs = [
    { ...laptop, runner_id: 73 },
    { ...laptop, runner_id: 74 },
    { ...laptop, status: "queued" },
  ];
  const { result, calls } = attempt(Array.from({ length: 6 }, () => jobs), 2);
  assert.equal((await result).outcome, "fallback");
  assert.equal(calls.filter(({ method }) => method === "GET").length, 6);
  assert.equal(calls.at(-1)?.path, "runs/42/cancel");
});

test("a failing check command on the laptop fails the route", async () => {
  const { result } = attempt([[{ ...laptop, steps: [{ name: "Run PBA check", conclusion: "failure" }] }]]);
  assert.equal((await result).outcome, "failed");
});

test("hands off an assigned laptop promptly when pnpm setup fails", async () => {
  for (const name of ["Setup pnpm", "Verify laptop pnpm"]) {
    const { result, calls } = attempt([[{
      ...laptop,
      runner_id: 73,
      steps: [{ name, conclusion: "failure" }, { name: "Run PBA check", conclusion: "skipped" }],
    }]], 1);
    assert.equal((await result).outcome, "fallback");
    assert.equal(calls.filter(({ method }) => method === "GET").length, 1);
    assert.equal(calls.at(-1)?.path, "runs/42/cancel");
  }
});

test("central laptop CI prepares and verifies pnpm before executing the checks", () => {
  const workflow = parse(readFileSync(".github/workflows/pipeline.yml", "utf8"));
  for (const [job, matrix] of [["test", "component"], ["gates", "gate"]] as const) {
    const steps = workflow.jobs[job].steps as Array<{ name?: string; if?: string; run?: string }>;
    const setup = steps.findIndex(({ name }) => name === "Setup pnpm");
    const store = steps.findIndex(({ name }) => name === "Use runner-local pnpm store");
    const verify = steps.findIndex(({ name }) => name === "Verify laptop pnpm");
    const work = steps.findIndex(({ name }) => name?.includes("'Run PBA check'"));
    assert.ok(setup >= 0 && setup < store && store < verify && verify < work);
    assert.equal(steps[verify]?.run, "pnpm --version");
    assert.equal(steps[verify]?.if, "${{ matrix." + matrix + ".setup == 'node' && matrix." + matrix + ".local_pnpm_store }}");
  }
});

test("an assigned attempt that never finishes reaches the completion deadline", async () => {
  const { result, calls } = attempt(Array.from({ length: 6 }, () => [laptop]));
  assert.equal((await result).outcome, "fallback");
  assert.equal(calls.at(-1)?.path, "runs/42/cancel");
});

test("a longer caller budget allows a browser shard to finish", async () => {
  let time = 0;
  const result = await routeLaptop({
    async request(method, path) {
      if (path.endsWith("/dispatches")) return { workflow_run_id: 42 };
      assert.equal(method, "GET");
      return { jobs: time >= 18 * 60_000 ? [laptop, proof] : [laptop] };
    },
    ref: "feature",
    context,
    now: () => time,
    async pause(ms) { time += ms; },
    pickupMs: 55_000,
    completionMs: 22 * 60_000,
  });
  assert.equal(result.outcome, "passed");
  assert.equal(time, 18 * 60_000);
});

test("hands off an assigned laptop and accepts its exact proof after hosted checks finish", async () => {
  const requests: string[] = [];
  let time = 0;
  const options = {
    async request(method: string, path: string) {
      requests.push(method + " " + path);
      if (method === "POST") return { workflow_run_id: 42 };
      return { jobs: time > 0 ? [laptop, proof] : [laptop] };
    },
    ref: "feature",
    context,
    now: () => time,
    async pause(ms: number) { time += ms; },
    pickupMs: 55_000,
    completionMs: 22 * 60_000,
  };
  const start = await routeLaptop({ ...options, stopAfterPickup: true });
  assert.equal(start.outcome, "assigned");
  assert.deepEqual(start.attempt, { runId: 42, startedAt: 0 });
  assert.equal(requests.length, 2);
  time = 26 * 60_000;
  const finish = await routeLaptop({ ...options, attempt: start.attempt, observationMs: 12 * 60_000 });
  assert.equal(finish.outcome, "passed");
  assert.deepEqual(requests.slice(2), ["GET runs/42/attempts/1/jobs?per_page=100"]);
});

test("checks an expired laptop attempt once and cancels it if proof is absent", async () => {
  const calls: string[] = [];
  const finish = await routeLaptop({
    async request(method, path) {
      calls.push(method + " " + path);
      if (method === "GET") return { jobs: [laptop, { ...proof, name: "pba-pool / verify " + "b".repeat(40) }] };
    },
    context,
    now: () => 26 * 60_000,
    pause: async () => assert.fail("An expired attempt should be checked once"),
    pickupMs: 55_000,
    completionMs: 22 * 60_000,
    attempt: { runId: 42, startedAt: 0 },
  });
  assert.equal(finish.outcome, "fallback");
  assert.deepEqual(calls, ["GET runs/42/attempts/1/jobs?per_page=100", "POST runs/42/cancel"]);
});

test("limits a resumed observation and preserves a real test failure", async () => {
  let time = 3_000;
  const calls: string[] = [];
  const workFailure = { ...laptop, steps: [{ name: "Run PBA check", conclusion: "failure" }] };
  const options = {
    async request(method: string, path: string) {
      calls.push(method + " " + path);
      if (method === "GET") return { jobs: time < 6_000 ? [laptop] : [workFailure] };
    },
    context,
    now: () => time,
    async pause(ms: number) { time += ms; },
    pickupMs: 55_000,
    completionMs: 22 * 60_000,
    attempt: { runId: 42, startedAt: 0 },
  };
  assert.equal((await routeLaptop({ ...options, observationMs: 2_000 })).outcome, "fallback");
  assert.equal(time, 5_000);
  assert.equal(calls.at(-1), "POST runs/42/cancel");
  time = 24 * 60_000;
  assert.equal((await routeLaptop(options)).outcome, "failed");
});

test("the reusable request sends the same scoped Actions API request", async (t) => {
  const calls: Array<{ url: unknown; init: RequestInit | undefined }> = [];
  t.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    calls.push({ url, init });
    return calls.length === 1
      ? Response.json({ workflow_run_id: 42 })
      : new Response(null, { status: 204 });
  });
  const request = repositoryActionsRequest("https://api.github.test", "owner/repo", "test-token");
  const payload = { ref: "feature" };
  assert.deepEqual(await request("POST", "workflows/ci.yml/dispatches", payload), { workflow_run_id: 42 });
  assert.equal(await request("POST", "runs/42/cancel"), undefined);
  assert.equal(calls[0]?.url, "https://api.github.test/repos/owner/repo/actions/workflows/ci.yml/dispatches");
  assert.equal(new Headers(calls[0]?.init?.headers).get("Authorization"), "Bearer test-token");
  assert.equal(calls[0]?.init?.body, JSON.stringify(payload));
  assert.equal(calls[0]?.init?.redirect, "error");
});

test("a laptop worker rejects changed context and non-bot dispatches", () => {
  const env = {
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_ACTOR: "github-actions[bot]",
    PBA_REF: "b".repeat(40),
    PBA_DISPATCHED_CONTEXT: JSON.stringify({
      ...context, pba_ref: "c".repeat(40), base_ref: "staging", base_sha: "",
    }),
  };
  assert.throws(() => ciContext("pool-only", env), /same PBA revision/);
  assert.throws(() => ciContext("pool-only", { ...env, GITHUB_ACTOR: "someone" }), /workflow dispatch/);
  assert.throws(() => ciContext("as-configured", env), /requires laptop selection/);
});

function entry(id: string, runner: MatrixEntry["runner"]): MatrixEntry {
  return {
    id, runner, setup: "node", node: "24", python: "3.11", cache_path: "./pnpm-lock.yaml",
    pnpm: "", environment: "", needs_db: false, fetch_depth: 1, script: "pnpm test",
  };
}

test("selects the same pool checks on the laptop and hosted fallback", () => {
  const ordinary = entry("web", "ubuntu-24.04");
  const pool = { ...entry("api", ["self-hosted", "Linux", "X64", "pba-ci"]), local_pnpm_store: true as const };
  const plan: Plan = {
    components: [ordinary, pool], gates: [], smoke: [],
    deploy: { enabled: false, environment: "", script: "", needs_db: false, pnpm: "" },
  };
  assert.equal(selectRunnerJobs(plan, "as-configured", "ubuntu-24.04"), plan);
  assert.deepEqual(selectRunnerJobs(plan, "without-pool", "ubuntu-24.04").components, [ordinary]);
  assert.deepEqual(selectRunnerJobs(plan, "pool-only", "ubuntu-24.04").components, [pool]);
  assert.deepEqual(selectRunnerJobs(plan, "pool-on-hosted", "ubuntu-24.04").components,
    [{ ...pool, runner: "ubuntu-24.04", local_pnpm_store: undefined }]);
  assert.throws(() => selectRunnerJobs(plan, "pool-on-hosted", ["self-hosted", "pba-ci"]));
  assert.throws(() => selectRunnerJobs({
    ...plan, components: [{ ...pool, needs_db: true }],
  }, "pool-only", "ubuntu-24.04"));
});

test("managed laptop lists preserve configured hosted runners and deployment CI", () => {
  const offline = { type: "command", setup: "node", run: "pnpm test" };
  const raw = {
    version: 1,
    defaults: { runner: "ubuntu-26.04" },
    components: {
      image: { dir: "ai", language: "python", docker: { targets: ["production"], test: "test" } },
    },
    gates: {
      app: { ...offline, runner: "ubuntu-24.04-arm" },
      other: offline,
    },
    ci: {
      laptop_pool: { components: ["image"], gates: ["app"], runner_labels: { app: "app-slot" } },
    },
    targets: { web: { type: "vercel", dir: "app", environment: "staging" } },
    deploy: { staging: { order: ["web"] } },
  };
  const { config, issues } = parseConfig(raw);
  assert.deepEqual(issues, []);
  assert.ok(config);
  const ref = "refs/heads/staging";
  const full = buildPlan(config, ref, { event: "push" });
  const asConfigured = selectRunnerJobs(full, "as-configured", config.defaults.runner, config.ci.laptop_pool);
  assert.equal(asConfigured, full);
  assert.equal(full.deploy.enabled, true);
  assert.deepEqual(full.gates.map(({ id, runner }) => [id, runner]),
    [["app", "ubuntu-24.04-arm"], ["other", "ubuntu-26.04"]]);
  assert.doesNotMatch(full.components[0]!.script, /--iidfile/);

  const hosted = selectRunnerJobs(full, "without-pool", config.defaults.runner, config.ci.laptop_pool);
  assert.deepEqual(hosted.gates.map(({ id }) => id), ["other"]);
  assert.deepEqual(hosted.components, []);

  const fallback = selectRunnerJobs(full, "pool-on-hosted", config.defaults.runner, config.ci.laptop_pool);
  assert.equal(fallback.gates[0]?.runner, "ubuntu-24.04-arm");
  assert.equal(fallback.gates[0]?.script, full.gates[0]?.script);
  assert.equal(fallback.components[0]?.runner, "ubuntu-26.04");

  const worker = buildPlan(config, ref, { event: "push", managedLaptopAttempt: true });
  const laptop = selectRunnerJobs(worker, "pool-only", config.defaults.runner, config.ci.laptop_pool);
  assert.deepEqual(laptop.gates[0]?.runner, ["self-hosted", "Linux", "X64", "pba-ci", "app-slot"]);
  assert.deepEqual(laptop.components[0]?.runner, ["self-hosted", "Linux", "X64", "pba-ci"]);
  assert.equal(laptop.gates[0]?.script, fallback.gates[0]?.script);
  assert.equal(laptop.gates[0]?.local_pnpm_store, true);
  assert.match(laptop.components[0]!.script, /--iidfile/);

  const missing = parseConfig({ ...raw, ci: { laptop_pool: { gates: ["unknown"] } } });
  assert.equal(missing.issues[0]?.path, "ci.laptop_pool.gates");
  const unselected = parseConfig({
    ...raw,
    ci: { laptop_pool: { gates: ["app"], runner_labels: { other: "app-slot" } } },
  });
  assert.equal(unselected.issues[0]?.path, "ci.laptop_pool.runner_labels.other");
  for (const invalid of [
    { ...full.gates[0]!, environment: "staging" },
    { ...full.gates[0]!, runner: "windows-latest" },
  ]) {
    assert.throws(() => selectRunnerJobs(
      { ...full, gates: [invalid] }, "pool-only", config.defaults.runner, config.ci.laptop_pool,
    ), /environment|GitHub-hosted Ubuntu/);
  }
});

const shardConfig = {
  version: 1,
  defaults: { runner: "ubuntu-26.04" },
  components: {
    app: {
      dir: "app", language: "node", runner: "ubuntu-24.04-arm",
      env: { test: { APP_JEST_SHARD: "1/2", TZ: "UTC" } },
    },
    "app-jest-2": {
      dir: "app", language: "node", steps: ["install", "test"],
      env: { test: { TZ: "UTC", APP_JEST_SHARD: "2/2" } },
    },
    server: { dir: "server", language: "node" },
  },
  ci: {
    laptop_pool: {
      components: ["app", "app-jest-2"],
      runner_labels: { app: "app-slot", "app-jest-2": "app-slot" },
      combine_test_shards: { app: { shards: ["app-jest-2"], selector: "APP_JEST_SHARD", full_value: "full" } },
    },
  },
};

test("combines app shards into one laptop invocation and preserves both hosted shards", () => {
  const { config, issues } = parseConfig(shardConfig);
  assert.deepEqual(issues, []);
  assert.ok(config);
  const plan = buildPlan(config, "refs/heads/staging", { event: "push" });
  const select = (mode: string) => selectRunnerJobs(plan, mode, config.defaults.runner, config.ci.laptop_pool);
  const selected = select("pool-only");
  const laptop = combineLaptopTestShards(config, selected.components);
  assert.equal(laptop.length, 1);
  assert.equal(laptop[0]?.id, "app");
  assert.deepEqual(laptop[0]?.runner, ["self-hosted", "Linux", "X64", "pba-ci", "app-slot"]);
  assert.equal(laptop[0]?.local_pnpm_store, true);
  assert.equal(laptop[0]?.script, [
    "set -euo pipefail",
    'cd "app"',
    "pnpm install --frozen-lockfile",
    "pnpm run typecheck",
    "pnpm run lint",
    'export APP_JEST_SHARD="full"',
    'export TZ="UTC"',
    "pnpm test",
  ].join("\n"));

  assert.deepEqual(select("without-pool").components.map(({ id }) => id), ["server"]);
  const fallback = select("pool-on-hosted").components;
  assert.deepEqual(fallback.map(({ id, runner }) => [id, runner]), [
    ["app", "ubuntu-24.04-arm"], ["app-jest-2", "ubuntu-26.04"],
  ]);
  assert.match(fallback[0]!.script, /APP_JEST_SHARD="1\/2"/);
  assert.match(fallback[1]!.script, /APP_JEST_SHARD="2\/2"/);
  assert.deepEqual(fallback.map(({ script }) => script), plan.components.slice(0, 2).map(({ script }) => script));
  assert.deepEqual(select("as-configured"), plan);
  assert.deepEqual(combineLaptopTestShards(config, selected.components.slice(1)), selected.components.slice(1));
  assert.throws(() => combineLaptopTestShards(config, [
    selected.components[0]!, { ...selected.components[1]!, runner: ["pba-ci", "other-slot"] },
  ]), /same laptop runner labels/);
});

test("rejects combined shards that would discard coverage or change the test environment", () => {
  const secondary = shardConfig.components["app-jest-2"];
  for (const [change, message] of [
    [{ dir: "other" }, /same directory/],
    [{ steps: ["install", "build", "test"] }, /only install and test/],
    [{ env: { test: { ...secondary.env.test, APP_JEST_SHARD: "1/2" } } }, /every shard/],
    [{ env: { test: { ...secondary.env.test, TZ: "Asia/Tokyo" } } }, /same test environment/],
    [{ services: { postgres: true } }, /without Docker or a database service/],
  ] as const) {
    const { issues } = parseConfig({
      ...shardConfig, components: { ...shardConfig.components, "app-jest-2": { ...secondary, ...change } },
    });
    assert.equal(issues[0]?.severity, "error");
    assert.equal(issues[0]?.path, "ci.laptop_pool.combine_test_shards.app");
    assert.match(issues[0]!.message, message);
  }

  const pool = shardConfig.ci.laptop_pool;
  for (const [shard, message] of [["app", /only once/], ["server", /same directory/]] as const) {
    const { issues } = parseConfig({
      ...shardConfig,
      ci: {
        laptop_pool: {
          ...pool,
          combine_test_shards: { app: { ...pool.combine_test_shards.app, shards: [shard] } },
        },
      },
    });
    assert.equal(issues[0]?.severity, "error");
    assert.equal(issues[0]?.path, "ci.laptop_pool.combine_test_shards.app");
    assert.match(issues[0]!.message, message);
  }
});

test("managed CI preserves the hosted checkout grouping on a fallback", () => {
  const workflow = parse(readFileSync(".github/workflows/ci-with-runner-fallback.yml", "utf8"));
  assert.equal(workflow.on.workflow_call.inputs.shared_checkout_gates.default, "[]");
  for (const job of ["hosted", "fallback"]) {
    assert.equal(workflow.jobs[job].with.shared_checkout_gates, "${{ inputs.shared_checkout_gates }}");
  }
});

test("aggregate verification requires hosted checks and either laptop proof or hosted fallback", () => {
  const workflow = parse(readFileSync(".github/workflows/ci-with-runner-fallback.yml", "utf8"));
  const check = (HOSTED: string, ROUTE: string, OUTCOME: string, FALLBACK: string) =>
    spawnSync("bash", ["-c", workflow.jobs.verify.steps[0].run], {
      env: { PATH: process.env.PATH, HOSTED, ROUTE, OUTCOME, FALLBACK },
    }).status;

  assert.equal(check("success", "success", "passed", "skipped"), 0);
  assert.equal(check("success", "success", "fallback", "success"), 0);
  assert.equal(check("success", "skipped", "", "success"), 0);
  assert.equal(check("success", "success", "failed", "success"), 1);
  assert.equal(check("success", "success", "fallback", "skipped"), 1);
  assert.equal(check("failure", "success", "passed", "skipped"), 1);
});
