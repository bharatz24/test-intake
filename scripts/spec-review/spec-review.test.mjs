// Run: node --test scripts/spec-review/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSource, checkSkill, parseSpecCatalog, review } from './spec-review.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const catalog = parseSpecCatalog(fs.readFileSync(path.join(ROOT, 'error-handling-spec.md'), 'utf8'));
const rules = (file, src) => checkSource(file, src, catalog).map((f) => f.rule);

test('spec catalog parses all 11 codes', () => {
  assert.equal(catalog.size, 11);
  assert.equal(catalog.get('VALIDATION_FAILED'), 400);
  assert.equal(catalog.get('INTERNAL_ERROR'), 500);
});

// The repo itself is checked by the "Review code" step, not here, so these tests pass
// regardless of what code is in the repo.
test('review() runs on the repo and returns well-formed findings', () => {
  for (const f of review(ROOT)) {
    assert.ok(f.rule && f.file && f.line > 0 && f.severity && f.message);
  }
});

test('EH001 raw string throw', () => {
  assert.deepEqual(rules('api/a.js', "throw 'bad';"), ['EH001']);
  assert.deepEqual(rules('api/a.js', 'throw new NotFoundError();'), []);
});

test('EH002 unknown error code', () => {
  assert.deepEqual(rules('api/a.js', "new AppError('INVALID_STATE', 409, 'x')"), ['EH002']);
  assert.deepEqual(rules('api/a.js', "res.json({ error: { code: 'INTERNAL' } })"), []); // no underscore: not checked by code: rule
  assert.deepEqual(rules('api/a.js', "const e = { code: 'PAYLOAD_TOO_LARGE' }"), ['EH002']);
  assert.deepEqual(rules('api/a.js', "new AppError('CONFLICT', 409, 'x')"), []);
});

test('EH003 empty catch', () => {
  assert.deepEqual(rules('api/a.js', 'try { x() } catch (e) {}'), ['EH003']);
  assert.deepEqual(rules('api/a.js', 'try { x() } catch {\n}'), ['EH003']);
  assert.deepEqual(rules('api/a.js', 'try { x() } catch (e) { log.error({ e }); throw e; }'), []);
});

test('EH004 leaking errors in responses', () => {
  assert.deepEqual(rules('api/a.js', 'res.status(500).json({ message: err.message, stack: err.stack })'), ['EH004']);
  assert.deepEqual(rules('api/a.js', 'res.send(err)'), ['EH004']);
  assert.deepEqual(rules('api/a.js', 'res.status(404).json({ error })'), []);
});

test('EH005 string-built SQL', () => {
  assert.deepEqual(rules('api/a.js', 'pool.query(`SELECT * FROM t WHERE id = ${id}`)'), ['EH005']);
  assert.deepEqual(rules('api/a.js', "client.query('SELECT * FROM t WHERE id = ' + id)"), ['EH005']);
  assert.deepEqual(rules('api/a.js', "pool.query('SELECT * FROM t WHERE id = $1', [id])"), []);
});

test('EH006 Claude API from the browser', () => {
  assert.deepEqual(rules('frontend/src/x.js', "import Anthropic from '@anthropic-ai/sdk'"), ['EH006']);
  assert.deepEqual(rules('src/App.jsx', "fetch('https://api.anthropic.com/v1/messages', { signal })"), ['EH006']);
  assert.deepEqual(rules('api/claude.js', "const Anthropic = require('@anthropic-ai/sdk')"), []);
});

test('EH007 outbound call without timeout', () => {
  assert.deepEqual(rules('api/a.js', "await fetch(url, { method: 'GET' })"), ['EH007']);
  assert.deepEqual(rules('api/a.js', 'await axios.get(url)'), ['EH007']);
  assert.deepEqual(rules('api/a.js', 'await fetch(url, { signal: AbortSignal.timeout(10_000) })'), []);
  assert.deepEqual(rules('api/a.js', 'await axios.get(url, { timeout: 30_000 })'), []);
});

test('EH008 sensitive data in logs', () => {
  assert.deepEqual(rules('api/a.js', 'logger.info({ password })'), ['EH008']);
  assert.deepEqual(rules('api/a.js', 'req.log.warn({ body: req.body })'), ['EH008']);
  assert.deepEqual(rules('api/a.js', 'log.info({ inputTokens, outputTokens })'), []);
});

test('EH009 bare Error in API code, not in browser code', () => {
  assert.deepEqual(rules('api/a.js', "throw new Error('nope')"), ['EH009']);
  assert.deepEqual(rules('src/App.jsx', "throw new Error('nope')"), []);
});

test('suppression comment on the same or previous line', () => {
  assert.deepEqual(rules('api/a.js', '// spec-review-ignore EH007 -- streamed\nawait fetch(url)'), []);
  assert.deepEqual(rules('api/a.js', 'await fetch(url) // spec-review-ignore EH007'), []);
  assert.deepEqual(rules('api/a.js', '// spec-review-ignore EH003\nawait fetch(url)'), ['EH007']);
});

const GOOD_SKILL = `---
name: demo
description: Use when testing.
---
# Demo
## Overview
x
## When to use
x
## PR checklist
- [ ] x
`;

test('EH010 skill structure', () => {
  assert.deepEqual(checkSkill('.claude/skills/demo/SKILL.md', GOOD_SKILL, catalog), []);
  const bad = checkSkill('.claude/skills/other/SKILL.md', GOOD_SKILL.replace('Use when testing.', 'Testing.').replace('## Overview', '## Intro'), catalog);
  assert.deepEqual(bad.map((f) => f.rule), ['EH010', 'EH010', 'EH010']);
});

test('EH000 catalog drift', () => {
  const drift = `${GOOD_SKILL}
<!-- spec-review:catalog:start -->
| \`VALIDATION_FAILED\` | 422 | No |
| \`MADE_UP\` | 400 | No |
<!-- spec-review:catalog:end -->`;
  const found = checkSkill('.claude/skills/demo/SKILL.md', drift, catalog).filter((f) => f.rule === 'EH000');
  assert.ok(found.some((f) => /VALIDATION_FAILED is HTTP 400 in the spec but 422/.test(f.message)));
  assert.ok(found.some((f) => /MADE_UP is in the skill catalog but not in the spec/.test(f.message)));
  assert.ok(found.some((f) => /CONFLICT is in the spec but missing/.test(f.message)));
});

test('orchestrator parses git status -z without losing characters', async () => {
  const { parsePorcelainZ } = await import('./orchestrate.mjs');
  const files = parsePorcelainZ(' M demo/api/policies.js\0?? demo/api/new.js\0R  b.js\0a.js\0M  index.html\0');
  assert.deepEqual([...files], ['demo/api/policies.js', 'demo/api/new.js', 'b.js', 'index.html']);
});

test('the review ignores the .spec-review folder (run state and last-commit snapshot)', () => {
  const findings = review(ROOT);
  assert.ok(findings.every((f) => !f.file.startsWith('.spec-review/')));
});
