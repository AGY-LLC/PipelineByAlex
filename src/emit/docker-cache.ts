import type { DockerDependencyCache } from "../pba-docker.js";
import type { Step } from "./helpers.js";

const HOSTED_LINUX = "runner.environment == 'github-hosted' && runner.os == 'Linux'";
const SETUP_BUILDX = "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069";
const BAKE = "docker/bake-action@59cb1203cd42bcefd40a1b6d73b589e48c86040e";
const BUILD_PUSH = "docker/build-push-action@c3c9e263c25d99ce0380d002d59b67737d91b0dc";

export function dockerDependencyCacheSteps(cache: DockerDependencyCache): { before: Step[]; after: Step } {
  const builder = "${{ steps.docker-builder.outputs.name }}";
  const backend = "type=gha,version=2,scope=" + cache.scope + "-${{ runner.arch }}";
  const buildEnv = { DOCKER_BUILD_SUMMARY: "false", DOCKER_BUILD_RECORD_UPLOAD: "false" };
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
        name: "Write Docker build plan",
        if: "steps.docker-builder.outcome == 'success'",
        env: { PBA_DOCKER_BAKE_B64: cache.bake_b64 },
        run: "printf '%s' \"$PBA_DOCKER_BAKE_B64\" | base64 -d > \"$RUNNER_TEMP/pba-docker-bake.json\"",
      },
      {
        name: "Run Docker builds and verification with dependency cache",
        id: "docker-cache-verify",
        if: "steps.docker-builder.outcome == 'success'",
        uses: BAKE,
        env: buildEnv,
        with: {
          builder,
          source: ".",
          files: "${{ runner.temp }}/pba-docker-bake.json",
          set: "*.cache-from=" + backend + ",timeout=30s",
        },
      },
    ],
    after: {
      name: "Save Docker dependency layers",
      if: "success() && steps.docker-cache-verify.outcome == 'success' && github.event_name == 'push' && github.ref_type == 'branch' && github.ref_protected",
      "continue-on-error": true,
      uses: BUILD_PUSH,
      env: buildEnv,
      with: {
        builder,
        context: cache.context,
        target: cache.stage,
        outputs: "type=cacheonly",
        "cache-to": backend + ",mode=max,timeout=1m,ignore-error=true",
      },
    },
  };
}
