import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { hasErrors, parseConfig } from "../src/schema.js";
import { generateFiles } from "../src/generate.js";
import { buildCiWorkflow } from "../src/emit/ci.js";
import { buildCallerWorkflow } from "../src/emit/caller.js";
import { setupNodeSteps, type CallerJob, type Job, type Step } from "../src/emit/helpers.js";

function cfg(extra: Record<string, unknown> = {}) {
  return parseConfig({
    version: 1,
    name: "t",
    components: {
      server: { dir: "server", language: "node", steps: ["install", "typecheck", "test"] },
    },
    ci: { push: ["main", "staging"], pull_request: ["main"] },
    targets: {
      "fly-prod": { type: "fly", app: "my-app", dir: "ai", environment: "production" },
      "migrate-prod": { type: "prisma-migrate", dir: "server", environment: "production" },
      "web-prod": { type: "vercel", mode: "cli", prod: true },
    },
    deploy: {
      main: { on: "push", needs_ci: ["server"], order: ["fly-prod", "migrate-prod", "web-prod"] },
    },
    ...extra,
  });
}

test("valid config parses with no errors", () => {
  const { config, issues } = cfg();
  assert.ok(config);
  assert.equal(hasErrors(issues), false);
});

test("omitted defaults and mobile trigger receive their nested defaults", () => {
  const { config, issues } = cfg({ mobile: { dir: "app" } });
  assert.ok(config);
  assert.equal(hasErrors(issues), false);
  assert.deepEqual(config.defaults, { runner: "ubuntu-latest", node: 22, python: "3.11" });
  assert.deepEqual(config.mobile?.trigger, { tag: "mobile-v*", dispatch: true });
});

test("a mobile trigger with an invalid dispatch value is rejected", () => {
  const { config, issues } = cfg({ mobile: { dir: "app", trigger: { dispatch: "yes" } } });
  assert.equal(config, undefined);
  assert.ok(issues.some((issue) => issue.path === "mobile.trigger.dispatch" && issue.severity === "error"));
});

test("generated node-python gates set up both runtimes with one checkout", () => {
  const { config } = cfg({
    gates: {
      audit: {
        type: "command",
        setup: "node-python",
        install: false,
        full_history: true,
        run: "node scripts/audit.mjs && python scripts/audit.py",
      },
    },
  });
  const { steps } = buildCiWorkflow(config!).jobs.audit as Job;
  assert.deepEqual(steps.map((step) => step.name), [undefined, "Setup pnpm", "Setup Node", "Setup Python", "audit"]);
  assert.deepEqual(steps[0]!.with, { "persist-credentials": false, "fetch-depth": 0 });
  assert.deepEqual(steps[2]!.with, { "node-version": 22, "package-manager-cache": false });
  assert.deepEqual(steps[3]!.with, { "python-version": "3.11" });
  assert.equal(steps[4]!.run, "node scripts/audit.mjs && python scripts/audit.py");
});

test("deploy order becomes a needs chain", () => {
  const { config } = cfg();
  const wf = buildCiWorkflow(config!);
  assert.deepEqual(wf.jobs["fly-prod"]!.needs, ["server"]); // first gates on CI
  assert.deepEqual(wf.jobs["migrate-prod"]!.needs, ["fly-prod"]);
  assert.deepEqual(wf.jobs["web-prod"]!.needs, ["migrate-prod"]);
});

test("every deploy job is branch-gated by an if condition", () => {
  const { config } = cfg();
  const wf = buildCiWorkflow(config!);
  for (const id of ["fly-prod", "migrate-prod", "web-prod"]) {
    assert.match(wf.jobs[id]!.if!, /refs\/heads\/main/);
  }
});

test("vercel cli deploy is gated (a real job in the chain)", () => {
  const { config } = cfg();
  const wf = buildCiWorkflow(config!);
  const web = wf.jobs["web-prod"] as Job;
  assert.ok(web.steps.some((s) => String(s.run ?? "").includes("vercel deploy")));
  assert.ok(web.needs && web.needs.length > 0); // cannot run unless chain green
});

test("unknown target in deploy order is an error", () => {
  const { issues } = cfg({
    deploy: { main: { on: "push", needs_ci: ["server"], order: ["nope"] } },
  });
  assert.ok(hasErrors(issues));
});

test("unknown needs_ci reference is an error", () => {
  const { issues } = cfg({
    deploy: { main: { on: "push", needs_ci: ["ghost"], order: ["fly-prod"] } },
  });
  assert.ok(hasErrors(issues));
});

