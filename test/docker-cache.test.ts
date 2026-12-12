import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { buildCiWorkflow } from "../src/emit/ci.js";
import { buildPlan } from "../src/plan.js";
import { parseConfig, type Component } from "../src/schema.js";

const docker = { targets: ["production"], verify: "ci-verification", dependency_cache: "base" };

function cacheConfig(override: Partial<NonNullable<Component["docker"]>> = {}) {
  return parseConfig({
    version: 1,
    components: { image: { dir: "ai", language: "python", docker: { ...docker, ...override } } },
    ci: { push: ["staging"], pull_request: ["staging"], laptop_pool: { components: ["image"] } },
  });
}

test("a dependency cache requires a separate stage and fresh verification", () => {
  for (const override of [
    { verify: undefined },
    { dependency_cache: "ci-verification" },
    { dependency_cache: "PRODUCTION" },
    { dependency_cache: "base,scope=other" },
  ]) {
    const result = cacheConfig(override);
    assert.equal(result.config, undefined);
    assert.ok(result.issues.some(({ path }) => path === "components.image.docker.dependency_cache"));
  }
});

test("the hosted build plan includes every target and forces fresh verification", () => {
  const context = "docker files";
  const { config } = cacheConfig({ context, targets: ["production", "sidecar"] });
  assert.ok(config);
  const job = buildPlan(config, "refs/pull/3/merge", { event: "pull_request" }).components[0]!;
  assert.equal(job.docker_cache?.stage, "base");
  assert.equal(job.docker_cache?.context, context);
  assert.match(job.docker_cache!.scope, /^pba-docker-dependencies-v1-[a-f0-9]{24}$/);

  const output = [{ type: "cacheonly" }];
  assert.deepEqual(JSON.parse(Buffer.from(job.docker_cache!.bake_b64, "base64").toString()), {
    group: { default: { targets: ["image-0", "image-1", "verify"] } },
    target: {
      "image-0": { context, target: "production", output },
      "image-1": { context, target: "sidecar", output },
      verify: { context, target: "ci-verification", output, "no-cache-filter": ["ci-verification"] },
    },
  });
});

test("the Docker shell fallback runs every target and propagates a verification failure", () => {
  const { config } = cacheConfig({ context: "docker files", targets: ["production", "sidecar"] });
  assert.ok(config);
  const job = buildPlan(config, "refs/pull/3/merge", { event: "pull_request" }).components[0]!;
  const dir = mkdtempSync(join(tmpdir(), "pba-cache-test-"));
  try {
    writeFileSync(join(dir, "docker"), [
      "#!/bin/sh",
      'printf "%s\\n" "$*"',
      '[ "$6" != "ci-verification" ] || exit 42',
      "",
    ].join("\n"), { mode: 0o700 });
    const result = spawnSync("bash", ["-c", job.script], {
      env: { PATH: dir + ":" + process.env.PATH },
      encoding: "utf8",
    });
    assert.equal(result.status, 42, result.stderr);
    assert.deepEqual(result.stdout.trimEnd().split("\n"), [
      "buildx build --progress=plain --output=type=cacheonly --target production docker files",
      "buildx build --progress=plain --output=type=cacheonly --target sidecar docker files",
      "buildx build --progress=plain --output=type=cacheonly --target ci-verification --no-cache-filter ci-verification docker files",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the laptop keeps the original Docker verification commands", () => {
  const opted = cacheConfig().config;
  const plain = cacheConfig({ dependency_cache: undefined }).config;
  assert.ok(opted && plain);
  const selected = buildPlan(opted, "refs/pull/3/merge", {
    event: "pull_request", managedLaptopAttempt: true,
  }).components[0]!;
  const original = buildPlan(plain, "refs/pull/3/merge", {
    event: "pull_request", managedLaptopAttempt: true,
  }).components[0]!;
  assert.deepEqual(selected, original);
});

test("generated and reusable workflows import on the required build and protect the export", () => {
  const { config } = cacheConfig();
  assert.ok(config);
  const generated = buildCiWorkflow(config).jobs.image!;
  assert.ok("steps" in generated);
  const reusable = parse(readFileSync(new URL("../.github/workflows/pipeline.yml", import.meta.url), "utf8"));
  const names = [
    "Set up Docker dependency cache builder",
    "Write Docker build plan",
    "Run Docker builds and verification with dependency cache",
    "Save Docker dependency layers",
  ];
  for (const steps of [generated.steps, reusable.jobs.test.steps as typeof generated.steps]) {
    const [builder, plan, verify, save] = names.map((name) => steps.find((step) => step.name === name));
    assert.ok(builder && plan && verify && save);
    assert.match(String(builder.if), /runner.environment == 'github-hosted' && runner.os == 'Linux'/);
    assert.deepEqual(builder.with, { use: false });
    assert.equal(builder["continue-on-error"], true);
    assert.equal(plan.if, "steps.docker-builder.outcome == 'success'");
    assert.equal(verify.if, plan.if);
    assert.equal(verify["continue-on-error"], undefined);
    assert.match(String(verify.uses), /^docker\/bake-action@[a-f0-9]{40}$/);
    const bakeInputs = verify.with as Record<string, string>;
    assert.equal(bakeInputs.source, ".");
    assert.match(bakeInputs.set!, /^\*\.cache-from=type=gha,version=2,scope=.*\$\{\{ runner.arch \}\},timeout=30s$/);
    const fallback = steps.filter((step) => typeof step.run === "string" &&
      (step.run.includes("pba-component.sh") || step.run.includes("docker buildx build")));
    assert.ok(fallback.length > 0);
    for (const step of fallback) {
      assert.equal(step.if, "steps.docker-builder.outcome != 'success'");
      assert.ok(steps.indexOf(verify) < steps.indexOf(step) && steps.indexOf(step) < steps.indexOf(save));
    }
    assert.match(String(save.if), /success\(\)[\s\S]*steps.docker-cache-verify.outcome == 'success'[\s\S]*github.event_name == 'push'[\s\S]*github.ref_type == 'branch'[\s\S]*github.ref_protected/);
    assert.equal(save["continue-on-error"], true);
    assert.match(String(save.uses), /^docker\/build-push-action@[a-f0-9]{40}$/);
    const exportInputs = save.with as Record<string, string>;
    assert.equal(exportInputs.outputs, "type=cacheonly");
    assert.match(exportInputs.target!, /^(base|\$\{\{ matrix\.component\.docker_cache\.stage \}\})$/);
    assert.match(exportInputs["cache-to"]!, /^type=gha,version=2,scope=.*\$\{\{ runner.arch \}\}/);
  }
});
