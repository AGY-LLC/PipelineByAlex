import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

type Job = { id: string; runner: string | string[]; script_b64: string };

test("staging evidence, grouped checks, and laptop selection compose safely", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "pba-combined-ci-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = join(directory, "pba.yml");
  const sourceCheck = { type: "command", setup: "none", install: false, run: "true" };
  writeFileSync(config, JSON.stringify({
    version: 1,
    defaults: { runner: "ubuntu-26.04" },
    components: { app: { dir: "app", language: "node", steps: ["typecheck"] } },
    gates: {
      offline: sourceCheck,
      legal: sourceCheck,
      "push-only": { ...sourceCheck, on: ["push"] },
      laptop: { ...sourceCheck, runner: ["self-hosted", "Linux", "X64", "pba-ci"] },
    },
    ci: {
      push: ["staging"],
      pull_request: ["staging"],
      reuse_merge_group: { components: ["app"], gates: ["offline"] },
    },
    targets: { web: { type: "vercel", dir: "app", environment: "staging" } },
    deploy: { staging: { order: ["web"] } },
  }));

  function plan(event = "push", proof = "", mode = "as-configured") {
    const ref = event === "merge_group" ? "refs/heads/gh-readonly-queue/staging/pr-4" : "refs/heads/staging";
    const output = execFileSync(process.execPath, [
      "bin/pba.mjs", "plan", "--config", config, "--event", event, "--ref", ref, "--base-ref", "staging",
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_OUTPUT: "",
        PBA_DISPATCHED_CONTEXT: "",
        PBA_RUNNER_MODE: mode,
        PBA_VERIFIED_MERGE_GROUP_RUN: proof,
        PBA_SHARED_CHECKOUT_GATES: '["offline","legal","push-only"]',
      },
    });
    function field(key: string): string {
      const prefix = key + "=";
      const line = output.split("\n").find((value) => value.startsWith(prefix));
      assert.ok(line, "The planner must emit " + key);
      return line.slice(prefix.length);
    }
    const gates = JSON.parse(field("gates")) as Job[];
    const grouped = gates.find(({ id }) => id === "source-checks");
    const script = grouped ? Buffer.from(grouped.script_b64, "base64").toString("utf8") : "";
    const commands = [...script.matchAll(/^run_check '([^']+)' /gm)]
      .map(([, id]) => Buffer.from(id!, "base64").toString("utf8"));
    const components = (JSON.parse(field("components")) as Job[]).map(({ id }) => id);
    return { components, gates, commands, deploy: field("deploy_enabled") };
  }

  const queue = plan("merge_group", "413");
  assert.deepEqual(queue.components, ["app"]);
  assert.deepEqual(queue.commands, ["offline", "legal"]);
  assert.equal(queue.deploy, "false");

  const full = plan();
  assert.deepEqual(full.components, ["app"]);
  assert.deepEqual(full.commands, ["offline", "legal", "push-only"]);
  assert.equal(full.deploy, "true");

  const reused = plan("push", "413");
  assert.deepEqual(reused.components, []);
  assert.deepEqual(reused.commands, ["legal", "push-only"]);
  assert.deepEqual(reused.gates.map(({ id }) => id), ["laptop", "source-checks"]);
  assert.equal(reused.deploy, "true");

  const hosted = plan("push", "413", "without-pool");
  assert.deepEqual(hosted.components, ["app"]);
  assert.deepEqual(hosted.commands, ["offline", "legal", "push-only"]);
  assert.deepEqual(hosted.gates.map(({ id }) => id), ["source-checks"]);
  assert.equal(hosted.deploy, "false");

  const fallback = plan("push", "413", "pool-on-hosted");
  assert.deepEqual(fallback.components, []);
  assert.deepEqual(fallback.gates.map(({ id, runner }) => [id, runner]), [["laptop", "ubuntu-26.04"]]);
  assert.equal(fallback.deploy, "false");
});
