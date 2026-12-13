import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildPlan } from "../src/plan.js";
import { parseConfig } from "../src/schema.js";

const raw = {
  version: 1,
  components: { server: { dir: "server", language: "node" } },
  gates: {
    integration: { type: "command", run: "pnpm test" },
    audit: { type: "command", run: "pnpm audit" },
    comparison: { type: "command", run: "git diff", base: ["main"] },
    production: { type: "command", run: "check", environment: "production" },
  },
  ci: { reuse_staging: { components: ["server"], gates: ["integration", "comparison", "production"] } },
  targets: {
    site: { type: "vercel", mode: "cli", environment: "production" },
  },
  deploy: { main: { needs_ci: ["server", "integration", "audit"], order: ["site"] } },
};

test("promotion reuses the selected staging checks and preserves live checks and deployment", () => {
  const { config } = parseConfig(raw);
  assert.ok(config);
  const main = { event: "push", verifiedStagingRun: "123" };
  const pr = { event: "pull_request", baseRef: "main", headRef: "staging", verifiedStagingRun: "123" };
  const full = buildPlan(config, "refs/heads/main", { event: "push" });
  const pushed = buildPlan(config, "refs/heads/main", main);
  assert.deepEqual(pushed.components, []);
  assert.deepEqual(pushed.gates.map((x) => x.id), ["audit", "production"]);
  assert.deepEqual(pushed.deploy, full.deploy);
  assert.equal(pushed.deploy.enabled, true);
  const proposed = buildPlan(config, "refs/pull/6/merge", pr);
  assert.deepEqual(proposed.components, []);
  assert.deepEqual(proposed.gates.map((x) => x.id), ["audit", "comparison", "production"]);
  assert.equal(proposed.deploy.enabled, false);
  for (const [ref, options] of [
    ["refs/heads/staging", main],
    ["refs/pull/6/merge", { ...pr, baseRef: "staging" }],
    ["refs/pull/6/merge", { ...pr, headRef: "feature" }],
    ["refs/pull/6/merge", { ...pr, verifiedStagingRun: "invalid" }],
    ["refs/pull/6/merge", { ...pr, event: "merge_group" }],
  ] as const) {
    assert.equal(buildPlan(config, ref, options).components.length, 1);
  }
});

test("an exact signed PR covers only the staging checks permitted by both selections", () => {
  const { config } = parseConfig({
    ...raw,
    components: { ...raw.components, app: { dir: "app", language: "node" } },
    targets: { ...raw.targets, preview: { type: "vercel", mode: "cli", environment: "staging" } },
    deploy: { ...raw.deploy, staging: { needs_ci: ["server", "integration", "audit"], order: ["preview"] } },
    ci: {
      reuse_merge_group: { components: ["server", "app"], gates: ["integration", "audit", "production"] },
      reuse_pull_request: { base: "staging", components: ["server"], gates: ["integration"] },
    },
  });
  assert.ok(config);
  const tree = "1".repeat(40);
  const pushed = { event: "push", checkoutTree: tree, verifiedPullRequestTree: tree };
  const staging = "refs/heads/staging";
  const full = buildPlan(config, staging, { event: "push" });
  const reused = buildPlan(config, staging, pushed);
  assert.deepEqual(reused.components.map((x) => x.id), ["app"]);
  assert.deepEqual(reused.gates.map((x) => x.id), ["audit", "production"]);
  assert.deepEqual(reused.deploy, full.deploy);
  assert.equal(reused.deploy.enabled, true);
  assert.equal(reused.deploy.environment, "staging");
  assert.deepEqual(buildPlan(config, staging, { ...pushed, verifiedPullRequestTree: "2".repeat(40) }), full);
  assert.deepEqual(buildPlan(config, "refs/heads/main", pushed), buildPlan(config, "refs/heads/main", { event: "push" }));
  const queue = buildPlan(config, staging, { ...pushed, verifiedMergeGroupRun: "123" });
  assert.deepEqual(queue.components, []);
  assert.deepEqual(queue.gates.map((x) => x.id), ["production"]);
  assert.deepEqual(queue.deploy, full.deploy);
});

test("the CLI matches the recorded configuration to the bytes used to plan", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pba-promotion-plan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = join(dir, "pba.yml");
  const contents = JSON.stringify(raw);
  writeFileSync(config, contents);
  const hash = createHash("sha256").update(contents).digest("hex");
  function plan(ref: string, evidence: string) {
    const result = spawnSync(
      process.execPath,
      ["bin/pba.mjs", "plan", "--config", config, "--event", "push", "--ref", ref],
      {
        encoding: "utf8",
        env: { ...process.env, GITHUB_OUTPUT: "", PBA_VERIFIED_STAGING_EVIDENCE: evidence },
      },
    );
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return result.stdout;
  }
  const staging = plan("refs/heads/staging", "123:" + hash);
  assert.match(staging, new RegExp("^staging_config_hash=" + hash + "$", "m"));
  assert.doesNotMatch(staging, /^components=\[\]$/m);
  const promotion = plan("refs/heads/main", "123:" + hash);
  assert.match(promotion, /^components=\[\]$/m);
  assert.match(promotion, /^staging_config_hash=$/m);
  writeFileSync(config, contents + "\n");
  assert.doesNotMatch(plan("refs/heads/main", "123:" + hash), /^components=\[\]$/m);
});
