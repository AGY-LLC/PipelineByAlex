import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { ciContext, selectRunnerJobs } from "../src/runner-mode.js";
import type { MatrixEntry, Plan } from "../src/plan.js";

const sha = "a".repeat(40);
const context = { sha, event: "pull_request", ref: "refs/pull/1/merge" };

type Request = (method: string, path: string, body?: unknown, signal?: AbortSignal) => Promise<unknown>;
const { routeLaptop, repositoryActionsRequest } = await import(new URL("../scripts/route-laptop.mjs", import.meta.url).href) as {
  repositoryActionsRequest(apiUrl: string, repository: string, token: string): Request;
  routeLaptop(options: {
    request: Request;
    ref: string;
    context: typeof context;
    now: () => number;
    pause: (ms: number) => Promise<void>;
    pickupMs: number;
    completionMs: number;
  }): Promise<{ outcome: string }>;
};

function attempt(jobResponses: unknown[][]) {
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

test("a failing check command on the laptop fails the route", async () => {
  const { result } = attempt([[{ ...laptop, steps: [{ name: "Run PBA check", conclusion: "failure" }] }]]);
  assert.equal((await result).outcome, "failed");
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
