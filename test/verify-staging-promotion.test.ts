import assert from "node:assert/strict";
import { test } from "node:test";

const modulePath = new URL("../.github/actions/verify-staging-promotion/verify.mjs", import.meta.url).href;
const { findVerifiedPromotionRun } = await import(modulePath) as {
  findVerifiedPromotionRun(
    get: (path: string, apiVersion?: string) => Promise<unknown>,
    context: Record<string, unknown>,
  ): Promise<{ runId: number; configHash: string } | undefined>;
};

const repo = { id: 7, full_name: "example/app" };
const source = "a".repeat(40);
const target = "b".repeat(40);
const tree = "c".repeat(40);
const pin = "d".repeat(40);
const configHash = "e".repeat(64);
const pr = {
  number: 12,
  head: { ref: "staging", sha: source, repo },
  base: { ref: "main", repo },
};
const merged = { ...pr, merged_at: "2026-12-12T22:32:47Z", merge_commit_sha: target };
const context = {
  repository: repo.full_name,
  event: "pull_request",
  ref: "refs/pull/12/merge",
  head: target,
  pbaRef: pin,
  workflowRef: "example/app/.github/workflows/ci.yml@refs/pull/12/merge",
  payload: { repository: repo, pull_request: pr },
};
const push = {
  ...context,
  event: "push",
  ref: "refs/heads/main",
  workflowRef: "example/app/.github/workflows/ci.yml@refs/heads/main",
  payload: { repository: repo, ref: "refs/heads/main", after: target },
};
const staging = {
  id: 123,
  run_attempt: 2,
  run_started_at: "2026-12-12T22:30:00Z",
  path: ".github/workflows/ci.yml",
  event: "push",
  head_branch: "staging",
  head_sha: source,
  repository: repo,
  head_repository: repo,
  status: "completed",
  conclusion: "success",
  head_commit: { id: source, tree_id: tree },
  referenced_workflows: [{ path: "AGY-LLC/PipelineByAlex/.github/workflows/pipeline.yml@" + pin, sha: pin }],
};
const verify = {
  name: "ci / verify", status: "completed", conclusion: "success", head_sha: source,
  id: 333, run_id: 123, run_attempt: 2,
  started_at: "2026-12-12T22:31:00Z", completed_at: "2026-12-12T22:31:10Z",
  check_run_url: "https://api.github.com/repos/example/app/check-runs/333",
};
const deploy = { ...verify, name: "ci / deploy", id: 444 };
const originalVerify = {
  ...verify, id: 332, run_attempt: 1,
  started_at: "2026-12-12T22:20:00Z", completed_at: "2026-12-12T22:20:10Z",
  check_run_url: "https://api.github.com/repos/example/app/check-runs/332",
  steps: [{
    name: "Record verified staging configuration", number: 5, status: "completed", conclusion: "success",
    started_at: "2026-12-12T22:20:05Z", completed_at: "2026-12-12T22:20:06Z",
  }],
};
const carriedVerify = {
  ...originalVerify, id: verify.id, run_attempt: verify.run_attempt, check_run_url: verify.check_run_url,
};
const annotation = {
  title: "PBA staging CI configuration", message: configHash, annotation_level: "notice",
};

function api({
  pulls = [merged], runs = [staging], jobs = [verify, deploy], annotations = [annotation],
  commit = { sha: target, tree: { sha: tree } },
  history = { total_count: 0, jobs: [] }, originalAnnotations = [annotation],
}: {
  pulls?: unknown[]; runs?: unknown[]; jobs?: unknown[]; annotations?: unknown[];
  commit?: { sha: string; tree: { sha: string } };
  history?: { total_count: number; jobs: unknown[] }; originalAnnotations?: unknown[];
} = {}) {
  const visited: string[] = [];
  const get = async (path: string, apiVersion?: string) => {
    visited.push(path);
    if (path.endsWith("/commits/" + target + "/pulls?per_page=100")) {
      assert.equal(apiVersion, "2022-11-28", "This REST version retains merge_commit_sha");
      return pulls;
    }
    assert.equal(apiVersion, undefined, "Other lookups use the default REST version");
    if (path.endsWith("/git/commits/" + target)) return commit;
    if (path.includes("/actions/workflows/ci.yml/runs?")) return { workflow_runs: runs };
    if (/\/actions\/runs\/123\/attempts\/[1-9]\d*\/jobs\?per_page=100$/.test(path)) return { jobs };
    if (path.endsWith("/actions/runs/123/jobs?filter=all&per_page=100")) return history;
    if (path.endsWith("/check-runs/333/annotations?per_page=100")) return annotations;
    if (path.endsWith("/check-runs/332/annotations?per_page=100")) return originalAnnotations;
    throw new Error("Unexpected lookup " + path);
  };
  return { get, visited };
}

test("a promotion PR resolves the tested merge tree and the exact staging attempt", async () => {
  const { get, visited } = api();
  assert.deepEqual(await findVerifiedPromotionRun(get, context), { runId: 123, configHash });
  assert.match(visited[0]!, /\/git\/commits\/b{40}$/);
  assert.match(visited[1]!, /head_sha=a{40}&event=push&branch=staging/);
  assert.match(visited[2]!, /runs\/123\/attempts\/2\/jobs/);
  assert.match(visited[3]!, /check-runs\/333\/annotations/);
});

