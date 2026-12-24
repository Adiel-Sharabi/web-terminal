// @ts-check
// #905 - facts the docs repeat from the code, compared with the code. Each one had gone stale unnoticed:
// the hook block listed nine of eleven events, the README counted nine of ten MCP tools, and two docs
// named scripts that had been removed.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { EVENTS } = require('../scripts/install-hooks');
const { TOOLS } = require('../lib/wt-mcp-tools');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
  .split('\0').filter((f) => f && fs.existsSync(path.join(ROOT, f)));
const DOCS = tracked.filter((f) => /^(README|CLAUDE|AGENTS|CONTRIBUTING|SECURITY)\.md$|^docs\/.*\.md$/.test(f));

test('AI-AGENTS.md lists exactly the hook events install-hooks.js installs', () => {
  const block = /```json\s*([\s\S]*?)```/.exec(read('docs/AI-AGENTS.md'));
  expect(block).not.toBeNull();
  expect(Object.keys(JSON.parse(block[1]).hooks).sort()).toEqual([...EVENTS].sort());
});

test('README.md and MCP.md count the MCP tools the server has', () => {
  const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen'];
  const n = words[TOOLS.length] || String(TOOLS.length);
  expect(/gives any Claude Code session (\S+) tools/.exec(read('README.md'))?.[1]).toBe(n);
  expect(/through (\S+) MCP tools/.exec(read('docs/MCP.md'))?.[1]).toBe(n);
});

test('every WT_* setting a doc names exists in the code', () => {
  const code = tracked.filter((f) => /\.(js|dart|ps1|vbs|sh|html|ya?ml|kt|json)$/.test(f) && f !== 'tests/docs-facts.spec.js')
    // The SERVER_VERSION line is the release history: it names what was removed too.
    .map((f) => read(f).replace(/^const SERVER_VERSION = .*$/m, '')).join('\n');
  const known = new Set(code.match(/\bWT_[A-Z0-9_]+\b/g));
  expect(known.has('WT_SESSION_ID')).toBe(true); // the scan read something
  const names = [...known];
  // `WT_RELAY_*` names a family: some variable must start with it.
  const exists = (name) => (name.endsWith('_') ? names.some((k) => k.length > name.length && k.startsWith(name)) : known.has(name));
  const missing = [];
  for (const f of DOCS) for (const name of new Set(read(f).match(/\bWT_[A-Z0-9_]+\b/g) || [])) if (!exists(name)) missing.push(`${f}: ${name}`);
  expect(missing).toEqual([]);
});

test('every scripts/ file a doc names exists', () => {
  const have = new Set(tracked);
  // Design records and dated evidence may name what was planned or has gone.
  const present = DOCS.filter((f) => !/DESIGN|UI-SPEC|PLANS|^docs\/findings\/(?!operations)/.test(f));
  const missing = [];
  for (const f of present) for (const m of read(f).matchAll(/`(scripts\/[\w./-]+\.(?:js|ps1|sh))\b/g)) {
    if (!have.has(m[1]) && !have.has(`ai-terminal/${m[1]}`)) missing.push(`${f}: ${m[1]}`);
  }
  expect(missing).toEqual([]);
});
