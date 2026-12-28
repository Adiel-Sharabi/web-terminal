'use strict';
// #975 - what cloud sessions keep on disk: the list (`cloud-sessions.json`), one file of messages per
// session in a folder named like it (`cloud-sessions/<local id>.json`), and the leftovers of a cut run in
// the clone root.
// HOT-RELOAD ONLY: loaded by server.js, never by pty-worker.js.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeAtomic } = require('./claude-cred-store');
const { dropStandIns } = require('./cloud-transcript');

const LOCAL_ID_RE = /^local-[0-9a-f]{16}$/;
const MESSAGE_FILE_RE = /^(local-[0-9a-f]{16})\.json(\.tmp\.\d+\.[0-9a-z]+)?$/;
const SETTINGS_FILE_RE = /^\.settings-local-[0-9a-f]{16}\.json$/;
const TMP_CLONE_RE = /^[A-Za-z0-9_.-]+__[A-Za-z0-9_.-]+\.tmp-[0-9a-f]{8}$/;

const MAX_REMOVED = 300; // removal marks kept: the latest removals

/** Names a list of messages: the same words give the same name on every server (#985, #988). */
const revisionOf = (messages) => crypto.createHash('sha1').update(JSON.stringify(messages)).digest('hex').slice(0, 16);

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const messagesDirOf = (file) => (/\.json$/i.test(file) ? file.slice(0, -'.json'.length) : `${file}.messages`);
const entries = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
const lstatOrNull = (p) => { try { return fs.lstatSync(p); } catch { return null; } };

/** `cloud-sessions.json`. ABSENT is empty; UNREADABLE refuses every write and leaves the file alone (#264). */
function createStore(file, log, onForget = () => {}) {
  let records = null;
  let removed = []; // [{ id, sessionId, at }]: taken off the list here or on a peer, so a peer's copy never brings it back (#988)
  let written = null; // what the file holds, so that nothing is rewritten for no change
  const serialize = (list) => `${JSON.stringify({ version: 1, ...(removed.length ? { removed } : {}), sessions: list }, null, 1)}\n`;
  function load() {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      if (e && e.code === 'ENOENT') return [];
      return null;
    }
    if (!isObject(parsed) || !Array.isArray(parsed.sessions)) return null;
    if (!parsed.sessions.every((r) => isObject(r) && typeof r.id === 'string')) return null;
    removed = (Array.isArray(parsed.removed) ? parsed.removed : []).filter((r) => isObject(r) && LOCAL_ID_RE.test(r.id));
    return parsed.sessions;
  }
  /** The records, or null while the file cannot be read (looked at again on the next call). */
  function all(onLoad) {
    if (records) return records;
    records = load();
    if (!records) { log('[cloud] the cloud sessions file cannot be read: nothing is written until it is fixed'); return null; }
    written = serialize(records);
    if (onLoad) onLoad(records);
    return records;
  }
  function save() {
    if (!records) return false;
    const text = serialize(records);
    if (text === written) return true;
    try { writeAtomic(file, text); } catch (e) {
      log(`[cloud] the cloud sessions file could not be saved (${e.code || e.message})`);
      return false;
    }
    written = text;
    return true;
  }
  const isRemoved = ({ id, sessionId }) => removed.some((r) => r.id === id || (!!sessionId && r.sessionId === sessionId));
  /** Remember that a session was removed. Saved by the next save(). */
  function mark({ id, sessionId = null, at }) {
    if (removed.some((r) => r.id === id)) return;
    // By time, not by arrival: an old mark a peer still holds must not push out a new one.
    removed = [...removed, { id, sessionId, at }].sort((a, b) => (a.at || 0) - (b.at || 0)).slice(-MAX_REMOVED);
  }
  /** Take record [i] off the list, with its mark. False = it could not be saved, and nothing changed. */
  function forget(i, { at }) {
    const before = removed;
    const [rec] = records.splice(i, 1);
    mark({ id: rec.id, sessionId: rec.sessionId, at });
    if (!save()) { records.splice(i, 0, rec); removed = before; return false; }
    onForget(rec);
    return true;
  }
  return { all, save, mark, forget, isRemoved, removed: () => removed };
}

/** The messages of each session. A file that is missing or broken is "no messages"; one that cannot be read
 *  right now (locked, no handles left) is null, and nothing may be written over it: after a compaction this
 *  is the only copy (#985). The list never depends on it. Only an id of our own shape names a file. */
function createMessageStore(file, log) {
  const dir = messagesDirOf(file);
  const pathOf = (id) => (LOCAL_ID_RE.test(id) ? path.join(dir, `${id}.json`) : null);
  const textOf = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };

  const revisions = new Map(); // id -> revisionOf its messages, until they change
  /** What names the saved messages of [id]; null while they cannot be opened. */
  function revision(id) {
    if (!revisions.has(id)) {
      const messages = read(id);
      if (!messages) return null;
      revisions.set(id, revisionOf(messages));
    }
    return revisions.get(id);
  }
  function read(id) {
    const p = pathOf(id);
    if (!p) return [];
    let text;
    try { text = fs.readFileSync(p, 'utf8'); } catch (e) { return e && e.code === 'ENOENT' ? [] : null; }
    try {
      const list = JSON.parse(text).messages;
      return Array.isArray(list) ? dropStandIns(list) : []; // #991 - files saved before hold the stand-ins
    } catch { return []; }
  }
  /** Written only when it changed. False = the file could not be saved. */
  function write(id, messages) {
    const p = pathOf(id);
    if (!p) return false;
    const text = JSON.stringify({ messages });
    if (textOf(p) === text) return true;
    try {
      fs.mkdirSync(dir, { recursive: true });
      writeAtomic(p, text);
      revisions.delete(id);
      return true;
    } catch (e) {
      log(`[cloud] the messages of ${id} could not be saved (${e.code || e.message})`);
      return false;
    }
  }
  function remove(id) {
    const p = pathOf(id);
    revisions.delete(id);
    if (p) { try { fs.unlinkSync(p); } catch { /* none, or the next load sweeps it */ } }
  }
  /** Drop the files of sessions that are not in [ids], and what an interrupted write left. */
  function sweep(ids) {
    for (const name of entries(dir)) {
      const m = MESSAGE_FILE_RE.exec(name);
      if (!m || (!m[2] && ids.has(m[1]))) continue;
      const p = path.join(dir, name);
      const st = lstatOrNull(p);
      if (st && st.isFile()) { try { fs.unlinkSync(p); } catch { /* the next load tries again */ } }
    }
  }
  return { read, write, remove, sweep, revision };
}

/** What a run that was cut left in the clone root: a settings file of a start, a half-made clone.
 *  Exact names only, and never through a link. */
function sweepCloneRoot(root) {
  for (const name of entries(root)) {
    const p = path.join(root, name);
    const st = lstatOrNull(p);
    if (!st) continue;
    try {
      if (st.isFile() && SETTINGS_FILE_RE.test(name)) fs.unlinkSync(p);
      else if (st.isDirectory() && TMP_CLONE_RE.test(name)) fs.rmSync(p, { recursive: true, force: true });
    } catch { /* left for the next load: it is never used */ }
  }
}

module.exports = { createStore, createMessageStore, sweepCloneRoot, messagesDirOf, revisionOf, LOCAL_ID_RE };
