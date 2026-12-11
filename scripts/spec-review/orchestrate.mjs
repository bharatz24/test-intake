#!/usr/bin/env node
// Spec Review orchestrator: review → (errors?) → fix agent → re-review → commit → push.
//
//   node scripts/spec-review/orchestrate.mjs            review only, write the report
//   node scripts/spec-review/orchestrate.mjs --fix      also let the Claude Code agent fix errors, then commit
//   node scripts/spec-review/orchestrate.mjs --fix --push   ...and push the current branch
//
// Started automatically by .githooks/post-commit and by the "Spec Review" tab (scripts/dev-server.mjs).
// Live state is written to .spec-review/state.json, which the tab displays.

import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { buildReport } from './spec-review.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIR = path.join(ROOT, '.spec-review');
const STATE = path.join(DIR, 'state.json');
const HISTORY = path.join(DIR, 'history.jsonl');
const AGENT_LOG = path.join(DIR, 'agent.log');
const LOCK = path.join(DIR, 'lock');

const args = process.argv.slice(2);
const FIX = args.includes('--fix');
const NO_COMMIT = args.includes('--no-commit'); // resolve errors but leave the changes uncommitted
const PUSH = args.includes('--push') && !NO_COMMIT;
const MAX_ATTEMPTS = Number(args[args.indexOf('--max-attempts') + 1]) || 2;
// --target "EH001|13|demo/api/policies.js" → resolve only that one finding.
export function parseTarget(value) {
  if (!value) return null;
  const m = /^(EH\d{3})\|(\d+)\|(.+)$/.exec(value);
  if (!m || m[3].includes('..') || path.isAbsolute(m[3])) throw new Error(`Invalid --target "${value}"`);
  return { rule: m[1], line: Number(m[2]), file: m[3] };
}
const TARGET = args.includes('--target') ? parseTarget(args[args.indexOf('--target') + 1]) : null;
const sameSpot = (f, t) => f.rule === t.rule && f.file === t.file;
const CLAUDE_BIN = process.env.CLAUDE_BIN || 'claude';
const AGENT_TIMEOUT_MS = 15 * 60_000;

