import type { DockerDependencyCache } from "../pba-docker.js";
import type { Step } from "./helpers.js";

const HOSTED_LINUX = "runner.environment == 'github-hosted' && runner.os == 'Linux'";
const SETUP_BUILDX = "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069";
const BUILD_PUSH = "docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc";

export const dependencyCacheBuilderEnv = {
  PBA_DOCKER_BUILDER: "${{ steps.docker-cache-warm.outcome == 'success' && steps.docker-builder.outputs.name || '' }}",
};

export function dockerDependencyCacheSteps(cache: DockerDependencyCache): { before: Step[]; after: Step } {
  const build: Step = {
    "continue-on-error": true,
    uses: BUILD_PUSH,
    env: { DOCKER_BUILD_SUMMARY: "false", DOCKER_BUILD_RECORD_UPLOAD: "false" },
  };
  const inputs = {
    builder: "${{ steps.docker-builder.outputs.name }}",
    context: cache.context,
    target: cache.stage,
    outputs: "type=cacheonly",
  };
  const backend = "type=gha,version=2,scope=" + cache.scope + "-${{ runner.arch }}";
  return {
    before: [
      {
        name: "Set up Docker dependency cache builder",
        id: "docker-builder",
        if: HOSTED_LINUX,
        "continue-on-error": true,
        uses: SETUP_BUILDX,
        with: { use: false },
      },
      {
        ...build,
        name: "Load Docker dependency layers",
        id: "docker-cache-warm",
        if: HOSTED_LINUX + " && steps.docker-builder.outcome == 'success'",
        with: { ...inputs, "cache-from": backend + ",timeout=30s" },
      },
    ],
    after: {
      ...build,
      name: "Save Docker dependency layers",
      if: "success() && steps.docker-cache-warm.outcome == 'success' && github.event_name == 'push' && github.ref_type == 'branch' && github.ref_protected",
      with: { ...inputs, "cache-to": backend + ",mode=max,timeout=1m,ignore-error=true" },
    },
  };
}
