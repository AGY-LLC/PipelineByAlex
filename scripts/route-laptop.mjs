import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const label = "pba-ci";
const workStep = "Run PBA check";
const pnpmSetupSteps = new Set(["Setup pnpm", "Verify laptop pnpm"]);

export async function routeLaptop({
  request, ref, context, signal, now = Date.now, pause = delay,
  pickupMs = 55_000, completionMs = 270_000, observationMs = Infinity,
  stopAfterPickup = false, laptopSlots = 0, attempt, log = () => {},
}) {
  if (!Number.isSafeInteger(laptopSlots) || laptopSlots < 0) {
    throw new Error("laptop_slots must be a nonnegative integer.");
  }
  const fallback = (reason) => ({ outcome: "fallback", reason });
  const started = attempt?.startedAt ?? now();
  let runId;
  let leaveRunning = false;
  let queueHasCapacity = false;
  try {
    if (attempt) {
      if (!Number.isSafeInteger(attempt.runId) || attempt.runId < 1 ||
          !Number.isSafeInteger(attempt.startedAt) || attempt.startedAt < 0) {
        return fallback("The saved laptop attempt is invalid.");
      }
      runId = attempt.runId;
    } else {
      const response = await request("POST", "workflows/ci.yml/dispatches", {
        ref, inputs: { pba_laptop_context: JSON.stringify(context) },
      }, signal);
      runId = response?.workflow_run_id;
      if (!Number.isSafeInteger(runId) || runId < 1) {
        return fallback("GitHub did not return a laptop attempt ID.");
      }
      log("Laptop attempt " + runId);
    }
    const deadline = Math.min(started + completionMs, now() + observationMs);
    while (!signal?.aborted) {
      // A final read can see verification that completed after the last poll.
      const finalObservation = now() >= deadline;
      let jobs = [];
      try {
        const response = await request("GET", "runs/" + runId + "/attempts/1/jobs?per_page=100", undefined, signal);
        jobs = response.jobs;
      } catch {
        // An attempt may exist before its jobs become readable.
      }
      const poolJobs = jobs.filter((job) => job.labels?.includes(label));
      const badStep = poolJobs.find((job) => job.steps?.some((step) =>
        step.name === workStep && step.conclusion === "failure"));
      if (badStep) {
        return { outcome: "failed", reason: "The laptop check failed: " + badStep.name };
      }
      const badPnpm = poolJobs.find((job) => job.steps?.some((step) =>
        pnpmSetupSteps.has(step.name) && step.conclusion === "failure"));
      if (badPnpm) return fallback("The laptop could not prepare pnpm: " + badPnpm.name);
      const verify = jobs.find((job) => job.name === "pba-pool / verify " + context.sha);
      if (verify?.status === "completed") {
        leaveRunning = true;
        if (verify.conclusion === "success") {
          return { outcome: "passed", reason: "Laptop checks passed on " + context.sha };
        }
        return fallback("The laptop could not complete verification.");
      }
      if (finalObservation) break;
      const assigned = poolJobs.filter(({ status }) => status === "in_progress" || status === "completed");
      if (laptopSlots > 0 && !queueHasCapacity) {
        const runners = new Set(assigned.map(({ runner_id }) => runner_id)
          .filter((id) => Number.isSafeInteger(id) && id > 0));
        queueHasCapacity = runners.size >= laptopSlots;
      }
      const pickedUp = laptopSlots === 0
        ? poolJobs.length > 0 && assigned.length === poolJobs.length
        : queueHasCapacity;
      if (!attempt && !pickedUp && now() - started >= pickupMs) {
        return fallback("The laptop pool did not pick up the checks before the deadline.");
      }
      if (!attempt && pickedUp && stopAfterPickup) {
        leaveRunning = true;
        return {
          outcome: "assigned",
          reason: "The laptop pool picked up the checks.",
          attempt: { runId, startedAt: started },
        };
      }
      const remaining = deadline - now();
      if (remaining > 0) await pause(Math.min(4_000, remaining), undefined, { signal });
    }
    return fallback("The laptop attempt reached its completion deadline.");
  } catch {
    return fallback("The laptop attempt could not be dispatched or observed.");
  } finally {
    if (Number.isSafeInteger(runId) && runId > 0 && !leaveRunning) {
      try {
        await request("POST", "runs/" + runId + "/cancel");
      } catch {
        log("GitHub did not confirm cancellation of laptop attempt " + runId);
      }
    }
  }
}

export function repositoryActionsRequest(apiUrl, repository, token) {
  const apiRoot = apiUrl + "/repos/" + repository + "/actions/";
  return async function request(method, path, body, callerSignal) {
    const timeout = AbortSignal.timeout(method === "GET" ? 7_000 : 10_000);
    const response = await fetch(apiRoot + path, {
      method,
      redirect: "error",
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2026-03-10",
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: callerSignal ? AbortSignal.any([timeout, callerSignal]) : timeout,
    });
    if (!response.ok) throw new Error("GitHub Actions API HTTP " + response.status);
    if (response.status === 200) return response.json();
  };
}

async function run() {
  const context = {
    sha: process.env.GITHUB_SHA,
    pba_ref: process.env.PBA_REF,
    event: process.env.GITHUB_EVENT_NAME,
    ref: process.env.GITHUB_REF,
    base_ref: process.env.PBA_BASE_REF ?? "",
    base_sha: process.env.PBA_BASE_SHA ?? "",
  };
  const signal = new AbortController();
  process.once("SIGINT", () => signal.abort());
  process.once("SIGTERM", () => signal.abort());
  const result = await routeLaptop({
    ref: process.env.PBA_DISPATCH_REF,
    context,
    laptopSlots: Number(process.env.PBA_LAPTOP_SLOTS ?? "0"),
    signal: signal.signal,
    log: console.log,
    request: repositoryActionsRequest(process.env.GITHUB_API_URL, process.env.GITHUB_REPOSITORY, process.env.GH_TOKEN),
  });
  console.log(result.reason);
  appendFileSync(process.env.GITHUB_OUTPUT, "outcome=" + result.outcome + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await run();
