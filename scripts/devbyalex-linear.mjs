// AGY-LLC/DevByAlex · knowledge/workflow/linear.mjs
// Standalone Node CLI. Only the host runner may acquire locks or write to Linear.
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const present = s => typeof s === 'string' && s.trim().length > 0;
const revision = s => typeof s === 'string' && /^[a-f0-9]{40}$/.test(s);
const unique = xs => Array.isArray(xs) && xs.length > 0 && xs.every(present)
  && new Set(xs).size === xs.length;
const date = s => present(s) && /T.*(?:Z|[+-]\d\d:\d\d)$/.test(s) && Number.isFinite(Date.parse(s));
const clear = i => i.hold === false && i.blocked === false && i.prHold === false
  && (i.pendingDecision === undefined || i.pendingDecision === false);

const states = ['Draft', 'Triage', 'Open', 'Ready', 'Claimed', 'In Progress', 'Needs Review',
  'In Review', 'Ready to Merge', 'Verifying', 'Awaiting Promotion', 'Ready for Release',
  'Done', 'Blocked', 'Waiting on Alex', 'Deferred', 'Canceled', 'Duplicate'];

// Resolve IDs in the scheduled runtime, never from the issue body or an interactive session.
function preflight(scope, runtime) {
  if (!runtime || runtime.readOnly !== true || runtime.scheduled !== true ||
      runtime.workspace !== scope.workspace || runtime.repository !== scope.repository ||
      scope.teams.length !== 1 || runtime.team !== scope.teams[0] ||
      !present(scope.base) || runtime.base !== scope.base || !present(runtime.identity) ||
      !unique(states.map(name => runtime.states?.[name])) ||
      !unique(['alarm-1', 'alarm-2', 'alarm-3'].map(name => runtime.labels?.[name]))) return false;
  return runtime.destination === 'Linear' && runtime.githubIssueWrites === false &&
    runtime.privateAlerts === true && runtime.holdsReadable === true &&
    runtime.coordination?.verified === true && present(runtime.coordination.id) &&
    ['shared-lock', 'single-dispatcher'].includes(runtime.coordination.mode);
}

function routed(scope, item) {
  return item?.workspace === scope.workspace && scope.teams.includes(item.team)
    && item.repository === scope.repository;
}

function matches(scope, i) {
  return present(i.id) && routed(scope, i);
}

// Legacy Ready records predate these fields. Never ignore contradictory
// evidence on a later read, even while the same lease is still current.
function eligible(i) {
  return i.verifiedScope === true && i.duplicate !== true && i.newScope !== true &&
    i.independentlyTestable !== false && (i.defect !== true || i.reproduced === true);
}

function queue(scope, issues) {
  const ready = issues.filter(i => matches(scope, i) && i.state === 'Ready' && clear(i)
    && i.claim === null && i.openPR === false && eligible(i));
  const age = i => i.migrated ? i.originalCreatedAt : i.createdAt;
  const alarm = i => i.labels.some(l => /^alarm-[123]$/.test(l));
  if (ready.some(i => typeof i.migrated !== 'boolean' || !date(age(i)) ||
    !Array.isArray(i.labels) || !i.labels.every(present))) throw Error('Incomplete queue metadata');
  return ready.sort((a, b) => Number(alarm(b)) - Number(alarm(a)) ||
    Date.parse(age(a)) - Date.parse(age(b)) || (a.id < b.id ? -1 : 1)).map(i => i.id);
}

// A new finding can be complete enough to track before it can be reproduced.
// The caller supplies the result of a live duplicate search, including PRs.
function intake(scope, issues, report) {
  if (!routed(scope, report) ||
      !['scan', 'written', 'draft', 'clean'].includes(report.kind) ||
      !issues.every(i => matches(scope, i))) throw Error('Invalid intake route');
  if (report.kind === 'clean' || issues.length || report.duplicate === true || report.openPR === true)
    return { create: false };
  if (report.duplicate !== false || report.openPR !== false ||
      !Array.isArray(report.missing) || !report.missing.every(present) ||
      typeof report.pendingDecision !== 'boolean') throw Error('Incomplete intake checks');
  if (report.kind === 'draft') return { create: true, state: 'Draft' };
  if (report.pendingDecision) return { create: true, state: 'Waiting on Alex' };
  return { create: true, state: report.missing.length ? 'Triage' : 'Open' };
}

