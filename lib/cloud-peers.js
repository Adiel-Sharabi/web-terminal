'use strict';
// #988 - the same cloud sessions on several servers, so they open while one cannot be reached.
//
// Each server PULLS: every minute it asks the peers its config names for their list (`GET /api/cloud?sync=1`)
// and for the messages it does not hold yet. A copy keeps the session's local id, so it is the same row
// everywhere. What is never done here:
//  - a session is never dropped because a peer does not list it: only an explicit removal mark does that;
//  - messages are never replaced by fewer (conv.mergeCopies), and one revision is fetched once per peer;
//  - nothing is sent or started: a copy only carries the request ids, so a repeat is answered (#975).
// A peer's answer is input: every field is checked, and an answer that is not one of ours changes nothing.
// HOT-RELOAD ONLY: loaded by lib/cloud-sessions.js, never by pty-worker.js.

const conv = require('./cloud-transcript');
const { LOCAL_ID_RE, revisionOf } = require('./cloud-store');
const marks = require('./cloud-marks');

const SILENT_MS = 10 * 60 * 1000; // a peer without an answer for this long no longer covers its sessions
const SESSION_ID_RE = /^session_[A-Za-z0-9]{1,100}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const REVISION_RE = /^[0-9a-f]{16}$/;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const text = (v, max) => (typeof v === 'string' && v ? v.slice(0, max) : null);
const time = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

function readAwaiting(a) {
  if (!isObject(a) || typeof a.text !== 'string' || time(a.since) === null) return null;
  return { text: a.text.slice(0, 8000), since: a.since, known: Array.isArray(a.known) ? a.known.filter((k) => typeof k === 'string') : [] };
}
function readSend(s) {
  if (!isObject(s) || typeof s.requestId !== 'string' || !REQUEST_ID_RE.test(s.requestId)) return null;
  const base = { requestId: s.requestId, at: time(s.at) || 0 };
  if (s.pending) return { ...base, pending: true };
  if (s.ok === true) return { ...base, ok: true };
  return { ...base, ok: false, error: text(s.error, 300) || 'the send failed', maybeSent: s.maybeSent !== false, ...(s.reason === 'archived' ? { reason: 'archived' } : {}) };
}
/** #991 - undefined = the peer says nothing (an older server, or not a shape we know); null = it says none. An
 *  older server says nothing of a wait, but a conversation it calls ended has none. */
function readPeerWaiting(s) {
  if (s.waiting === null || (s.waiting === undefined && s.ended === true)) return null;
  return conv.readWaiting(s.waiting) || undefined;
}
function readSession(s) {
  if (!isObject(s) || !LOCAL_ID_RE.test(s.id) || typeof s.sessionId !== 'string' || !SESSION_ID_RE.test(s.sessionId)) return null;
  const project = text(s.project, 64);
  if (!project || time(s.createdAt) === null) return null;
  return {
    id: s.id, sessionId: s.sessionId, project, title: text(s.title, 200) || project, environment: text(s.environment, 64),
    requestId: typeof s.requestId === 'string' && REQUEST_ID_RE.test(s.requestId) ? s.requestId : null,
    createdAt: s.createdAt, lastChangeAt: time(s.lastChangeAt) || s.createdAt, readAt: time(s.readAt), readError: text(s.readError, 300),
    ended: s.ended === true, from: text(s.from, 64), awaiting: readAwaiting(s.awaiting),
    sends: (Array.isArray(s.sends) ? s.sends : []).map(readSend).filter(Boolean),
    waiting: readPeerWaiting(s),
    star: marks.readStar(s.star), name: marks.readName(s.name), archived: marks.readArchived(s),
    revision: typeof s.revision === 'string' && REVISION_RE.test(s.revision) ? s.revision : null,
  };
}
/** A peer's `?sync=1` answer, or null when it is not one (an older server answers its ordinary list). */
function readShared(body) {
  if (!isObject(body) || body.sync !== 1 || !Array.isArray(body.sessions)) return null;
  return {
    sessions: body.sessions.map(readSession).filter(Boolean),
    removed: (Array.isArray(body.removed) ? body.removed : [])
      .filter((r) => isObject(r) && LOCAL_ID_RE.test(r.id))
      .map((r) => ({ id: r.id, sessionId: typeof r.sessionId === 'string' && SESSION_ID_RE.test(r.sessionId) ? r.sessionId : null, at: time(r.at) || 0 })),
  };
}
/** A peer's messages, or null when any of them is not a turn this server could show or merge. `revision`
 *  names them as the peer sent them, or one an older peer holds would be fetched every minute. */
