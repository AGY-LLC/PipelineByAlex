import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const sha = /^[0-9a-f]{40}$/;
const id = (value) => Number.isSafeInteger(value) && value > 0;

export async function findVerifiedRun(get, { repository, workflowRef, head, before, pbaRef }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? "") ||
      !sha.test(head ?? "") || !sha.test(before ?? "") || !sha.test(pbaRef ?? "") ||
      before === "0".repeat(40) || before === head) return;

  const workflowPath = workflowRef?.slice(repository.length + 1, workflowRef.lastIndexOf("@"));
  if (!workflowRef?.startsWith(`${repository}/`) ||
      !/^\.github\/workflows\/[\w.-]+\.ya?ml$/.test(workflowPath ?? "")) return;

  const workflowName = workflowPath.split("/").at(-1);
  const workflowRefPath = `agy-llc/pipelinebyalex/.github/workflows/pipeline.yml@${pbaRef}`;
  const root = `/repos/${repository}/actions`;
  const query = new URLSearchParams({ head_sha: head, event: "merge_group", status: "success", per_page: "10" });
  const { workflow_runs: runs } = await get(`${root}/workflows/${workflowName}/runs?${query}`);
  const candidate = runs?.find((run) =>
    id(run.id) && id(run.run_attempt) &&
    run.path === workflowPath && run.event === "merge_group" &&
    run.status === "completed" && run.conclusion === "success" &&
    run.head_sha === head &&
    run.repository?.full_name?.toLowerCase() === repository.toLowerCase() &&
    run.head_repository?.full_name?.toLowerCase() === repository.toLowerCase() &&
    run.head_branch?.startsWith("gh-readonly-queue/staging/") &&
    run.head_branch.endsWith(`-${before}`) &&
    run.referenced_workflows?.some((workflow) =>
      workflow.path?.toLowerCase() === workflowRefPath && workflow.sha === pbaRef),
  );
  if (!candidate) return;

  const { jobs } = await get(`${root}/runs/${candidate.id}/attempts/${candidate.run_attempt}/jobs?per_page=100`);
  const verify = jobs?.filter((job) => job.name === "ci / verify");
  if (verify?.length === 1 && verify[0].status === "completed" && verify[0].conclusion === "success" &&
      verify[0].head_sha === head) {
    return candidate.id;
  }
}

async function main() {
  if (process.env.GITHUB_EVENT_NAME !== "push" || process.env.GITHUB_REF !== "refs/heads/staging") return;

  try {
    const payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
    const get = async (path) => {
      const response = await fetch(`${process.env.GITHUB_API_URL}${path}`, {
        headers: {
          Authorization: `Bearer ${process.env.GH_TOKEN}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2026-03-10",
        },
        signal: AbortSignal.timeout(6000),
        redirect: "error",
      });
      if (!response.ok) throw new Error(`GitHub Actions returned HTTP ${response.status}`);
      return response.json();
    };
    const run = await findVerifiedRun(get, {
      repository: process.env.GITHUB_REPOSITORY,
      workflowRef: process.env.GITHUB_WORKFLOW_REF,
      head: process.env.GITHUB_SHA,
      before: payload.before,
      pbaRef: process.env.PBA_REF,
    });
    if (run) {
      appendFileSync(process.env.GITHUB_OUTPUT, `run_id=${run}\n`);
      console.log(`Verified merge-group CI: ${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${run}`);
      return;
    }
  } catch (error) {
    console.log(`Merge-group evidence unavailable (${error.name}).`);
  }
  console.log("Running the full staging checks.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
