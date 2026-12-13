import type { MatrixEntry, Plan } from "./plan.js";
import type { Config } from "./schema.js";

type CiJobs = Pick<Plan, "components" | "gates">;

function validateCheckGroup(checks: MatrixEntry[], localNode: boolean): void {
  const first = checks[0]!;
  const runner = JSON.stringify(first.runner);
  if (checks.some((check) => JSON.stringify(check.runner) !== runner)) {
    throw new Error("All checks sharing a checkout must use the same runner");
  }
  if (localNode && checks.some(({ setup, local_pnpm_store, node, pnpm }) =>
    setup !== "node" || !local_pnpm_store || node !== first.node || pnpm !== first.pnpm
  )) {
    throw new Error("Laptop checks sharing a checkout must use the same Node and pnpm setup");
  }
}

function sharedCheckScript(checks: Pick<MatrixEntry, "id" | "script">[]): string {
  return [
    "set -euo pipefail",
    'check_dir=$(mktemp -d)',
    "trap 'rm -rf \"$check_dir\"' EXIT",
    "result=0",
    "run_check() {",
    "  local name",
    "  name=$(printf '%s' \"$1\" | base64 -d)",
    "  printf '::group::%s\\n' \"$name\"",
    "  printf '%s' \"$2\" | base64 -d > \"$check_dir/check.sh\"",
    '  if ! bash "$check_dir/check.sh"; then',
    "    printf '%s failed\\n' \"$name\" >&2",
    "    result=1",
    "  fi",
    "  printf '::endgroup::\\n'",
    "}",
    ...checks.map(({ id, script }) =>
      "run_check '" + Buffer.from(id, "utf8").toString("base64") + "' '" +
      Buffer.from(script, "utf8").toString("base64") + "'",
    ),
    'exit "$result"',
  ].join("\n");
}

export function shareGateCheckout(
  config: Config,
  entries: MatrixEntry[],
  input = "[]",
  mode = "as-configured",
): MatrixEntry[] {
  const laptopGates = mode === "pool-only" ? config.ci.laptop_pool?.shared_checkout_gates : undefined;
  let value: unknown;
  try {
    value = laptopGates ?? JSON.parse(input);
  } catch {
    throw new Error("shared_checkout_gates must be a JSON array of gate IDs");
  }
  if (!Array.isArray(value) || value.some((id) => typeof id !== "string" || id.length === 0)) {
    throw new Error("shared_checkout_gates must be a JSON array of gate IDs");
  }

  const selected = new Set<string>(value);
  if (selected.size !== value.length) {
    throw new Error("shared_checkout_gates contains duplicate gate IDs");
  }
  const setups = laptopGates ? ["none", "node"] : ["none"];
  for (const id of selected) {
    const gate = Object.hasOwn(config.gates, id) ? config.gates[id] : undefined;
    if (gate?.type !== "command" || !setups.includes(gate.setup) || gate.environment) {
      throw new Error(`Shared checkout requires a command gate with setup: ${setups.join(" or ")} and no environment: ${id}`);
    }
  }

  const checks = entries.filter(({ id }) => selected.has(id));
  if (checks.length < 2) return entries;

  const batchId = laptopGates ? "laptop-checks" : "source-checks";
  const otherJobs = entries.filter(({ id }) => !selected.has(id));
  if (otherJobs.some(({ id }) => id === batchId)) {
    throw new Error(`The shared checkout job conflicts with the ${batchId} gate`);
  }
  validateCheckGroup(checks, false);
  const nodeChecks = laptopGates ? checks.filter(({ setup }) => setup === "node") : [];
  if (nodeChecks.length) validateCheckGroup(nodeChecks, true);
  const setup = nodeChecks[0] ?? checks[0]!;

  return [...otherJobs, {
    ...setup,
    id: batchId,
    fetch_depth: checks.some(({ fetch_depth }) => fetch_depth === 0) ? 0 : setup.fetch_depth,
    script: sharedCheckScript(checks),
  }];
}

// The workflow supplies the original gate context under internal names so
// each gate can run with its usual environment inside the component job.
const laptopGateEnvironment = [
  'export DATABASE_URL="" DIRECT_URL=""',
  'export SHADOW_DATABASE_URL="$PBA_GATE_SHADOW_DATABASE_URL"',
  'export BASE_REF="${PBA_GATE_BASE_REF#refs/heads/}"',
  'export MERGE_GROUP_BASE_SHA="$PBA_GATE_MERGE_GROUP_BASE_SHA"',
];

export function shareComponentCheckout(config: Config, jobs: CiJobs, mode: string): CiJobs {
  const groups = config.ci.laptop_pool?.shared_checkout_with_component;
  if (mode !== "pool-only" || !groups) return jobs;

  const grouped = new Set<string>();
  const components = jobs.components.map((component) => {
    if (!Object.hasOwn(groups, component.id)) return component;
    const ids = new Set(groups[component.id]);
    const gates = jobs.gates.filter(({ id }) => ids.has(id));
    if (gates.length === 0) return component;

    const checks = [component, ...gates];
    const docker = component.setup === "none";
    validateCheckGroup(checks, !docker);
    if (docker) validateCheckGroup(gates, true);
    const { setup, node, pnpm, cache_path, local_pnpm_store } = docker ? gates[0]! : component;
    for (const { id } of gates) grouped.add(id);

    return {
      ...component,
      setup,
      node,
      pnpm,
      cache_path,
      local_pnpm_store,
      docker_cache: undefined,
      fetch_depth: checks.some(({ fetch_depth }) => fetch_depth === 0) ? 0 : component.fetch_depth,
      script: sharedCheckScript([component, ...gates.map(({ id, script }) => ({
        id,
        script: [...laptopGateEnvironment, script].join("\n"),
      }))]),
    };
  });

  return grouped.size ? { components, gates: jobs.gates.filter(({ id }) => !grouped.has(id)) } : jobs;
}
