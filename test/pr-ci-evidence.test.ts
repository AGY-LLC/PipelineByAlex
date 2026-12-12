import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
// @ts-expect-error The workflow executes this script directly as ESM.
import { hasFreshEvidence, predicateType, prepareEvidence } from "../.github/scripts/pr-ci-evidence.mjs";

const repository = { full_name: "AGY-LLC/example" };
const pipeline = "a".repeat(40);
const base = "b".repeat(40);
const prHead = "c".repeat(40);
const queueHead = "d".repeat(40);
const tree = "e".repeat(40);
const now = Date.parse("2026-12-12T08:00:00Z");

const pullEvent = {
  repository,
  pull_request: { number: 12, base: { ref: "staging", sha: base }, head: { repo: repository } },
};
const group = {
  base_ref: "refs/heads/staging",
  base_sha: base,
  head_ref: "refs/heads/gh-readonly-queue/staging/pr-12-" + base,
  head_sha: queueHead,
};
const queueEvent = { repository, merge_group: group };
const env = { GITHUB_REPOSITORY: repository.full_name, PBA_WORKFLOW_SHA: pipeline };
const prEnv = { ...env, GITHUB_EVENT_NAME: "pull_request", GITHUB_SHA: prHead, GITHUB_REF: "refs/pull/12/merge" };
const queueEnv = { ...env, GITHUB_EVENT_NAME: "merge_group", GITHUB_SHA: queueHead, GITHUB_REF: group.head_ref };
const verifiedAt = (timestamp: string) => [
  { verificationResult: { verifiedTimestamps: [{ timestamp }] } },
];

test("a passing PR and an identical queue tree use the same GitHub-verified receipt", () => {
  const issued = prepareEvidence(prEnv, pullEvent, (argv: string[]) => {
    assert.equal(argv[0], "api");
    assert.ok(argv[1]?.endsWith("/" + prHead));
    return JSON.stringify({ sha: prHead, tree: { sha: tree } });
  });

  function lookup(args: string[]) {
    if (args[0] === "api") return JSON.stringify({ sha: queueHead, tree: { sha: tree } });
    assert.deepEqual(args.slice(0, 2), ["attestation", "verify"]);
    const digest = "sha256:" + createHash("sha256").update(readFileSync(args[2]!)).digest("hex");
    assert.equal(digest, issued.digest);
    assert.deepEqual(args.slice(5, 9), [
      "--cert-identity-regex",
      String.raw`^https://github\.com/(?i:AGY-LLC/PipelineByAlex)/\.github/workflows/pipeline-pr-ci-reuse\.yml@` + pipeline + "$",
      "--signer-digest", pipeline,
    ]);
    assert.ok(args.includes("refs/pull/12/merge"));
    assert.ok(args.includes("--deny-self-hosted-runners"));
    assert.ok(args.includes(predicateType));
    return JSON.stringify(verifiedAt("2026-12-12T07:00:00Z"));
  }

  assert.match(issued.digest, /^sha256:[a-f0-9]{64}$/);
  assert.deepEqual(prepareEvidence(queueEnv, queueEvent, lookup, now), { verified_tree: tree });
});

test("a different base, tree, interpreter or PR number requires different evidence", () => {
  function digest(forEnv = prEnv, event = pullEvent, testedTree = tree) {
    const result = prepareEvidence(forEnv, event, () => JSON.stringify({ sha: prHead, tree: { sha: testedTree } }));
    assert.match(result.digest, /^sha256:[a-f0-9]{64}$/);
    return result.digest;
  }
  const original = digest();
  const otherBase = { ...pullEvent, pull_request: { ...pullEvent.pull_request, base: { ref: "staging", sha: "1".repeat(40) } } };
  const otherPr = { ...pullEvent, pull_request: { ...pullEvent.pull_request, number: 13 } };
  assert.notEqual(original, digest(prEnv, otherBase));
  assert.notEqual(original, digest(prEnv, pullEvent, "1".repeat(40)));
  assert.notEqual(original, digest({ ...prEnv, PBA_WORKFLOW_SHA: "1".repeat(40) }));
  assert.notEqual(original, digest({ ...prEnv, GITHUB_REF: "refs/pull/13/merge" }, otherPr));
});

test("unsupported, foreign and unbound event payloads do not produce evidence", () => {
  const unexpected = () => assert.fail("No GitHub request expected");
  const fork = {
    ...pullEvent,
    pull_request: { ...pullEvent.pull_request, head: { repo: { full_name: "outside/example" } } },
  };
  assert.deepEqual(prepareEvidence(prEnv, fork, unexpected), {});
  assert.deepEqual(prepareEvidence({ ...prEnv, GITHUB_EVENT_NAME: "push" }, pullEvent, unexpected), {});
  assert.deepEqual(prepareEvidence({ ...queueEnv, GITHUB_SHA: prHead }, queueEvent, unexpected), {});
  assert.deepEqual(prepareEvidence(queueEnv, { ...queueEvent, merge_group: { ...group, base_sha: "1".repeat(40) } }, unexpected), {});
});

test("expired, future, unavailable, malformed and unverifiable evidence returns a cache miss", () => {
  assert.equal(hasFreshEvidence(verifiedAt("2026-12-11T07:59:59Z"), now), false);
  assert.equal(hasFreshEvidence(verifiedAt("2026-12-12T08:00:01Z"), now), false);
  assert.equal(hasFreshEvidence([{ verificationResult: {} }], now), false);
  for (const attestation of [
    () => "installation error",
    () => "[]",
    () => { throw new Error("signature rejected"); },
    () => JSON.stringify(verifiedAt("2026-12-10T07:00:00Z")),
  ]) {
    const lookup = (args: string[]) => args[0] === "api"
      ? JSON.stringify({ sha: queueHead, tree: { sha: tree } })
      : attestation();
    assert.deepEqual(prepareEvidence(queueEnv, queueEvent, lookup, now), {});
  }
  const wrongCommit = () => JSON.stringify({ sha: prHead, tree: { sha: tree } });
  assert.deepEqual(prepareEvidence(queueEnv, queueEvent, wrongCommit, now), {});
});

test("signing authority is limited to the hosted attestation job", () => {
  const workflow = parse(readFileSync(".github/workflows/pipeline-pr-ci-reuse.yml", "utf8"));
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(workflow.jobs.pipeline.permissions, { contents: "read" });
  assert.deepEqual(workflow.jobs.prepare.permissions, { contents: "read", attestations: "read" });
  assert.equal(workflow.jobs.prepare.if, "github.event_name == 'merge_group'");
  assert.equal(workflow.jobs.pipeline.with.use_workflow_pin, true);
  const verify = workflow.jobs.verify;
  assert.deepEqual(verify.permissions, { contents: "read", "id-token": "write", attestations: "write" });
  assert.equal(verify.steps[0].env.PIPELINE_RESULT, "${{ needs.pipeline.result }}");
  assert.match(verify.steps[1].if, /github.event_name == 'pull_request'/);
  assert.match(verify.steps[1].if, /needs.pipeline.outputs.can_attest_pr == 'true'/);
  assert.equal(verify.steps[1].with.repository, "${{ job.workflow_repository }}");
  assert.equal(verify.steps[1].with.ref, "${{ job.workflow_sha }}");
  assert.equal(verify.steps[3].with["predicate-type"], predicateType);
  assert.equal(verify["runs-on"], "ubuntu-slim");
});
