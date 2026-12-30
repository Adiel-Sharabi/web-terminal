#!/usr/bin/env node
'use strict';
// Usage freeze on a web-terminal machine (lib/usage-freeze.js), from a shell, an agent or the
// usage monitor (claude-memory usage-monitor.js).
//
//   node scripts/wt-freeze.js freeze "<reason>"   [--server <url|name>] [--json]
//   node scripts/wt-freeze.js resume [--stop-only] [--server <url|name>] [--json]
//   node scripts/wt-freeze.js status              [--server <url|name>] [--json]
//
// `freeze` writes the freeze file (~/.claude/usage-freeze.json on that machine) unless one is
// already there, and the server at once refuses new sessions, tells each agent session to
// finish its step and wait, and stops typing anything that restarts spending. `resume`
// removes the file (--stop-only: only an account's stop, #1043, never another freeze), and the sessions that were told hear that it is lifted. A freeze never
// clears at a restart: the file is the one record, and only resume removes it.
//
// Exit code: 0 = done (status: frozen), 1 = status: not frozen, 2 = error.

const api = require('./wt-api');

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true); };
const positional = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && ['--server'].includes(args[i - 1])));
const [cmd, ...rest] = positional;
const asJson = args.includes('--json');

function render(url, s) {
  if (!s.frozen) return `${url}: not frozen${s.lifting ? ` - telling ${s.lifting} session(s) the freeze is lifted` : ''}`;
  const f = s.usageFreeze || {};
  const since = f.since ? new Date(f.since).toLocaleString() : 'unknown time';
  return `${url}: FROZEN since ${since} (${f.reason || 'usage freeze'}${f.by ? `, by ${f.by}` : ''})${f.unreadable ? ' [freeze file unreadable]' : ''}\n`
    + `  sessions told: ${f.told || 0}, still to tell: ${f.pending || 0}; new sessions refused; check-ins, hand-offs, gated prompts and auto-resume paused`;
}

async function main() {
  const t = api.target(flag('--server'));
  let r;
  if (cmd === 'freeze') {
    const reason = rest.join(' ').trim();
    if (!reason) throw new Error('freeze needs a reason: wt-freeze.js freeze "usage burst"');
    r = await api.call(t, 'POST', '/api/usage-freeze', { reason });
  } else if (cmd === 'resume') {
    r = await api.call(t, 'DELETE', `/api/usage-freeze${args.includes('--stop-only') ? '?by=account-stop' : ''}`);
  } else if (cmd === 'status') {
    r = await api.call(t, 'GET', '/api/usage-freeze');
  } else {
    console.error('usage: wt-freeze.js freeze "<reason>" | resume [--stop-only] | status   [--server <url|name>] [--json]');
    return 2;
  }
  if (r.status !== 200) { console.error(`${t.url}: ${(r.json && r.json.error) || `HTTP ${r.status}`}`); return 2; }
  if (asJson) console.log(JSON.stringify(r.json, null, 2));
  else {
    if (cmd === 'freeze' && r.json.already) console.log(`${t.url}: was already frozen`);
    if (cmd === 'resume') console.log(`${t.url}: ${r.json.resumed ? 'resumed' : 'was not frozen'}`);
    console.log(render(t.url, r.json));
  }
  return cmd === 'status' && !r.json.frozen ? 1 : 0;
}

main().then((c) => process.exit(c), (e) => { console.error(`wt-freeze: ${e.message}`); process.exit(2); });
