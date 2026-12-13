import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const predicateType = "https://github.com/AGY-LLC/PipelineByAlex/ci/pr-tree/v1";
const signerIdentity = String.raw`^https://github\.com/(?i:AGY-LLC/PipelineByAlex)/\.github/workflows/(pipeline-pr-ci-reuse|pipeline-pr-ci-with-runner-fallback)\.yml@`;
const isSha = (value) => typeof value === "string" && /^(?!0{40}$)[a-f0-9]{40}$/.test(value);
const maximumAge = 24 * 60 * 60 * 1000;

export function receiptScope(env, event) {
  const repo = env.GITHUB_REPOSITORY?.toLowerCase();
  const head = env.GITHUB_SHA;
  const pipeline = env.PBA_WORKFLOW_SHA;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "") ||
      event.repository?.full_name?.toLowerCase() !== repo ||
      !isSha(head) || !isSha(pipeline)) return;

  const pull = event.pull_request;
  const group = event.merge_group;
  if (env.GITHUB_EVENT_NAME === "pull_request" && pull) {
    const pr = pull.number;
    const base = pull.base?.sha;
    const target = pull.base?.ref;
    const source = pull.head?.sha;
    const sourceRef = "refs/pull/" + pr + "/merge";
    if (!Number.isSafeInteger(pr) || pr <= 0 || !isSha(base) || !isSha(source) || !target ||
        env.GITHUB_REF !== sourceRef ||
        pull.head?.repo?.full_name?.toLowerCase() !== repo) return;
    return { repo, head, pipeline, base, target, sourceRef, source, issue: true };
  }

  if (env.GITHUB_EVENT_NAME === "merge_group" && group) {
    const base = group.base_sha;
    const target = group.base_ref?.replace(/^refs\/heads\//, "");
    const prefix = "refs/heads/gh-readonly-queue/" + target + "/";
    if (!isSha(base) || !target || group.base_ref !== "refs/heads/" + target ||
        group.head_sha !== head || group.head_ref !== env.GITHUB_REF ||
        !group.head_ref?.startsWith(prefix)) return;

    const suffix = group.head_ref.slice(prefix.length);
    const match = /^pr-([1-9][0-9]*)-([a-f0-9]{40})$/.exec(suffix);
    if (!match || match[2] !== base) return;
    return { repo, head, pipeline, base, target, sourceRef: "refs/pull/" + match[1] + "/merge", issue: false };
  }
}

export function subject(scope, tree) {
  const { repo, pipeline, base, target, sourceRef } = scope;
  return JSON.stringify({ version: 1, repo, pipeline, base, target, sourceRef, tree }) + "\n";
}

export function hasFreshEvidence(results, now, { earliest = 0, latest = now } = {}) {
  return Array.isArray(results) && results.some((entry) => {
    const timestamps = entry?.verificationResult?.verifiedTimestamps;
    return Array.isArray(timestamps) && timestamps.some((entry) => {
      const timestamp = Date.parse(entry?.timestamp);
      const age = now - timestamp;
      return age >= 0 && age <= maximumAge && timestamp >= earliest && timestamp <= latest;
    });
  });
}

function priorStagingPRRun(env, pull, repo, repoId, run) {
  const suffix = "@refs/heads/staging";
  const workflowRef = env.GITHUB_WORKFLOW_REF;
  if (!workflowRef?.toLowerCase().startsWith(repo + "/") || !workflowRef.endsWith(suffix)) return;
  const path = workflowRef.slice(repo.length + 1, -suffix.length);
  if (!/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(path)) return;

  const mergedAt = Date.parse(pull.merged_at);
  const filename = path.split("/").at(-1);
  const query = new URLSearchParams({ event: "pull_request", branch: pull.head.ref, head_sha: pull.head.sha, per_page: "100" });
  const prefix = "/repos/" + repo + "/actions/workflows/" + filename + "/runs?";
  const { total_count, workflow_runs: runs } = JSON.parse(run(["api", prefix + query]));
  if (!Array.isArray(runs) || total_count !== runs.length ||
      !runs.every((item) => Number.isSafeInteger(item.run_number) && Number.isFinite(Date.parse(item.created_at)))) return;

  const [latest] = runs.filter((item) =>
    item.event === "pull_request" && item.path === path && item.head_sha === pull.head.sha &&
    item.head_branch === pull.head.ref && item.repository?.id === repoId && item.head_repository?.id === repoId &&
    Date.parse(item.created_at) <= mergedAt,
  ).sort((a, b) => b.run_number - a.run_number);
  const workflow = /^agy-llc\/pipelinebyalex\/\.github\/workflows\/pipeline-pr-ci-(reuse|with-runner-fallback)\.yml@/;
  if (latest?.status !== "completed" || latest.conclusion !== "success" || latest.run_attempt !== 1 ||
      !(Date.parse(latest.updated_at) <= mergedAt) || !latest.referenced_workflows?.some((item) =>
        item.sha === env.PBA_WORKFLOW_SHA && workflow.test(item.path?.toLowerCase()) &&
        item.path.endsWith("@" + env.PBA_WORKFLOW_SHA),
      )) return;

  return { earliest: Date.parse(latest.created_at), latest: mergedAt };
}

