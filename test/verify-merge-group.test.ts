import assert from "node:assert/strict";
import { test } from "node:test";

const modulePath = new URL("../.github/actions/verify-merge-group/verify.mjs", import.meta.url).href;
const { findVerifiedRun } = await import(modulePath) as {
  findVerifiedRun(
    get: (path: string) => Promise<unknown>,
    context: typeof evidence,
  ): Promise<number | undefined>;
};

const head = "a".repeat(40);
const before = "b".repeat(40);
const pbaRef = "c".repeat(40);
const evidence = {
  repository: "example/app",
  workflowRef: "example/app/.github/workflows/ci.yml@refs/heads/staging",
  head,
  before,
  pbaRef,
};
const proof = {
  id: 12345,
  run_attempt: 2,
  path: ".github/workflows/ci.yml",
  event: "merge_group",
  status: "completed",
  conclusion: "success",
  head_sha: head,
  repository: { full_name: evidence.repository },
  head_repository: { full_name: evidence.repository },
  head_branch: `gh-readonly-queue/staging/pr-42-${before}`,
  referenced_workflows: [{
    path: `AGY-LLC/PipelineByAlex/.github/workflows/pipeline.yml@${pbaRef}`,
    sha: pbaRef,
  }],
};
const verifier = { name: "ci / verify", status: "completed", conclusion: "success", head_sha: head };

function responses(run: unknown, jobs: unknown[], paths?: string[]) {
  return async (path: string) => {
    paths?.push(path);
    return path.includes("/workflows/") ? { workflow_runs: [run] } : { jobs };
  };
}

test("requires a successful aggregate check on the exact queue run attempt", async () => {
  const paths: string[] = [];
  assert.equal(await findVerifiedRun(responses(proof, [verifier], paths), evidence), proof.id);
  assert.equal(paths.length, 2);
  assert.match(paths[0]!, new RegExp(`/workflows/ci.yml/runs\\?head_sha=${head}&event=merge_group`));
  assert.match(paths[1]!, /\/runs\/12345\/attempts\/2\/jobs/);
});

test("rejects mismatched commit, queue base, repository, workflow revision and event", async () => {
  for (const override of [
    { head_sha: before },
    { head_branch: `gh-readonly-queue/staging/pr-42-${head}` },
    { head_branch: `gh-readonly-queue/main/pr-42-${before}` },
    { head_repository: { full_name: "example/fork" } },
    { path: ".github/workflows/other.yml" },
    { event: "push" },
    { conclusion: "cancelled" },
    { referenced_workflows: [{ ...proof.referenced_workflows[0], sha: before }] },
  ]) {
    const paths: string[] = [];
    assert.equal(await findVerifiedRun(responses({ ...proof, ...override }, [verifier], paths), evidence), undefined);
    assert.equal(paths.length, 1);
  }
});

test("rejects runs with missing, skipped, failing or ambiguous aggregate checks", async () => {
  for (const jobs of [
    [],
    [{ ...verifier, conclusion: "skipped" }],
    [{ ...verifier, conclusion: "failure" }],
    [{ ...verifier, head_sha: before }],
    [verifier, { ...verifier }],
  ]) {
    assert.equal(await findVerifiedRun(responses(proof, jobs), evidence), undefined);
  }
});