test("a main push needs a single merged promotion PR for the exact pushed commit", async () => {
  assert.deepEqual(await findVerifiedPromotionRun(api().get, push), { runId: 123, configHash });
  for (const pulls of [
    [], [merged, merged], [{ ...merged, merged_at: null }],
    [{ ...merged, merge_commit_sha: source }],
    [{ ...merged, head: { ...merged.head, ref: "feature" } }],
  ]) {
    const { get, visited } = api({ pulls });
    assert.equal(await findVerifiedPromotionRun(get, push), undefined);
    assert.equal(visited.length, 1);
  }
});

test("ignores forked and non-promotion events before looking up evidence", async () => {
  for (const other of [
    { ...context, event: "merge_group" },
    { ...context, ref: "refs/pull/13/merge" },
    { ...context, payload: { ...context.payload, pull_request: { ...pr, head: { ...pr.head, repo: { id: 8 } } } } },
    { ...context, payload: { ...context.payload, pull_request: { ...pr, base: { ...pr.base, ref: "staging" } } } },
    { ...push, ref: "refs/heads/staging" },
    { ...push, payload: { ...push.payload, forced: true } },
    { ...push, pbaRef: "v1" },
  ]) {
    const { get, visited } = api();
    assert.equal(await findVerifiedPromotionRun(get, other), undefined);
    assert.deepEqual(visited, []);
  }
});

test("falls back for different merge trees, workflow pins, and newer incomplete staging CI", async () => {
  for (const options of [
    { commit: { sha: target, tree: { sha: source } } },
    { runs: [{ ...staging, referenced_workflows: [{ ...staging.referenced_workflows[0], sha: target }] }] },
    { runs: [{ ...staging, event: "workflow_dispatch" }] },
    { runs: [{ ...staging, head_repository: { id: 8 } }] },
    { runs: [{ ...staging, status: "in_progress" }, staging] },
    { runs: [{ ...staging, conclusion: "failure" }, staging] },
  ]) {
    assert.equal(await findVerifiedPromotionRun(api(options).get, context), undefined);
  }
});

test("requires both successful staging jobs and a single configuration from the verification check", async () => {
  for (const options of [
    { jobs: [verify] },
    { jobs: [deploy] },
    { jobs: [verify, { ...deploy, conclusion: "skipped" }] },
    { jobs: [verify, { ...deploy, head_sha: target }] },
    { jobs: [verify, verify, deploy] },
    { annotations: [] },
    { annotations: [annotation, annotation] },
    { annotations: [{ ...annotation, message: "not a hash" }] },
  ]) {
    assert.equal(await findVerifiedPromotionRun(api(options).get, context), undefined);
  }
});


const rerun = {
  jobs: [carriedVerify, deploy],
  annotations: [],
  history: { total_count: 3, jobs: [originalVerify, carriedVerify, deploy] },
};

test("reuses the original verification proof carried into a successful deployment rerun", async () => {
  const { get, visited } = api(rerun);
  assert.deepEqual(await findVerifiedPromotionRun(get, push), { runId: 123, configHash });
  assert.match(visited.at(-2)!, /\/jobs\?filter=all/);
  assert.match(visited.at(-1)!, /\/check-runs\/332\/annotations/);
});

test("follows the same verification execution across multiple deployment reruns", async () => {
  const thirdVerify = { ...carriedVerify, run_attempt: 3 };
  const thirdDeploy = { ...deploy, run_attempt: 3 };
  const { get } = api({
    ...rerun,
    runs: [{ ...staging, run_attempt: 3 }],
    jobs: [thirdVerify, thirdDeploy],
    history: { total_count: 4, jobs: [thirdVerify, carriedVerify, originalVerify, thirdDeploy] },
  });
  assert.deepEqual(await findVerifiedPromotionRun(get, push), { runId: 123, configHash });
});

test("does not look for earlier proof after a fresh verification or malformed current proof", async () => {
  for (const options of [
    { jobs: [verify, deploy] },
    { annotations: [{ ...annotation, message: "invalid" }] },
    { annotations: [annotation, annotation] },
    { jobs: [carriedVerify, { ...deploy, conclusion: "skipped" }] },
  ]) {
    const { get, visited } = api({ ...rerun, ...options });
    assert.equal(await findVerifiedPromotionRun(get, push), undefined);
    assert.equal(visited.some((path) => path.includes("filter=all")), false);
  }
});

test("requires a unique identical earlier execution of the same run and staged commit", async () => {
  for (const previous of [
    [],
    [{ ...originalVerify, run_id: 124 }],
    [{ ...originalVerify, head_sha: target }],
    [{ ...originalVerify, conclusion: "skipped" }],
    [{ ...originalVerify, steps: [{ ...originalVerify.steps[0], conclusion: "failure" }] }],
    [originalVerify, { ...originalVerify, id: 331 }],
  ]) {
    const jobs = [...previous, carriedVerify, deploy];
    const { get } = api({ ...rerun, history: { total_count: jobs.length, jobs } });
    assert.equal(await findVerifiedPromotionRun(get, push), undefined);
  }
});

test("falls back when the earlier proof is absent or job history is incomplete or advanced", async () => {
  for (const options of [
    { originalAnnotations: [] },
    { history: { ...rerun.history, total_count: 100 } },
    { history: { total_count: 4, jobs: [...rerun.history.jobs, { ...deploy, run_attempt: 3 }] } },
  ]) {
    const { get } = api({ ...rerun, ...options });
    assert.equal(await findVerifiedPromotionRun(get, push), undefined);
  }
});
