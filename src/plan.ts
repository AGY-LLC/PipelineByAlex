import { pbaDockerCommands } from "./pba-docker.js";
import { usesPbaRunnerPool, type Component, type Config, type Gate, type SmokeSuite, type Target } from "./schema.js";

import { isAbsolute, relative, sep } from "node:path";
import { vercelBuildChain } from "./schema.js";

// ---------------------------------------------------------------------------
// `pba plan` — the runtime interpreter.
//
// Reads a Config + the triggering git ref and produces a "plan": JSON matrices
// of components and gates (each carrying an embedded shell script), plus the
// ordered deploy script for the ref. The central reusable workflow runs this
// once in a `plan` job, then fans out `test`/`gates`/`deploy` jobs from it — so
// the fan-out jobs need no copy of this tool, only the embedded scripts.
// ---------------------------------------------------------------------------

export interface MatrixEntry {
  id: string;
  setup: "node" | "python" | "none";
  node: string;
  python: string;
  runner: string | string[];
  cache_path: string;
  local_pnpm_store?: true;
  needs_db: boolean;
  // Git checkout depth for this job's checkout. 0 = full history (needed for
  // merge-base / append-only diffs); 1 = shallow (the default).
  fetch_depth: number;
  // GitHub Environment to bind for this job ("" = none). An env-bound gate can
  // read that environment's secrets (e.g. a live-DB preflight).
  environment: string;
  // pnpm version for pnpm/action-setup ("" = let the action read packageManager
  // from package.json — passing both errors with ERR_PNPM_BAD_PM_VERSION).
  pnpm: string;
  script: string;
}

// Context about the triggering event, used to decide which gates apply.
export interface PlanOptions {
  event?: string; // github.event_name: "push" | "pull_request" | ...
  baseRef?: string; // Target branch of the pull request or merge group.
  suite?: string; // run only this smoke suite (empty = all)
  repository?: string;
  nisatsuStagingSentry?: boolean;
  verifiedMergeGroupRun?: string;
  managedLaptopAttempt?: boolean;
  checkoutTree?: string;
  verifiedPullRequestTree?: string;
  checkoutSha?: string;
  verifiedNisatsuAiHead?: string;
  headRef?: string;
  verifiedStagingRun?: string;
}

export interface DeployPlan {
  enabled: boolean;
  environment: string;
  script: string;
  // Defined only when the controlled staging build must be its own CI step.
  afterSentryBuild?: string;
  // Whether the ordered deploy chain contains a database migration target.
  needs_db: boolean;
  // pnpm version for the deploy job's setup ("" = read packageManager).
  pnpm: string;
}

export interface Plan {
  components: MatrixEntry[];
  gates: MatrixEntry[];
  smoke: MatrixEntry[];
  deploy: DeployPlan;
  canAttestPullRequest?: true;
}

const SH = "set -euo pipefail";
const VERCEL_CLI_VERSION = "55.0.0";
const INSTALL_VERCEL = `npm install --global vercel@${VERCEL_CLI_VERSION}`;
const INSTALL_MIGRATION_DEPS = "pnpm install --frozen-lockfile";
const MIGRATION_OUTPUT = '"$pba_web_temp/migration.log"';

/** The pnpm version to pin in action-setup, or "" to let it read packageManager. */
function pnpmVersion(config: Config): string {
  return config.defaults.pnpm != null ? String(config.defaults.pnpm) : "";
}

function cd(dir: string): string {
  return `cd "${dir}"`;
}

function imageName(dir: string): string {
  if (dir === ".") return "app";
  return dir.replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "") || "app";
}

function envExports(env?: Record<string, string>): string[] {
  if (!env) return [];
  return Object.entries(env).map(([k, v]) => `export ${k}="${v}"`);
}

// ---- component scripts ----------------------------------------------------

