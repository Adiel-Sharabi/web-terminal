'use strict';
// --- The state of a machine's usage alert monitor (#596) ---------------------------------------
//
// claude-memory's `usage-monitor.js` (run every minute, a reading at least every 30) keeps its own reading history in
// `<claudeDir>/usage-ledger.jsonl`, one line per reading, each stamped with `at` and (since version 2) `v`,
// the monitor's version. The fleet report cannot tell a machine that stopped collecting from one that was
// idle, nor which machines run a stale copy of the monitor. The collector therefore reads the TAIL of that
// file - the last reading is all it needs; the file grows without bound and is never read whole - and
// records `{state, version}` as a `monitor` record, only when it changed (lib/usage-service.js).
//
//   state   `running` the last reading is under STALE_MS old · `stopped` older, or no readable reading ·
//           `none` there is no file
//   version the `v` of the last reading; null when it has none (a copy older than version 2)
//
// The file system is injected (`fsx`), as lib/usage-settings.js does, so a spec needs no real file.

const fs = require('fs');
const path = require('path');

/** The monitor's own file, inside the Claude home. */
const LEDGER_FILE = 'usage-ledger.jsonl';
/** How much of the end of the file is read: a reading is a few hundred bytes. */
const TAIL_BYTES = 4096;
/** A monitor writes a reading at least every 30 minutes: a last reading over 2 h old means it has stopped. */
const STALE_MS = 2 * 60 * 60e3;

/** The last [TAIL_BYTES] of [file] as text, or null when it does not exist. */
function readTail(file, fsx) {
  let fd;
  try {
    fd = fsx.openSync(file, 'r');
    const size = fsx.fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const n = fsx.readSync(fd, buf, got, buf.length - got, start + got);
      if (n <= 0) break;
      got += n;
    }
    return buf.toString('utf8', 0, got);
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    throw e; // unreadable (locked, no access): say nothing rather than claim "none"
  } finally {
    if (fd !== undefined) try { fsx.closeSync(fd); } catch { /* closed anyway */ }
  }
}

/** The newest whole reading in the tail text. A line that does not parse is skipped: the last one may be torn (a
 *  write in progress) and the first may be cut in half by the tail (half a JSON object is never an object with `at`).
 *  Null when there is none. */
function lastReading(text) {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const text = lines[i].trim();
    if (!text) continue;
    let rec;
    try { rec = JSON.parse(text); } catch { continue; }
    if (rec && typeof rec === 'object' && typeof rec.at === 'string' && Number.isFinite(Date.parse(rec.at))) return rec;
  }
  return null;
}

/** The monitor's state now. @returns {{state: 'running'|'stopped'|'none', version: number|null}} */
function readMonitor({ claudeDir, now = Date.now(), fsx = fs }) {
  const tail = readTail(path.join(claudeDir, LEDGER_FILE), fsx);
  if (tail === null) return { state: 'none', version: null }; // '' is an empty file, which exists
  const last = lastReading(tail);
  if (!last) return { state: 'stopped', version: null };
  const version = Number.isInteger(last.v) && last.v >= 0 ? last.v : null;
  return { state: now - Date.parse(last.at) < STALE_MS ? 'running' : 'stopped', version };
}

/** Do two states (a snapshot, or a stored record) say the same thing? */
function sameMonitor(a, b) {
  if (!a || !b) return false;
  return a.state === b.state && (a.version ?? null) === (b.version ?? null);
}

/** The draft of a `monitor` record. Its key is fixed per origin: the newest record is the current state. */
function monitorDraft({ origin, snapshot }) {
  return { type: 'monitor', key: `${origin}|monitor`, version: snapshot.version ?? null, state: snapshot.state };
}

module.exports = { LEDGER_FILE, TAIL_BYTES, STALE_MS, readMonitor, sameMonitor, monitorDraft };
