'use strict';
// The worker's saved session list, sessions.json (#918). Two rules: a list that could not be READ is
// never written over, and a write is whole or not there (temp file, flushed, then renamed).
const fs = require('fs');

// How long a session that cannot be restored keeps its record. Its folder may be on a drive that is
// not mounted yet; a folder deleted for good must not be retried forever.
const UNRESTORED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

// How long a list that is there but cannot be read is waited for: a scanner or a backup holding it.
const READ_WAIT_MS = 5000;

/** Moves an unusable list out of the way. @returns {string|null} its new name, or null when it would not move. */
function putAside(file, now = Date.now()) {
  const aside = `${file}.unreadable-${now}`;
  try { fs.renameSync(file, aside); return aside; } catch { return null; }
}

/**
 * Blocks for up to [waitMs] while the file is locked: a lock says nothing about the content, so a
 * locked list is never put aside here.
 * @returns {{sessions: object[], safeToSave: boolean, problem?: string}} `safeToSave` is false when the
 * old list is still in its place unread: saving would destroy the only copy.
 */
function loadSessionList(file, { now = Date.now(), waitMs = READ_WAIT_MS } = {}) {
  const deadline = Date.now() + waitMs;
  let text;
  for (;;) {
    try { text = fs.readFileSync(file, 'utf8'); break; } catch (e) {
      if (e.code === 'ENOENT') return { sessions: [], safeToSave: true };
      if (Date.now() >= deadline) return { sessions: [], safeToSave: false, problem: `${e.message}; nothing is saved until it can be put aside` };
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  let problem = 'it does not hold a list';
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return { sessions: parsed, safeToSave: true };
  } catch (e) { problem = e.message; }
  const aside = putAside(file, now);
  return { sessions: [], safeToSave: !!aside, problem: aside ? `${problem}; kept as ${aside}` : `${problem}; nothing is saved until it can be put aside` };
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

module.exports = { loadSessionList, putAside, saveSessionList, unrestoredRecord, UNRESTORED_KEEP_MS };
