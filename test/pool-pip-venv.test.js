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
const VENV_BIN = /^\$\{?RUNNER_TEMP\}?\/([^$\s`]+?)\/bin\/(?:pip(?:\d+(?:\.\d+)*)?|python(?:\d+(?:\.\d+)*)?)$/;
const VENV_TARGET = /^\$\{?RUNNER_TEMP\}?\/([^$\s`]+?)\/?$/;
const SAFE_VENV_FLAGS = new Set(['--clear', '--copies', '--symlinks', '--without-pip', '--upgrade-deps']);
const MAKE_VENV = /(?:^|[\s;&|(\x60{])python(?:\d+(?:\.\d+)*)?[ \t]+-m[ \t]+venv\b([^\n;&|)\x60]*)/g;
const WRAPPERS = new Set(['sudo', 'env', 'exec', 'time', 'nohup', 'xargs', 'command', 'then', 'do', 'else', 'if', 'while', 'until', '!', '{']);
const SHELL_BINS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
// Closed allowlist of non-Python-installing actions permitted on pool jobs (card xffeULxX bounce 2).
// Local actions (`./...`), reusable workflows, and any unlisted action fail closed.
const ALLOWED_POOL_USES = /^(?:actions\/(?:checkout|setup-node|setup-python|cache|upload-artifact|download-artifact)|google-github-actions\/(?:auth|setup-gcloud))@/;
const USES_LINE = /^\s*(?:- )?uses:\s*['"]?([^\s'"#]+)/;
const JOB_USES_LINE = /^    uses:\s*['"]?([^\s'"#]+)/;
const PY_SHELL = /^\s*(?:- )?shell:[ \t]*['"]?([^\n]*)/;

// Safe relative path under $RUNNER_TEMP: rejects empty segments, `.` and `..` traversal,
// leading dashes, variables, and shell metacharacters.
const isSafeTempSubpath = (rel) => {
  if (!rel || /[$`*?\\]/.test(rel)) return false;
  const parts = rel.split('/');
  return parts.length > 0 && parts.every((p) => p && p !== '.' && p !== '..' && !p.startsWith('-'));
};

// `echo "…"` / `printf '…'` arguments are text, not calls — unless they hold `$(` or a backtick.
const dropEchoText = (body) => body.replace(
  /\b(?:echo|printf)\b(?:[ \t]+-\S+)*[ \t]+(?:"(?:[^"\\]|\\.)*"|'[^']*')/g,
  (m) => (/\$\(|\x60/.test(m) ? m : 'echo'));

// Split a single shell command segment into whitespace-separated tokens, keeping
// quoted substrings intact (so `p"i"p` stays one token and `bash -c "pip install x"` keeps its arg).
const splitShellTokens = (seg) => {
  const tokens = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (q) {
      cur += ch;
      if (ch === '\\' && q === '"' && i + 1 < seg.length) { cur += seg[++i]; }
      else if (ch === q) { q = null; }
    } else if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
    } else if (ch === '\\' && i + 1 < seg.length) {
      cur += ch + seg[++i];
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
};

// Strip shell quotes and single-char backslash escapes (`p"i"p` -> `pip`, `\pip` -> `pip`).
const unquoteToken = (tok) => {
  let out = '';
  let q = null;
  for (let i = 0; i < tok.length; i++) {
    const ch = tok[i];
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < tok.length) out += tok[++i];
      else if (ch === q) q = null;
      else out += ch;
    } else if (ch === '"' || ch === "'") {
      q = ch;
    } else if (ch === '\\' && i + 1 < tok.length) {
      out += tok[++i];
    } else {
      out += ch;
    }
  }
  return out;
};

// Extract default/alternate words inside `${VAR:-word}` / `${VAR:=word}` / `${VAR:+word}`.
const paramExpansionValues = (raw) => {
  const vals = [];
  const re = /\$\{[A-Za-z_][A-Za-z0-9_]*:?[-=+?]([^}]*)\}/g;
  let m;
  while ((m = re.exec(raw)) !== null) vals.push(unquoteToken(m[1]));
  return vals;
};

// Resolve a repo-relative script path safely under `root` and scan it, or fail closed.
const auditNonInlineScript = (scriptToken, made, root, seen, bad) => {
  if (!root || /[$`*?\\]/.test(scriptToken) || path.isAbsolute(scriptToken)) {
    bad.push(`${scriptToken} (non-inline script cannot be audited)`);
    return;
  }
  const abs = path.resolve(root, scriptToken);
  const rootReal = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
  if (!fs.existsSync(abs)) {
    bad.push(`${scriptToken} (non-inline script not found in repo — cannot audit)`);
    return;
  }
  const st = fs.lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    bad.push(`${scriptToken} (non-inline script is not a regular repo file)`);
    return;
  }
  const real = fs.realpathSync(abs);
  if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
    bad.push(`${scriptToken} (non-inline script escapes repo root)`);
    return;
  }
  if (seen.has(real)) return;
  seen.add(real);
  const body = fs.readFileSync(real, 'utf8');
  bad.push(...scanBody(body, made, root, seen));
};

// Find the closing `)` of a `$(...)` starting at `start` (just after `$(`), respecting quotes.
const findCmdSubEnd = (line, start) => {
  let depth = 1;
  let q = null;
  let j = start;
  while (j < line.length && depth > 0) {
    const c = line[j];
    if (q === "'") { if (c === "'") q = null; j++; continue; }
    if (q === '"') {
      if (c === '\\' && j + 1 < line.length) { j += 2; continue; }
      if (c === '"') q = null;
      j++;
      continue;
    }
    if (c === '\\' && j + 1 < line.length) { j += 2; continue; }
    if (c === '"' || c === "'") { q = c; j++; continue; }
    if (c === '(') depth++;
    else if (c === ')') depth--;
    j++;
  }
  return j;
};

// Split a line into shell command segments, respecting single/double quotes and
// backslash escapes — while still surfacing `$(...)` and unescaped backticks inside
// double quotes so `echo "$(pip install x)"` is scanned.
const splitCommandSegments = (line) => {
  const segs = [];
  let cur = '';
  let q = null;
  const push = () => { if (cur.trim()) segs.push(cur); cur = ''; };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q === "'") {
      cur += ch;
      if (ch === "'") q = null;
      continue;
    }
    if (q === '"') {
      if (ch === '\\' && i + 1 < line.length) { cur += ch + line[++i]; continue; }
      if (ch === '"') { cur += ch; q = null; continue; }
      if (ch === '$' && line[i + 1] === '(') {
        const j = findCmdSubEnd(line, i + 2);
        segs.push(...splitCommandSegments(line.slice(i + 2, j - 1)));
        cur += '$_SUB_';
        i = j - 1;
        continue;
      }
      if (ch === '`') {
        let j = i + 1;
        while (j < line.length && line[j] !== '`') {
          if (line[j] === '\\' && j + 1 < line.length) { j += 2; continue; }
          j++;
        }
        segs.push(...splitCommandSegments(line.slice(i + 1, j)));
        cur += '$_SUB_';
        i = j;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) { cur += ch + line[++i]; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === '$' && line[i + 1] === '(') {
      const j = findCmdSubEnd(line, i + 2);
      segs.push(...splitCommandSegments(line.slice(i + 2, j - 1)));
      cur += '$_SUB_';
      i = j - 1;
      continue;
    }
    if ((ch === '&' && line[i + 1] === '&') || (ch === '|' && line[i + 1] === '|')) {
      push(); i++; continue;
    }
    if (ch === ';' || ch === '|' || ch === '`') {
      push(); continue;
    }
    if (ch === '(' || ch === ')') {
      // Only treat `(` as a subshell delimiter when preceded by whitespace or operator
      // (so JS `require("./foo")` inside a `node` heredoc stays one token).
      const prevCh = i > 0 ? line[i - 1] : '';
      if (ch === ')' || !prevCh || /[\s;|&(]/.test(prevCh)) { push(); continue; }
    }
    cur += ch;
  }
  push();
  return segs;
};

// Scan one run body in order; `made` is the set of venv dirs created so far in this JOB.
const scanBody = (rawBody, made, root = null, seen = new Set()) => {
  const bad = [];
  const joined = rawBody.replace(/\\\r?\n/g, ' ');
  const lines = dropEchoText(joined).split('\n').filter((l) => !/^\s*#/.test(l));
  for (let line of lines) {
    line = line.replace(MAKE_VENV, (m, args) => {
      const words = splitShellTokens(args).map(unquoteToken).filter(Boolean);
      const flags = words.filter((w) => w.startsWith('-'));
      const positionals = words.filter((w) => !w.startsWith('-'));
      // Reject --system-site-packages (and any unknown flag) — not job-private.
      if (flags.some((f) => !SAFE_VENV_FLAGS.has(f))) return m;
      if (positionals.length !== 1) return m;
      const tgt = VENV_TARGET.exec(positionals[0]);
      if (!tgt || !isSafeTempSubpath(tgt[1])) return m; // outside $RUNNER_TEMP or contains `..`
      made.add(tgt[1]);
      return ' :';
    });
    let prev = []; // unquoted words of the current command
    for (const seg of splitCommandSegments(line)) {
      prev = [];
      const rawTokens = splitShellTokens(seg);
      let cmdIdx = 0;
      for (let ti = 0; ti < rawTokens.length; ti++) {
        const raw = rawTokens[ti];
        const w = unquoteToken(raw);
        if (!w) continue;
        // Skip env assignments (FOO=bar) in command position, while still checking their RHS for tools.
        const isAssign = ti === cmdIdx && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w);
        if (isAssign) {
          const rhs = w.slice(w.indexOf('=') + 1);
          const rhsBase = rhs.slice(rhs.lastIndexOf('/') + 1);
          if (TOOL_WORD.test(rhsBase)) bad.push(w);
          for (const pv of paramExpansionValues(raw)) {
            if (TOOL_WORD.test(pv.slice(pv.lastIndexOf('/') + 1))) bad.push(raw);
          }
          cmdIdx = ti + 1;
          prev.push(w);
          continue;
        }
        const inCmdPos = ti === cmdIdx;
        if (inCmdPos && WRAPPERS.has(w)) {
          cmdIdx = ti + 1;
          prev.push(w);
          continue;
        }
        // Fail closed on `eval` in command position.
        if (inCmdPos && w === 'eval') {
          bad.push(`${raw} (eval hides arbitrary commands)`);
          prev.push(w);
          continue;
        }
        // Check `source <file>` / `. <file>` and `bash|sh <script>` / `bash -c <cmd>`.
        if (inCmdPos && (w === 'source' || w === '.')) {
          const nextTok = rawTokens[ti + 1];
          if (nextTok) auditNonInlineScript(unquoteToken(nextTok), made, root, seen, bad);
          else bad.push(`${w} (missing script argument)`);
          prev.push(w);
          continue;
        }
        const base = w.slice(w.lastIndexOf('/') + 1);
        if (inCmdPos && SHELL_BINS.has(base)) {
          // Find first non-flag argument after the shell binary (or handle -c).
          let j = ti + 1;
          let isDashC = false;
          while (j < rawTokens.length) {
            const a = unquoteToken(rawTokens[j]);
            if (a === '-c' || /^-[a-zA-Z]*c$/.test(a)) { isDashC = true; j++; break; }
            if (a.startsWith('-')) { j++; continue; }
            break;
          }
          if (isDashC) {
            const cmdArg = rawTokens[j];
            if (!cmdArg || /(?<!\\)\$/.test(cmdArg)) {
              bad.push(`${w} -c ${cmdArg || ''} (dynamic shell -c cannot be audited)`);
            } else {
              bad.push(...scanBody(unquoteToken(cmdArg), made, root, seen));
            }
          } else if (j < rawTokens.length) {
            auditNonInlineScript(unquoteToken(rawTokens[j]), made, root, seen, bad);
          }
          prev.push(w);
          continue;
        }
        // Direct execution of a repo-relative script (`./foo.sh`, `scripts/bar.sh`).
        if (inCmdPos && !VENV_BIN.test(w) && (/^\.\//.test(w) || (w.includes('/') && !w.startsWith('/usr/') && !w.startsWith('/bin/')))) {
          if (/\.py$/.test(w)) {
            bad.push(`${w} (a .py run by shebang uses the shared python)`);
          } else {
            auditNonInlineScript(w, made, root, seen, bad);
          }
          prev.push(w);
          continue;
        }

        const vb = VENV_BIN.exec(w);
        if (vb) {
          if (!isSafeTempSubpath(vb[1]) || !made.has(vb[1])) {
            bad.push(`${w} (venv not created earlier in this job)`);
          }
        } else if (inCmdPos && (/(?<!\\)\$/.test(w) || /\$\{/.test(raw) || raw.includes('`'))) {
          // Dynamic command in command position (`"$PIP"`, `${PIP:-pip}`, `$(command -v pip)`) -> fail closed.
          bad.push(`${raw} (dynamic command in command position cannot be audited)`);
        } else if (TOOL_WORD.test(base)) {
          const afterVenvPython = prev.length >= 2 && prev[prev.length - 1] === '-m' && VENV_BIN.test(prev[prev.length - 2]);
          if (!(w === 'pip' && afterVenvPython)) bad.push(w);
        } else if (/\.py$/.test(w) && prev.every((p) => WRAPPERS.has(p) || /^-/.test(p))) {
          bad.push(`${w} (a .py run by shebang uses the shared python)`);
        }
        for (const pv of paramExpansionValues(raw)) {
          if (TOOL_WORD.test(pv.slice(pv.lastIndexOf('/') + 1))) bad.push(raw);
        }
        prev.push(w);
      }
    }
  }
  return bad;
};

const INSTALLS = /\bpip3?\b[^\n]*\binstall\b|\s-m\s+pip\s+install\b|\buv\s+pip\b|\bpipx\b/;

const auditJob = (file, job, workflowText = '', root = REPO_ROOT) => {
  const steps = runSteps(job);
  const made = new Set();
  const bad = [];
  const pool = runsOnPool(job);
  let reusableJob = false;
  const inRun = (i) => steps.some((s) => i > s.line && i < s.end);
  job.text.split('\n').forEach((l, i) => {
    if (inRun(i)) return;
    const sh = PY_SHELL.exec(l);
    if (sh && /(?:^|[\s/])(?:python|pypy|pip|uv)/.test(sh[1])) bad.push(`shell: ${sh[1].trim()}`);
    const ju = JOB_USES_LINE.exec(l);
    if (ju) {
      reusableJob = true;
      bad.push(`reusable workflow uses: ${ju[1]} (cannot audit called workflow)`);
      return;
    }
    const u = USES_LINE.exec(l);
    if (u && pool && !ALLOWED_POOL_USES.test(u[1])) {
      bad.push(`uses: ${u[1]} (unlisted or local action cannot be audited on pool)`);
    }
  });
  for (const s of steps) bad.push(...scanBody(s.body, made, root, new Set()));
  if (/^defaults:[ \t]*\n(?:[ \t]+.*\n|[ \t]*\n)*?[ \t]+shell:[ \t]*['"]?(?:python|pypy|pip|uv)/m.test(workflowText.endsWith('\n') ? workflowText : workflowText + '\n')) {
    bad.push('defaults: run: shell: python (workflow level)');
  }
  const effectivePool = pool || reusableJob;
  return { file, job: job.name, pool: effectivePool, installs: steps.some((s) => INSTALLS.test(s.body)),
    venv: made.size > 0, violations: bad, ok: !effectivePool || bad.length === 0 };
};

const auditRepo = (root) => {
  const rows = [];
  for (const file of workflowFiles(root)) {
    const code = loadWorkflow(root, file);
    for (const job of jobsOf(code)) {
      const row = auditJob(file, job, code, root);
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

// ── Fail-closed: bounce 2 (2026-12-16 security_review, 3 Medium paths) ──────

test('fail-closed (path 1): non-inline script or local/reusable `uses:` on a pool job is flagged', () => {
  for (const cmd of ['bash scripts/install-deps.sh', './scripts/setup.sh']) {
    const rows = auditRepo(fixtureRepo({ 'a.yml': job(POOL, step([cmd])) }));
    assert.ok(rows.length >= 1 && rows.every((r) => r.ok === false),
      `unreadable non-inline script \`${cmd}\` passed: ${JSON.stringify(rows)}`);
  }
  const localUses = job(POOL, '      - uses: ./.github/actions/py-setup');
  const localRows = auditRepo(fixtureRepo({ 'a.yml': localUses }));
  assert.ok(localRows.length >= 1 && localRows.every((r) => r.ok === false),
    `local action uses: passed: ${JSON.stringify(localRows)}`);

  const reusableWf = 'name: f\non:\n  workflow_dispatch:\njobs:\n  j:\n    uses: ./.github/workflows/py-build.yml\n';
  const reusableRows = auditRepo(fixtureRepo({ 'a.yml': reusableWf }));
  assert.ok(reusableRows.length >= 1 && reusableRows.every((r) => r.ok === false),
    `reusable workflow uses: passed: ${JSON.stringify(reusableRows)}`);
});

test('fail-closed (path 2): shell quoting, escaping, param-expansion, command-sub, env-var, and eval are flagged', () => {
  const bypasses = [
    '${PIP:-pip} install x',
    'p"i"p install x',
    '\\pip install x',
    '$(command -v pip) install x',
    'eval "$CMD"',
  ];
  for (const cmd of bypasses) {
    const rows = verdictOf([cmd]);
    assert.ok(rows.length >= 1 && rows.every((r) => r.ok === false),
      `bypass \`${cmd}\` passed: ${JSON.stringify(rows)}`);
  }
  const envStep = job(POOL,
    '      - name: s\n        env:\n          PIP: pip\n        run: |\n          python -m venv "$RUNNER_TEMP/v"\n          "$PIP" install x');
  const envRows = auditRepo(fixtureRepo({ 'a.yml': envStep }));
  assert.ok(envRows.length >= 1 && envRows.every((r) => r.ok === false),
    `env-var "$PIP" install x passed: ${JSON.stringify(envRows)}`);
});

test('fail-closed (path 3): venv with --system-site-packages or `..` traversal outside $RUNNER_TEMP is flagged', () => {
  const sysPkg = auditRepo(fixtureRepo({ 'a.yml': job(POOL, step([
    'python -m venv --system-site-packages "$RUNNER_TEMP/v"',
    '"$RUNNER_TEMP/v/bin/python" -m pip install x',
  ])) }));
  assert.ok(sysPkg.length >= 1 && sysPkg.every((r) => r.ok === false),
    `--system-site-packages venv was accepted: ${JSON.stringify(sysPkg)}`);

  const traversal = auditRepo(fixtureRepo({ 'a.yml': job(POOL, step([
    'python -m venv "$RUNNER_TEMP/../shared-venv"',
    '"$RUNNER_TEMP/../shared-venv/bin/python" -m pip install x',
  ])) }));
  assert.ok(traversal.length >= 1 && traversal.every((r) => r.ok === false),
    `$RUNNER_TEMP/.. traversal venv was accepted: ${JSON.stringify(traversal)}`);
});
