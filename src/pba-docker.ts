import { createHash } from "node:crypto";
import type { Component } from "./schema.js";

export interface DockerDependencyCache {
  stage: string;
  context: string;
  scope: string;
  bake_b64: string;
}

export function dockerDependencyCache(
  id: string,
  docker: NonNullable<Component["docker"]>,
  dir: string,
): DockerDependencyCache | undefined {
  const stage = docker.dependency_cache;
  const verify = docker.verify;
  if (!stage || !verify) return undefined;
  const context = docker.context ?? dir;
  const hash = createHash("sha256").update(JSON.stringify([id, context, stage])).digest("hex");
  const output = [{ type: "cacheonly" }];
  const targets = {
    ...Object.fromEntries(docker.targets.map((target, index) => [
      "image-" + index, { context, target, output },
    ])),
    verify: { context, target: verify, output, "no-cache-filter": [verify] },
  };
  const bake = { group: { default: { targets: Object.keys(targets) } }, target: targets };
  return {
    stage,
    context,
    scope: "pba-docker-dependencies-v1-" + hash.slice(0, 24),
    bake_b64: Buffer.from(JSON.stringify(bake)).toString("base64"),
  };
}

function shellArgument(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// Agents in the pool share a Docker daemon. Use the image ID written by this
// build rather than mutable tags which another job can change mid-test.
export function pbaDockerCommands(
  docker: NonNullable<Component["docker"]>,
  dir: string,
) {
  const context = shellArgument(docker.context ?? dir);
  if (docker.verify) {
    const build = "docker buildx build --progress=plain --output=type=cacheonly";
    const verify = shellArgument(docker.verify);
    return {
      builds: docker.targets.map((target) => ({
        target,
        run: `${build} --target ${shellArgument(target)} ${context}`,
      })),
      test: `${build} --target ${verify} --no-cache-filter ${verify} ${context}`,
    };
  }
  const test = docker.test ?? (docker.targets.includes("test") ? "test" : undefined);
  const targets = [...new Set(test ? [...docker.targets, test] : docker.targets)];
  const imageFile = '"$RUNNER_TEMP/pba-test-image"';
  return {
    builds: targets.map((target) => ({
      target,
      run: `docker build --target ${shellArgument(target)}${target === test ? ` --iidfile ${imageFile}` : ""} ${context}`,
    })),
    test: test ? `docker run --rm "$(cat ${imageFile})"` : undefined,
  };
}
