'use strict';
// The specs already known to fail on THIS machine (#806), so a red run says whether something NEW broke.
// The list is `known-red.json` beside the machine's test-runs.jsonl (the production checkout's logs/, never in
// git: which specs fail is a fact about one machine). Written only by scripts/known-red.js, read by the
// run-log reporter. An entry is a file and a TITLE: a line number moves with every edit above it.
const fs = require('fs');
const path = require('path');
const { mainLogsDir, TITLE_KEEP } = require('./usage-ops');

const knownRedFile = (root) => process.env.WT_KNOWN_RED_FILE || path.join(mainLogsDir(root), 'known-red.json');

/** The run log cuts a title; both sides of a comparison are cut the same way. */
const keyOf = (file, title) => `${file}\n${String(title || '').slice(0, TITLE_KEEP).trim()}`;

/** `{state: 'ok'|'absent'|'unreadable', list}`. A list that cannot be read is never read as empty. */
function readKnownRed(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) {
    return { state: e && e.code === 'ENOENT' ? 'absent' : 'unreadable', list: [] };
  }
  try {
    const list = JSON.parse(raw);
    if (Array.isArray(list) && list.every((e) => e && typeof e.file === 'string' && typeof e.title === 'string')) return { state: 'ok', list };
  } catch { /* not JSON */ }
  return { state: 'unreadable', list: [] };
}

/** `tests/a.spec.js:12 some title`, as the run log writes a failure, taken apart; null when it is not one. */
function parseFailure(entry) {
  const m = /^(.+?):(\d+) (.+)$/.exec(String(entry));
  return m ? { file: m[1], line: Number(m[2]), title: m[3] } : null;
}

/** The entry for [file]:[line] from the machine's own run log, or `{error}`: only a failure that was recorded here
 *  can be known, and `since` is the commit of the first run that recorded it. */
function entryFromRuns(runs, file, line) {
  const seen = [];
  for (const r of runs) {
    for (const f of Array.isArray(r.failing) ? r.failing : []) {
      const p = parseFailure(f);
      if (p && p.file === file) seen.push({ ...p, commit: r.commit, t: r.t });
    }
  }
  const last = seen.filter((s) => s.line === line).pop();
  if (!last) return { error: `no recorded run on this machine has a failure at ${file}:${line}` };
  const first = seen.find((s) => keyOf(s.file, s.title) === keyOf(last.file, last.title));
  return { file, title: last.title, line, since: first.commit || null, firstSeen: first.t || null };
}

module.exports = { knownRedFile, readKnownRed, keyOf, parseFailure, entryFromRuns };
