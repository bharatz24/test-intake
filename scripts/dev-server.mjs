#!/usr/bin/env node
// Local dev server for the intake page + the Spec Review tab.
//   node scripts/dev-server.mjs        → http://localhost:5173
//
// GET  /                          index.html
// GET  /api/spec-review           live state, agent log and run history
// POST /api/spec-review/run       run the review now (no changes)
// POST /api/spec-review/fix       run the review and let the fix agent resolve errors, commit (and push if enabled)
//                                 optional JSON body { rule, file, line } → resolve only that one error

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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
    });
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