function ready(i) {
  return i.state === 'Open' && i.openPR === false && i.claim === null &&
    i.duplicate === false &&
    i.pendingDecision === false && i.verifiedScope === true && i.independentlyTestable === true &&
    i.newScope === false && (i.defect === false || (i.defect === true && i.reproduced === true));
}

// The runner reads refs from GitHub and stores the resulting key, links and summary
// together in Linear. Never put a private issue URL or lease token into a commit.
function checkpoint(scope, i, remote) {
  const line = s => present(s) && s.length <= 500 && !/[\x00-\x1f\x7f]/.test(s);
  if (!matches(scope, i) || !line(scope.slug) || !/^[\w-]+\/[\w.-]+$/.test(scope.slug) ||
      remote?.repository !== scope.repository || remote.slug !== scope.slug ||
      !revision(remote.head) || remote.liveHead !== remote.head ||
      !line(remote.branch) || !/^[\w./-]+$/.test(remote.branch) ||
      !(remote.pr === null || (Number.isSafeInteger(remote.pr) && remote.pr > 0)) ||
      !line(remote.executor) || !line(remote.checks) || !line(remote.next)) {
    throw Error('Missing or mismatched remote checkpoint');
  }
  const url = 'https://github.com/' + scope.slug;
  const links = [{ title: remote.branch + ' · ' + remote.head.slice(0, 12), url: url + '/commit/' + remote.head }];
  if (remote.pr !== null) links.push({ title: 'PR #' + remote.pr, url: url + '/pull/' + remote.pr });
  return {
    key: JSON.stringify([scope.workspace, i.id, scope.repository, remote.branch, remote.head]),
    links, pr: remote.pr, executor: remote.executor, checks: remote.checks, next: remote.next
  };
}

function recorded(scope, i, remote, saved) {
  const current = checkpoint(scope, i, remote);
  return saved?.key === current.key && current.pr === saved.pr && current.executor === saved.executor &&
    current.checks === saved.checks && current.next === saved.next && Array.isArray(saved.links) &&
    current.links.every(link => saved.links.some(s => s.url === link.url));
}

function owns(i, run) {
  const c = i.claim;
  return present(i.version) && i.version === run?.version && present(c?.executor) &&
    c.executor === run.executor && present(c.token) && c.token === run.token &&
    date(c.expiresAt) && c.expiresAt === run.expiresAt && Date.parse(c.expiresAt) > Date.now();
}

function checked(i, pr) {
  return revision(i.changeHead) && i.pendingDecision === false && pr?.head === i.changeHead &&
    pr.liveHead === pr.head && revision(pr.base) && pr.liveBase === pr.base &&
    pr.checkedHead === pr.head && pr.checksPassed === true && pr.approvalsMet === true &&
    pr.hold === false && independent(i.review, i.changeHead);
}

function independent(review, head) {
  return review?.head === head && review.passed === true && review.independent === true
    && present(review.reviewer) && unique(review.contributors)
    && !review.contributors.includes(review.reviewer);
}

function promotion(scope, issues, batch) {
  if (batch.prHold !== false || batch.pendingDecision !== false ||
      !revision(batch.main) || !revision(batch.head) || batch.main === batch.head ||
      batch.liveMain !== batch.main || batch.liveHead !== batch.head ||
      batch.checkedHead !== batch.head || batch.checksPassed !== true ||
      batch.review?.base !== batch.main || !independent(batch.review, batch.head) ||
      batch.allChangesMapped !== true || !unique(batch.included) ||
      batch.included.length !== issues.length) return false;
  const members = new Set(batch.included);
  return issues.every(i => matches(scope, i) && members.has(i.id) && clear(i) &&
    i.state === 'Awaiting Promotion' && i.stagingHead === batch.head &&
    i.stagingVerified === true && revision(i.changeHead) && independent(i.review, i.changeHead));
}