function nodeComponentScript(comp: Component): string {
  const lines = [SH, cd(comp.dir)];
  for (const step of comp.steps ?? []) {
    switch (step) {
      case "install":
        lines.push("pnpm install --frozen-lockfile");
        break;
      case "prisma-generate":
        lines.push("pnpm run db:generate");
        break;
      case "typecheck":
        lines.push("pnpm run typecheck");
        break;
      case "lint":
        lines.push("pnpm run lint");
        break;
      case "test":
        lines.push(...envExports(comp.env?.test), "pnpm test");
        break;
      case "build":
        lines.push("pnpm run build");
        break;
    }
  }
  return lines.join("\n");
}

function pythonDockerScript(comp: Component, sharedDaemon: boolean): string {
  const docker = comp.docker!;
  if (docker.verify || sharedDaemon) {
    const { builds, test } = pbaDockerCommands(docker, comp.dir);
    return [SH, ...builds.map(({ run }) => run), ...(test ? [test] : [])].join("\n");
  }
  const ctx = docker.context ?? comp.dir;
  const img = imageName(comp.dir);
  const lines = [SH];
  for (const target of docker.targets) {
    lines.push(`docker build --target ${target} -t ${img}:${target} ${ctx}`);
  }
  const testTarget = docker.test ?? (docker.targets.includes("test") ? "test" : undefined);
  if (testTarget) lines.push(`docker run --rm ${img}:${testTarget}`);
  return lines.join("\n");
}

function pythonPlainScript(comp: Component): string {
  const steps = comp.steps ?? [];
  const lines = [SH, cd(comp.dir), "python -m pip install --upgrade pip", "pip install -e '.[dev]'"];
  if (steps.includes("lint")) lines.push("ruff check .");
  if (steps.includes("typecheck")) lines.push("mypy");
  if (steps.includes("test")) lines.push(...envExports(comp.env?.test), "pytest -q");
  return lines.join("\n");
}

function componentEntry(id: string, comp: Component, config: Config, managedLaptop: boolean): MatrixEntry {
  const runner = comp.runner ?? config.defaults.runner;
  const node = String(config.defaults.node);
  const python = comp.python ?? config.defaults.python;
  const needs_db = !!comp.services?.postgres;

  // Components always check out shallow and bind no environment.
  const common = { fetch_depth: 1, environment: "", pnpm: pnpmVersion(config) };

  if (comp.language === "node") {
    return {
      id,
      setup: "node",
      node,
      python,
      runner,
      cache_path: `${comp.dir}/pnpm-lock.yaml`,
      needs_db,
      ...common,
      ...(usesPbaRunnerPool(runner) ? { local_pnpm_store: true as const } : {}),
      script: nodeComponentScript(comp),
    };
  }
  // python
  if (comp.docker) {
    return {
      id,
      setup: "none", // docker is preinstalled on the runner
      node,
      python,
      runner,
      cache_path: "",
      needs_db,
      ...common,
      script: pythonDockerScript(comp, managedLaptop || usesPbaRunnerPool(runner)),
    };
  }
  return {
    id,
    setup: "python",
    node,
    python,
    runner,
    cache_path: "",
    needs_db,
    ...common,
    script: pythonPlainScript(comp),
  };
}

/** Use a single Node test invocation for each configured group on the managed laptop. */
export function combineLaptopTestShards(config: Config, entries: MatrixEntry[]): MatrixEntry[] {
  const groups = config.ci.laptop_pool?.combine_test_shards;
  if (!groups) return entries;

  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const runnerLabels = ({ runner }: MatrixEntry) =>
    JSON.stringify((Array.isArray(runner) ? [...runner] : [runner]).sort());

  for (const [id, { shards, selector, full_value }] of Object.entries(groups)) {
    const primary = byId.get(id);
    if (!primary || shards.some((shard) => !byId.has(shard))) continue;
    const primaryLabels = runnerLabels(primary);
    if (shards.some((shard) => runnerLabels(byId.get(shard)!) !== primaryLabels)) {
      throw new Error(`Combined test shards for "${id}" must use the same laptop runner labels`);
    }

    const component = config.components[id]!;
    const env = { ...component.env, test: { ...component.env?.test, [selector]: full_value } };
    byId.set(id, { ...primary, script: nodeComponentScript({ ...component, env }) });
    for (const shard of shards) byId.delete(shard);
  }

  return [...byId.values()];
}

// ---- gate scripts ---------------------------------------------------------

