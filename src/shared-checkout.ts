import type { MatrixEntry } from "./plan.js";
import type { Config } from "./schema.js";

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
  const setup = laptopGates ? "node" : "none";
  for (const id of selected) {
    const gate = Object.hasOwn(config.gates, id) ? config.gates[id] : undefined;
    if (gate?.type !== "command" || gate.setup !== setup || gate.environment) {
      throw new Error(`Shared checkout requires a command gate with setup: ${setup} and no environment: ${id}`);
    }
  }

  const checks = entries.filter(({ id }) => selected.has(id));
  if (checks.length < 2) return entries;

  const first = checks[0]!;
  const batchId = laptopGates ? "laptop-checks" : "source-checks";
  const otherJobs = entries.filter(({ id }) => !selected.has(id));
  if (otherJobs.some(({ id }) => id === batchId)) {
    throw new Error(`The shared checkout job conflicts with the ${batchId} gate`);
  }
  const runner = JSON.stringify(first.runner);
  if (checks.some((check) => JSON.stringify(check.runner) !== runner)) {
    throw new Error("All gates sharing a checkout must use the same runner");
  }

  if (laptopGates && checks.some(({ local_pnpm_store, node, pnpm }) =>
    !local_pnpm_store || node !== first.node || pnpm !== first.pnpm
  )) {
    throw new Error("Laptop gates sharing a checkout must use the same Node and pnpm setup");
  }

  const script = [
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

  return [...otherJobs, {
    ...first,
    id: batchId,
    fetch_depth: checks.some(({ fetch_depth }) => fetch_depth === 0) ? 0 : first.fetch_depth,
    script,
  }];
}
