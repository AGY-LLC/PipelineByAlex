import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { github, isSha } from "./pr-ci-evidence.mjs";

const repository = "agy-llc/nisatsu";
const staging = "refs/heads/staging";
const seedFile = "ai-verification-seed.yml";
export const predicateType = "https://github.com/AGY-LLC/PipelineByAlex/ci/nisatsu-ai-inputs/v1";
const signer = String.raw`^https://github\.com/(?i:AGY-LLC/nisatsu)/\.github/workflows/ai-verification-seed\.yml@refs/heads/staging$`;

function scope(env, event) {
  const head = env.GITHUB_SHA;
  const repo = event.repository;
  if (env.GITHUB_REPOSITORY?.toLowerCase() !== repository ||
      repo?.full_name?.toLowerCase() !== repository ||
      !Number.isSafeInteger(repo.id) || repo.id <= 0 || !isSha(head)) return;
  if (env.GITHUB_EVENT_NAME === "push" && env.GITHUB_REF === staging &&
      event.ref === staging && event.after === head && !event.deleted) {
    return { head, issue: true };
  }
  const pull = event.pull_request;
  if (env.GITHUB_EVENT_NAME === "pull_request" && pull?.base?.ref === "staging" &&
      pull.base.repo?.id === repo.id && pull.head?.repo?.id === repo.id &&
      pull.user?.login !== "dependabot[bot]" && Number.isSafeInteger(pull.number) && pull.number > 0 &&
      env.GITHUB_REF === "refs/pull/" + pull.number + "/merge") {
    return { head, issue: false };
  }
}

function tree(run, sha) {
  const result = JSON.parse(run(["api", "/repos/" + repository + "/git/trees/" + sha]));
  if (result.sha !== sha || result.truncated !== false || !Array.isArray(result.tree)) {
    throw new Error("Incomplete Git tree");
  }
  return result.tree;
}

function object(entries, path, type, modes, optional = false) {
  const matches = entries.filter((item) => item.path === path);
  if (optional && matches.length === 0) return null;
  const [entry] = matches;
  if (matches.length !== 1 || entry.type !== type || !modes.includes(entry.mode) || !isSha(entry.sha)) {
    throw new Error("Unexpected Git object for " + path);
  }
  return entry.sha;
}

const directory = (entries, path) => object(entries, path, "tree", ["040000"]);
const file = (entries, path, optional = false) => object(entries, path, "blob", ["100644", "100755"], optional);

function subject(run, head) {
  const root = tree(run, head);
  const ai = directory(root, "ai-service");
  const scripts = tree(run, directory(root, "scripts"));
  const githubDir = tree(run, directory(root, ".github"));
  const workflows = tree(run, directory(githubDir, "workflows"));
  // Ancestor attributes can affect the checked-out bytes even when the file's
  // blob stays the same. Attributes below ai-service are covered by its tree.
  return JSON.stringify({
    version: 1,
    repository,
    ai,
    command: file(scripts, "ci-ai-verification.sh"),
    rootAttributes: file(root, ".gitattributes", true),
    scriptAttributes: file(scripts, ".gitattributes", true),
    seedWorkflow: file(workflows, seedFile),
  }) + "\n";
}

export function prepareAiEvidence(env, event, run = github) {
  const context = scope(env, event);
  if (!context) return {};
  try {
    const receipt = subject(run, context.head);
    if (context.issue) {
      return { digest: "sha256:" + createHash("sha256").update(receipt).digest("hex") };
    }
    const temp = mkdtempSync(join(tmpdir(), "nisatsu-ai-ci-"));
    try {
      const artifact = join(temp, "inputs.json");
      writeFileSync(artifact, receipt, { flag: "wx" });
      run([
        "attestation", "verify", artifact, "--repo", repository,
        "--cert-identity-regex", signer, "--predicate-type", predicateType,
        "--deny-self-hosted-runners", "--limit", "10",
      ]);
      return { verified_head: context.head };
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  } catch {
    return {};
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const result = prepareAiEvidence(process.env, event);
  for (const [name, value] of Object.entries(result)) {
    appendFileSync(process.env.GITHUB_OUTPUT, name + "=" + value + "\n");
  }
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    console.log(result.verified_head
      ? "Protected staging verified these AI build and test inputs."
      : "No matching staging AI evidence. Running the AI build and tests.");
  }
}