test("vercel git-integration in order warns but does not error", () => {
  const { issues } = cfg({
    targets: {
      "fly-prod": { type: "fly", app: "a", dir: "ai" },
      web: { type: "vercel", mode: "git-integration" },
    },
    deploy: { main: { on: "push", needs_ci: ["server"], order: ["web"] } },
  });
  assert.equal(hasErrors(issues), false);
  assert.ok(issues.some((i) => i.severity === "warning"));
});

test("generated workflows are valid YAML", () => {
  const { config } = cfg();
  for (const [, content] of generateFiles(config!)) {
    assert.doesNotThrow(() => parseYaml(content));
  }
});

test("python docker component emits build + test image steps", () => {
  const { config } = parseConfig({
    version: 1,
    components: {
      ai: { dir: "ai", language: "python", docker: { targets: ["production", "test"], test: "test" } },
    },
    ci: { push: ["main"], pull_request: [] },
  });
  const wf = buildCiWorkflow(config!);
  const names = (wf.jobs.ai as Job).steps.map((s) => s.name);
  assert.ok(names.includes("Build production image"));
  assert.ok(names.includes("Run tests in image"));
});

test("central mode emits a thin caller, not full workflows", () => {
  const { config, issues } = parseConfig({
    version: 1,
    ci: { push: ["main"], pull_request: ["main"] },
    central: {
      repo: "agy/agy-ci",
      ref: "v1",
      bundle: "backend-service",
      with: { "fly-app": "my-api-prod" },
      secrets: "inherit",
    },
  });
  assert.ok(config);
  assert.equal(hasErrors(issues), false);

  const files = generateFiles(config!);
  assert.deepEqual([...files.keys()], [".github/workflows/ci.yml"]); // caller only

  const wf = buildCallerWorkflow(config!);
  const job = wf.jobs.ci as CallerJob;
  assert.equal(job.uses, "agy/agy-ci/.github/workflows/backend-service.yml@v1");
  assert.deepEqual(job.with, { "fly-app": "my-api-prod" });
  assert.equal(job.secrets, "inherit");
});

test("central explicit secrets become a secrets map", () => {
  const { config } = parseConfig({
    version: 1,
    ci: { push: ["main"], pull_request: [] },
    central: { repo: "agy/agy-ci", ref: "v1", bundle: "web-app", secrets: ["VERCEL_TOKEN"] },
  });
  const job = buildCallerWorkflow(config!).jobs.ci as CallerJob;
  assert.deepEqual(job.secrets, { VERCEL_TOKEN: "${{ secrets.VERCEL_TOKEN }}" });
});

test("central runtime keeps targets and deploy as interpreter input", () => {
  const { config, issues } = parseConfig({
    version: 1,
    ci: { push: ["main"], pull_request: [] },
    targets: { web: { type: "vercel", mode: "cli", target: "production" } },
    deploy: { main: { order: ["web"] } },
    central: {
      repo: "agy/agy-ci",
      ref: "0123456789abcdef0123456789abcdef01234567",
      bundle: "pipeline",
      secrets: [],
    },
  });
  assert.ok(config);
  assert.equal(hasErrors(issues), false);
  assert.equal(issues.some((issue) => issue.path === "central"), false);
});

test("central caller can pass no secrets and only cancels superseded PRs", () => {
  const { config } = parseConfig({
    version: 1,
    ci: { push: ["main"], pull_request: ["main"], cancelInProgress: true },
    central: { repo: "agy/agy-ci", ref: "0123456789abcdef0123456789abcdef01234567", bundle: "pipeline", secrets: [] },
  });
  const workflow = buildCallerWorkflow(config!);
  const job = workflow.jobs.ci as CallerJob;
  assert.equal(job.secrets, undefined);
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(workflow.concurrency?.["cancel-in-progress"], "${{ github.event_name == 'pull_request' }}");
});

test("mutable central ref warns", () => {
  const { issues } = parseConfig({
    version: 1,
    ci: { push: ["main"], pull_request: [] },
    central: { repo: "agy/agy-ci", ref: "main", bundle: "web-app" },
  });
  assert.ok(issues.some((i) => i.severity === "warning" && i.path === "central.ref"));
});

