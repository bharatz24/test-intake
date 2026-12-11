#!/usr/bin/env node
// Specification Review — checks the repo against error-handling-spec.md.
// Zero dependencies. Runs locally and in .github/workflows/spec-review.yml.
//
//   node scripts/spec-review/spec-review.mjs [--root <dir>] [--strict] [--json] [--report <file.json>]
//
// Exit code 1 when any error-level finding exists (or any finding with --strict).
// Suppress a deliberate exception on the same or previous line:
//   // spec-review-ignore EH007 -- reason

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCAN_EXTENSIONS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.html']);
// .spec-review holds run state and the last-commit snapshot; it is never your source code.
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.next', 'out', 'fixtures', '.spec-review']);
const SPEC_FILE = 'error-handling-spec.md';
const SKILLS_DIR = path.join('.claude', 'skills');
const SELF = path.resolve(fileURLToPath(import.meta.url));
const SELF_DIR = path.dirname(SELF); // the reviewer and its tests contain example violations on purpose

export const RULES = {
  EH000: { severity: 'error', title: 'Skill catalog drifted from spec §3', spec: '§3', fix: 'Make the skill catalog table match error-handling-spec.md §3 exactly (codes and HTTP statuses).' },
  EH001: { severity: 'error', title: 'Raw string thrown (spec §4.1)', spec: '§4.1', fix: "Throw an AppError subclass, e.g. throw new NotFoundError('Policy')." },
  EH002: { severity: 'error', title: 'Error code not in catalog (spec §3)', spec: '§3', fix: 'Use an existing catalog code (e.g. UPSTREAM_UNAVAILABLE), or add the new code to spec §3 first.' },
  EH003: { severity: 'error', title: 'Empty catch block (spec §1.1)', spec: '§1.1', fix: 'Handle the error, or log it with requestId and rethrow / call next(err).' },
  EH004: { severity: 'error', title: 'Raw error/stack sent in a response (spec §1.2, §4.3)', spec: '§1.2, §4.3', fix: 'Remove the try/catch response and call next(err); the central error handler builds the envelope.' },
  EH005: { severity: 'error', title: 'String-built SQL (spec §5.4)', spec: '§5.4', fix: "Use a parameterized query: pool.query('... WHERE id = $1', [id])." },
  EH006: { severity: 'error', title: 'Claude API called from browser code (spec §6.1)', spec: '§6.1', fix: 'Move the Claude call to a Node API endpoint and call that endpoint through apiClient.' },
  EH007: { severity: 'warning', title: 'Outbound call without timeout (spec §4.6, §7.1)', spec: '§4.6, §7.1', fix: 'Pass signal: AbortSignal.timeout(30_000) (third-party) or 10_000 (internal).' },
  EH008: { severity: 'warning', title: 'Sensitive data in log call (spec §1.6)', spec: '§1.6', fix: 'Log IDs and field names only — never passwords, tokens or req.body.' },
  EH009: { severity: 'warning', title: 'Bare new Error() in API code — prefer AppError (spec §4.1)', spec: '§4.1', fix: 'Throw the matching AppError subclass (e.g. ValidationError with field details).' },
  EH010: { severity: 'error', title: 'Skill does not follow the standard structure', spec: 'SKILL.md format', fix: 'Add frontmatter (name = folder, description "Use when…") and Overview / When to use / checklist sections.' },
};

// ---------- helpers ----------

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function isSuppressed(lines, line, rule) {
  const re = new RegExp(`spec-review-ignore\\b[^\\n]*\\b${rule}\\b`);
  return re.test(lines[line - 1] || '') || re.test(lines[line - 2] || '');
}

// Returns the text of a call starting at the "(" at openIndex, up to its matching ")".
function callBody(text, openIndex) {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < text.length && i < openIndex + 5000; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return text.slice(openIndex, i + 1);
  }
  return text.slice(openIndex, openIndex + 500);
}

const toPosix = (p) => p.split(path.sep).join('/');

function isBrowserFile(rel) {
  const p = toPosix(rel).toLowerCase();
  return /\.(jsx|tsx|html)$/.test(p) || /(^|\/)(frontend|client|web|public|src\/components|src\/pages)\//.test(p);
}

