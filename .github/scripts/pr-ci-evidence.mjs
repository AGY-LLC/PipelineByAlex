import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const predicateType = "https://github.com/AGY-LLC/PipelineByAlex/ci/pr-tree/v1";
const signerIdentity = String.raw`^https://github\.com/(?i:AGY-LLC/PipelineByAlex)/\.github/workflows/(pipeline-pr-ci-reuse|pipeline-pr-ci-with-runner-fallback)\.yml@`;
export const isSha = (value) => typeof value === "string" && /^(?!0{40}$)[a-f0-9]{40}$/.test(value);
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

export function hasFreshEvidence(results, now) {
  return Array.isArray(results) && results.some((entry) => {
    const timestamps = entry?.verificationResult?.verifiedTimestamps;
    return Array.isArray(timestamps) && timestamps.some((entry) => {
      const age = now - Date.parse(entry?.timestamp);
      return age >= 0 && age <= maximumAge;
    });
  });
}

export function github(args) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GH_HOST: "github.com", GH_PROMPT_DISABLED: "1" },
  });
}

export function prepareEvidence(env, event, run = github, now = Date.now()) {
  const scope = receiptScope(env, event);
  if (!scope) return {};
  try {
    const path = "/repos/" + scope.repo + "/git/commits/" + scope.head;
    const commit = JSON.parse(run(["api", path]));
    const tree = commit.tree?.sha;
    if (commit.sha !== scope.head || !isSha(tree)) return {};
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
      return hasFreshEvidence(findings, now) ? { verified_tree: tree } : {};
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
  if (process.env.GITHUB_EVENT_NAME === "merge_group") {
    console.log(result.verified_tree
      ? "Verified recent PR CI for this source tree and base."
      : "No matching PR CI evidence. Running the full checks.");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
