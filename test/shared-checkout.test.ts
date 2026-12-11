import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { buildPlan } from "../src/plan.js";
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