function gateEntry(id: string, gate: Gate, config: Config): MatrixEntry {
  const runner = gate.runner ?? config.defaults.runner;
  const node = String(config.defaults.node);
  const python = config.defaults.python;

  // Defaults shared by the typed gates (audit / drift): shallow, no env.
  const nodeGate = gate.type !== "command" || gate.setup === "node";
  const localPnpmStore = nodeGate && usesPbaRunnerPool(runner) ? { local_pnpm_store: true as const } : {};
  const common = {
    fetch_depth: 1,
    environment: "",
    pnpm: pnpmVersion(config),
    ...localPnpmStore,
  };

  if (gate.type === "pnpm-audit") {
    const blocks = gate.dirs.map((dir) =>
      [
        `( ${cd(dir)}`,
        `  for attempt in 1 2 3; do`,
        `    pnpm audit --prod --audit-level ${gate.level} && break`,
        `    [ "$attempt" = 3 ] && exit 1`,
        `    echo "pnpm audit failed (attempt $attempt/3); retrying in 30s" >&2; sleep 30`,
        `  done )`,
      ].join("\n"),
    );
    return {
      id,
      setup: "node",
      node,
      python,
      runner,
      // pnpm audit reads the lockfile but never installs, so no pnpm store
      // exists to cache. Leave cache_path empty so setup-node skips caching —
      // otherwise its post-step fails trying to save a path that doesn't exist.
      cache_path: "",
      needs_db: false,
      ...common,
      script: [SH, ...blocks].join("\n"),
    };
  }

  if (gate.type === "prisma-drift") {
    return {
      id,
      setup: "node",
      node,
      python,
      runner,
      cache_path: `${gate.dir}/pnpm-lock.yaml`,
      needs_db: true,
      ...common,
      script: [SH, cd(gate.dir), "pnpm install --frozen-lockfile", "pnpm run db:migrate:drift-check"].join(
        "\n",
      ),
    };
  }

  // command gate
  const lines = [SH];
  // Node installs: explicit `installs` list (multi-workspace) wins; otherwise
  // the single gate.dir when install is on. Each in a subshell so cwd is local.
  if (gate.setup === "node") {
    const dirs = gate.installs ?? (gate.install ? [gate.dir] : []);
    for (const d of dirs) lines.push(`( ${cd(d)} && pnpm install --frozen-lockfile )`);
  }
  // The check itself runs in gate.dir; python deps install there too.
  const inner: string[] = [];
  if (gate.dir !== ".") inner.push(cd(gate.dir));
  if (gate.setup === "python" && gate.install) {
    inner.push("python -m pip install --upgrade pip", "pip install -e '.[dev]'");
  }
  inner.push(gate.run);
  lines.push(inner.length > 1 ? `( ${inner.join(" && ")} )` : inner[0]!);
  return {
    id,
    setup: gate.setup,
    node,
    python,
    runner,
    cache_path: gate.setup === "node" && gate.cache !== false ? `${gate.dir}/pnpm-lock.yaml` : "",
    needs_db: false,
    fetch_depth: gate.full_history ? 0 : 1,
    environment: gate.environment ?? "",
    pnpm: pnpmVersion(config),
    ...localPnpmStore,
    script: lines.join("\n"),
  };
}

// ---- smoke suites ---------------------------------------------------------

function smokeEntry(id: string, suite: SmokeSuite, config: Config): MatrixEntry {
  const runner = suite.runner;
  const node = String(config.defaults.node);
  const python = config.defaults.python;
  const lines = [SH];
  if (suite.setup === "node" && suite.install) {
    lines.push(`( ${cd(suite.dir)} && pnpm install --frozen-lockfile )`);
  }
  if (suite.setup === "python" && suite.install) {
    lines.push(`( ${cd(suite.dir)} && python -m pip install --upgrade pip && pip install -e '.[dev]' )`);
  }
  const inner: string[] = [];
  if (suite.dir !== ".") inner.push(cd(suite.dir));
  inner.push(...envExports(suite.env));
  inner.push(suite.run);
  // A subshell keeps the cd / exports scoped; a single bare run needs no wrap.
  lines.push(inner.length > 1 ? `(\n  ${inner.join("\n  ")}\n)` : inner[0]!);
  return {
    id,
    setup: suite.setup,
    node,
    python,
    runner,
    cache_path: suite.setup === "node" ? `${suite.dir}/pnpm-lock.yaml` : "",
    needs_db: false,
    fetch_depth: 1,
    environment: suite.environment ?? "",
    pnpm: pnpmVersion(config),
    script: lines.join("\n"),
  };
}

