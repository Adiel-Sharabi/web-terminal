#!/usr/bin/env node
'use strict';
// The weekly retrospective (#612) by hand: the same module the server runs on Monday morning.
//
//   node scripts/weekly-retro.js [--week YYYY-MM-DD] [--no-model] [--json]
//                                [--ledger <dir>] [--out <dir>]
//
// `--week` is a Monday; without it, the week that is due now. `--ledger` is the fleet usage ledger to read
// (default logs/usage), `--out` where the week's file goes (default logs/retro). `--json` prints the saved
// object instead of the summary. It sends no notification, and "sessions waiting for you" is the server's
// to answer, so it is left out here.

const path = require('path');
const api = require('./wt-api');
const retro = require('../lib/usage-retro');
const { createUsageStore } = require('../lib/usage-store');
const { configFrom } = require('../lib/usage-service');
const { createAdo } = require('../lib/usage-pr-facts');
const { readLog } = require('../lib/usage-week');

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true); };
const dirFlag = (name, fallback) => (typeof flag(name) === 'string' ? flag(name) : fallback);

async function main() {
  const now = Date.now();
  const week = flag('--week') === undefined ? retro.dueWeek(now) : String(flag('--week'));
  if (!retro.isWeek(week)) throw new Error('--week must be a Monday as YYYY-MM-DD');
  const ledger = dirFlag('--ledger', process.env.WT_FLEET_USAGE_DIR || path.join(api.ROOT, 'logs', 'usage'));
  const out = dirFlag('--out', process.env.WT_RETRO_DIR || path.join(api.ROOT, 'logs', 'retro'));
  const config = api.readJson(process.env.WT_CONFIG_FILE || path.join(api.ROOT, 'config.json')) || {};
  const store = createUsageStore({ dir: ledger, origin: 'reader', readOnly: true });
  if (!Object.keys(store.heads()).length) throw new Error(`no ledger files in ${ledger}`);
  const metrics = api.readJson(process.env.WT_CLAUDE_METRICS_FILE || path.join(api.ROOT, 'claude-metrics.json')) || {};
  const cfg = config.retro || {};
  const model = args.includes('--no-model') ? null : retro.createModel({ command: cfg.command, model: cfg.model || retro.DEFAULT_MODEL });
  const data = await retro.runRetro(week, out, {
    records: store.records(), now, gh: retro.createGh(api.ROOT), model, waiting: null,
    // ADO_PAT from the environment; without it the pull request figures of Azure DevOps read "not available"
    ado: createAdo({ org: config.mc?.ado?.org || config.supervisor?.ado?.org, pat: process.env.ADO_PAT }),
    accounts: () => readLog(process.env.WT_ACCOUNT_WEEK_FILE || path.join(api.ROOT, 'logs', 'account-week.jsonl'), 't').lines,
    limit: () => retro.freshestLimit(Object.values(metrics)),
    workSource: configFrom(config.usageLedger).workSource,
  });
  if (args.includes('--json')) { process.stdout.write(`${JSON.stringify(data, null, 2)}\n`); return; }
  const lines = [`Week of ${data.week}: saved to ${path.join(out, `${data.week}.json`)}`,
    data.judgement || `no judgement (${data.modelError})`,
    ...data.proposals.map((p, i) => `${i + 1}. ${p.id}: ${p.change}`),
    `${data.card.filter((m) => m.value !== null).length} of ${data.card.length} figures recorded`,
    ...data.sources.githubErrors.map((e) => `GitHub: ${e}`)];
  process.stdout.write(`${lines.join('\n')}\n`);
}

main().catch((e) => { process.stderr.write(`weekly-retro: ${e.message}\n`); process.exit(2); });
