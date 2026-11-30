'use strict';
/**
 * CLASS GUARD — card xffeULxX (2nC0dzRb AC-3 survey).
 *
 * The self-hosted `gcp` pool shares ONE setup-python tool cache per runner
 * (`_work/_tool/Python/<ver>/x64/.../site-packages`). A pool job that runs a bare
 * `pip install` writes into it, and the next job on that runner (any repo) finds
 * those packages already "satisfied" — a deploy can bake against a stale or
 * foreign pin and nothing says so. The fix: every pool job that installs Python
 * packages does it into a job-private venv under $RUNNER_TEMP, and every later
 * python/pip call in that job uses the venv's binaries by path.
 *
 * Rule, per pool job:
 *   1. no pip/pip3 or bare `python -m pip` in command position;
 *   2. if the job installs anything, it creates a venv under $RUNNER_TEMP;
 *   3. no bare `python`/`python3` in command position except `python -m venv`
 *      (the interpreter setup-python supplies is only used to MAKE the venv).
 * Hosted jobs (fresh VM per job) are out of scope.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { workflowFiles, loadWorkflow, jobsOf, runsOnPool, runSteps } = require('../lib/poolNodeRuntime');

const REPO_ROOT = path.join(__dirname, '..');

// Command position: start of a line or after a shell separator / subshell opener.
const CMD = String.raw`(?:^|[;&|(\x60]|\$\()\s*`;
const BARE_PIP = new RegExp(`${CMD}(?:pip3?|python3?\\s+-m\\s+pip)\\b`, 'm');
const BARE_PY = new RegExp(`${CMD}python3?\\b(?!\\s+-m\\s+venv\\b)`, 'm');
const VENV_MADE = /python3?\s+-m\s+venv\b[^\n]*\$\{?RUNNER_TEMP\}?\//;
const INSTALLS = /\bpip3?\b[^\n]*\binstall\b|\s-m\s+pip\s+install\b/;

const auditJob = (file, job) => {
  const steps = runSteps(job);
  const bodies = steps.map((s) => s.body);
  const installs = bodies.some((b) => INSTALLS.test(b));
  const barePip = bodies.filter((b) => BARE_PIP.test(b)).length;
  const barePy = bodies.filter((b) => BARE_PY.test(b)).length;
  const venv = bodies.some((b) => VENV_MADE.test(b));
  return { file, job: job.name, pool: runsOnPool(job), installs, venv, barePip, barePy,
    ok: !runsOnPool(job) || (barePip === 0 && barePy === 0 && (!installs || venv)) };
};

const auditRepo = (root) => {
  const rows = [];
  for (const file of workflowFiles(root)) {
    for (const job of jobsOf(loadWorkflow(root, file))) {
      const row = auditJob(file, job);
      if (row.installs || row.barePy || row.barePip) rows.push(row);
    }
  }
  return rows;
};

const fixtureRepo = (files) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pool-pip-'));
  const dir = path.join(root, '.github', 'workflows');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return root;
};
const job = (runsOn, steps) =>
  `name: f\non:\n  workflow_dispatch:\njobs:\n  j:\n    runs-on: ${runsOn}\n    steps:\n      - uses: actions/setup-python@v5\n${steps}\n`;
const POOL = '[self-hosted, linux, x64, gcp]';
const step = (cmds) => `      - name: s\n        run: |\n${cmds.map((c) => `          ${c}`).join('\n')}`;

// ── The live tree ───────────────────────────────────────────────────────────

test('the census is not vacuous — it finds the deploy-engine install', () => {
  const rows = auditRepo(REPO_ROOT);
  assert.ok(rows.some((r) => `${r.file}:${r.job}` === 'deploy-engine.yml:deploy-engine'),
    `deploy-engine.yml:deploy-engine dropped out of the census (rows: ${JSON.stringify(rows)})`);
});

test('every pool job that installs Python packages does it in a $RUNNER_TEMP venv', () => {
  const bad = auditRepo(REPO_ROOT).filter((r) => !r.ok);
  assert.deepStrictEqual(bad, [],
    'pool job(s) touch the SHARED tool-cache Python (bare pip/python, or no $RUNNER_TEMP venv):\n' +
    bad.map((r) => `  - ${r.file}:${r.job} ${JSON.stringify(r)}`).join('\n'));
});

test('card xffeULxX: deploy-engine installs and deploys through the venv, pinned by name', () => {
  const code = loadWorkflow(REPO_ROOT, 'deploy-engine.yml');
  const j = jobsOf(code).find((x) => x.name === 'deploy-engine');
  assert.ok(j, 'deploy-engine job vanished');
  const row = auditJob('deploy-engine.yml', j);
  assert.strictEqual(row.pool, true, 'deploy-engine is no longer a pool job — re-read this guard before relaxing it');
  assert.strictEqual(row.venv, true, 'deploy-engine no longer creates a $RUNNER_TEMP venv');
  assert.strictEqual(row.ok, true, `deploy-engine touches the shared tool-cache Python: ${JSON.stringify(row)}`);
  // AC-3 (no change to what the job does): same requirements file, same deploy script,
  // both now run by the venv interpreter.
  const bodies = runSteps(j).map((s) => s.body).join('\n');
  assert.match(bodies, /"\$RUNNER_TEMP\/venv\/bin\/python" -m pip install -r agents\/requirements\.txt/);
  assert.match(bodies, /"\$RUNNER_TEMP\/venv\/bin\/python" scripts\/deploy_agent_engine\.py/);
  // AC-2: the step log names the venv path.
  assert.match(bodies, /echo "venv: \$RUNNER_TEMP\/venv"/);
});

// ── The matcher, on fixtures with controls ──────────────────────────────────

test('a bare pip install on the pool is flagged; the venv form of the same install passes', () => {
  const bare = auditRepo(fixtureRepo({ 'a.yml': job(POOL, step(['pip install -r req.txt'])) }));
  assert.strictEqual(bare.length, 1);
  assert.strictEqual(bare[0].ok, false, 'a bare pool pip install was accepted');
  for (const cmd of ['python -m pip install x', 'pip3 install x', 'cd a && pip install x', 'python3 -m pip install -U pip']) {
    const [r] = auditRepo(fixtureRepo({ 'a.yml': job(POOL, step([cmd])) }));
    assert.ok(r, `"${cmd}" was not seen`);
    assert.strictEqual(r.ok, false, `"${cmd}" was accepted on the pool`);
  }
  // CONTROL: the same install through a $RUNNER_TEMP venv is compliant.
  const fixed = auditRepo(fixtureRepo({ 'a.yml': job(POOL, step([
    'python -m venv --clear "$RUNNER_TEMP/venv"',
    '"$RUNNER_TEMP/venv/bin/python" -m pip install -r req.txt',
    '"$RUNNER_TEMP/venv/bin/python" run.py']) ) }));
  assert.strictEqual(fixed.length, 1);
  assert.strictEqual(fixed[0].ok, true, `the venv control failed: ${JSON.stringify(fixed[0])}`);
});

test('a later bare `python` (the tool-cache interpreter) is flagged even after a venv install', () => {
  const [r] = auditRepo(fixtureRepo({ 'a.yml': job(POOL, step([
    'python -m venv "$RUNNER_TEMP/venv"',
    '"$RUNNER_TEMP/venv/bin/python" -m pip install x',
    'python run.py']) ) }));
  assert.strictEqual(r.ok, false, 'a bare python after the venv was accepted — it would not see the venv packages');
});

test('a venv OUTSIDE $RUNNER_TEMP does not count (the workspace persists across jobs)', () => {
  const [r] = auditRepo(fixtureRepo({ 'a.yml': job(POOL, step([
    'python -m venv .venv', '.venv/bin/python -m pip install x']) ) }));
  assert.strictEqual(r.venv, false);
  assert.strictEqual(r.ok, false, 'a workspace venv was accepted as job-private');
});

test('hosted jobs are out of scope; a pip mention in an argument is not a call', () => {
  const [hosted] = auditRepo(fixtureRepo({ 'a.yml': job('ubuntu-latest', step(['pip install x'])) }));
  assert.strictEqual(hosted.pool, false);
  assert.strictEqual(hosted.ok, true, 'a hosted (fresh-VM) job was held to the pool rule');
  const echo = auditRepo(fixtureRepo({ 'a.yml': job(POOL, step(['echo "run pip later"'])) }));
  assert.deepStrictEqual(echo, [], 'a pip mention inside an echo was read as an install');
});