// ---- deploy scripts -------------------------------------------------------

function flyScript(t: Extract<Target, { type: "fly" }>): string {
  const dnsFlag = t.dns_checks === false ? " --dns-checks=false" : "";
  const lines = [
    `echo "▶ Deploy ${t.app} to Fly"`,
    `docker run --rm -e FLY_API_TOKEN -v "$PWD:/workspace" -w "/workspace/${t.dir}" \\`,
    `  ghcr.io/superfly/flyctl:latest deploy --remote-only${dnsFlag} --config ${t.config} --app "${t.app}"`,
  ];
  if (t.health !== false) {
    lines.push(
      `curl -fsSL --retry 10 --retry-delay 6 --max-time 10 "https://${t.app}.fly.dev${t.health}"`,
    );
  }
  return lines.join("\n");
}

function vercelScript(
  t: Extract<Target, { type: "vercel" }>,
  phase: "full" | "before-build" | "build" | "after-build" = "full",
  installDependencies = true,
): string {
  if (t.mode === "git-integration") {
    const lines = [`echo "▶ Vercel (git-integration — not gated by this job)"`];
    if (t.health) {
      lines.push(`curl -fsSL --retry 10 --retry-delay 10 --max-time 10 "${t.health}"`);
    }
    return lines.join("\n");
  }
  // Resolve the deploy target: explicit `target` wins, else the `prod` boolean
  // maps to Vercel's built-in production/preview environments.
  const target = t.target ?? (t.prod ? "production" : "preview");
  const flag =
    target === "production" ? "--prod " : target === "preview" ? "" : `--target=${target} `;
  const inner = [cd(t.dir)];
  const lines: string[] = [];
  if (phase !== "after-build") {
    lines.push(phase === "build" ? `echo "▶ Build Vercel ${target}"` : 'echo "▶ Deploy to Vercel"');
    if (installDependencies) lines.push(INSTALL_VERCEL);
    inner.push(`vercel pull --yes --environment=${target} --token=$VERCEL_TOKEN`);
  }
  if (phase === "full" || phase === "build") inner.push(`vercel build ${flag}--token=$VERCEL_TOKEN`);
  if (phase === "full" || phase === "after-build") {
    inner.push(`vercel deploy --prebuilt ${flag}--token=$VERCEL_TOKEN`);
    if (t.health) inner.push(`curl -fsSL --retry 5 --retry-delay 5 --max-time 10 "${t.health}"`);
  }
  return [...lines, `( ${inner.join(" && ")} )`].join("\n");
}

function startVercelBuild(
  target: Extract<Target, { type: "vercel" }>,
  branch: string,
  production?: { installs: string[]; migrationDir: string },
): string[] {
  return [
    'test "$(git rev-parse HEAD)" = "$GITHUB_SHA"',
    'git diff --quiet HEAD --',
    'pba_web_origin="$(git remote get-url origin)"',
    'pba_web_temp="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/pba-web-build.XXXXXX")"',
    "pba_web_build_pid=",
    `trap 'if [ -n "$pba_web_build_pid" ]; then wait "$pba_web_build_pid" || true; fi; rm -rf -- "$pba_web_temp"' EXIT`,
    "(",
    ...(production ? [
      '  echo "▶ Prepare deployment dependencies"',
      `  ${production.installs.join(" && ")}`,
      `  if ! ( ${cd(production.migrationDir)} && timeout 15s pnpm run db:migrate:status ); then`,
      '    echo "▶ Build Vercel after migrations"',
      "    exit 0",
      "  fi",
    ] : []),
    '  git clone --quiet --shared --no-checkout -- "$PWD" "$pba_web_temp/checkout"',
    '  cd "$pba_web_temp/checkout"',
    '  git remote set-url origin "$pba_web_origin"',
    `  git checkout --quiet -B ${branch} "$GITHUB_SHA"`,
    vercelScript(target, "build", !production),
    ...(production ? ['  touch "$pba_web_temp/build-ready"'] : []),
    ") &",
    "pba_web_build_pid=$!",
  ];
}

