import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";

type Step = { name?: string; env?: Record<string, string>; run?: string };
const workflow = parse(readFileSync(".github/workflows/pipeline.yml", "utf8")) as {
  jobs: { verify: { steps: Step[] } };
};
const check = workflow.jobs.verify.steps.find((step) => step.name === "Enforce required outcomes");
const run = check?.run;

function verify(overrides: Record<string, string>) {
  assert.ok(run);
  const child = spawnSync("bash", ["-c", run], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      PLAN_RESULT: "success",
      TEST_RESULT: "success",
      GATES_RESULT: "success",
      COMPONENTS_PLANNED: "true",
      GATES_PLANNED: "true",
      ...overrides,
    },
  });
  if (child.error) throw child.error;
  return child;
}

test("accepts successful jobs and intentionally empty matrices", () => {
  assert.equal(verify({}).status, 0);
  assert.equal(verify({ TEST_RESULT: "skipped", COMPONENTS_PLANNED: "false" }).status, 0);
  assert.equal(verify({ GATES_RESULT: "skipped", GATES_PLANNED: "false" }).status, 0);
});

test("rejects skipped jobs when the plan contained work", () => {
  assert.equal(verify({ TEST_RESULT: "skipped" }).status, 1);
  assert.equal(verify({ GATES_RESULT: "skipped" }).status, 1);
  assert.match(verify({ GATES_RESULT: "skipped" }).stderr, /gates.*skipped/);
});

test("does not accept failures, cancellations or a failed plan", () => {
  assert.equal(verify({ PLAN_RESULT: "failure" }).status, 1);
  assert.equal(verify({ TEST_RESULT: "cancelled", COMPONENTS_PLANNED: "false" }).status, 1);
  assert.equal(verify({ GATES_RESULT: "failure", GATES_PLANNED: "false" }).status, 1);
});

test("the verifier reads the planned job flags from the same matrices the jobs use", () => {
  assert.equal(check?.env?.COMPONENTS_PLANNED, "${{ needs.plan.outputs.components != '[]' }}");
  assert.equal(check?.env?.GATES_PLANNED, "${{ needs.plan.outputs.gates != '[]' }}");
});