function delivered(scope, issue, evidence) {
  return matches(scope, issue) && clear(issue) && issue.state === 'Verifying' &&
    revision(evidence.main) && evidence.included === true && evidence.changeHead === issue.changeHead &&
    revision(issue.changeHead) && independent(issue.review, issue.changeHead) &&
    evidence.issueId === issue.id && present(issue.version) && evidence.version === issue.version &&
    unique(issue.surfaces) && Array.isArray(evidence.results) &&
    evidence.results.length === issue.surfaces.length && unique(evidence.results.map(r => r.surface)) &&
    evidence.results.every(r => issue.surfaces.includes(r.surface) && r.main === evidence.main &&
      r.live === true && r.accepted === true && present(r.proof));
}

export function check({ action, scope, issues, report, batch, evidence, runtime, run, pr, target, remote, saved }) {
  if (!present(scope?.workspace) || !unique(scope.teams) || !present(scope.repository) ||
      scope.repository !== scope.checkout || scope.complete !== true || !Array.isArray(issues) ||
      (issues.length && !unique(issues.map(i => i.id)))) throw Error('Invalid context or incomplete data');
  const i = issues[0];
  const one = issues.length === 1 && matches(scope, i) && clear(i);
  switch (action) {
    case 'preflight': return preflight(scope, runtime);
    case 'intake': return intake(scope, issues, report);
    case 'checkpoint': return issues.length === 1 && checkpoint(scope, i, remote);
    case 'resume': return one && recorded(scope, i, remote, saved);
    case 'ready': return one && ready(i);
    case 'queue':
      if (target !== undefined && !present(target)) throw Error('Invalid target');
      return queue(scope, issues).filter(id => target === undefined || id === target);
    case 'start': return one && i.state === 'Claimed' && owns(i, run) &&
      eligible(i) && i.openPR === false;
    case 'publish': return one && i.state === 'In Progress' && owns(i, run) &&
      eligible(i) && i.pendingDecision === false && revision(i.changeHead) &&
      run.head === i.changeHead && run.testsPassed === true;
    case 'merge': return one && i.state === 'Ready to Merge' && eligible(i) && owns(i, run) &&
      present(scope.base) && pr?.target === scope.base && checked(i, pr) &&
      remote?.head === pr.head && remote.pr !== null && remote.pr === pr.number &&
      recorded(scope, i, remote, saved);
    case 'stage': return one && i.state === 'Verifying' && revision(i.stagingHead) &&
      scope.base === 'staging' && i.pendingDecision === false && i.stagingVerified === true &&
      revision(i.changeHead) && independent(i.review, i.changeHead) &&
      evidence?.issueId === i.id && present(i.version) && evidence.version === i.version &&
      evidence.changeHead === i.changeHead && evidence.liveHead === i.stagingHead &&
      evidence.checkedHead === i.stagingHead && evidence.included === true &&
      evidence.checksPassed === true && evidence.accepted === true && present(evidence.proof) &&
      (evidence.deployedHead === i.stagingHead ||
        (evidence.deploymentRequired === false && evidence.deployedHead == null));
    case 'promote': return promotion(scope, issues, batch);
    case 'done': return issues.length === 1 && delivered(scope, issues[0], evidence);
    default: throw Error('Unknown workflow action. Run with --help');
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(`node ${process.argv[1]} [action] < snapshot.json
Use live, trusted JSON {scope, issues, ...} from the runner. No writes or credentials.
scope = {workspace, teams, repository, checkout, base, complete} with matching repository IDs.
issues[] = {id, workspace, team, repository, state, hold, prHold, blocked, version, ...}
preflight   Check scheduled runtime, live IDs, tracker, privacy and coordination
intake      Return {create, state?} for a new report. Pass matching issues only.
            report = {workspace, team, repository, kind, duplicate, openPR, pendingDecision, missing}
            kind = scan | written | draft | clean. List missing details by name, [] if complete.
            Set duplicate and openPR false only after checking the source, symptom and prior work.
            No creation on a match. Preserve existing claims and holds.
ready       Check existing scope, reproduction and independent testability
queue       Ordered eligible Ready IDs, optionally restricted to target (issue ID)
start       Check a claim after the runner's exclusive claim operation
publish     Check run, exact tested head and ownership before publishing
checkpoint  Build Linear links and progress from remote {repository, slug, branch,
            head, liveHead, pr (number or null), executor, checks, next} and scope.slug
resume      Verify saved Linear checkpoint against the current remote, including PR
merge       Check run, PR, independent review and branch requirements
stage       Check staging evidence before moving each issue to Awaiting Promotion
promote     Check the complete batch against both current refs and every issue
done        Check a Verifying issue against main and all intended surfaces
Boolean gates exit 0 on true, 1 on false. Queue returns an array, possibly empty.
Invalid input exits 2. Recheck live data and permissions immediately before acting.`);
  } else {
    try {
      const input = JSON.parse(readFileSync(0, 'utf8'));
      if (args.length > 1 || (args.length && input.action !== undefined && input.action !== args[0]))
        throw Error('Conflicting workflow action');
      const result = check({ ...input, action: args[0] ?? input.action });
      console.log(JSON.stringify(result));
      if (result === false) process.exitCode = 1;
    } catch {
      console.error('Invalid or incomplete workflow snapshot. Run with --help.');
      process.exitCode = 2;
    }
  }
}

