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

/** The one of [titles] that [part] names: the exact title, else the only one holding it. No [part]: the only title.
 *  `{error}` when that is not exactly one - parametrised tests share a line. */
function pickTitle(titles, part) {
  const hit = part === undefined ? titles : titles.includes(part) ? [part] : titles.filter((t) => t.includes(part));
  if (hit.length === 1) return { title: hit[0] };
  return { error: `${hit.length ? 'more than one test there' : 'no such title there'}; add --title with a part of one of:\n  ${titles.join('\n  ')}` };
}

/** The entry for [file]:[line] from the machine's own run log, or `{error}`: only a failure that was recorded here
 *  can be known, and `since` is the commit of the first run that recorded it. A run from before #806 does not
 *  count: its titles lack the describe path, so an entry from it would match nothing. */
function entryFromRuns(runs, file, line, part) {
  const seen = [];
  for (const r of runs) {
    if (!Number.isFinite(r.failedKnown)) continue;
    for (const f of [...(r.failing || []), ...(r.newFailing || [])]) {
      const p = parseFailure(f);
      if (p && p.file === file) seen.push({ ...p, commit: r.commit, t: r.t });
    }
  }
  const titles = [...new Set(seen.filter((s) => s.line === line).map((s) => s.title))];
  if (!titles.length) return { error: `no recorded run on this machine has a failure at ${file}:${line} (runs from before #806 do not count: run the spec again)` };
  const { title, error } = pickTitle(titles, part);
  if (error) return { error };
  const first = seen.find((s) => keyOf(s.file, s.title) === keyOf(file, title));
  return { file, title, line, since: first.commit || null, firstSeen: first.t || null };
}

module.exports = { knownRedFile, readKnownRed, keyOf, parseFailure, pickTitle, entryFromRuns };
