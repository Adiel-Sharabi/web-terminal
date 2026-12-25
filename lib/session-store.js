'use strict';
// The worker's saved session list, sessions.json (#918). Two rules: a list that could not be READ is
// never written over, and a write is whole or not there (temp file, flushed, then renamed).
const fs = require('fs');

// How long a session that cannot be restored keeps its record. Its folder may be on a drive that is
// not mounted yet; a folder deleted for good must not be retried forever.
const UNRESTORED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * @returns {{sessions: object[], safeToSave: boolean, problem?: string}} `safeToSave` is false when an
 * unreadable list is still in its place: saving would destroy the only copy.
 */
function loadSessionList(file, now = Date.now()) {
  let problem;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) return { sessions: parsed, safeToSave: true };
    problem = 'it does not hold a list';
  } catch (e) {
    if (e.code === 'ENOENT') return { sessions: [], safeToSave: true };
    problem = e.message;
  }
  const aside = `${file}.unreadable-${now}`;
  try {
    fs.renameSync(file, aside);
    return { sessions: [], safeToSave: true, problem: `${problem}; kept as ${aside}` };
  } catch (e) {
    return { sessions: [], safeToSave: false, problem: `${problem}; it could not be put aside (${e.message}), so nothing is saved in this run` };
  }
}

/** Throws when the list could not be written. */
function saveSessionList(file, list) {
  const text = JSON.stringify(list, null, 2);
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w'); // a full disk fails here, with the old list still whole
  try { fs.writeFileSync(fd, text, 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try {
    fs.renameSync(tmp, file);
  } catch {
    // A scanner holding the file, or a folder that refuses renames: written in place, as before.
    fs.writeFileSync(file, text, 'utf8');
    try { fs.unlinkSync(tmp); } catch { /* never created, or held: the next save reuses it */ }
  }
}

/** The record to keep for a session whose restore failed, or null once it has failed for too long. */
function unrestoredRecord(cfg, now = Date.now()) {
  const since = Number.isFinite(cfg.restoreFailedAt) ? cfg.restoreFailedAt : now;
  return now - since > UNRESTORED_KEEP_MS ? null : { ...cfg, restoreFailedAt: since };
}

module.exports = { loadSessionList, saveSessionList, unrestoredRecord, UNRESTORED_KEEP_MS };