function stagedPullScope(env, event, commit, run, now) {
  const repo = env.GITHUB_REPOSITORY?.toLowerCase();
  const repoId = event.repository?.id;
  const { before: base, after: head } = event;
  if (env.GITHUB_REF !== "refs/heads/staging" || event.ref !== env.GITHUB_REF ||
      event.created !== false || event.deleted !== false || event.forced !== false ||
      !isSha(base) || base === head || head !== env.GITHUB_SHA ||
      !Number.isSafeInteger(repoId) || repoId <= 0) return;

  const parents = commit.parents;
  if (parents?.[0]?.sha !== base || parents.length > 2) return;
  const related = JSON.parse(run(["api", "/repos/" + repo + "/commits/" + head + "/pulls?per_page=100"]));
  if (!Array.isArray(related) || related.length >= 100) return;

  const pulls = related.filter((pull) =>
    pull.state === "closed" && pull.merge_commit_sha === head && pull.base?.ref === "staging" &&
    pull.base.repo?.id === repoId && pull.head?.repo?.id === repoId && isSha(pull.head.sha) &&
    typeof pull.head.ref === "string" && pull.head.ref.length > 0 &&
    Number.isSafeInteger(pull.number) && pull.number > 0 &&
    Number.isFinite(Date.parse(pull.merged_at)) && Date.parse(pull.merged_at) <= now,
  );
  if (pulls.length !== 1 || (parents.length === 2 && parents[1]?.sha !== pulls[0].head.sha)) return;
  const [pull] = pulls;
  const window = priorStagingPRRun(env, pull, repo, repoId, run);
  if (!window) return;
  return {
    repo, base, target: "staging", sourceRef: "refs/pull/" + pull.number + "/merge",
    pipeline: env.PBA_WORKFLOW_SHA, ...window,
  };
}

function github(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" },
  });
}

export function prepareEvidence(env, event, run = github, now = Date.now()) {
  let scope = receiptScope(env, event);
  const stagingPush = env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF === "refs/heads/staging" &&
    event.ref === env.GITHUB_REF && event.after === env.GITHUB_SHA &&
    event.created === false && event.deleted === false && event.forced === false;
  if (!scope && !stagingPush) return {};
  const repository = env.GITHUB_REPOSITORY?.toLowerCase();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") ||
      event.repository?.full_name?.toLowerCase() !== repository ||
      !isSha(env.GITHUB_SHA) || !isSha(env.PBA_WORKFLOW_SHA)) return {};
  try {
    const path = "/repos/" + repository + "/git/commits/" + env.GITHUB_SHA;
    const commit = JSON.parse(run(["api", path]));
    const tree = commit.tree?.sha;
    if (commit.sha !== env.GITHUB_SHA || !isSha(tree)) return {};
    if (stagingPush) scope = stagedPullScope(env, event, commit, run, now);
    if (!scope) return {};
    const receipt = subject(scope, tree);
    if (scope.issue) {
      const parents = commit.parents;
      if (parents?.length !== 2 || parents[0]?.sha !== scope.base || parents[1]?.sha !== scope.source) return {};
      return { digest: "sha256:" + createHash("sha256").update(receipt).digest("hex") };
    }

    const temp = mkdtempSync(join(tmpdir(), "pba-pr-ci-"));
    try {
      const artifact = join(temp, "receipt.json");
      writeFileSync(artifact, receipt, { flag: "wx" });
      const findings = JSON.parse(run([
        "attestation", "verify", artifact, "--repo", scope.repo,
        "--cert-identity-regex", signerIdentity + scope.pipeline + "$",
        "--signer-digest", scope.pipeline,
        "--source-ref", scope.sourceRef, "--predicate-type", predicateType,
        "--deny-self-hosted-runners", "--limit", "10", "--format", "json",
      ]));
      return hasFreshEvidence(findings, now, scope) ? { verified_tree: tree } : {};
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  } catch {
    return {};
  }
}

function main() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const result = prepareEvidence(process.env, event);
  for (const [name, value] of Object.entries(result)) {
    appendFileSync(process.env.GITHUB_OUTPUT, name + "=" + value + "\n");
  }
  if (["merge_group", "push"].includes(process.env.GITHUB_EVENT_NAME)) {
    console.log(result.verified_tree
      ? "Verified recent PR CI for this source tree and base."
      : "No matching PR CI evidence. Running the full checks.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