function migrateScript(
  t: Extract<Target, { type: "prisma-migrate" }>,
  installDependencies = true,
  captureOutput = false,
): string {
  // DATABASE_URL / DIRECT_URL come from the bound GitHub Environment's secrets.
  const inner = [cd(t.dir)];
  if (installDependencies) inner.push(INSTALL_MIGRATION_DEPS);
  if (t.render_sql) {
    // Print the pending migration SQL before applying, for an auditable record
    // in the job log. Replays migrations against the shadow DB the deploy job
    // provides; tolerates an empty/failed diff so it never blocks the deploy.
    inner.push(
      `echo '── pending migration SQL ──'`,
      `(pnpm exec prisma migrate diff --from-config-datasource --to-migrations prisma/migrations --script || echo '(no diff / unavailable)')`,
    );
  }
  const deploy = "pnpm run db:migrate:deploy";
  inner.push(captureOutput ? `${deploy} | tee ${MIGRATION_OUTPUT}` : deploy, "pnpm run db:migrate:status");
  if (t.health) inner.push(`curl -fsSL --retry 5 --retry-delay 5 --max-time 10 "${t.health}"`);
  return [`echo "▶ Migrate database"`, `( ${inner.join(" && ")} )`].join("\n");
}

function easScript(t: Extract<Target, { type: "eas" }>): string {
  const inner = [
    cd(t.dir),
    "pnpm install --frozen-lockfile",
    `npx eas-cli build --non-interactive --no-wait --profile "${t.profile}" --platform "${t.platform}"`,
  ];
  return [`echo "▶ EAS build (${t.platform}, ${t.profile})"`, `( ${inner.join(" && ")} )`].join("\n");
}

function targetScript(t: Target, installDependencies: boolean): string {
  switch (t.type) {
    case "fly":
      return flyScript(t);
    case "vercel":
      return vercelScript(t, "full", installDependencies);
    case "prisma-migrate":
      return migrateScript(t, installDependencies);
    case "eas":
      return easScript(t);
  }
}

function overlapsDirectory(left: string, right: string): boolean {
  return [relative(left, right), relative(right, left)].some((path) =>
    path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path),
  );
}

function deployDependencyInstalls(config: Config, order: string[], flyDir: string): string[] {
  const commands = new Set<string>();
  for (const id of order) {
    const target = config.targets[id];
    if (target?.type === "prisma-migrate") {
      // A package install must not change files under Fly's build context.
      if (overlapsDirectory(flyDir, target.dir)) return [];
      commands.add(`( ${cd(target.dir)} && ${INSTALL_MIGRATION_DEPS} )`);
    }
    if (target?.type === "vercel" && target.mode === "cli") commands.add(INSTALL_VERCEL);
  }
  return [...commands];
}

