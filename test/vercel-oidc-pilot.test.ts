import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { parse } from "yaml";

const workflow = parse(readFileSync(new URL(
  "../examples/agy-ci/callers/vercel-oidc-pilot.yml.template",
  import.meta.url,
), "utf8"));
const job = workflow.jobs.preview;
const [prepare, authenticate, deploy] = job.steps;

test("OIDC preview is manually dispatched on protected staging with job-only OIDC", () => {
  assert.deepEqual(Object.keys(workflow.on), ["workflow_dispatch"]);
  assert.deepEqual(workflow.permissions, {});
  assert.deepEqual(Object.keys(workflow.jobs), ["preview"]);
  assert.equal(job.if, "${{ github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/staging' && github.ref_protected }}");
  assert.equal(job.environment, "vercel-oidc-pilot");
  assert.deepEqual(job.permissions, { "id-token": "write" });
  assert.match(authenticate.uses, /^vercel\/authenticate-cli-action@[a-f0-9]{40}$/);
  assert.equal(Object.keys(authenticate.with).sort().join(","), "audience,policy,team");
  assert.equal(authenticate["continue-on-error"], undefined);
  assert.doesNotMatch(JSON.stringify(job), /secrets\.|actions\/checkout|--prod|--token/);
  assert.match(prepare.run, /npm install --ignore-scripts --global vercel@55\.0\.0/);
  assert.match(deploy.run, /vercel deploy --prebuilt --target=preview --yes/);
  assert.match(deploy.run, /test "\$actual" = "\$expected"/);
});

const mockShell = String.raw`
cd() { :; }
env() {
  case "$1 $2" in
    "-u ACTIONS_ID_TOKEN_REQUEST_TOKEN")
      [[ "$*" == *"vercel deploy --prebuilt --target=preview --yes"* ]] || return 7
      printf 'deployed\n' >&2
      [[ "$MOCK_DEPLOY" == ok ]] || return 10
      printf '%s\n' "$MOCK_URL"
      ;;
    "-u VERCEL_TOKEN")
      [[ "${"$"}{*: -1}" == https://oidc-fixture.vercel.app/pilot.txt ]] || return 8
      printf 'smoke attempted\n' >&2
      [[ "$MOCK_HTTP" == ok ]] || return 22
      printf '%s\n' "$MOCK_MARKER"
      ;;
    *) return 9 ;;
  esac
}
cat() { printf 'abc:123:1\n'; }
`;

const executions = [
  { name: "exact marker passes", overrides: {}, status: 0, deploy: true, http: true },
  { name: "missing OIDC output fails before deploy", overrides: { VERCEL_TOKEN: "" }, status: 1, deploy: false, http: false },
  { name: "CLI failure stops before HTTP", overrides: { MOCK_DEPLOY: "fail" }, status: 10, deploy: true, http: false },
  { name: "unexpected URL stops before HTTP", overrides: { MOCK_URL: "https://fixture.invalid" }, status: 1, deploy: true, http: false },
  { name: "HTTP error fails", overrides: { MOCK_HTTP: "fail" }, status: 22, deploy: true, http: true },
  { name: "stale marker fails", overrides: { MOCK_MARKER: "stale" }, status: 1, deploy: true, http: true },
] as const;

for (const entry of executions) {
  test(entry.name, () => {
    const result = spawnSync("bash", ["--noprofile", "--norc", "-euo", "pipefail", "-c", mockShell + deploy.run], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        VERCEL_TOKEN: "fixture",
        RUNNER_TEMP: "/not-used",
        MOCK_DEPLOY: "ok",
        MOCK_URL: "https://oidc-fixture.vercel.app",
        MOCK_HTTP: "ok",
        MOCK_MARKER: "abc:123:1",
        ...entry.overrides,
      },
    });
    assert.equal(result.status, entry.status, result.stderr);
    assert.equal(result.stderr.includes("deployed"), entry.deploy);
    assert.equal(result.stderr.includes("smoke attempted"), entry.http);
    assert.equal(result.stdout.includes("Verified preview"), entry.status === 0);
  });
}
