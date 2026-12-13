import { execFileSync } from "node:child_process";
import { z } from "zod";
import type { MatrixEntry, Plan } from "./plan.js";
import { usesPbaRunnerPool, type Config, type Defaults } from "./schema.js";

const modeSchema = z.enum(["as-configured", "without-pool", "pool-only", "pool-on-hosted"]);
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const contextSchema = z.object({
  sha,
  pba_ref: sha,
  event: z.enum(["push", "pull_request", "merge_group"]),
  ref: z.string().startsWith("refs/"),
  base_ref: z.string(),
  base_sha: sha.or(z.literal("")),
}).strict();

export function ciContext(mode: string, env: NodeJS.ProcessEnv) {
  modeSchema.parse(mode);
  if (mode !== "pool-only") {
    if (env.PBA_DISPATCHED_CONTEXT) throw new Error("Dispatched context requires laptop selection");
    return undefined;
  }
  if (env.GITHUB_EVENT_NAME !== "workflow_dispatch" || env.GITHUB_ACTOR !== "github-actions[bot]") {
    throw new Error("Laptop selection requires a repository workflow dispatch");
  }
  const context = contextSchema.parse(JSON.parse(env.PBA_DISPATCHED_CONTEXT ?? "{}"));
  if (context.event === "merge_group" && (!context.base_ref || !context.base_sha)) {
    throw new Error("A merge group requires the original base ref and SHA");
  }
  if (context.pba_ref !== env.PBA_REF) throw new Error("The parent and laptop must use the same PBA revision");
  const head = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (head !== context.sha) throw new Error("The laptop planned a different revision");
  return context;
}

function isHostedUbuntu(runner: Defaults["runner"]): runner is string {
  return typeof runner === "string" && /^ubuntu-(slim|(latest|\d\d\.\d\d)(-arm)?)$/.test(runner);
}

export function selectRunnerJobs(
  plan: Plan,
  input: string,
  defaultRunner: Defaults["runner"],
  laptopPool?: Config["ci"]["laptop_pool"],
) {
  const mode = modeSchema.parse(input);
  if (mode === "as-configured") return plan;
  const laptopLabels = laptopPool?.runner_labels;

  function select(entries: MatrixEntry[], requested: string[] = []) {
    const ids = new Set(requested);
    const isLaptop = ({ id, runner }: MatrixEntry) => ids.has(id) || usesPbaRunnerPool(runner);
    const pool = entries.filter(isLaptop);
    if (pool.some(({ environment, needs_db }) => environment || needs_db)) {
      throw new Error("Managed laptop checks cannot require an environment or a database service");
    }
    const invalid = pool.find(({ runner }) => !usesPbaRunnerPool(runner) && !isHostedUbuntu(runner));
    if (invalid) throw new Error(`Managed fallback for "${invalid.id}" needs a GitHub-hosted Ubuntu runner`);
    if (mode === "without-pool") return entries.filter((entry) => !isLaptop(entry));

    return pool.map((entry): MatrixEntry => {
      const alreadyOnLaptop = usesPbaRunnerPool(entry.runner);
      if (mode === "pool-only") {
        const extraLabel = laptopLabels && Object.hasOwn(laptopLabels, entry.id)
          ? laptopLabels[entry.id]
          : undefined;
        if (alreadyOnLaptop && !extraLabel) return entry;

        const runner = alreadyOnLaptop ? entry.runner : ["self-hosted", "Linux", "X64", "pba-ci"];
        const labels = Array.isArray(runner) ? runner : [runner];
        const usesNode = entry.setup === "node" || entry.setup === "node-python";
        return {
          ...entry,
          runner: extraLabel ? [...new Set([...labels, extraLabel])] : runner,
          ...(!alreadyOnLaptop && usesNode ? { local_pnpm_store: true } : {}),
        };
      }

      const runner = alreadyOnLaptop ? defaultRunner : entry.runner;
      if (!isHostedUbuntu(runner)) {
        throw new Error(`Managed fallback for "${entry.id}" needs a GitHub-hosted Ubuntu runner`);
      }
      return { ...entry, runner, local_pnpm_store: undefined };
    });
  }

  return {
    components: select(plan.components, laptopPool?.components),
    gates: select(plan.gates, laptopPool?.gates),
  };
}
