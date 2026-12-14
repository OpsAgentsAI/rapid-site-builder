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

// FAIL CLOSED (card xffeULxX, bounce 1). The first audit built a row only for a step
// whose text matched an "install / bare python / bare pip in command position" regex,
// so every form the regexes missed (`sudo pip`, `env pip`, `bash -c "pip …"`, `uv pip`,
// `$pythonLocation/bin/pip`, `exec python`, `shell: python`, …) was simply absent and
// the guard said PASS. Now the rule is the inverse: on a pool job EVERY word whose
// basename is a Python/pip tool is a violation unless it is an absolute
// `$RUNNER_TEMP/<dir>/bin/…` path into a venv this job created EARLIER, or the
// `python -m venv "$RUNNER_TEMP/<dir>"` line that creates it. A word is read wherever
// it sits (any wrapper, quote, brace group or assignment), not only in command position.
const TOOL_WORD = /^(?:pip(?:\d+(?:\.\d+)*)?|pipx|python(?:\d+(?:\.\d+)*)?|pypy\d*|uvx?|poetry|pipenv|easy_install|conda)$/;
const VENV_BIN = /^\$\{?RUNNER_TEMP\}?\/(.+?)\/bin\/(?:pip(?:\d+(?:\.\d+)*)?|python(?:\d+(?:\.\d+)*)?)$/;
const VENV_TARGET = /^\$\{?RUNNER_TEMP\}?\/([^\s/][^\s]*?)\/?$/;
const MAKE_VENV = /(?:^|[\s;&|(\x60{])python(?:\d+(?:\.\d+)*)?[ \t]+-m[ \t]+venv\b([^\n;&|)\x60]*)/g;
const WRAPPERS = new Set(['sudo', 'env', 'exec', 'time', 'nohup', 'xargs', 'command', 'then', 'do', 'else', 'if', 'while', 'until', '!', '{']);
// Python packaging actions a `uses:` step can hide an install in (a deny list: it can only grow).
const PY_INSTALL_ACTION = /^\s*(?:- )?uses:\s*['"]?(?:py-actions\/|pre-commit\/action|snok\/install-poetry|astral-sh\/setup-uv|abatilo\/actions-poetry|pdm-project\/setup-pdm|conda-incubator\/)/;
const PY_SHELL = /^\s*(?:- )?shell:[ \t]*['"]?([^\n]*)/;

// `echo "…"` / `printf '…'` arguments are text, not calls — unless they hold `$(` or a backtick.
const dropEchoText = (body) => body.replace(
  /\b(?:echo|printf)\b(?:[ \t]+-\S+)*[ \t]+(?:"(?:[^"\\]|\\.)*"|'[^']*')/g,
  (m) => (/\$\(|\x60/.test(m) ? m : 'echo'));

// Scan one run body in order; `made` is the set of venv dirs created so far in this JOB.
const scanBody = (rawBody, made) => {
  const bad = [];
  const lines = dropEchoText(rawBody).split('\n').filter((l) => !/^\s*#/.test(l));
  for (let line of lines) {
    line = line.replace(MAKE_VENV, (m, args) => {
      const tgt = args.replace(/["']/g, '').split(/\s+/).map((w) => VENV_TARGET.exec(w)).find(Boolean);
      if (!tgt) return m; // `python -m venv .venv`: not job-private, falls through as bare python
      made.add(tgt[1]);
      return ' :';
    });
    let prev = []; // words of the current command, quotes removed
    for (const seg of line.split(/(;|&&|\|\||\||\(|\)|\x60|\$\()/)) {
      if (/^(?:;|&&|\|\||\||\(|\)|\x60|\$\()$/.test(seg)) { prev = []; continue; }
      for (const w of seg.split(/[\s"'=]+/).filter(Boolean)) {
        const base = w.slice(w.lastIndexOf('/') + 1);
        const vb = VENV_BIN.exec(w);
        if (vb) { if (!made.has(vb[1])) bad.push(`${w} (venv not created earlier in this job)`); }
        else if (TOOL_WORD.test(base)) {
          const afterVenvPython = prev.length >= 2 && prev[prev.length - 1] === '-m' && VENV_BIN.test(prev[prev.length - 2]);
          if (!(w === 'pip' && afterVenvPython)) bad.push(w);
        } else if (/\.py$/.test(w) && prev.every((p) => WRAPPERS.has(p) || /^-/.test(p))) {
          bad.push(`${w} (a .py run by shebang uses the shared python)`);
        }
        prev.push(w);
      }
    }
  }
  return bad;
};

const INSTALLS = /\bpip3?\b[^\n]*\binstall\b|\s-m\s+pip\s+install\b|\buv\s+pip\b|\bpipx\b/;

const auditJob = (file, job, workflowText = '') => {
  const steps = runSteps(job);
  const made = new Set();
  const bad = [];
  for (const s of steps) bad.push(...scanBody(s.body, made));
  const inRun = (i) => steps.some((s) => i > s.line && i < s.end);
  job.text.split('\n').forEach((l, i) => {
    if (inRun(i)) return;
    const sh = PY_SHELL.exec(l);
    if (sh && /(?:^|[\s/])(?:python|pypy|pip|uv)/.test(sh[1])) bad.push(`shell: ${sh[1].trim()}`);
    if (PY_INSTALL_ACTION.test(l)) bad.push(l.trim());
  });
  if (/^defaults:[ \t]*\n(?:[ \t]+.*\n|[ \t]*\n)*?[ \t]+shell:[ \t]*['"]?(?:python|pypy|pip|uv)/m.test(workflowText.endsWith('\n') ? workflowText : workflowText + '\n')) {
    bad.push('defaults: run: shell: python (workflow level)');
  }
  const pool = runsOnPool(job);
  return { file, job: job.name, pool, installs: steps.some((s) => INSTALLS.test(s.body)),
    venv: made.size > 0, violations: bad, ok: !pool || bad.length === 0 };
};

const auditRepo = (root) => {
  const rows = [];
  for (const file of workflowFiles(root)) {
    const code = loadWorkflow(root, file);
    for (const job of jobsOf(code)) {
      const row = auditJob(file, job, code);
      if (row.installs || row.venv || row.violations.length) rows.push(row);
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

// ── Fail-closed: every reviewer-listed input (bounce 1, 2026-12-11) ─────────
// The first audit only built a row for text its matchers recognised, so anything
// they missed passed. Each input below sits on a pool job that ALSO has a
// `python -m venv "$RUNNER_TEMP/v"` line, the case that used to read PASS.

const VENV = 'python -m venv "$RUNNER_TEMP/v"';
const verdictOf = (cmds, wrap = (s) => s) =>
  auditRepo(fixtureRepo({ 'a.yml': wrap(job(POOL, step([VENV, ...cmds]))) }));

const LEAKS = [
  'sudo pip install x',
  'env pip install x',
  'PIP_X=1 pip install x',
  'if pip install x; then :; fi',
  '{ pip install x; }',
  'bash -c "pip install x"',
  'uv pip install --system x',
  '"$pythonLocation/bin/pip" install x',
  'exec python run.py',
  'time python run.py',
  '/usr/bin/env python run.py',
  '.venv/bin/pip install x',
  'PY=python3; "$PY" run.py',
  'echo "$(pip install x)"',
  './scripts/run.py',
  'pipx install x',
  '"$RUNNER_TEMP/other/bin/pip" install x', // a venv this job never created
];

for (const cmd of LEAKS) {
  test(`fail-closed: \`${cmd}\` on a pool job (with a venv line) is flagged`, () => {
    const rows = verdictOf([cmd]);
    assert.ok(rows.length >= 1, `"${cmd}" produced no audit row at all`);
    assert.ok(rows.every((r) => r.ok === false), `"${cmd}" was accepted: ${JSON.stringify(rows)}`);
  });
}

test('fail-closed: a venv used BEFORE the line that creates it is flagged', () => {
  const rows = auditRepo(fixtureRepo({ 'a.yml': job(POOL, step([
    '"$RUNNER_TEMP/v/bin/python" -m pip install x', VENV]) ) }));
  assert.ok(rows.length >= 1 && rows.every((r) => r.ok === false), JSON.stringify(rows));
});

test('fail-closed: `shell: python` (step level) is bare-Python use even with no venv line', () => {
  const body = job(POOL, '      - name: s\n        shell: python {0}\n        run: |\n          print(1)');
  const rows = auditRepo(fixtureRepo({ 'a.yml': body }));
  assert.ok(rows.length >= 1 && rows.every((r) => r.ok === false), `shell: python passed: ${JSON.stringify(rows)}`);
});

test('fail-closed: `defaults: run: shell: python` (job and workflow level) is read', () => {
  const stepBody = '      - name: s\n        run: |\n          print(1)';
  const jobLevel = job(POOL, stepBody).replace('    steps:', '    defaults:\n      run:\n        shell: python {0}\n    steps:');
  const wfLevel = 'defaults:\n  run:\n    shell: python {0}\n' + job(POOL, stepBody);
  for (const [label, body] of [['job', jobLevel], ['workflow', wfLevel]]) {
    const rows = auditRepo(fixtureRepo({ 'a.yml': body }));
    assert.ok(rows.length >= 1 && rows.every((r) => r.ok === false), `${label}-level shell: python passed: ${JSON.stringify(rows)}`);
  }
});

test('fail-closed: a `uses:` step of a known Python installer on the pool is flagged', () => {
  const body = job(POOL, '      - uses: py-actions/py-dependency-install@v4\n        with:\n          path: req.txt');
  const rows = auditRepo(fixtureRepo({ 'a.yml': body }));
  assert.ok(rows.length >= 1 && rows.every((r) => r.ok === false), JSON.stringify(rows));
});

test('controls: the compliant venv forms, and non-calls, stay green', () => {
  for (const cmds of [
    ['"$RUNNER_TEMP/v/bin/python" -m pip install -r req.txt', '"${RUNNER_TEMP}/v/bin/python" run.py'],
    ['"$RUNNER_TEMP/v/bin/pip" install x'],
    ['echo "venv python: $("$RUNNER_TEMP/v/bin/python" -c \'import sys; print(sys.prefix)\')"'],
    ['# pip install x is the old way', 'echo "run pip later"'],
  ]) {
    const rows = verdictOf(cmds);
    assert.ok(rows.length >= 1, `control produced no row: ${cmds}`);
    assert.ok(rows.every((r) => r.ok === true), `control rejected ${JSON.stringify(cmds)}: ${JSON.stringify(rows)}`);
  }
});
