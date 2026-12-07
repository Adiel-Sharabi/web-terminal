#!/usr/bin/env node
'use strict';
// #629 - the weekly retrospective as the owner's private artifact: build the page, and (with --publish)
// have a short Claude session publish it to the artifact named in config.json `retro.artifact.slug`.
//
//   node scripts/retro-artifact.js [--week <Monday>] [--weeks 5] [--notes <file>] [--publish] [--json]
//
// Without --week, the newest saved week in logs/retro/. The notes file defaults to
// logs/retro/notes-<Monday>.json when it exists (what a person or a review wrote about the week: see
// lib/retro-artifact.js). The page is written to logs/retro/artifact/index.html: logs/ is never committed.
//
// Why a session publishes: the artifact tools exist only in an interactive Claude session, not in
// `claude -p`. So --publish writes a short brief next to the page, starts a Haiku session on this
// machine's server through its own API to carry it out, waits for the session to record the published
// version, and closes the session it started. The server runs this after each Monday build when
// `retro.artifact.slug` is set; run it by hand to refresh on demand.

const fs = require('fs');
const path = require('path');
const api = require('./wt-api');
const retro = require('../lib/usage-retro');
const art = require('../lib/retro-artifact');
const { createUsageStore } = require('../lib/usage-store');

const PUBLISH_WAIT_MS = 10 * 60e3;
const SLUG_RE = /^[A-Za-z0-9-]{8,64}$/;

function flag(name) { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; }
const has = (name) => process.argv.includes(name);

/** The page for [week] (or the newest saved one), written to [outDir]; returns its path and model. */
function build({ week, weeks = 5, notesFile, retroDir, ledgerDir, outDir, now = Date.now() }) {
  const w = week || retro.listWeeks(retroDir)[0];
  const saved = w && retro.readRetro(retroDir, w);
  if (!saved) throw new Error(`no saved retrospective${w ? ` for ${w}` : ''} in ${retroDir}`);
  const store = createUsageStore({ dir: ledgerDir, origin: 'reader', readOnly: true });
  const list = [];
  for (let i = weeks - 1; i >= 0; i--) list.push(retro.addDays(saved.week, -7 * i));
  const series = art.weeklySeries(store.records(), list, { now });
  const nf = notesFile || path.join(retroDir, `notes-${saved.week}.json`);
  let notes = null;
  if (fs.existsSync(nf)) notes = JSON.parse(fs.readFileSync(nf, 'utf8'));
  const model = art.artifactModel({ retro: saved, series, notes, builtAt: now });
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, 'index.html');
  fs.writeFileSync(file, art.renderArtifact(model));
  return { file, model, week: saved.week };
}

/** The brief the publishing session follows: fixed words, the slug and the page's path only. */
function brief(slug, file, marker) {
  return [
    '# Publish the weekly retrospective page',
    '',
    `1. Read ${file} in full.`,
    `2. Call the artifact tool get_artifact with slug ${slug}, to learn its live version.`,
    `3. Call publish_files with slug ${slug}, that version as base_version, mode patch, and files: one entry, as index.html, path ${file}.`,
    `4. Write the JSON {"slug": "${slug}", "version": "<the new version>", "at": "<now, ISO>"} to ${marker}.`,
    '5. Stop. Do nothing else: no other file, no report, no question.',
    '',
  ].join('\n');
}

async function publish({ slug, file, outDir, waitMs = PUBLISH_WAIT_MS }) {
  if (!SLUG_RE.test(String(slug || ''))) throw new Error('config.json retro.artifact.slug is missing or malformed');
  const marker = path.join(outDir, 'published.json');
  const briefFile = path.join(outDir, 'PUBLISH.md');
  fs.writeFileSync(briefFile, brief(slug, file, marker));
  try { fs.unlinkSync(marker); } catch { /* none yet */ }
  const t = api.target();
  const started = await api.call(t, 'POST', '/api/sessions', {
    name: 'Retro artifact refresh', cwd: api.ROOT, model: 'haiku',
    autoCommand: `claude --dangerously-skip-permissions "Do exactly what ${briefFile.replace(/\\/g, '/')} says."`,
  });
  const id = started.json && started.json.id;
  if (!id) throw new Error(`the session was not started: ${JSON.stringify(started.json).slice(0, 200)}`);
  const until = Date.now() + waitMs;
  let done = null;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 5000));
    try { done = JSON.parse(fs.readFileSync(marker, 'utf8')); break; } catch { /* not yet */ }
  }
  // the session is ours: close it whether or not it finished
  await api.call(t, 'DELETE', `/api/sessions/${encodeURIComponent(id)}`).catch(() => {});
  if (!done) throw new Error(`no published version after ${Math.round(waitMs / 60e3)} min (session ${id} closed)`);
  return done;
}

async function main() {
  const retroDir = path.join(api.ROOT, 'logs', 'retro');
  const outDir = path.join(retroDir, 'artifact');
  const out = build({
    week: flag('--week'), weeks: Number(flag('--weeks')) || 5, notesFile: flag('--notes'), retroDir,
    ledgerDir: process.env.WT_FLEET_USAGE_DIR || path.join(api.ROOT, 'logs', 'usage'), outDir,
  });
  if (has('--json')) console.log(JSON.stringify(out.model, null, 1));
  else console.log(`page for the week of ${out.week}: ${out.file}`);
  if (has('--publish')) {
    const cfg = api.readJson(process.env.WT_CONFIG_FILE || path.join(api.ROOT, 'config.json')) || {};
    const slug = flag('--slug') || (cfg.retro && cfg.retro.artifact && cfg.retro.artifact.slug);
    const done = await publish({ slug, file: out.file, outDir });
    console.log(`published version ${done.version}`);
  }
}

if (require.main === module) main().catch((e) => { console.error(`retro-artifact: ${e.message}`); process.exit(1); });

module.exports = { build, brief, publish };
