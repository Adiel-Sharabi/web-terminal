// @ts-check
'use strict';
// #941 - the status pushes held for quiet hours or a mute (server.js `_quietHeld`), kept on disk:
// a reload of the web server used to drop them, and the status event that raised one never repeats.
const fs = require('fs');
const { QUIET_HOLDABLE, statusEndsAttention } = require('./notify-push');

const usable = (h) => !!h && typeof h.id === 'string' && !!h.id && QUIET_HOLDABLE.includes(h.kind)
  && !!h.att && typeof h.att === 'object' && h.att.kind === h.kind && !h.att.cleared;

/** The held pushes on disk. An absent or unreadable file is none: there is nothing to send from it. */
function load(file) {
  try {
    const list = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(list) ? list.filter(usable) : [];
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`held pushes unreadable: ${e.code || e.name}`);
    return [];
  }
}

/** Keep [list]; no held push, no file. A failed write costs only the survival of a reload. */
function save(file, list) {
  try {
    if (!list.length) return fs.rmSync(file, { force: true });
    const tmp = `${file}.tmp`; // then rename: a kill mid-write never leaves half a file
    fs.writeFileSync(tmp, JSON.stringify(list));
    fs.renameSync(tmp, file);
  } catch (e) { console.error(`held pushes not saved: ${e.code || e.name}`); }
}

/**
 * A push read back from disk has seen no status event while the server was down: does the
 * session, as the worker reports it now ([s]; undefined = gone), still call for it?
 */
function stillHolds(entry, s) {
  if (!s) return false;
  if (entry.kind === 'apierror') return s.apiError === true; // ends by its own event, not by a status
  if (entry.kind === 'autoresume') return s.status === 'working'; // a cold restart killed any other
  return !statusEndsAttention(s.status, { kind: entry.kind, cleared: false });
}

module.exports = { load, save, stillHolds };