test("an opt-in preflight runs from the caller checkout before planning", () => {
  const workflow = parseYaml(readFileSync(new URL("../.github/workflows/pipeline.yml", import.meta.url), "utf8"));
  const steps: Step[] = workflow.jobs.plan.steps;
  const step = steps.find(({ name }) => name === "Run repository preflight");
  assert.ok(step);
  assert.equal(step.if, "${{ inputs.preflight_script != '' }}");
  assert.ok(steps.indexOf(step) < steps.findIndex(({ name }) => name === "Install interpreter"));
  assert.equal(typeof step.run, "string");
  const command = step.run as string;

  const directory = mkdtempSync(join(tmpdir(), "pba-preflight-"));
  try {
    const workspace = join(directory, "workspace");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "pass.sh"), "printf 'preflight ran'");
    writeFileSync(join(workspace, "fail.sh"), "exit 23");
    const outside = join(directory, "outside.sh");
    writeFileSync(outside, "printf 'outside ran'");
    symlinkSync(outside, join(workspace, "escaped.sh"));

    const run = (script: string) => spawnSync("bash", ["-eo", "pipefail", "-c", command], {
      cwd: workspace,
      env: { ...process.env, GITHUB_WORKSPACE: workspace, PBA_PREFLIGHT_SCRIPT: script },
      encoding: "utf8",
    });
    assert.equal(run("pass.sh").stdout, "preflight ran");
    assert.equal(run("fail.sh").status, 23);
    assert.equal(run("../outside.sh").status, 1);
    assert.equal(run("escaped.sh").status, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("central pipeline exposes a stable verify check and deploys only after it succeeds", () => {
  const source = readFileSync(".github/workflows/pipeline.yml", "utf8");
  const workflow = parseYaml(source) as Record<string, any>;
  const verify = workflow.jobs.verify;
  const deploy = workflow.jobs.deploy;

  assert.deepEqual(verify.needs, ["plan", "test", "gates"]);
  assert.equal(verify.if, "${{ always() }}");

  assert.deepEqual(deploy.needs, ["plan", "verify"]);
  assert.match(deploy.if, /needs\.plan\.result == 'success'/);
  assert.match(deploy.if, /needs\.verify\.result == 'success'/);
});

test("runner store setup exports both pnpm config prefixes", (t) => {
  const { config } = cfg();
  assert.ok(config);
  const pool = ["self-hosted", "Linux", "X64", "pba-ci"];
  const stepName = "Use runner-local pnpm store";
  const staticScript = setupNodeSteps(".", config.defaults, pool)
    .find(({ name }) => name === stepName)?.run;
  assert.ok(typeof staticScript === "string");

  const workflow = parseYaml(readFileSync(".github/workflows/pipeline.yml", "utf8")) as {
    jobs: Record<"test" | "gates", Pick<Job, "steps">>;
  };
  for (const job of [workflow.jobs.test, workflow.jobs.gates]) {
    const step = job.steps.find(({ name }) => name === stepName);
    assert.ok(typeof step?.run === "string");
    assert.equal(step.run.trimEnd(), staticScript);
  }

  const fixture = mkdtempSync(join(tmpdir(), "pba-pnpm-store-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const envFile = join(fixture, "github-env");
  const toolCache = join(fixture, "runner tools");
  const store = join(toolCache, "pba-pnpm-store");
  execFileSync("bash", ["-e", "-c", staticScript], {
    env: { GITHUB_ENV: envFile, RUNNER_TOOL_CACHE: toolCache },
  });
  assert.equal(readFileSync(envFile, "utf8"),
    `npm_config_store_dir=${store}\npnpm_config_store_dir=${store}\n`);
});

test("central pipeline actions use immutable full commit SHAs", () => {
  const source = readFileSync(".github/workflows/pipeline.yml", "utf8");
  const refs = [...source.matchAll(/^\s*uses:\s*([^\s#]+)\s*(?:#.*)?$/gm)].map((match) => match[1]!);
  assert.ok(refs.length > 0);
  for (const ref of refs) {
    assert.match(ref, /@[0-9a-f]{40}$/, `${ref} is not immutable`);
  }
});

test("central pipeline starts Postgres only for matrix or deploy plans that need it", () => {
  const source = readFileSync(".github/workflows/pipeline.yml", "utf8");
  assert.match(source, /image: \$\{\{ matrix\.component\.needs_db && 'postgres:16' \|\| '' \}\}/);
  assert.match(source, /image: \$\{\{ matrix\.gate\.needs_db && 'postgres:16' \|\| '' \}\}/);
  assert.match(source, /image: \$\{\{ needs\.plan\.outputs\.deploy_needs_db == 'true' && 'postgres:16' \|\| '' \}\}/);
});
