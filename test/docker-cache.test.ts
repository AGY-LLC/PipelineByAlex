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

test("a hosted cache preserves both Docker commands, including after a cache miss", () => {
  const { config } = cacheConfig({ context: "docker files" });
  assert.ok(config);
  const job = buildPlan(config, "refs/pull/3/merge", { event: "pull_request" }).components[0]!;
  assert.equal(job.docker_cache?.stage, "base");
  assert.equal(job.docker_cache?.context, "docker files");
  assert.match(job.docker_cache!.scope, /^pba-docker-dependencies-v1-[a-f0-9]{24}$/);
  const dir = mkdtempSync(join(tmpdir(), "pba-cache-test-"));
  try {
    writeFileSync(join(dir, "docker"), '#!/bin/sh\nprintf "%s\\n" "$*"\n', { mode: 0o700 });
    for (const builder of ["", "warm-builder"]) {
      const result = spawnSync("bash", ["-c", job.script], {
        env: { PATH: dir + ":" + process.env.PATH, PBA_DOCKER_BUILDER: builder },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      const flags = builder ? " --builder warm-builder" : "";
      assert.deepEqual(result.stdout.trimEnd().split("\n"), [
        "buildx build" + flags + " --progress=plain --output=type=cacheonly --target production docker files",
        "buildx build" + flags + " --progress=plain --output=type=cacheonly --target ci-verification --no-cache-filter ci-verification docker files",
      ]);
    }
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

test("generated and reusable workflows keep the cache on hosted Linux and save only after protected push verification", () => {
  const { config } = cacheConfig();
  assert.ok(config);
  const generated = buildCiWorkflow(config).jobs.image!;
  assert.ok("steps" in generated);
  const reusable = parse(readFileSync(new URL("../.github/workflows/pipeline.yml", import.meta.url), "utf8"));
  const names = ["Set up Docker dependency cache builder", "Load Docker dependency layers", "Save Docker dependency layers"];
  for (const steps of [generated.steps, reusable.jobs.test.steps as typeof generated.steps]) {
    const matching = names.map((name) => steps.find((step) => step.name === name)!);
    assert.ok(matching.every(Boolean));
    const [builder, load, save] = matching;
    assert.match(String(builder!.if), /runner.environment == 'github-hosted' && runner.os == 'Linux'/);
    assert.deepEqual(builder!.with, { use: false });
    assert.match(String(load!.if), /runner.environment == 'github-hosted'[\s\S]*steps.docker-builder.outcome == 'success'/);
    assert.match(String(save!.if), /success\(\)[\s\S]*steps.docker-cache-warm.outcome == 'success'[\s\S]*github.event_name == 'push'[\s\S]*github.ref_type == 'branch'[\s\S]*github.ref_protected/);
    assert.ok(matching.every((step) => step["continue-on-error"] === true));
    const verify = steps.find((step) => step.name === "Run BuildKit verification" || String(step.run).includes("pba-component.sh"))!;
    assert.ok(steps.indexOf(load!) < steps.indexOf(verify) && steps.indexOf(verify) < steps.indexOf(save!));
    assert.match(String((verify.env as Record<string, string>).PBA_DOCKER_BUILDER),
      /steps.docker-cache-warm.outcome == 'success'/);
    for (const step of [load!, save!]) {
      assert.match(String(step.uses), /^docker\/build-push-action@[a-f0-9]{40}$/);
      const inputs = step.with as Record<string, string>;
      assert.equal(inputs.outputs, "type=cacheonly");
      assert.match(String(inputs.target), /^(base|\$\{\{ matrix\.component\.docker_cache\.stage \}\})$/);
      assert.match(inputs[step === load ? "cache-from" : "cache-to"]!,
        /^type=gha,version=2,scope=.*\$\{\{ runner.arch \}\}/);
    }
  }
});
