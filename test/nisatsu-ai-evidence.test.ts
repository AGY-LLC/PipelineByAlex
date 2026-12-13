import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildPlan } from "../src/plan.js";
import { parseConfig } from "../src/schema.js";
// @ts-expect-error The workflow executes this script directly as ESM.
import { predicateType, prepareAiEvidence } from "../.github/scripts/nisatsu-ai-evidence.mjs";

const sha = (letter: string) => letter.repeat(40);
const repo = { id: 1, full_name: "AGY-LLC/nisatsu" };
const stageRef = "refs/heads/staging";
const push = { repository: repo, ref: stageRef, after: sha("a") };
const pull = {
  repository: repo,
  pull_request: { number: 4, base: { ref: "staging", repo }, head: { repo } },
};
const pushEnv = { GITHUB_REPOSITORY: repo.full_name, GITHUB_EVENT_NAME: "push", GITHUB_REF: stageRef, GITHUB_SHA: push.after };
const pullEnv = { ...pushEnv, GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/4/merge", GITHUB_SHA: sha("b") };

const dir = (path: string, oid: string) => ({ path, type: "tree", mode: "040000", sha: sha(oid) });
const blob = (path: string, oid: string) => ({ path, type: "blob", mode: "100644", sha: sha(oid) });
const dirs = [dir(".github", "1"), dir("scripts", "2")];
const objects = new Map<string, ReturnType<typeof dir>[]>([
  [sha("a"), [...dirs, dir("ai-service", "5"), dir("server", "8")]],
  [sha("b"), [...dirs, dir("ai-service", "5"), dir("server", "9")]],
  [sha("1"), [dir("workflows", "3")]],
  [sha("2"), [blob("ci-ai-verification.sh", "4")]],
  [sha("3"), [blob("ai-verification-seed.yml", "6")]],
]);

function api(args: string[], entries = objects) {
  assert.equal(args[0], "api");
  const oid = args[1]!.split("/").at(-1)!;
  const tree = entries.get(oid);
  assert.ok(tree);
  return JSON.stringify({ sha: oid, tree, truncated: false });
}

test("different commits with identical AI inputs rely on the exact protected staging signer", () => {
  const { digest } = prepareAiEvidence(pushEnv, push, api);
  assert.match(digest, /^sha256:[a-f0-9]{64}$/);
  const lookup = (args: string[]) => {
    if (args[0] === "api") return api(args);
    assert.deepEqual(args.slice(0, 2), ["attestation", "verify"]);
    assert.equal("sha256:" + createHash("sha256").update(readFileSync(args[2]!)).digest("hex"), digest);
    assert.equal(args[args.indexOf("--cert-identity-regex") + 1],
      String.raw`^https://github\.com/(?i:AGY-LLC/nisatsu)/\.github/workflows/ai-verification-seed\.yml@refs/heads/staging$`);
    assert.ok(args.includes("--deny-self-hosted-runners"));
    assert.ok(args.includes(predicateType));
  };
  assert.deepEqual(prepareAiEvidence(pullEnv, pull, lookup), { verified_head: pullEnv.GITHUB_SHA });
});

test("changes to each effective input produce a new subject", () => {
  const { digest } = prepareAiEvidence(pushEnv, push, api);
  for (const [oid, replacement] of [
    ["a", [...dirs, dir("ai-service", "7")]],
    ["a", [...dirs, dir("ai-service", "5"), blob(".gitattributes", "7")]],
    ["2", [blob("ci-ai-verification.sh", "7")]],
    ["2", [blob("ci-ai-verification.sh", "4"), blob(".gitattributes", "7")]],
    ["3", [blob("ai-verification-seed.yml", "7")]],
  ] as const) {
    const changed = new Map(objects).set(sha(oid), [...replacement]);
    const issued = prepareAiEvidence(pushEnv, push, (args: string[]) => api(args, changed));
    assert.match(issued.digest, /^sha256:[a-f0-9]{64}$/);
    assert.notEqual(issued.digest, digest);
  }
});

test("untrusted events and missing, failed, or malformed evidence use fresh Docker CI", () => {
  let contacted = false;
  const unexpected = () => { contacted = true; };
  assert.deepEqual(prepareAiEvidence({ ...pushEnv, GITHUB_REF: "refs/heads/Staging" }, push, unexpected), {});
  assert.deepEqual(prepareAiEvidence(pullEnv, {
    ...pull,
    pull_request: { ...pull.pull_request, head: { repo: { ...repo, id: 2 } } },
  }, unexpected), {});
  assert.equal(contacted, false);
  for (const failure of [
    () => { throw new Error("no trusted attestation"); },
    () => { throw new Error("timed out"); },
  ]) {
    const lookup = (args: string[]) => args[0] === "api" ? api(args) : failure();
    assert.deepEqual(prepareAiEvidence(pullEnv, pull, lookup), {});
  }
  const invalid = new Map(objects).set(sha("2"), [{ ...blob("ci-ai-verification.sh", "4"), mode: "120000" }]);
  assert.deepEqual(prepareAiEvidence(pullEnv, pull, (args: string[]) => api(args, invalid)), {});
  assert.deepEqual(prepareAiEvidence(pullEnv, pull, () => JSON.stringify({ truncated: true })), {});
});

test("the parallel hosted plan hands off only the known AI gate for Nisatsu staging PRs", () => {
  const gate = { type: "command", setup: "none", install: false, dir: "ai-service", run: "bash ../scripts/ci-ai-verification.sh" };
  function makeConfig(override = {}) {
    const { config, issues } = parseConfig({
      version: 1,
      ci: { pull_request: ["staging"] },
      defaults: { runner: "ubuntu-26.04" },
      components: { server: { dir: "server", language: "node" } },
      gates: { "ai-service": { ...gate, ...override }, "server-integration": { type: "command", run: "check" } },
    });
    assert.ok(config, JSON.stringify(issues));
    return config;
  }
  const options = {
    event: "pull_request",
    baseRef: "staging",
    repository: repo.full_name,
    nisatsuAiInParallel: true,
  };
  const plan = buildPlan(makeConfig(), pullEnv.GITHUB_REF, options);
  const full = buildPlan(makeConfig(), pullEnv.GITHUB_REF, { ...options, nisatsuAiInParallel: false });
  assert.deepEqual(plan, { ...full, gates: full.gates.filter(({ id }) => id !== "ai-service") });
  for (const override of [
    { baseRef: "main" },
    { event: "push" },
    { repository: "AGY-LLC/example" },
  ]) {
    assert.ok(buildPlan(makeConfig(), pullEnv.GITHUB_REF, { ...options, ...override }).gates.some(({ id }) => id === "ai-service"));
  }
  for (const changes of [{ run: "changed" }, { environment: "staging" }, { runner: "ubuntu-24.04-arm" }]) {
    assert.ok(buildPlan(makeConfig(changes), pullEnv.GITHUB_REF, options).gates.some(({ id }) => id === "ai-service"));
  }
});

test("the PR pipeline starts independently and its verifier requires exact evidence or completed Docker CI", () => {
  const workflow = parse(readFileSync(".github/workflows/pipeline-pr-ci-reuse.yml", "utf8"));
  assert.equal(workflow.jobs.pipeline.needs, "prepare");
  assert.deepEqual(workflow.jobs.verify.needs, ["pipeline", "ai-evidence", "ai-docker"]);
  assert.equal(workflow.jobs["ai-evidence"]["continue-on-error"], true);
  assert.match(workflow.jobs["ai-evidence"].steps[1].run, /^timeout 15s /);
  assert.equal(workflow.jobs["ai-docker"].needs, "ai-evidence");
  const verify = workflow.jobs.verify.steps[0].run;
  function status(evidence: string, build: string, pipeline = "success", enabled = "true") {
    return spawnSync("sh", ["-ec", verify], {
      env: { ...process.env, GITHUB_SHA: sha("a"), PIPELINE_RESULT: pipeline, VERIFY_AI: enabled,
        VERIFIED_AI_HEAD: evidence, AI_DOCKER_RESULT: build },
    }).status;
  }
  assert.equal(status(sha("a"), "skipped"), 0);
  assert.equal(status("", "success"), 0);
  assert.equal(status(sha("b"), "skipped"), 1);
  assert.equal(status("", "failure"), 1);
  assert.equal(status(sha("a"), "skipped", "failure"), 1);
  assert.equal(status("", "skipped", "success", "false"), 0);
});
