#!/usr/bin/env node
'use strict';
// #979 - the owner's switch: the repositories where the Supervisor may have a session merge or push
// its PR, or post a short issue comment, without a card (config.json `supervisor.noCardRepos`,
// lib/supervisor-cases.js). Empty by default. Deliberately not settable over HTTP (PUT /api/config
// has no `supervisor` key): a cluster token must not be able to widen what needs the owner.
//
//   node scripts/wt-no-card-repos.js                      show the list
//   node scripts/wt-no-card-repos.js add owner/name       add a GitHub repository
//   node scripts/wt-no-card-repos.js remove owner/name    take it off
//
// Run it on the machine it is for. It takes effect at the Supervisor's next verb, with no restart.

const fs = require('fs');
const path = require('path');
const { noCardRepos } = require('../lib/supervisor-cases');

const file = process.env.WT_CONFIG_FILE || path.join(__dirname, '..', 'config.json');
const [verb, name] = process.argv.slice(2);
const fail = (msg) => { console.error(msg); process.exit(1); };

if (verb && !['add', 'remove'].includes(verb)) fail('usage: wt-no-card-repos.js [add|remove owner/name]');

// #264 - a write needs a base it actually read: an unreadable config is left untouched.
let config = {};
if (fs.existsSync(file)) {
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { fail(`config.json exists but will not parse (${e.message}): nothing was written`); }
}
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
if (!isObj(config) || (config.supervisor !== undefined && !isObj(config.supervisor))) fail('config.json has no object to write into: nothing was written');

let list = noCardRepos(config.supervisor);
if (verb) {
  const repo = noCardRepos({ noCardRepos: [name] })[0];
  if (!repo) fail(`not a repository name (owner/name): ${name || '(none)'}`);
  list = verb === 'add' ? [...new Set([...list, repo])] : list.filter((r) => r !== repo);
  config.supervisor = { ...(config.supervisor || {}), noCardRepos: list };
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}
console.log(list.length ? list.join('\n') : '(none: every PR and comment is a card)');
