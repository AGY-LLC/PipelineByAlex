import { execFileSync } from "node:child_process";
import { z } from "zod";
import type { MatrixEntry, Plan } from "./plan.js";
import { usesPbaRunnerPool, type Defaults } from "./schema.js";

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

export function selectRunnerJobs(plan: Plan, input: string, defaultRunner: Defaults["runner"]) {
  const mode = modeSchema.parse(input);
  if (mode === "as-configured") return plan;

  const poolJobs = [...plan.components, ...plan.gates].filter(({ runner }) => usesPbaRunnerPool(runner));
  if (poolJobs.some(({ environment, needs_db }) => environment || needs_db)) {
    throw new Error("Managed laptop checks cannot require an environment or a database service");
  }

  function select(entries: MatrixEntry[]) {
    if (mode === "without-pool") return entries.filter(({ runner }) => !usesPbaRunnerPool(runner));
    const pool = entries.filter(({ runner }) => usesPbaRunnerPool(runner));
    if (mode === "pool-only" || pool.length === 0) return pool;
    if (typeof defaultRunner !== "string" || !/^ubuntu-(latest|\d\d\.\d\d)(-arm)?$/.test(defaultRunner)) {
      throw new Error("Managed fallback needs a GitHub-hosted Ubuntu default runner");
    }
    const runner = defaultRunner;
    return pool.map((entry) => ({ ...entry, runner, local_pnpm_store: undefined }));
  }

  return { components: select(plan.components), gates: select(plan.gates) };
}
