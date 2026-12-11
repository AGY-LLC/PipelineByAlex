import type { Component } from "./schema.js";

function shellArgument(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

// Agents in the pool share a Docker daemon. Use the image ID written by this
// build rather than mutable tags which another job can change mid-test.
export function pbaDockerCommands(docker: NonNullable<Component["docker"]>, dir: string) {
  const test = docker.test ?? (docker.targets.includes("test") ? "test" : undefined);
  const targets = [...new Set(test ? [...docker.targets, test] : docker.targets)];
  const imageFile = '"$RUNNER_TEMP/pba-test-image"';
  const context = shellArgument(docker.context ?? dir);
  return {
    builds: targets.map((target) => ({
      target,
      run: `docker build --target ${shellArgument(target)}${target === test ? ` --iidfile ${imageFile}` : ""} ${context}`,
    })),
    test: test ? `docker run --rm "$(cat ${imageFile})"` : undefined,
  };
}