function buildDeployPlan(config: Config, ref: string, opts: PlanOptions): DeployPlan {
  // Find the push branch whose ref matches (deploy is push-driven in v1).
  let matched: Config["deploy"][string] | undefined;
  for (const [branch, dep] of Object.entries(config.deploy)) {
    if (dep.on === "push" && ref === `refs/heads/${branch}`) {
      matched = dep;
      break;
    }
  }
  if (!matched || opts.event === "merge_group") {
    return { enabled: false, environment: "", script: "", needs_db: false, pnpm: "" };
  }

  let environment = "";
  let needs_db = false;
  const parts: string[] = [SH];
  const split = opts.nisatsuStagingSentry === true && opts.event === "push" &&
    opts.repository?.toLowerCase() === "agy-llc/nisatsu" && ref === "refs/heads/staging";
  const branch = ref.slice("refs/heads/".length);
  const webChain = !split && matched.overlap_vercel_build && opts.event === "push"
    ? vercelBuildChain(config, branch)
    : undefined;
  const productionWeb = branch === "main" ? webChain : undefined;
  const leadingTarget = config.targets[matched.order[0]!];
  const installs = (productionWeb || (!webChain && matched.prepare_dependencies)) && leadingTarget?.type === "fly"
    ? deployDependencyInstalls(config, matched.order, leadingTarget.dir) : [];
  const productionBuild = productionWeb && installs.length > 0
    ? { installs, migrationDir: productionWeb.migration.dir }
    : undefined;
  const parallelWeb = productionWeb && !productionBuild ? undefined : webChain?.web;
  if (parallelWeb) parts.push(...startVercelBuild(parallelWeb, branch, productionBuild));
  const prepareDependencies = !parallelWeb && installs.length > 0;
  if (prepareDependencies) {
    parts.push(
      'echo "▶ Prepare deployment dependencies"',
      `( ${installs.join(" && ")} ) &`,
      "deploy_install_pid=$!",
      `trap 'wait "$deploy_install_pid" || true' EXIT`,
    );
  }
  const sentryTarget = config.targets["web-staging"];
  if (split && (
    matched.order.at(-1) !== "web-staging" ||
    matched.order.filter((name) => name === "web-staging").length !== 1 ||
    sentryTarget?.type !== "vercel" || sentryTarget.mode !== "cli" ||
    sentryTarget.target !== "staging" || sentryTarget.environment !== "staging" ||
    sentryTarget.dir !== "."
  )) {
    throw new Error("Nisatsu Sentry CI requires a final web-staging CLI target at repo root");
  }
  let afterSentryBuild: string | undefined;
  for (const [index, name] of matched.order.entries()) {
    const target = config.targets[name];
    if (!target) continue;
    if (target.type === "prisma-migrate" && target.render_sql) needs_db = true;
    if (!environment && "environment" in target && target.environment) {
      environment = target.environment;
    }
    if (parallelWeb && target === parallelWeb) {
      const publish = ['(', 'cd "$pba_web_temp/checkout"', vercelScript(parallelWeb, "after-build"), ')'];
      if (productionBuild) {
        parts.push(`if [ -f "$pba_web_temp/build-ready" ] && grep -Fqx 'No pending migrations to apply.' ${MIGRATION_OUTPUT}; then`, ...publish,
          "else", vercelScript(parallelWeb, "full", false), "fi");
      } else {
        parts.push(...publish);
      }
    } else if (productionBuild && target.type === "prisma-migrate") {
      parts.push(migrateScript(target, false, true));
    } else if (split && name === "web-staging" && target.type === "vercel") {
      parts.push(vercelScript(target, "before-build", !prepareDependencies));
      afterSentryBuild = [SH, vercelScript(target, "after-build")].join("\n");
    } else {
      parts.push(targetScript(target, !prepareDependencies));
    }
    // The leading Fly script includes its health check. Joining here gates every later target.
    if (parallelWeb && index === 0) {
      parts.push('wait "$pba_web_build_pid"', "pba_web_build_pid=");
    } else if (prepareDependencies && index === 0) {
      parts.push('wait "$deploy_install_pid"', "trap - EXIT", 'echo "▶ Deployment dependencies ready"');
    }
  }
  if (split && environment !== "staging") {
    throw new Error("Nisatsu Sentry CI requires the staging GitHub Environment");
  }
  return {
    enabled: true, environment, script: parts.join("\n"), needs_db, pnpm: pnpmVersion(config),
    ...(afterSentryBuild ? { afterSentryBuild } : {}),
  };
}

// ---- top-level ------------------------------------------------------------

// Decide whether a gate runs for the triggering event. Only command gates can
// be event-scoped (via `on` / `base`); typed gates (audit, drift) always run.
// With no event context (local run / unit test) every gate is included.
function gateApplies(gate: Gate, event?: string, baseRef?: string): boolean {
  if (gate.type !== "command") return true;
  if (!event) return true;
  const prOnly = !!(gate.base && gate.base.length);
  const allowed = prOnly ? ["pull_request"] : (gate.on ?? ["push", "pull_request"]);
  if (!allowed.includes(event)) return false;
  // base set → only PRs targeting one of those branches.
  if (prOnly && baseRef && !gate.base!.includes(baseRef)) return false;
  return true;
}

