import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { buildPlan } from "../src/plan.js";
import { selectRunnerJobs } from "../src/runner-mode.js";
import { parseConfig } from "../src/schema.js";
import { shareGateCheckout } from "../src/shared-checkout.js";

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
