import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const sha = /^[0-9a-f]{40}$/;
const validId = (value) => Number.isSafeInteger(value) && value > 0;

function isPromotion(pr, repositoryId) {
  return pr?.head?.ref === "staging" && pr.head.repo?.id === repositoryId &&
    pr.base?.ref === "main" && pr.base.repo?.id === repositoryId && sha.test(pr.head.sha ?? "");
}

async function stagingHead(get, root, { event, ref, head, payload }, repositoryId) {
  if (event === "pull_request") {
    const pr = payload.pull_request;
    if (validId(pr?.number) && ref === "refs/pull/" + pr.number + "/merge" && isPromotion(pr, repositoryId)) {
      return pr.head.sha;
    }
  }
  if (event === "push" && ref === "refs/heads/main" && payload.ref === ref && payload.after === head &&
      !payload.created && !payload.deleted && !payload.forced) {
    // GitHub REST 2026-03-10 removed merge_commit_sha from pull request responses.
    const pulls = await get(root + "/commits/" + head + "/pulls?per_page=100", "2022-11-28");
    const promotions = pulls.filter((pr) =>
      pr.merged_at && pr.merge_commit_sha === head && isPromotion(pr, repositoryId),
    );
    if (promotions.length === 1) return promotions[0].head.sha;
  }
}

function successfulJob(jobs, name, source) {
  const matches = jobs.filter((job) => job.name === name);
  const [job] = matches;
  if (matches.length === 1 && job.head_sha === source && job.status === "completed" &&
      job.conclusion === "success") return job;
}

export async function findVerifiedPromotionRun(get, context) {
  const { repository, workflowRef, head, pbaRef, payload } = context;
  const repositoryId = payload.repository?.id;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") || !validId(repositoryId) ||
      payload.repository.full_name?.toLowerCase() !== repository.toLowerCase() ||
      !sha.test(head ?? "") || !sha.test(pbaRef ?? "")) return;

  const workflowPath = workflowRef?.slice(repository.length + 1, workflowRef.lastIndexOf("@"));
  if (!workflowRef?.toLowerCase().startsWith(repository.toLowerCase() + "/") ||
      !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(workflowPath ?? "")) return;

  const root = "/repos/" + repository;
  const source = await stagingHead(get, root, context, repositoryId);
  if (!source) return;

  // On a PR, GitHub sets GITHUB_SHA to the proposed merge, which may include
  // changes from main. Only the resolved merge tree is eligible.
  const target = await get(root + "/git/commits/" + head);
  const tree = target.tree?.sha;
  if (target.sha !== head || !sha.test(tree ?? "")) return;

  const workflowName = workflowPath.split("/").at(-1);
  const query = new URLSearchParams({ head_sha: source, event: "push", branch: "staging", per_page: "10" });
  const { workflow_runs: runs } = await get(root + "/actions/workflows/" + workflowName + "/runs?" + query);
  const candidate = runs.find((run) =>
    run.path === workflowPath && run.event === "push" && run.head_branch === "staging" &&
    run.head_sha === source && run.repository?.id === repositoryId && run.head_repository?.id === repositoryId,
  );
  // Use the latest matching run and attempt. A new unsuccessful run should
  // fall back to full CI even when an older attempt passed.
  const pipeline = "agy-llc/pipelinebyalex/.github/workflows/pipeline.yml@" + pbaRef;
  if (!candidate || !validId(candidate.id) || !validId(candidate.run_attempt) ||
      candidate.status !== "completed" || candidate.conclusion !== "success" ||
      candidate.head_commit?.id !== source || candidate.head_commit.tree_id !== tree ||
      !candidate.referenced_workflows?.some((workflow) =>
        workflow.path?.toLowerCase() === pipeline && workflow.sha === pbaRef,
      )) return;

  const { jobs } = await get(
    root + "/actions/runs/" + candidate.id + "/attempts/" + candidate.run_attempt + "/jobs?per_page=100",
  );
  const verify = successfulJob(jobs, "ci / verify", source);
  if (!verify || !successfulJob(jobs, "ci / deploy", source)) return;

  const checkId = verify.check_run_url?.match(/\/check-runs\/([1-9][0-9]*)$/)?.[1];
  if (!checkId) return;
  const annotations = await get(root + "/check-runs/" + checkId + "/annotations?per_page=100");
  const proofs = annotations.filter((item) => item.title === "PBA staging CI configuration");
  if (proofs.length === 1 && proofs[0].annotation_level === "notice" &&
      /^[0-9a-f]{64}$/.test(proofs[0].message ?? "")) {
    return { runId: candidate.id, configHash: proofs[0].message };
  }
}

async function main() {
  const { GITHUB_REPOSITORY, GITHUB_WORKFLOW_REF, GITHUB_SHA, GITHUB_EVENT_NAME, GITHUB_REF,
    GITHUB_EVENT_PATH, GITHUB_API_URL, GITHUB_OUTPUT, GITHUB_SERVER_URL, GH_TOKEN, PBA_REF } = process.env;
  try {
    const payload = JSON.parse(readFileSync(GITHUB_EVENT_PATH, "utf8"));
    const get = async (path, apiVersion = "2026-03-10") => {
      const response = await fetch(GITHUB_API_URL + path, {
        headers: {
          Authorization: "Bearer " + GH_TOKEN,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": apiVersion,
        },
        signal: AbortSignal.timeout(6000),
        redirect: "error",
      });
      if (!response.ok) throw new Error("GitHub API returned HTTP " + response.status);
      return response.json();
    };
    const run = await findVerifiedPromotionRun(get, {
      repository: GITHUB_REPOSITORY,
      workflowRef: GITHUB_WORKFLOW_REF,
      head: GITHUB_SHA,
      event: GITHUB_EVENT_NAME,
      ref: GITHUB_REF,
      payload,
      pbaRef: PBA_REF,
    });
    if (run) {
      appendFileSync(GITHUB_OUTPUT, "evidence=" + run.runId + ":" + run.configHash + "\n");
      console.log("Verified staging CI and deployment: " + GITHUB_SERVER_URL + "/" + GITHUB_REPOSITORY + "/actions/runs/" + run.runId);
      return;
    }
  } catch (error) {
    console.log("Staging evidence unavailable (" + error.name + ").");
  }
  console.log("Running the full promotion checks.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