function walk(dir, root, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const full = path.resolve(dir, entry.name);
      // Skip the reviewer itself (its tests hold example violations), also inside a snapshot of the repo.
      if (!SKIP_DIRS.has(entry.name) && full !== SELF_DIR && toPosix(path.relative(root, full)) !== 'scripts/spec-review') walk(path.join(dir, entry.name), root, out);
    } else if (SCAN_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(path.relative(root, path.join(dir, entry.name)));
    }
  }
  return out;
}

// ---------- spec / catalog ----------

export function parseSpecCatalog(specText) {
  const start = specText.search(/^##\s*3\.\s/m);
  if (start < 0) return null;
  const rest = specText.slice(start + 3);
  const end = rest.search(/^##\s/m);
  const section = end < 0 ? rest : rest.slice(0, end);
  return parseCatalogTable(section);
}

export function parseCatalogTable(text) {
  const catalog = new Map();
  for (const m of text.matchAll(/^\|\s*`([A-Z][A-Z0-9_]+)`\s*\|\s*(\d{3})\s*\|/gm)) {
    catalog.set(m[1], Number(m[2]));
  }
  return catalog;
}

// ---------- file rules ----------

export function checkSource(rel, text, catalog) {
  const findings = [];
  const lines = text.split('\n');
  const add = (rule, index, message) => {
    const line = lineOf(text, index);
    if (!isSuppressed(lines, line, rule)) findings.push({ rule, file: toPosix(rel), line, message });
  };
  const browser = isBrowserFile(rel);

  // EH001 — throw 'string'
  for (const m of text.matchAll(/\bthrow\s+(['"`])/g)) {
    add('EH001', m.index, 'Throw an AppError subclass instead of a raw string.');
  }

  // EH002 — codes not in catalog
  if (catalog && catalog.size) {
    const patterns = [
      /\bnew\s+AppError\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g,
      /\bcode\s*:\s*['"]([A-Z][A-Z0-9_]*_[A-Z0-9_]+)['"]/g,
    ];
    if (/\bAppError\b/.test(text)) patterns.push(/\bsuper\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g);
    for (const re of patterns) {
      for (const m of text.matchAll(re)) {
        if (!catalog.has(m[1])) {
          add('EH002', m.index, `Error code '${m[1]}' is not in the spec §3 catalog. Add it to the spec first or use an existing code.`);
        }
      }
    }
  }

  // EH003 — empty catch block
  for (const m of text.matchAll(/\bcatch\s*(\([^)]*\))?\s*\{\s*\}/g)) {
    add('EH003', m.index, 'Empty catch block. Handle the error, or log it with requestId and rethrow.');
  }

  // EH004 — raw error or stack in a response
  for (const m of text.matchAll(/\bres\s*(?:\.\s*status\([^)]*\))?\s*\.\s*(?:json|send)\s*\(/g)) {
    const body = callBody(text, m.index + m[0].length - 1);
    if (/\.\s*stack\b/.test(body) || /^\(\s*(err|error|e)\s*\)$/.test(body)) {
      add('EH004', m.index, 'Do not send err/err.stack to the client. Call next(err) and let the central error handler respond.');
    }
  }

  // EH005 — string-built SQL
  for (const m of text.matchAll(/\.\s*query\s*\(/g)) {
    const body = callBody(text, m.index + m[0].length - 1);
    const firstArg = body.slice(1).trimStart();
    if ((firstArg.startsWith('`') && /^`[^`]*\$\{/.test(firstArg)) || /^(['"`])(?:(?!\1).)*\1\s*\+/.test(firstArg)) {
      add('EH005', m.index, 'SQL built with string interpolation/concatenation. Use parameterized queries ($1, $2, …).');
    }
  }

  // EH006 — Claude API from the browser
  if (browser) {
    for (const m of text.matchAll(/@anthropic-ai\/sdk|api\.anthropic\.com/g)) {
      add('EH006', m.index, 'Never call the Claude API from the browser. Route it through the Node API.');
    }
  }

  // EH007 — outbound call without timeout
  for (const m of text.matchAll(/\b(?:fetch|axios(?:\.(?:get|post|put|patch|delete|request))?)\s*\(/g)) {
    const prefix = text.slice(Math.max(0, m.index - 20), m.index);
    if (/(function\s+|\.\s*)$/.test(prefix) && !/axios/.test(m[0])) continue; // definitions / method calls like x.fetch(
    const body = callBody(text, m.index + m[0].length - 1);
    if (!/\b(signal|timeout)\b/.test(body)) {
      add('EH007', m.index, 'Outbound call has no timeout. Pass signal: AbortSignal.timeout(ms) or a timeout option, or use the shared apiClient.');
    }
  }

  // EH008 — sensitive data in logs
  const SENSITIVE = /\b(password|passwd|secret|ssn|cvv|cardNumber|card_number|authorization|accessToken|refreshToken|apiKey|api_key|token)\b|\breq\.body\b/i;
  for (const m of text.matchAll(/\b(?:logger|log|console|req\.log)\s*\.\s*(?:trace|debug|info|warn|error|fatal|log)\s*\(/g)) {
    const body = callBody(text, m.index + m[0].length - 1);
    const hit = body.match(SENSITIVE);
    if (hit) add('EH008', m.index, `Possible sensitive data ('${hit[0]}') in a log call. Log IDs and field names only.`);
  }

  // EH009 — bare new Error() in API code
  if (!browser) {
    for (const m of text.matchAll(/\bthrow\s+new\s+Error\s*\(/g)) {
      add('EH009', m.index, 'Expected conditions should throw an AppError subclass, not a bare Error.');
    }
  }

  return findings;
}

// ---------- skill rules ----------

const REQUIRED_SKILL_SECTIONS = [
  { name: 'Overview', re: /^##\s+Overview\b/m },
  { name: 'When to use', re: /^##\s+When to use\b/m },
  { name: 'a checklist section', re: /^##\s+.*checklist/im },
];

export function checkSkill(rel, text, catalog) {
  const findings = [];
  const file = toPosix(rel);
  const add = (rule, line, message) => findings.push({ rule, file, line, message });

  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const dirName = path.basename(path.dirname(rel));
  if (!fm) {
    add('EH010', 1, 'Missing YAML frontmatter with name and description.');
  } else {
    const name = fm[1].match(/^name:\s*(.+)$/m)?.[1].trim();
    const description = fm[1].match(/^description:\s*(.+)$/m)?.[1].trim();
    if (!name) add('EH010', 1, 'Frontmatter is missing "name".');
    else if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) add('EH010', 1, `Skill name '${name}' must be kebab-case.`);
    else if (name !== dirName) add('EH010', 1, `Skill name '${name}' must match its folder '${dirName}'.`);
    if (!description) add('EH010', 1, 'Frontmatter is missing "description".');
    else if (!/^Use when\b/i.test(description)) add('EH010', 1, 'Description must start with "Use when …" so agents know when to load it.');
  }
  for (const s of REQUIRED_SKILL_SECTIONS) {
    if (!s.re.test(text)) add('EH010', 1, `Missing required section: ${s.name}.`);
  }

  // EH000 — catalog drift (only for skills that embed the catalog)
  const block = text.match(/<!--\s*spec-review:catalog:start[\s\S]*?-->([\s\S]*?)<!--\s*spec-review:catalog:end\s*-->/);
  if (block && catalog) {
    const line = lineOf(text, block.index);
    const skillCatalog = parseCatalogTable(block[1]);
    for (const [code, status] of catalog) {
      if (!skillCatalog.has(code)) add('EH000', line, `Code ${code} is in the spec but missing from the skill catalog.`);
      else if (skillCatalog.get(code) !== status) add('EH000', line, `Code ${code} is HTTP ${status} in the spec but ${skillCatalog.get(code)} in the skill.`);
    }
    for (const code of skillCatalog.keys()) {
      if (!catalog.has(code)) add('EH000', line, `Code ${code} is in the skill catalog but not in the spec.`);
    }
  }
  return findings;
}

// ---------- runner ----------

export function review(root) {
  const findings = [];
  const specPath = path.join(root, SPEC_FILE);
  let catalog = null;
  if (fs.existsSync(specPath)) {
    catalog = parseSpecCatalog(fs.readFileSync(specPath, 'utf8'));
    if (!catalog || catalog.size === 0) {
      findings.push({ rule: 'EH000', file: SPEC_FILE, line: 1, message: 'Could not read the error code catalog from spec §3.' });
    }
  } else {
    findings.push({ rule: 'EH000', file: SPEC_FILE, line: 1, message: `${SPEC_FILE} not found at repo root.` });
  }

  for (const rel of walk(root, root)) {
    findings.push(...checkSource(rel, fs.readFileSync(path.join(root, rel), 'utf8'), catalog));
  }

  const skillsRoot = path.join(root, SKILLS_DIR);
  if (fs.existsSync(skillsRoot)) {
    for (const entry of fs.readdirSync(skillsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const rel = path.join(SKILLS_DIR, entry.name, 'SKILL.md');
      const full = path.join(root, rel);
      if (!fs.existsSync(full)) {
        findings.push({ rule: 'EH010', file: toPosix(rel), line: 1, message: 'Skill folder has no SKILL.md.' });
        continue;
      }
      findings.push(...checkSkill(rel, fs.readFileSync(full, 'utf8'), catalog));
    }
  }

  const cache = new Map();
  const snippetFor = (file, line) => {
    if (!cache.has(file)) {
      try { cache.set(file, fs.readFileSync(path.join(root, file), 'utf8').split(/\r?\n/)); } catch { cache.set(file, []); }
    }
    const lines = cache.get(file);
    const from = Math.max(1, line - 2);
    const to = Math.min(lines.length, line + 2);
    const out = [];
    for (let n = from; n <= to; n++) out.push({ line: n, text: lines[n - 1], hit: n === line });
    return out;
  };
  return findings.map((f) => ({
    ...f,
    severity: RULES[f.rule].severity,
    title: RULES[f.rule].title,
    spec: RULES[f.rule].spec,
    fix: RULES[f.rule].fix,
    snippet: snippetFor(f.file, f.line),
  }));
}

export function buildReport(root) {
  const findings = review(root);
  const errors = findings.filter((f) => f.severity === 'error').length;
  return { generatedAt: new Date().toISOString(), errors, warnings: findings.length - errors, findings };
}

function writeSummary(findings, errors, warnings) {
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryFile) return;
  const status = errors ? '❌ Failed' : '✅ Passed';
  let md = `## Specification Review — ${status}\n\nChecked against \`${SPEC_FILE}\`. **${errors}** error(s), **${warnings}** warning(s).\n\n`;
  if (findings.length) {
    md += '| Severity | Rule | Location | Finding |\n| --- | --- | --- | --- |\n';
    for (const f of findings) {
      md += `| ${f.severity} | ${f.rule} | \`${f.file}:${f.line}\` | ${f.message.replace(/\|/g, '\\|')} |\n`;
    }
  }
  fs.appendFileSync(summaryFile, md + '\n');
}

function main(argv) {
  const args = argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const root = path.resolve(rootIdx >= 0 ? args[rootIdx + 1] : process.cwd());
  const strict = args.includes('--strict');
  const asJson = args.includes('--json');
  const reportIdx = args.indexOf('--report');

  const report = buildReport(root);
  const { findings, errors, warnings } = report;
  if (reportIdx >= 0) {
    const out = path.resolve(args[reportIdx + 1]);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report, null, 2));
  }

  if (asJson) {
    console.log(JSON.stringify({ errors, warnings, findings }, null, 2));
  } else {
    const gh = process.env.GITHUB_ACTIONS === 'true';
    for (const f of findings) {
      if (gh) {
        const msg = `${f.message}`.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
        console.log(`::${f.severity} file=${f.file},line=${f.line},title=${f.rule} ${f.title}::${msg}`);
      } else {
        console.log(`${f.severity.toUpperCase().padEnd(7)} ${f.rule}  ${f.file}:${f.line}  ${f.message}`);
      }
    }
    console.log(`\nSpecification Review: ${errors} error(s), ${warnings} warning(s).`);
  }
  writeSummary(findings, errors, warnings);
  return errors > 0 || (strict && warnings > 0) ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === SELF) {
  process.exitCode = main(process.argv);
}