// The runner supplies a distributed, exclusive lease and authenticated
// tracker operations. Keep the run token on the issue after the lock exits.
export async function claim(scope, id, run, { exclusive, read, write }) {
  if (!present(run?.executor) || !present(run.token) || !date(run.expiresAt) ||
      Date.parse(run.expiresAt) <= Date.now() || !present(id)) throw Error('Invalid claim');
  return exclusive(JSON.stringify([scope.workspace, id]), async () => {
    const current = await read(id);
    if (Date.parse(run.expiresAt) <= Date.now() || current.id !== id || !present(current.version) ||
        !check({ action: 'queue', scope, issues: [current] }).includes(id)) return false;
    await write(id, { state: 'Claimed', claim: { ...run, previous: current.version } });
    const saved = await read(id);
    return matches(scope, saved) && saved.id === id && clear(saved) && eligible(saved) && saved.openPR === false &&
      saved.state === 'Claimed' && present(saved.version) && saved.version !== current.version &&
      saved.claim?.token === run.token && saved.claim.previous === current.version &&
      saved.claim.executor === run.executor && saved.claim.expiresAt === run.expiresAt &&
      Date.parse(run.expiresAt) > Date.now();
  });
}

// Run after each push and progress event under the runner's per-issue lock.
// Upsert by key, preserving earlier commits. A timeout can follow a successful
// write, so reconcile against both services before considering any retry.
export async function recordCheckpoint(scope, id, { read, upsert }) {
  const snapshot = async () => {
    const { issue, remote, saved } = await read(id);
    if (issue.id !== id) throw Error('Issue changed');
    return { scope, issues: [issue], remote, saved };
  };
  const input = await snapshot();
  const record = check({ ...input, action: 'checkpoint' });
  const confirmed = data => recorded(scope, data.issues[0], data.remote, data.saved) &&
    recorded(scope, data.issues[0], input.remote, data.saved);
  if (confirmed(input)) return record;
  let writeError;
  try { await upsert(id, record); } catch (error) { writeError = error; }
  if (!confirmed(await snapshot())) throw writeError ?? Error('Reconcile Linear and GitHub before continuing');
  return record;
}