function readMessages(body) {
  const list = isObject(body) ? body.messages : null;
  if (!Array.isArray(list)) return null;
  const good = (t) => isObject(t) && typeof t.role === 'string' && typeof t.text === 'string'
    && (t.toolUses === undefined || (Array.isArray(t.toolUses) && t.toolUses.every(isObject)));
  return list.every(good) ? { messages: conv.dropStandIns(list), revision: revisionOf(list) } : null;
}

/**
 * @param {object} deps
 *   fetchPeer(name, path)  the peer's parsed answer; rejects when there is none
 *   config()               readCloudConfig's result
 *   records(), store, msgs the service's own (lib/cloud-store.js)
 *   newRecord(fields)      a record with every field a created session has
 *   sendingNow(id, requestId)
 *   waitingChanged(rec)    what it waits on was taken from a peer
 *   soonReads              how many early reads a message sets going
 *   awaitMs, maxSessions, maxSends, now, log
 */
function createPeerSync(deps) {
  const { store, msgs, now, log } = deps;
  const answered = new Map(); // peer -> { at, ids }: its last list, and when
  const since = now();
  const said = new Map();     // peer -> the last thing logged about it
  const seen = new Map();     // `peer id` -> the revision already merged
  const running = new Map();  // peer -> its sync under way
  let stopped = false;

  function say(name, what) {
    if (said.get(name) === what) return;
    if (what || said.get(name)) log(`[cloud] ${name}: ${what || 'its cloud sessions are copied again'}`);
    said.set(name, what);
  }

  /** What this server gives a peer. No prompt, no repo, no environment id. */
  function shared(list) {
    return {
      sync: 1,
      removed: store.removed(),
      sessions: list.filter((r) => r.status === 'created' && r.sessionId).map((r) => ({
        id: r.id, sessionId: r.sessionId, requestId: r.requestId, title: r.title, project: r.project, environment: r.environment || null,
        createdAt: r.createdAt, lastChangeAt: r.lastChangeAt, readAt: r.readAt || null, readError: r.readError || null, ended: !!r.ended,
        from: r.from || null, awaiting: r.awaiting || null, waiting: r.waiting || null, sends: r.sends || [], revision: msgs.revision(r.id),
        star: r.star || null, name: r.name || null, // #992 - `title` above is the original, never the name
        // #1003 - a hidden one is listed here all the same, or the peer's copy would take its reads over.
        archived: r.archivedCheckedAt ? !!r.archived : null, archivedCheckedAt: r.archivedCheckedAt || null,
      })),
    };
  }

  /** Is the background read of [r] another server's job? Only a copy's, while the server it came from
   *  answers and can read it itself. */
  function covered(r) {
    if (!r.from || r.peerError || !deps.config().peers.includes(r.from)) return false;
    const last = answered.get(r.from);
    if (last && !last.ids.has(r.id)) return false; // it does not hold it any more
    return now() - (last ? last.at : since) < SILENT_MS;
  }

  function applyRemoved(removed) {
    const list = deps.records();
    if (!list) return;
    for (const gone of removed) {
      const at = list.findIndex((r) => r.status !== 'starting' && (r.id === gone.id || (gone.sessionId && r.sessionId === gone.sessionId)));
      if (at >= 0) store.forget(at, gone);
      store.mark({ ...gone, at: Math.min(gone.at, now()) });
    }
    store.save();
  }

  function mergeSends(rec, theirs) {
    for (const s of theirs) {
      const i = rec.sends.findIndex((m) => m.requestId === s.requestId);
      if (i < 0) {
        rec.sends.push({ ...s, at: Math.min(s.at, now()) });
      } else if (!s.pending && !deps.sendingNow(rec.id, s.requestId) && (rec.sends[i].pending || (s.ok && !rec.sends[i].ok))) {
        rec.sends[i] = { ...s, at: rec.sends[i].at || 0 };
      }
    }
    // The latest by time, not by arrival: an old one the peer still holds must not push out a new one.
    rec.sends = rec.sends.sort((a, b) => (a.at || 0) - (b.at || 0)).slice(-deps.maxSends);
  }

  /** [theirs] into the record here. [messages]: what was fetched, or null when nothing had to be.
   *  Returns what stood in the way, or null. */
  function apply(name, theirs, messages, revision) {
    const list = deps.records();
    if (!list || store.isRemoved(theirs)) return null;
    // The server that started it: the peer itself, or the one its copy came from. One this server does not ask
    // (its own name too, when it lost its list) covers nothing: the session is then read here.
    const origin = !theirs.from ? name : deps.config().peers.includes(theirs.from) ? theirs.from : null;
    let rec = list.find((r) => r.id === theirs.id) || list.find((r) => r.sessionId === theirs.sessionId);
    if (!rec) {
      const full = list.filter((r) => !marks.isArchived(r)).length >= deps.maxSessions; // #1003 - hidden ones take no room
      if (full && !(theirs.archived && theirs.archived.value)) return 'the list here is full, so not every session is copied';
      rec = deps.newRecord({ ...theirs, from: origin });
      list.push(rec);
    }
    if (rec.from === name) { if (theirs.readError) rec.peerError = true; else delete rec.peerError; }
    mergeSends(rec, theirs.sends);
    marks.mergeMarks(rec, theirs); // #992 - before anything about messages can turn back

    const at = now();
    // #1003 - before `waiting`: a hidden one waits for nobody. A time ahead of our clock is not taken yet.
    const flipped = !!theirs.archived && theirs.archived.at <= at && marks.applyArchived(rec, theirs.archived.value, theirs.archived.at, at);
    if (flipped) deps.waitingChanged(rec);
    // A read from the future is a clock ahead of ours: not newer until that time has come, or it would win every minute.
    const newer = theirs.readAt !== null && theirs.readAt <= at && theirs.readAt > (rec.readAt || 0);
    let ours = msgs.read(rec.id);
    if (!ours) return 'saved messages could not be opened; they were left as they are';
    if (messages) {
      const merged = conv.mergeCopies(ours, messages, newer);
      if (merged !== ours && !msgs.write(rec.id, merged)) return 'the messages could not be saved here';
      ours = merged;
      seen.set(`${name} ${theirs.id}`, revision);
    }
    const holdsTheirs = !!messages || holds(name, theirs, rec);
    if (holdsTheirs && newer) {
      Object.assign(rec, { readAt: theirs.readAt, ended: theirs.ended, readError: null });
      if (theirs.waiting !== undefined) rec.waiting = theirs.waiting;
      deps.waitingChanged(rec);
    }
    if (theirs.awaiting && !(rec.awaiting && rec.awaiting.since >= theirs.awaiting.since)) {
      rec.awaiting = theirs.awaiting;
      // A message is a change, as it is where it was sent: the background reads of a quiet session start again.
      const sentAt = Math.min(theirs.awaiting.since, at);
      if (sentAt > (rec.lastChangeAt || 0)) Object.assign(rec, { lastChangeAt: sentAt, unchanged: 0, soon: deps.soonReads, bgFrom: at });
    }
    if (rec.awaiting && (conv.hasArrived(ours, rec.awaiting) || at - rec.awaiting.since >= deps.awaitMs)) rec.awaiting = null;
    const signature = conv.signature(ours, rec.ended);
    if (signature !== rec.signature) Object.assign(rec, { signature, unchanged: 0, lastChangeAt: Math.max(rec.lastChangeAt || 0, Math.min(theirs.lastChangeAt, at)) });
    Object.assign(rec, { count: ours.length, lastText: conv.lastText(ours) });
    return null;
  }

  const holds = (name, theirs, rec) => theirs.revision !== null
    && (seen.get(`${name} ${theirs.id}`) === theirs.revision || (!!rec && msgs.revision(rec.id) === theirs.revision));

  async function syncOne(name) {
    let got;
    try {
      got = readShared(await deps.fetchPeer(name, '/api/cloud?sync=1'));
      if (!got) throw new Error('it answered, but not with a list this version knows');
    } catch (e) {
      say(name, `its cloud sessions could not be copied (${e.message})`);
      return;
    }
    if (stopped) return;
    answered.set(name, { at: now(), ids: new Set(got.sessions.map((s) => s.id)) });
    applyRemoved(got.removed);
    let problem = null;
    for (const theirs of got.sessions) {
      const list = deps.records();
      if (!list) return;
      const rec = list.find((r) => r.id === theirs.id) || list.find((r) => r.sessionId === theirs.sessionId);
      let fetched = null;
      if (!store.isRemoved(theirs) && theirs.revision !== null && !holds(name, theirs, rec)) {
        try {
          fetched = readMessages(await deps.fetchPeer(name, `/api/cloud/sessions/${theirs.id}/transcript`));
          if (!fetched) problem = 'the messages of a session were not usable';
        } catch (e) { problem = `the messages of a session could not be copied (${e.message})`; }
        if (stopped) return;
      }
      try { problem = apply(name, theirs, fetched && fetched.messages, fetched && fetched.revision) || problem; } catch (e) { problem = `a session could not be copied (${e.message})`; }
    }
    store.save();
    say(name, problem);
  }

  /** Every peer once; a peer still being asked is not asked again. */
  function sync() {
    const c = deps.config();
    if (stopped || !c.enabled) return Promise.resolve();
    return Promise.all(c.peers.map((name) => {
      if (!running.has(name)) {
        running.set(name, syncOne(name).catch((e) => say(name, `its cloud sessions could not be copied (${e.message})`)).finally(() => running.delete(name)));
      }
      return running.get(name);
    }));
  }

  return { shared, covered, sync, stop() { stopped = true; } };
}

module.exports = { createPeerSync, readShared, SILENT_MS };