function canReuseNisatsuAi(config: Config, ref: string, baseRef: string | undefined, opts: PlanOptions): boolean {
  const gate = config.gates["ai-service"];
  return opts.repository?.toLowerCase() === "agy-llc/nisatsu" &&
    opts.event === "pull_request" && baseRef === "staging" && /^refs\/pull\/[1-9][0-9]*\/merge$/.test(ref) &&
    /^(?!0{40}$)[a-f0-9]{40}$/.test(opts.checkoutSha ?? "") && opts.checkoutSha === opts.verifiedNisatsuAiHead &&
    gate?.type === "command" && gate.dir === "ai-service" && gate.setup === "none" && !gate.install &&
    !gate.environment && !gate.full_history && (gate.runner ?? config.defaults.runner) === "ubuntu-26.04" &&
    gate.run === "bash ../scripts/ci-ai-verification.sh";
}

export function buildPlan(config: Config, ref: string, opts: PlanOptions = {}): Plan {
  const baseRef = opts.baseRef?.replace(/^refs\/heads\//, "");
  if (opts.event === "merge_group" && !baseRef) {
    throw new Error("A merge group requires a target branch.");
  }
  const gateEvent = opts.event === "merge_group" ? "pull_request" : opts.event;
  const laptopComponents = new Set(opts.managedLaptopAttempt ? config.ci.laptop_pool?.components : []);
  const prReuse = config.ci.reuse_pull_request;
  const matchingTarget = prReuse !== undefined && prReuse.base === baseRef;
  const verifiedPR = matchingTarget && opts.event === "merge_group" &&
    /^(?!0{40}$)[a-f0-9]{40}$/.test(opts.checkoutTree ?? "") &&
    opts.checkoutTree === opts.verifiedPullRequestTree ? prReuse : undefined;
  const components = Object.entries(config.components)
    .filter(([id]) => !verifiedPR?.components.includes(id))
    .map(([id, comp]) => componentEntry(id, comp, config, laptopComponents.has(id)));
  const verifiedAi = canReuseNisatsuAi(config, ref, baseRef, opts);
  const gates = Object.entries(config.gates)
    .filter(([id, gate]) => !(verifiedAi && id === "ai-service") &&
      !verifiedPR?.gates.includes(id) && gateApplies(gate, gateEvent, baseRef))
    .map(([id, gate]) => gateEntry(id, gate, config));
  const smoke = Object.entries(config.smoke)
    .filter(([id]) => !opts.suite || id === opts.suite)
    .map(([id, suite]) => smokeEntry(id, suite, config));
  const deploy = buildDeployPlan(config, ref, opts);
  const plan: Plan = { components, gates, smoke, deploy };
  if (matchingTarget && opts.event === "pull_request") plan.canAttestPullRequest = true;
  const fromQueue = opts.event === "push" && ref === "refs/heads/staging" &&
    /^[1-9][0-9]*$/.test(opts.verifiedMergeGroupRun ?? "");
  const promotion = (opts.event === "push" && ref === "refs/heads/main") ||
    (opts.event === "pull_request" && baseRef === "main" && opts.headRef === "staging" &&
      /^refs\/pull\/[1-9][0-9]*\/merge$/.test(ref));
  const fromStaging = promotion && /^[1-9][0-9]*$/.test(opts.verifiedStagingRun ?? "");
  const reuse = fromQueue ? config.ci.reuse_merge_group : fromStaging ? config.ci.reuse_staging : undefined;
  if (!reuse) return plan;
  const covered = (id: string) => fromQueue
    ? gateApplies(config.gates[id]!, "pull_request", "staging")
    : gateApplies(config.gates[id]!, "push");
  return {
    ...plan,
    components: components.filter(({ id }) => !reuse.components.includes(id)),
    gates: gates.filter(({ id, environment }) =>
      environment !== "" || !reuse.gates.includes(id) || !covered(id),
    ),
  };
}