// Files the agent must never change.
const PROTECTED = [/^error-handling-spec\.md$/, /^scripts\/spec-review\//, /^\.github\//, /^\.githooks\//, /^\.claude\//];

const state = {
  runId: `run_${Date.now()}`,
  mode: (FIX ? (NO_COMMIT ? 'review + fix (no commit)' : PUSH ? 'review + fix + push' : 'review + fix') : 'review only') + (TARGET ? ` (${TARGET.rule} only)` : ''),
  target: TARGET,
  status: 'reviewing',
  startedAt: new Date().toISOString(),
  updatedAt: null,
  commit: null,
  branch: null,
  attempts: 0,
  steps: [],
  report: null,
  initialReport: null,
  fixCommit: null,
  error: null,
};

function save() {
  state.updatedAt = new Date().toISOString();
  fs.writeFileSync(STATE, JSON.stringify(state, null, 2));
}

function step(stage, message) {
  state.steps.push({ time: new Date().toISOString(), stage, message });
  console.log(`[spec-review] ${stage}: ${message}`);
  save();
}

function git(...a) {
  const r = spawnSync('git', a, { cwd: ROOT, encoding: 'utf8', env: { ...process.env, SPEC_REVIEW_AUTOFIX: '1' } });
  if (r.status !== 0) throw new Error(`git ${a.join(' ')} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

export function parsePorcelainZ(out) {
  // Entries are "XY path\0"; renames are "XY new\0old\0". Never trim: X may be a space.
  const files = new Set();
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    files.add(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C') i++; // skip the rename source
  }
  return files;
}

// Content fingerprint of already-dirty files, so we can tell whether the agent touched them.
function fingerprint(files) {
  const out = new Map();
  for (const f of files) {
    try { out.set(f, createHash('sha1').update(fs.readFileSync(path.join(ROOT, f))).digest('hex')); } catch { out.set(f, null); }
  }
  return out;
}

function dirtyFiles() {
  const r = spawnSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd: ROOT, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git status failed: ${r.stderr.trim()}`);
  return parsePorcelainZ(r.stdout);
}

function review(label) {
  const report = buildReport(ROOT);
  state.report = report;
  step(label, `${report.errors} error(s), ${report.warnings} warning(s)`);
  return report;
}

function agentPrompt(report, target) {
  const pick = target ? report.findings.filter((f) => sameSpot(f, target)).sort((a, b) => Math.abs(a.line - target.line) - Math.abs(b.line - target.line)).slice(0, 1) : report.findings;
  const slim = pick.map(({ rule, severity, file, line, message, spec, fix }) => ({ rule, severity, file, line, message, spec, fix }));
  const scope = target
    ? `Fix ONLY the single finding below. Do not change code for any other finding, even nearby ones.
Done means: node scripts/spec-review/spec-review.mjs no longer reports this finding and reports no new errors.`
    : 'Fix them in the source files so the review passes.';
  return `You are the Spec Review fix agent for this repository.

The automated Specification Review found violations of error-handling-spec.md.
${scope} Use .claude/skills/error-handling/SKILL.md and its templates/ as the reference implementation.

Rules:
- Fix the root cause the way the spec requires (AppError subclasses, parameterized SQL, next(err), timeouts, no secrets in logs, Claude calls only from the Node API, catalog codes only).
- Do NOT add "spec-review-ignore" comments and do NOT delete code just to silence a rule.
- Do NOT edit error-handling-spec.md, scripts/spec-review/, .github/, .githooks/ or .claude/.
- Do NOT run git commands. The orchestrator commits for you.
- Keep each change minimal and keep the existing behaviour of the code.
- When done, run: node scripts/spec-review/spec-review.mjs  and keep fixing until ${target ? 'this finding is gone' : 'it reports 0 errors (fix warnings too where you can)'}.
- Finish with a short summary listing each file you changed and what you changed.

Findings (JSON):
${JSON.stringify(slim, null, 2)}
`;
}

function runAgent(prompt, attempt) {
  return new Promise((resolve) => {
    const log = fs.createWriteStream(AGENT_LOG, { flags: attempt === 1 ? 'w' : 'a' });
    log.write(`\n===== Fix agent — attempt ${attempt} — ${new Date().toISOString()} =====\n`);
    const child = spawn(
      CLAUDE_BIN,
      [
        '-p',
        '--permission-mode', 'acceptEdits',
        '--allowedTools', 'Read,Edit,Write,Glob,Grep,Bash(node scripts/spec-review/spec-review.mjs:*)',
        '--max-turns', '40',
      ],
      { cwd: ROOT, env: { ...process.env, SPEC_REVIEW_AUTOFIX: '1' }, windowsHide: true },
    );
    const timer = setTimeout(() => {
      log.write('\n[orchestrator] agent timed out — stopping it\n');
      child.kill();
    }, AGENT_TIMEOUT_MS);
    child.stdout.pipe(log, { end: false });
    child.stderr.pipe(log, { end: false });
    child.on('error', (err) => {
      clearTimeout(timer);
      log.end(`\n[orchestrator] could not start "${CLAUDE_BIN}": ${err.message}\n`);
      resolve({ ok: false, reason: `could not start Claude Code (${err.message})` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      log.end(`\n[orchestrator] agent exited with code ${code}\n`);
      resolve({ ok: code === 0, reason: code === 0 ? '' : `agent exited with code ${code}` });
    });
    child.stdin.end(prompt);
  });
}

function finish(status, message) {
  state.status = status;
  if (message) step(status, message);
  save();
  fs.appendFileSync(
    HISTORY,
    JSON.stringify({
      runId: state.runId, commit: state.commit, branch: state.branch, mode: state.mode, status, target: state.target,
      startedAt: state.startedAt, finishedAt: new Date().toISOString(), attempts: state.attempts,
      errorsBefore: state.initialReport?.errors ?? null, errorsAfter: state.report?.errors ?? null,
      fixCommit: state.fixCommit,
    }) + '\n',
  );
  try { fs.unlinkSync(LOCK); } catch { /* lock already gone */ }
}

function push() {
  step('pushing', `git push origin ${state.branch}`);
  git('push', 'origin', state.branch);
  step('pushed', `Pushed ${state.branch} to origin`);
}

async function main() {
  // One run at a time.
  try {
    fs.writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
  } catch {
    const pid = Number(fs.readFileSync(LOCK, 'utf8'));
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { /* stale lock */ }
    if (alive) {
      console.log(`[spec-review] another run (pid ${pid}) is in progress — skipping`);
      return;
    }
    fs.writeFileSync(LOCK, String(process.pid));
  }

  state.commit = git('rev-parse', '--short', 'HEAD');
  state.branch = git('rev-parse', '--abbrev-ref', 'HEAD');
  step('started', `${state.mode} on ${state.branch} @ ${state.commit}`);

  let report = review('reviewed');
  state.initialReport = { errors: report.errors, warnings: report.warnings };

  // Single-finding mode: success = fewer findings of that rule in that file, and no new errors.
  const targetCount = (r) => r.findings.filter((f) => sameSpot(f, TARGET)).length;
  const initialTargetCount = TARGET ? targetCount(report) : 0;
  const unresolved = (r) => (TARGET ? targetCount(r) >= initialTargetCount || r.errors > state.initialReport.errors : r.errors > 0);

  if (TARGET && initialTargetCount === 0) {
    return finish('passed', `${TARGET.rule} in ${TARGET.file} is no longer reported. Nothing to fix.`);
  }
  if (!TARGET && report.errors === 0) {
    if (PUSH) push();
    return finish('passed', 'No spec errors.');
  }
  if (!FIX) return finish('failed', 'Spec errors found. Run with --fix (or press "Fix all with agent") to resolve them.');

  const before = dirtyFiles();
  const beforePrints = fingerprint(before);
  while (unresolved(report) && state.attempts < MAX_ATTEMPTS) {
    state.attempts++;
    state.status = 'fixing';
    step('fixing', `Calling Claude Code fix agent${TARGET ? ` for ${TARGET.rule} at ${TARGET.file}:${TARGET.line}` : ''} (attempt ${state.attempts}/${MAX_ATTEMPTS})`);
    const result = await runAgent(agentPrompt(report, TARGET), state.attempts);
    if (!result.ok) step('agent', `Agent problem: ${result.reason}`);
    report = review('re-reviewed');
  }

  const after = dirtyFiles();
  const changed = [...after].filter((f) => !before.has(f));
  const touchedProtected = changed.filter((f) => PROTECTED.some((re) => re.test(f)));
  // Files that had your own uncommitted changes AND that the agent changed further.
  const afterPrints = fingerprint([...after].filter((f) => before.has(f)));
  const skipped = [...afterPrints].filter(([f, h]) => h !== beforePrints.get(f)).map(([f]) => f);

  if (unresolved(report)) {
    const what = TARGET ? `${TARGET.rule} in ${TARGET.file} is still reported (or new errors appeared)` : `${report.errors} error(s) remain`;
    return finish('failed', `${what} after ${state.attempts} attempt(s). Agent changes are left uncommitted for you to review. See the agent log.`);
  }
  if (touchedProtected.length) {
    return finish('failed', `Agent changed protected files (${touchedProtected.join(', ')}). Nothing committed — review the working tree.`);
  }
  if (!changed.length && !NO_COMMIT) {
    return finish('failed', 'Review passes but the agent changed no files that could be committed.');
  }
  if (NO_COMMIT) {
    // Nothing is committed, so every file the agent edited counts — including ones you already had open changes in.
    const edited = [...changed, ...skipped];
    state.changedFiles = edited;
    if (!edited.length) return finish('resolved', `${TARGET ? `${TARGET.rule} in ${TARGET.file}` : 'Spec errors'} no longer reported; no files changed.`);
    step('changed', `Fixes left uncommitted in ${edited.length} file(s): ${edited.join(', ')} — review and commit them yourself.`);
    return finish('resolved', `${TARGET ? `${TARGET.rule} in ${TARGET.file} resolved` : 'All spec errors resolved'} (not committed).`);
  }
  if (skipped.length) step('note', `The agent also edited files that had your own uncommitted changes; not committing them: ${skipped.join(', ')}`);

  state.status = 'committing';
  git('add', '--', ...changed);
  const subject = TARGET
    ? `Fix spec review ${TARGET.rule} in ${TARGET.file} (auto)`
    : 'Fix spec review violations (auto)';
  const body = TARGET
    ? `Resolved ${TARGET.rule} at ${TARGET.file}:${TARGET.line} found in ${state.commit}.`
    : `Resolved ${state.initialReport.errors} error(s) found in ${state.commit}.`;
  git('commit', '-m', `${subject}\n\n${body}\nFiles: ${changed.join(', ')}\n\nCo-Authored-By: Claude <noreply@anthropic.com>`);
  state.fixCommit = git('rev-parse', '--short', 'HEAD');
  step('committed', `${state.fixCommit} — ${changed.length} file(s): ${changed.join(', ')}`);

  if (PUSH) push();
  finish('resolved', `${TARGET ? `${TARGET.rule} in ${TARGET.file} resolved` : 'All spec errors resolved'}${PUSH ? ' and pushed' : ''}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  fs.mkdirSync(DIR, { recursive: true });
  main().catch((err) => {
    state.error = err.message;
    finish('error', err.message);
    process.exitCode = 1;
  });
}
