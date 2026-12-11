#!/usr/bin/env node
// Local dev server for the intake page + the Spec Review tab.
//   node scripts/dev-server.mjs        → http://localhost:5173
//
// GET  /                          index.html
// GET  /api/spec-review           live state, agent log, run history, git status and the latest GitHub run
// GET  /api/spec-review/head      review of the last commit (what GitHub Actions checks)
// POST /api/spec-review/publish   commit + push the files whose spec errors are fixed on disk (only when you click it)
// POST /api/spec-review/run       run the review now (no changes)
// POST /api/spec-review/fix       run the review and let the fix agent resolve errors, commit (and push if enabled)
//                                 optional JSON body { rule, file, line } → resolve only that one error

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildReport } from './spec-review/spec-review.mjs';
import { parsePorcelainZ } from './spec-review/orchestrate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, '.spec-review');
const PORT = Number(process.env.PORT) || 5173;
const HOST = '127.0.0.1';
const ALLOWED_ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);

const readJson = (file, fallback) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
};
const readTail = (file, max = 20_000) => {
  try { const s = fs.readFileSync(file, 'utf8'); return s.length > max ? s.slice(-max) : s; } catch { return ''; }
};

const git = (...a) => {
  const r = spawnSync('git', a, { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
};

// Where the working files stand compared with the last commit and with GitHub.
function gitInfo() {
  const status = spawnSync('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd: ROOT, encoding: 'utf8' });
  const uncommitted = [...parsePorcelainZ(status.stdout || '')].filter((f) => !f.startsWith('.spec-review/'));
  const upstream = git('rev-parse', '--abbrev-ref', '@{u}');
  return {
    branch: git('rev-parse', '--abbrev-ref', 'HEAD'),
    head: git('rev-parse', '--short', 'HEAD'),
    headFull: git('rev-parse', 'HEAD'),
    uncommitted,
    upstream,
    upstreamHead: upstream ? git('rev-parse', '--short', '@{u}') : null,
    ahead: upstream ? Number(git('rev-list', '--count', '@{u}..HEAD')) : null,
  };
}

// Review the last commit exactly as GitHub sees it: write HEAD's files to a snapshot folder and scan that.
const SCANNED = /\.(js|jsx|mjs|cjs|ts|tsx|html)$|^error-handling-spec\.md$|^\.claude\/skills\/[^/]+\/SKILL\.md$/;
let headCache = { sha: null, report: null };
function headReport() {
  const sha = git('rev-parse', 'HEAD');
  if (headCache.sha === sha) return headCache;
  const snap = path.join(DIR, 'head-snapshot');
  fs.rmSync(snap, { recursive: true, force: true });
  const files = (git('ls-tree', '-r', '--name-only', 'HEAD') || '').split('\n').filter((f) => SCANNED.test(f));
  for (const f of files) {
    const r = spawnSync('git', ['show', `HEAD:${f}`], { cwd: ROOT, maxBuffer: 32 * 1024 * 1024 });
    if (r.status !== 0) continue;
    fs.mkdirSync(path.dirname(path.join(snap, f)), { recursive: true });
    fs.writeFileSync(path.join(snap, f), r.stdout);
  }
  headCache = { sha, head: sha.slice(0, 7), report: buildReport(snap) };
  return headCache;
}

// Latest "Specification Review" run on GitHub (public repos; cached for 60 s, never blocks a request).
let ghCache = { at: 0, value: null, loading: false };
function githubRepo() {
  const url = git('remote', 'get-url', 'origin') || '';
  const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url);
  return m ? `${m[1]}/${m[2]}` : null;
}
function githubStatus() {
  const repo = githubRepo();
  if (!repo) return { error: 'No GitHub remote.' };
  // Refresh every 60 s, or every 10 s while a GitHub run is in progress / right after a push.
  const ttl = ghCache.value && ghCache.value.status && ghCache.value.status !== 'completed' ? 10_000 : ghCache.fast > Date.now() ? 10_000 : 60_000;
  if (!ghCache.loading && Date.now() - ghCache.at > ttl) {
    ghCache.loading = true;
    fetch(`https://api.github.com/repos/${repo}/actions/workflows/spec-review.yml/runs?per_page=1`, {
      headers: { 'User-Agent': 'spec-review-dev-server', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(8000),
    })
      .then(async (res) => {
        if (!res.ok) {
          ghCache.value = { error: `Could not read GitHub (HTTP ${res.status}).` };
          return;
        }
        const run = (await res.json()).workflow_runs?.[0];
        ghCache.value = run
          ? { sha: run.head_sha.slice(0, 7), status: run.status, conclusion: run.conclusion, url: run.html_url, createdAt: run.created_at }
          : { error: 'No runs yet.' };
      })
      .catch((err) => { ghCache.value = { error: `Could not read GitHub (${err.message}).` }; })
      .finally(() => { ghCache.at = Date.now(); ghCache.loading = false; });
  }
  return ghCache.value || { loading: true };
}

function autocommitEnabled() {
  const r = spawnSync('git', ['config', '--bool', 'spec-review.autocommit'], { cwd: ROOT, encoding: 'utf8' });
  return r.stdout.trim() !== 'false';
}

function autopushEnabled() {
  const r = spawnSync('git', ['config', '--bool', 'spec-review.autopush'], { cwd: ROOT, encoding: 'utf8' });
  return r.stdout.trim() === 'true';
}

function running() {
  try {
    const pid = Number(fs.readFileSync(path.join(DIR, 'lock'), 'utf8'));
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function startOrchestrator(fix, target) {
  const a = ['scripts/spec-review/orchestrate.mjs'];
  if (fix) a.push('--fix');
  if (target) a.push('--target', `${target.rule}|${target.line}|${target.file}`);
  if (fix && !autocommitEnabled()) a.push('--no-commit');
  else if (fix && autopushEnabled()) a.push('--push');
  fs.mkdirSync(DIR, { recursive: true });
  const out = fs.openSync(path.join(DIR, 'orchestrator.out'), 'w');
  const child = spawn(process.execPath, a, { cwd: ROOT, detached: true, stdio: ['ignore', out, out], windowsHide: true });
  child.unref();
}

// Validates { rule, file, line } from the browser before it becomes an orchestrator argument.
function parseTargetBody(raw) {
  if (!raw.trim()) return null;
  let t;
  try { t = JSON.parse(raw); } catch { return { invalid: true }; }
  const ok = t && /^EH\d{3}$/.test(t.rule) && Number.isInteger(t.line) && t.line > 0 &&
    typeof t.file === 'string' && t.file.length < 300 && /^[\w./-]+$/.test(t.file) && !t.file.includes('..') && !t.file.startsWith('/');
  return ok ? { rule: t.rule, line: t.line, file: t.file } : { invalid: true };
}

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    return send(res, 200, fs.readFileSync(path.join(ROOT, 'index.html')), 'text/html; charset=utf-8');
  }

  if (req.method === 'GET' && url.pathname === '/api/spec-review') {
    const history = readTail(path.join(DIR, 'history.jsonl'), 50_000)
      .split('\n').filter(Boolean).slice(-20).reverse()
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    return send(res, 200, {
      running: running(),
      autopush: autopushEnabled(),
      autocommit: autocommitEnabled(),
      state: readJson(path.join(DIR, 'state.json'), null),
      agentLog: readTail(path.join(DIR, 'agent.log')),
      history,
      git: gitInfo(),
      github: githubStatus(),
    });
  }

  if (req.method === 'GET' && url.pathname === '/api/spec-review/head') {
    try {
      const h = headReport();
      return send(res, 200, { head: h.head, report: h.report });
    } catch (err) {
      console.error('head review failed:', err);
      return send(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'Could not review the last commit.' } });
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/spec-review/publish') {
    if (!ALLOWED_ORIGINS.has(req.headers.origin)) return send(res, 403, { error: { code: 'FORBIDDEN', message: 'Not allowed.' } });
    if (running()) return send(res, 409, { error: { code: 'CONFLICT', message: 'Wait for the current Spec Review run to finish.' } });
    try {
      // Only files that (a) had spec findings in the last commit and (b) have uncommitted changes — never anything else.
      const h = headReport();
      const g = gitInfo();
      const files = [...new Set(h.report.findings.map((f) => f.file))].filter((f) => g.uncommitted.includes(f));
      if (!files.length) return send(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'There are no fixed files to commit.' } });
      const disk = buildReport(ROOT);
      const stillBroken = disk.findings.filter((f) => files.includes(f.file) && f.severity === 'error');
      if (stillBroken.length) {
        return send(res, 422, { error: { code: 'BUSINESS_RULE_VIOLATION', message: `${stillBroken.length} error(s) are still in these files. Resolve them first.` } });
      }
      const run = (...a) => {
        const r = spawnSync('git', a, { cwd: ROOT, encoding: 'utf8', env: { ...process.env, SPEC_REVIEW_AUTOFIX: '1' } });
        return { ok: r.status === 0, out: (r.stdout + r.stderr).trim() };
      };
      const add = run('add', '--', ...files);
      if (!add.ok) return send(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'git add failed.' } });
      const fixed = h.report.findings.filter((f) => files.includes(f.file)).map((f) => f.rule);
      const commit = run('commit', '-m', `Fix spec review errors (${[...new Set(fixed)].join(', ')})\n\nFiles: ${files.join(', ')}`, '--', ...files);
      if (!commit.ok) return send(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'git commit failed: ' + commit.out.split('\n').pop() } });
      const sha = git('rev-parse', '--short', 'HEAD');
      const push = run('push', 'origin', g.branch);
      ghCache.at = 0; ghCache.fast = Date.now() + 5 * 60_000;   // watch GitHub closely for the new run
      if (!push.ok) {
        console.error('push failed:', push.out);
        return send(res, 502, { error: { code: 'UPSTREAM_UNAVAILABLE', message: `Committed ${sha}, but the push failed. Push it yourself: git push origin ${g.branch}`, retryable: true }, commit: sha });
      }
      return send(res, 200, { commit: sha, files, pushed: true });
    } catch (err) {
      console.error('publish failed:', err);
      return send(res, 500, { error: { code: 'INTERNAL_ERROR', message: 'Could not commit and push.' } });
    }
  }

  if (req.method === 'POST' && (url.pathname === '/api/spec-review/run' || url.pathname === '/api/spec-review/fix')) {
    // Only this page may trigger runs (blocks other websites from POSTing to localhost).
    if (!ALLOWED_ORIGINS.has(req.headers.origin)) return send(res, 403, { error: { code: 'FORBIDDEN', message: 'Not allowed.' } });
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 4096) req.destroy(); });
    req.on('end', () => {
      const target = url.pathname.endsWith('/fix') ? parseTargetBody(raw) : null;
      if (target && target.invalid) {
        return send(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'Invalid error to resolve.', details: [{ field: 'target', issue: 'Expected { rule, file, line }.' }] } });
      }
      if (running()) return send(res, 409, { error: { code: 'CONFLICT', message: 'A Spec Review run is already in progress.' } });
      startOrchestrator(url.pathname.endsWith('/fix'), target);
      send(res, 202, { started: true, target });
    });
    return;
  }

  send(res, 404, { error: { code: 'NOT_FOUND', message: 'Not found.' } });
});

server.listen(PORT, HOST, () => console.log(`Test intake + Spec Review: http://localhost:${PORT}`));
