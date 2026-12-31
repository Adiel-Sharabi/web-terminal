'use strict';
// #975 - Claude Code sessions in the cloud, as their own list: config, store and service.
//
// A cloud session runs on Anthropic's VM. It is NEVER a normal session row (those feed the reaper,
// Mission Control and alerts, and an older app would open a terminal on it): it has its own routes
// (/api/cloud...) and its own store. lib/cloud-cli.js talks to the CLI, lib/cloud-clone.js owns the
// clones, lib/cloud-transcript.js reads what was said. server.js only passes requests through: every
// method here answers { status, body }.
//
// #988 - config `cloud.peers` names other servers with the same sessions (lib/cloud-peers.js copies them), and
// `cloud.claudeHome` a Claude folder with a login of its own: every CLI call here then runs on that account,
// while the machine's own login - and the automatic switching of it - stays out of it.
//
// #991 - a session can wait for the user (a question, or possibly a tool's approval): `waiting` on its view,
// and one alert per call through `deps.alert`, taken back when the wait ends.
//
// #1003 - a session claude.ai holds as archived is HIDDEN, never removed: only a positive answer of claude.ai
// (a sweep, or the person's own archive) hides or shows one.
//
// Environment ids never leave this module for a client; only their names do.
// HOT-RELOAD ONLY: loaded by server.js, never by pty-worker.js.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { resolveCommand } = require('./model-cli');
const usageFreeze = require('./usage-freeze');
const { parseModel } = require('./model-flag');
const { createCloneManager, childEnv, hooksDirOf } = require('./cloud-clone');
const { createCloudCli, cliMessage, startArgs, MAYBE_CREATED, MAYBE_ARCHIVED, ARCHIVED_SAYS } = require('./cloud-cli');
const conv = require('./cloud-transcript');
const { createStore, createMessageStore, sweepCloneRoot, revisionOf, LOCAL_ID_RE } = require('./cloud-store');
const { createPeerSync } = require('./cloud-peers');
const marks = require('./cloud-marks');

const MIN = 60 * 1000;
const DEFAULT_MODEL = 'sonnet';
const MAX_TEXT = 8000;
const MAX_SESSIONS = 100;
const MAX_STARTING = 2;
const MAX_CLI_RUNS = 2;
const MAX_SENDS_KEPT = 20;
const REFRESH_FRESH_MS = 15 * 1000;
const READ_WAIT_MS = 20 * 1000;      // a request waits this long for a read, then gets what is saved
const AWAIT_MS = 10 * MIN;
const BG_EVERY_MS = 5 * MIN;
const BG_SLOW_MS = 30 * MIN;
const BG_SLOW_AFTER = 3;             // reads with no change
const BG_STOP_MS = 24 * 60 * MIN;
// #991 - a long silence is normal for a session that waits: read this long, and its alert is one for this long.
const WAIT_STOP_MS = 7 * 24 * 60 * MIN;
// #991 - after a start and after a message: the first reads come soon, then the rules above.
const SOON_MS = [MIN, 2 * MIN];
const MAX_ALERTED_KEPT = 20;
// #1003 - asking claude.ai which sessions are archived: one CLI run for many.
const SWEEP_EVERY_MS = BG_EVERY_MS;
const SWEEP_MIN_GAP_MS = MIN;
const SWEEP_MAX_WAIT_MS = 6 * 60 * MIN; // backed off to this while no answer is of any use
const SWEEP_MAX = 200;                  // ids in one run; the least lately asked go first
const TICK_MS = MIN;
const USER = 1;
const BACKGROUND = 0;

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ENV_ID_RE = /^env_[A-Za-z0-9]+$/;
const NAME_RE = /^[^\u0000-\u001f\u007f]{1,64}$/;
const REQUEST_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
// A prompt that is only one of these would ATTACH `--cloud` to that session instead of starting one.
const ATTACH_RE = /^(?:(?:session|cse)_[A-Za-z0-9]+|(?:https?:\/\/)?(?:www\.)?claude\.ai\/code(?:[/?#]\S*)?)$/i;
const NUL = String.fromCharCode(0);
const ADDRESS = 'https://claude.ai/code/';
const COSTLY_NOTE = 'background reads are stopped: a read is no longer free (the CLI changed)';

// ---------------------------------------------------------------- pure rules

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/** config.json `cloud` -> { enabled:true, model, environments:Map, projects, cloneRoot, claudeHome, peers } or
 *  { enabled:false, invalid } - `invalid` names the bad field. Validated, never guessed. */
function readCloudConfig(raw) {
  if (!isObject(raw) || raw.enabled !== true) return { enabled: false, invalid: null };
  const bad = (field) => ({ enabled: false, invalid: field });
  const model = raw.model === undefined ? DEFAULT_MODEL : parseModel(raw.model).model;
  if (!model) return bad('cloud.model');
  if (raw.environments !== undefined && !isObject(raw.environments)) return bad('cloud.environments');
  const environments = new Map();
  for (const [name, id] of Object.entries(raw.environments || {})) {
    if (!NAME_RE.test(name) || typeof id !== 'string' || !ENV_ID_RE.test(id)) return bad(`cloud.environments[${JSON.stringify(name.slice(0, 64))}]`);
    environments.set(name, id);
  }
  if (!Array.isArray(raw.projects)) return bad('cloud.projects');
  const projects = [];
  for (let i = 0; i < raw.projects.length; i++) {
    const p = raw.projects[i];
    const at = `cloud.projects[${i}]`;
    if (!isObject(p)) return bad(at);
    if (typeof p.name !== 'string' || !NAME_RE.test(p.name) || projects.some((q) => q.name === p.name)) return bad(`${at}.name`);
    if (typeof p.repo !== 'string' || !REPO_RE.test(p.repo) || p.repo.split('/').some((s) => s === '.' || s === '..')) return bad(`${at}.repo`);
    if (p.environment !== undefined && p.environment !== null && !environments.has(p.environment)) return bad(`${at}.environment`);
    projects.push({ name: p.name, repo: p.repo, environment: p.environment || null });
  }
  if (raw.cloneRoot !== undefined && (typeof raw.cloneRoot !== 'string' || !path.isAbsolute(raw.cloneRoot))) return bad('cloud.cloneRoot');
  if (raw.claudeHome !== undefined && (typeof raw.claudeHome !== 'string' || !path.isAbsolute(raw.claudeHome))) return bad('cloud.claudeHome');
  const peers = raw.peers === undefined ? [] : raw.peers;
  if (!Array.isArray(peers) || !peers.every((p) => typeof p === 'string' && NAME_RE.test(p)) || new Set(peers).size !== peers.length) return bad('cloud.peers');
  return { enabled: true, invalid: null, model, environments, projects, cloneRoot: raw.cloneRoot || null, claudeHome: raw.claudeHome || null, peers };
}

/** A prompt or a message: refused when it will not do, never cut or changed past its ends. */
function checkText(value, what) {
  if (typeof value !== 'string') return { ok: false, error: `${what} must be text` };
  if (value.includes(NUL)) return { ok: false, error: `${what} holds a NUL character` };
  const text = value.trim();
  if (!text) return { ok: false, error: `${what} is empty` };
  if (text.length > MAX_TEXT) return { ok: false, error: `${what} is longer than ${MAX_TEXT} characters` };
  return { ok: true, text };
}

/** At most [max] jobs at once and one per key; a higher priority goes first. */
function createQueue(max) {
  const waiting = [];
  const busy = new Set();
  let running = 0;
  function pump() {
    while (running < max) {
      let best = -1;
      for (let i = 0; i < waiting.length; i++) {
        if (waiting[i].key && busy.has(waiting[i].key)) continue;
        if (best < 0 || waiting[i].priority > waiting[best].priority) best = i;
      }
      if (best < 0) return;
      const job = waiting.splice(best, 1)[0];
      running++;
      if (job.key) busy.add(job.key);
      Promise.resolve().then(job.fn).then(job.resolve, job.reject).finally(() => {
        running--;
        if (job.key) busy.delete(job.key);
        pump();
      });
    }
  }
  return {
    add(key, priority, fn) {
      const job = { key, priority, fn };
      const promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
      waiting.push(job);
      pump();
      return { promise, promote(p) { if (p > job.priority) job.priority = p; } };
    },
  };
}

/** #991 - the alert about what [rec] waits on, or ([over]) the word that takes it back. The key is the cloud
 *  session and the call, so two servers that hold the session tell it once. */
function waitingAlert(rec, waiting, over = false) {
  const what = waiting.kind === 'question' ? 'waits for your answer' : `may be waiting for your approval: ${waiting.tool}`;
  return { key: `cloud|${rec.sessionId}|${waiting.id}`, title: marks.titleOf(rec), message: over ? 'no longer waiting' : what, url: `${ADDRESS}${rec.sessionId}`, over };
}

// ---------------------------------------------------------------- the service

/**
 * @param {object} deps
 *   file                the store
 *   cloneRoot           where the clones live when the config names no place (default: beside the store)
 *   config()            config.json `cloud`, read live
 *   command()           argv prefix of the CLI, or null
 *   projectsRoots()     where a teleport may write its transcript
 *   background          false = no timer and no background read
 *   fetchPeer(name, path)  a peer's parsed answer (#988); none = no peers are asked
 *   onRead({sessionId, repo, title, raw})  after each read that worked: the transcript, for the usage ledger (#997)
 *   syncEveryMs         how often the peers are asked (default: a minute; needs `background` or this set)
 *   alert(event)        #991 - tells the owner (waitingAlert's shape); { ok: false } = not told, asked again later
 *   now, timers         {setTimeout, clearTimeout, setInterval, clearInterval}
 *   spawn, ptySpawn, execFile, env, remoteUrl, timings, isFrozen, log
 *   cli, clones         replace lib/cloud-cli.js / lib/cloud-clone.js (tests)
 */
function createCloudSessions(deps) {
  const now = deps.now || Date.now;
  const timers = deps.timers || { setTimeout, clearTimeout, setInterval, clearInterval };
  const log = deps.log || ((m) => console.log(m));
  const isFrozen = deps.isFrozen || (() => usageFreeze.isFrozen());
  const command = deps.command || (() => resolveCommand());
  const envSrc = deps.env || process.env;
  const cli = deps.cli || createCloudCli({
    spawn: deps.spawn, ptySpawn: deps.ptySpawn, timers, timings: deps.timings, now,
    projectsRoots: () => { const home = config().claudeHome; return home ? [path.join(home, 'projects')] : deps.projectsRoots(); },
  });
  const clones = deps.clones || createCloneManager({ execFile: deps.execFile, env: deps.env, remoteUrl: deps.remoteUrl });
  const msgs = createMessageStore(deps.file, log);
  const store = createStore(deps.file, log, (rec) => { msgs.remove(rec.id); withdraw(rec); });
  const queue = createQueue(MAX_CLI_RUNS);
  const reads = new Map();   // record id -> { promise, job }
  const sending = new Map(); // `id requestId` -> promise of the outcome
  const logged = new Set();
  const telling = new Map(); // `record id, call id` -> promise of "the alert went out, or may have"
  const takingBack = new Set(); // `record id, call id` of the take-backs under way
  const triedAt = new Map();    // record id -> when its take-backs were last tried
  let costly = false;
  let stopped = false;
  let ticker = null;
  let syncTicker = null;
  const askedAt = new Map();   // record id -> when a sweep last asked about it
  const archiving = new Map(); // record id -> promise of a person's archive under way
  let sweeping = null;
  let sweptAt = null;
  let sweepWait = SWEEP_EVERY_MS;
  let sweepSaid = false;
  let sweepCostly = false;

  function config() {
    const c = readCloudConfig(deps.config());
    if (c.invalid && !logged.has(c.invalid)) {
      logged.add(c.invalid);
      log(`[cloud] cloud sessions are off: config.json ${c.invalid} is not valid`);
    }
    return c;
  }
  const cloneRoot = (c) => c.cloneRoot || deps.cloneRoot || path.join(path.dirname(deps.file), 'cloud-clones');
  /** What every CLI call runs with: scrubbed, and on the login `cloud.claudeHome` holds when it is set. */
  const cliEnv = (c, root) => ({ ...childEnv(envSrc, root), ...(c.claudeHome ? { CLAUDE_CONFIG_DIR: c.claudeHome } : {}) });
  /** Why no CLI call can be made now, or null. A folder with no login would only show a sign-in screen. */
  function cliProblem(c) {
    if (!command()) return 'the claude CLI was not found on this server';
    if (c.claudeHome && process.platform !== 'darwin' && !fs.existsSync(path.join(c.claudeHome, '.credentials.json'))) return 'the Claude folder this server uses for cloud sessions (cloud.claudeHome) holds no login';
    return null;
  }
  const cloneKey = (c, repo) => path.join(cloneRoot(c), repo).toLowerCase();
  /** Where a call that names no repository runs: an empty folder, never a clone (a clone may hold a cloud
   *  branch, and a send loads the project's settings). */
  function emptyFolder(c) {
    const root = cloneRoot(c);
    const cwd = path.join(root, '.send');
    fs.mkdirSync(cwd, { recursive: true });
    fs.mkdirSync(hooksDirOf(root), { recursive: true });
    return { cwd, env: cliEnv(c, root) };
  }

  /** A restart cut whatever was in flight: say so once, never do it again by ourselves. */
  function recover(records) {
    let changed = false;
    for (const r of records) {
      if (r.status === 'starting') {
        r.status = 'failed';
        r.stateReason = `the server restarted while it was starting; ${MAYBE_CREATED}`;
        changed = true;
      }
      // #991 - cut while it was told: it may have gone out, so it is kept to be taken back. Still not in
      // `alerted`, so a wait that goes on is told again (the alert gate drops a repeat).
      if (r.alert && r.alert.pending) { delete r.alert.pending; changed = true; }
      for (const s of r.sends || []) {
        if (!s.pending) continue;
        delete s.pending;
        Object.assign(s, { ok: false, error: 'the server restarted while sending', maybeSent: true });
        changed = true;
      }
    }
    msgs.sweep(new Set(records.map((r) => r.id)));
    if (changed) store.save();
  }
  const records = () => store.all(recover);
  /** A created session with nothing read yet: what a copy from a peer starts as. */
  const newRecord = (s) => {
    const at = now();
    return {
      id: s.id, requestId: s.requestId, project: s.project, repo: null, environment: s.environment, title: s.title, createdAt: s.createdAt,
      status: 'created', sessionId: s.sessionId, stateReason: null, readAt: null, readError: null, ended: false, awaiting: null, waiting: null, sends: [],
      count: 0, lastText: null, signature: conv.signature([], false),
      unchanged: 0, lastChangeAt: Math.min(s.lastChangeAt, at), bgFrom: at, lastAttemptAt: null, from: s.from,
    };
  };
  const peers = createPeerSync({
    fetchPeer: deps.fetchPeer, config, records, store, msgs, newRecord, now, log, awaitMs: AWAIT_MS, maxSessions: MAX_SESSIONS, maxSends: MAX_SENDS_KEPT,
    sendingNow: (id, requestId) => sending.has(`${id} ${requestId}`), waitingChanged: settleWait, soonReads: SOON_MS.length,
  });
  const find = (id) => (records() || []).find((r) => r.id === id) || null;

  // ---- #991: one alert for each call that waits ----

  /** Reads have failed and the last good one is a day old: it is no longer claimed to wait. */
  const waitLost = (r) => !!r.readError && now() - (r.readAt || 0) >= BG_STOP_MS;
  const liveWait = (r) => (r.waiting && !r.archived && !waitLost(r) ? r.waiting : null);

  /** True when it went out (or waits for the morning). Never throws. */
  function tellOwner(event) {
    return Promise.resolve().then(() => deps.alert(event)).then((r) => !(r && r.ok === false))
      .catch((e) => { log(`[cloud] an alert could not be sent: ${e.message}`); return false; });
  }

  /** After what [rec] waits on may have changed: take back the alert of a wait that is over, tell a new one.
   *  `rec.alert` is the one that stands, `rec.overs` those still to be taken back, `rec.alerted` every call
   *  told: all are saved, so nothing repeats and no take-back is lost. */
  function settleWait(rec) {
    if (!deps.alert) return;
    const w = liveWait(rec);
    if (rec.alert && (!w || w.id !== rec.alert.id)) withdraw(rec);
    // Open again before its take-back went out: the alert still stands.
    const back = w ? (rec.overs || []).findIndex((a) => a.id === w.id && !takingBack.has(`${rec.id} ${a.id}`)) : -1;
    if (back >= 0) [rec.alert] = rec.overs.splice(back, 1);
    takeBack(rec);
    if (!w || (rec.alerted || []).includes(w.id) || (rec.alert && rec.alert.pending)) return;
    const before = rec.alert || null; // cut by a restart: not known to have gone out
    const alert = { id: w.id, kind: w.kind, ...(w.tool ? { tool: w.tool } : {}), pending: true };
    rec.alert = alert;
    const key = `${rec.id} ${w.id}`;
    telling.set(key, tellOwner(waitingAlert(rec, w)).then((ok) => {
      telling.delete(key);
      const mayHaveGone = ok || !!before;
      if (stopped) return mayHaveGone;
      delete alert.pending;
      if (ok) rec.alerted = [...(rec.alerted || []), alert.id].slice(-MAX_ALERTED_KEPT);
      else if (rec.alert === alert) rec.alert = before; // the next read tries again
      store.save();
      return mayHaveGone;
    }));
  }

  /** The wait is over, or the session is gone: its alert is to be taken back. */
  function withdraw(rec) {
    const { alert } = rec;
    if (!alert || !deps.alert) return;
    rec.alert = null;
    rec.overs = [...(rec.overs || []).filter((a) => a.id !== alert.id), { ...alert, endedAt: now() }].slice(-MAX_ALERTED_KEPT);
    takeBack(rec);
  }

  /** Send what is still to be taken back: after the alert itself, only if that one may have gone out, and kept
   *  until the call says ok. A removed session has no next time: it is tried once. */
  function takeBack(rec) {
    if (!rec.overs || !deps.alert) return;
    triedAt.set(rec.id, now());
    rec.overs = rec.overs.filter((a) => now() - a.endedAt < WAIT_STOP_MS);
    for (const alert of rec.overs) {
      const key = `${rec.id} ${alert.id}`;
      if (takingBack.has(key)) continue;
      takingBack.add(key);
      const over = waitingAlert(rec, alert, true);
      (telling.get(key) || Promise.resolve(true)).then((went) => (went ? tellOwner(over) : true)).then((ok) => {
        takingBack.delete(key);
        if (stopped || !ok) return;
        rec.overs = (rec.overs || []).filter((a) => a.id !== alert.id);
        if (!rec.overs.length) delete rec.overs;
        store.save();
      });
    }
    if (!rec.overs.length) delete rec.overs;
  }

  /** What no read brings: a wait given up on by time, and a take-back that did not go out. */
  function sweepAlerts(at) {
    for (const r of records() || []) {
      if (r.alert && !liveWait(r)) { withdraw(r); store.save(); }
      else if (r.overs && at - (triedAt.get(r.id) || 0) >= BG_EVERY_MS) takeBack(r);
    }
  }

  function stateOf(r) {
    if (r.status !== 'created') return r.status;
    if (r.waiting && !r.archived) return waitLost(r) ? 'unknown' : 'waiting'; // before a sent message: that one does not answer it (measured)
    if (r.awaiting) return 'running';
    if (r.readError || !r.readAt) return 'unknown';
    return r.ended ? 'finished' : 'running';
  }

  function view(r) {
    const state = stateOf(r);
    let reason = null;
    if (state === 'failed') reason = r.stateReason || 'it was not created';
    else if (state === 'waiting' && r.waiting.kind === 'approval') reason = `may be waiting for your approval: ${r.waiting.tool}`;
    else if (r.readError) reason = r.readError;
    else if (state === 'unknown') reason = 'not read yet';
    if (costly && (state === 'running' || state === 'unknown' || state === 'waiting')) reason = reason ? `${reason}; ${COSTLY_NOTE}` : COSTLY_NOTE;
    const v = {
      id: r.id, title: marks.titleOf(r), project: r.project, environment: r.environment || null, createdAt: r.createdAt,
      // #992 - always sent, so a client tells an older server (no field) from "not starred". The times are
      // what a PATCH sends back as `after`.
      titleAt: r.name ? r.name.at : null, favorite: marks.isStarred(r), favoriteRank: r.star ? r.star.rank : null, favoriteAt: r.star ? r.star.at : null,
      url: r.sessionId ? `${ADDRESS}${r.sessionId}` : null, state, stateReason: reason,
      readAt: r.readAt || null, lastText: r.lastText || null, reading: reads.has(r.id),
      readError: r.readError || null, waiting: state === 'waiting' ? r.waiting : null, archived: marks.isArchived(r),
      lastChangeAt: r.lastChangeAt || null, // #1003 - so a client tells how long ago it finished
    };
    // So the owner can send it again.
    if (state === 'failed' && r.prompt) v.prompt = r.prompt;
    if (r.from) v.copy = true; // another server started it and reads it in the background
    return v;
  }

  const answer = (status, body) => ({ status, body });
  const error = (status, message, extra) => answer(status, { error: message, ...(extra || {}) });
  const frozenAnswer = () => error(409, 'Usage freeze on this machine: nothing is started or sent until it is lifted', { reason: 'usage-freeze' });
  const unreadable = () => error(503, 'the cloud sessions file on this server cannot be read; nothing was changed');

  /** Every route starts here: on, and the store readable. */
  function gate() {
    const c = config();
    if (!c.enabled) return { refused: error(404, 'cloud sessions are not enabled on this server') };
    const list = records();
    if (!list) return { refused: unreadable() };
    return { c, list };
  }

  const newestFirst = (list) => [...list].sort((a, b) => b.createdAt - a.createdAt);

  /** [refresh]: the person asked, so claude.ai is asked too; the list never waits for it. */
  function overview(refresh) {
    const g = gate();
    if (g.refused) return g.refused;
    if (refresh) sweep();
    return answer(200, {
      projects: g.c.projects.map((p) => ({ name: p.name, environment: p.environment })),
      environments: [...g.c.environments.keys()],
      sessions: newestFirst(g.list.filter((r) => !r.archived)).map(view),
      // #1003 - so a client drops the row another server still lists.
      archived: newestFirst(g.list.filter(marks.isArchived)).map((r) => ({ id: r.id, url: r.sessionId ? `${ADDRESS}${r.sessionId}` : null, at: r.archivedCheckedAt })),
      // So a client that still holds an unreachable server's list does not show what was removed here.
      removed: store.removed().map((r) => r.id),
    });
  }

  /** #1003 - the hidden ones, as rows. */
  function hidden() {
    const g = gate();
    return g.refused || answer(200, { sessions: newestFirst(g.list.filter(marks.isArchived)).map(view) });
  }

  /** The list as another server copies it (#988). */
  function shared() {
    const g = gate();
    return g.refused || answer(200, peers.shared(g.list));
  }

  /** Make room for one more. Only a start that made no session is taken, the oldest failed one: nothing else
   *  is removed on its own, and an archived one takes no room (#1003). A starred one is never taken (#992).
   *  Returns what it took as [index, record], so a failed save can put it back; null = no room. */
  function evict(list) {
    const taken = [];
    while (list.filter((r) => !r.archived).length >= MAX_SESSIONS) {
      let victim = -1;
      for (let i = 0; i < list.length; i++) {
        if (list[i].status !== 'failed' || marks.isStarred(list[i])) continue;
        if (victim < 0 || list[i].createdAt < list[victim].createdAt) victim = i;
      }
      if (victim < 0) { putBack(list, taken); return null; }
      taken.push([victim, ...list.splice(victim, 1)]);
    }
    return taken;
  }
  function putBack(list, taken) {
    for (let i = taken.length - 1; i >= 0; i--) list.splice(taken[i][0], 0, taken[i][1]);
  }

  function start(body) {
    const g = gate();
    if (g.refused) return g.refused;
    const { c, list } = g;
    const b = isObject(body) ? body : {};
    if (typeof b.requestId !== 'string' || !REQUEST_ID_RE.test(b.requestId)) return error(400, 'requestId is required (letters, digits, _ . : -)');
    const again = list.find((r) => r.requestId === b.requestId);
    if (again) return answer(200, { session: view(again) });
    if (typeof b.project !== 'string' || !b.project) return error(400, 'project is required');
    const project = c.projects.find((p) => p.name === b.project);
    if (!project) return error(404, 'no such project');
    let environment = project.environment;
    if (b.environment !== undefined && b.environment !== null) {
      if (typeof b.environment !== 'string') return error(400, 'environment must be a name');
      if (!c.environments.has(b.environment)) return error(404, 'no such environment');
      environment = b.environment;
    }
    const prompt = checkText(b.prompt, 'prompt');
    if (!prompt.ok) return error(400, prompt.error);
    if (ATTACH_RE.test(prompt.text)) return error(400, 'the prompt is only a session id or address: that would open that session, not start one');
    if (isFrozen()) return frozenAnswer();
    if (list.filter((r) => r.status === 'starting').length >= MAX_STARTING) return error(429, 'too many sessions are starting; try again in a minute');
    const evicted = evict(list);
    if (!evicted) return error(429, `the list is full (${MAX_SESSIONS} sessions): remove one, or archive one at claude.ai, and try again`);
    const at = now();
    const rec = {
      id: `local-${crypto.randomBytes(8).toString('hex')}`, requestId: b.requestId, project: project.name, repo: project.repo,
      environment, title: prompt.text.split('\n')[0].trim().slice(0, 80), createdAt: at, status: 'starting',
      prompt: prompt.text, // kept until it is created
      sessionId: null, stateReason: null, readAt: null, readError: null, ended: false, awaiting: null, waiting: null, sends: [],
      count: 0, lastText: null, signature: conv.signature([], false),
      unchanged: 0, lastChangeAt: at, bgFrom: at, lastAttemptAt: null,
    };
    list.push(rec);
    if (!store.save()) { list.pop(); putBack(list, evicted); return unreadable(); }
    for (const [, gone] of evicted) { msgs.remove(gone.id); store.mark({ id: gone.id, sessionId: gone.sessionId, at }); }
    if (evicted.length) store.save();
    queue.add(cloneKey(c, rec.repo), USER, () => create(rec, prompt.text)).promise.catch((e) => log(`[cloud] start failed: ${e.message}`));
    return answer(202, { session: view(rec) });
  }

  /** The start itself, holding the clone and a run slot. */
  async function create(rec, prompt) {
    let result;
    let settingsFile = null;
    try {
      if (stopped) return;
      const c = config();
      const argv0 = command();
      const problem = cliProblem(c);
      if (!c.enabled) result = { ok: false, reason: 'cloud sessions were turned off before it started' };
      else if (isFrozen()) result = { ok: false, reason: 'usage freeze on this machine: it was not started' };
      else if (problem) result = { ok: false, reason: problem };
      else {
        const root = cloneRoot(c);
        const cwd = await clones.restore(root, rec.repo);
        const envId = rec.environment ? c.environments.get(rec.environment) : null;
        if (rec.environment && !envId) result = { ok: false, reason: 'its environment is no longer configured' };
        else if (isFrozen()) result = { ok: false, reason: 'usage freeze on this machine: it was not started' };
        else {
          if (envId) {
            settingsFile = path.join(root, `.settings-${rec.id}.json`);
            fs.writeFileSync(settingsFile, JSON.stringify({ remote: { defaultEnvironmentId: envId } }));
          }
          let real = cwd;
          try { real = fs.realpathSync.native(cwd); } catch { /* the given path will do */ }
          result = await cli.start({ argv: [...argv0, ...startArgs(prompt, c.model, settingsFile)], cwd, dirs: [cwd, real], env: cliEnv(c, root) });
        }
      }
    } catch (e) {
      result = { ok: false, reason: cliMessage(e.message) || 'it could not be started' };
    } finally {
      if (settingsFile) { try { fs.unlinkSync(settingsFile); } catch { /* gone */ } }
    }
    // A stopping server writes nothing: the record stays `starting`, and the next load says why.
    if (stopped) return;
    const at = now();
    if (result.ok) {
      Object.assign(rec, { status: 'created', sessionId: result.sessionId, title: result.title || rec.title, lastChangeAt: at, bgFrom: at, soon: SOON_MS.length });
      delete rec.prompt;
    } else {
      Object.assign(rec, { status: 'failed', stateReason: result.reason });
      log(`[cloud] start of ${rec.id} failed: ${result.reason}`);
    }
    store.save();
  }

  const archivedRefusal = (message) => error(409, message, { reason: 'archived' });

  function sendAnswer(rec, outcome) {
    if (outcome.ok) return answer(200, { ok: true, session: view(rec) });
    if (outcome.reason === 'archived') return archivedRefusal(outcome.error);
    return error(502, outcome.error, { maybeSent: !!outcome.maybeSent });
  }

  async function send(id, body) {
    const g = gate();
    if (g.refused) return g.refused;
    const rec = LOCAL_ID_RE.test(String(id)) ? find(id) : null;
    if (!rec) return error(404, 'no such cloud session');
    const b = isObject(body) ? body : {};
    if (typeof b.requestId !== 'string' || !REQUEST_ID_RE.test(b.requestId)) return error(400, 'requestId is required (letters, digits, _ . : -)');
    const key = `${rec.id} ${b.requestId}`;
    if (sending.has(key)) return sendAnswer(rec, await sending.get(key));
    const before = rec.sends.find((s) => s.requestId === b.requestId);
    if (before) return sendAnswer(rec, before.pending ? { ok: false, error: 'it is not known whether it was sent', maybeSent: true } : before);
    if (rec.status !== 'created') return error(409, rec.status === 'starting' ? 'the session is still starting' : 'the session was never created');
    const text = checkText(b.text, 'text');
    if (!text.ok) return error(400, text.error);
    if (rec.archived) return archivedRefusal(ARCHIVED_SAYS);
    if (isFrozen()) return frozenAnswer();
    // Recorded BEFORE it goes: a restart in between answers "maybe sent" instead of sending again.
    const entry = { requestId: b.requestId, at: now(), pending: true };
    rec.sends.push(entry);
    if (rec.sends.length > MAX_SENDS_KEPT) rec.sends.shift();
    if (!store.save()) { rec.sends.pop(); return unreadable(); }
    const outcome = queue.add(null, USER, () => deliver(rec, text.text)).promise
      .catch((e) => ({ ok: false, error: cliMessage(e.message) || 'the send failed', maybeSent: true }))
      .then((r) => {
        if (stopped) return r;
        delete entry.pending;
        Object.assign(entry, r);
        if (r.ok || r.maybeSent) {
          const at = now();
          Object.assign(rec, { awaiting: conv.awaitingFor(msgs.read(rec.id), text.text, at), unchanged: 0, lastChangeAt: at, bgFrom: at, lastAttemptAt: null, sentAt: at, soon: SOON_MS.length });
        }
        store.save();
        if (r.reason === 'archived') sweep(); // claude.ai is asked: the refusal alone hides nothing
        return r;
      });
    sending.set(key, outcome);
    try { return sendAnswer(rec, await outcome); } finally { sending.delete(key); }
  }

  async function deliver(rec, text) {
    const c = config();
    const problem = cliProblem(c);
    if (isFrozen()) return { ok: false, error: 'usage freeze on this machine: it was not sent', maybeSent: false };
    if (problem) return { ok: false, error: problem, maybeSent: false };
    return cli.send({ command: command(), sessionId: rec.sessionId, text, ...emptyFolder(c) });
  }

  // ---- #1003: archived at claude.ai ----

  /** One sweep at a time, and not more often than the gap; null = none was started. It shares the reads' lane,
   *  so a start or a message always has the other run slot. */
  function sweep() {
    if (sweeping) return sweeping;
    if (stopped || !config().enabled || (sweptAt !== null && now() - sweptAt < SWEEP_MIN_GAP_MS)) return null;
    if (!(records() || []).some((r) => r.status === 'created' && r.sessionId)) return null;
    sweptAt = now();
    sweeping = queue.add('read', BACKGROUND, doSweep).promise
      .catch((e) => log(`[cloud] asking which sessions are archived failed: ${e.message}`))
      .finally(() => { sweeping = null; });
    return sweeping;
  }

  /** No use: ask less often, say it once. Nothing about any session changes. */
  function backOff(why) {
    sweepWait = Math.min(sweepWait * 2, SWEEP_MAX_WAIT_MS);
    if (!sweepSaid) log(`[cloud] which sessions are archived cannot be asked: ${why}`);
    sweepSaid = true;
  }

  async function doSweep() {
    const c = config();
    if (stopped || !c.enabled) return;
    const problem = cliProblem(c);
    if (problem) { backOff(problem); return; }
    const targets = (records() || []).filter((r) => r.status === 'created' && r.sessionId)
      .sort((a, b) => (askedAt.get(a.id) || 0) - (askedAt.get(b.id) || 0)).slice(0, SWEEP_MAX);
    // Stamped with its START: a change made while it runs is newer than whatever it brings.
    const at = now();
    const result = await cli.states({ command: command(), sessionIds: targets.map((r) => r.sessionId), ...emptyFolder(c) });
    if (stopped) return;
    // A run cut part way goes on where it stopped: only what was answered counts as asked, and the first one
    // that was not, so that one which never gets an answer does not stand in front of the others.
    const lost = targets.filter((r) => !result.states.has(r.sessionId));
    for (const r of targets) if (result.states.has(r.sessionId) || r === lost[0]) askedAt.set(r.id, at);
    if (result.costly && !sweepCostly) {
      sweepCostly = true;
      log('[cloud] asking about a session cost tokens (the CLI changed): it is no longer asked by itself until the server restarts');
    }
    let good = 0;
    for (const rec of targets) {
      const is = result.states.get(rec.sessionId);
      if (!is || !is.lifecycle || find(rec.id) !== rec) continue;
      good += 1;
      if (marks.applyArchived(rec, is.lifecycle === 'archived', at, now())) settleWait(rec);
      // One last read of what it said after the last one; a read that fails is not repeated.
      if (rec.archived && is.lastEventAt > (rec.readAt || 0) && rec.lastReadFor !== is.lastEventAt && !costly && !reads.has(rec.id) && !peers.covered(rec)) {
        rec.lastReadFor = is.lastEventAt;
        read(rec, BACKGROUND);
      }
    }
    if (good) { sweepWait = SWEEP_EVERY_MS; sweepSaid = false; } else backOff(result.error || 'the Claude account on this server reaches none of them');
    store.save();
  }

  const goingOut = (rec) => [...sending.keys()].some((k) => k.startsWith(`${rec.id} `)) || rec.sends.some((s) => s.pending && now() - s.at < AWAIT_MS);

  /** The person's own word: archive it at claude.ai. Nothing is removed here. */
  async function archive(id) {
    const g = gate();
    if (g.refused) return g.refused;
    const rec = LOCAL_ID_RE.test(String(id)) ? find(id) : null;
    if (!rec) return error(404, 'no such cloud session');
    if (rec.status === 'starting') return error(409, 'the session is still starting');
    if (!rec.sessionId) return error(409, 'the session was never created, so there is nothing to archive at claude.ai');
    if (goingOut(rec)) return error(409, 'a message is still going out; try again in a moment');
    if (!archiving.has(rec.id)) {
      const ask = () => {
        const c = config();
        const problem = cliProblem(c);
        if (stopped || problem) return { ok: false, error: problem || 'the server is stopping', maybeArchived: false };
        return cli.archive({ command: command(), sessionId: rec.sessionId, ...emptyFolder(c) });
      };
      archiving.set(rec.id, queue.add(null, USER, ask).promise
        .catch((e) => ({ ok: false, error: cliMessage(e.message) || MAYBE_ARCHIVED, maybeArchived: true }))
        .finally(() => archiving.delete(rec.id)));
    }
    const outcome = await archiving.get(rec.id);
    if (find(id) !== rec) return error(404, 'no such cloud session');
    if (!outcome.ok) return error(502, outcome.error, outcome.maybeArchived ? { maybeArchived: true } : undefined);
    if (!stopped) {
      if (marks.applyArchived(rec, true, marks.stampFor(now(), { at: rec.archivedCheckedAt || 0 }), now())) settleWait(rec);
      store.save();
    }
    return answer(200, { ok: true, session: view(rec) });
  }

  /** Read now, or join the read already under way. */
  function read(rec, priority) {
    const under = reads.get(rec.id);
    if (under) { under.job.promote(priority); return under.promise; }
    // One read at a time: a slow one never holds both run slots, so a start or a message always has one.
    const job = queue.add('read', priority, () => doRead(rec.id, priority === BACKGROUND));
    const promise = job.promise.catch((e) => log(`[cloud] read of ${rec.id} failed: ${e.message}`)).finally(() => reads.delete(rec.id));
    reads.set(rec.id, { job, promise });
    return promise;
  }

  async function doRead(id, background) {
    const rec = find(id);
    const c = config();
    if (stopped || !rec || !c.enabled || !rec.sessionId) return;
    const startedAt = now();
    let result;
    let repo = null;
    try {
      const problem = cliProblem(c);
      // A copy names its project only: which repository that is, is this server's own config's word.
      repo = rec.repo || (c.projects.find((p) => p.name === rec.project) || {}).repo;
      if (problem) result = { ok: false, error: problem };
      else if (!repo) result = { ok: false, error: 'its project is not set up on this server (cloud.projects)' };
      else {
        const root = cloneRoot(c);
        const cwd = await clones.reader(root, repo);
        result = await cli.read({ command: command(), sessionId: rec.sessionId, cwd, env: { ...cliEnv(c, root), GIT_ALLOW_PROTOCOL: 'none' } }); // beats a person's own protocol.*.allow
      }
    } catch (e) {
      result = { ok: false, error: cliMessage(e.message) || 'the read failed' };
    }
    if (stopped) return;
    if (result.costly && !costly) {
      costly = true;
      log('[cloud] a transcript read cost tokens (the CLI changed): background reads are off until the server restarts');
    }
    if (find(id) !== rec) return; // removed while it was read
    if (result.ok && deps.onRead) {
      try { deps.onRead({ sessionId: rec.sessionId, repo, title: rec.title, raw: result.raw }); } catch (e) { log(`[cloud] the usage of ${rec.id} was not counted: ${e.message}`); }
    }
    const at = now();
    // A conversation we have is never replaced by an empty one.
    if (result.ok && !result.messages.length && rec.count) result = { ok: false, error: 'the read returned no conversation' };
    // What the cloud session still holds, merged into what was saved: compacting its context never shrinks ours.
    const saved = result.ok ? msgs.read(rec.id) : null;
    if (result.ok && !saved) result = { ok: false, error: 'the saved messages could not be opened; they were left as they are' };
    const messages = result.ok ? conv.mergeConversation(saved, result.messages) : null;
    if (result.ok && !msgs.write(rec.id, messages)) result = { ok: false, error: 'the conversation could not be saved on this server' };
    // #991 - an early read that finds nothing (seen: an empty conversation seconds after a start) slows nothing.
    const early = rec.soon > 0;
    if (result.ok) {
      const signature = conv.signature(messages, result.ended);
      const changed = signature !== rec.signature;
      Object.assign(rec, { signature, count: messages.length, lastText: conv.lastText(messages), ended: result.ended, readAt: at, readError: null });
      // A connector call too young to be taken for an approval is looked at again at the usual pace.
      if (changed || result.young) rec.unchanged = 0;
      else if (!early) rec.unchanged += 1;
      if (changed) rec.lastChangeAt = at;
      rec.waiting = result.waiting || null;
      settleWait(rec);
      if (rec.awaiting && (conv.hasArrived(messages, rec.awaiting) || at - rec.awaiting.since >= AWAIT_MS)) rec.awaiting = null;
    } else {
      rec.readError = result.error;
      if (!early) rec.unchanged += 1;
      settleWait(rec);
    }
    rec.bgFrom = at;
    // Only the timer's own reads use up the early ones, and only one begun after the last message.
    if (early && background && (!rec.sentAt || rec.sentAt <= startedAt)) rec.soon -= 1;
    // A read that began before a message went out says nothing about it: do not hold the next one back.
    if (!rec.sentAt || rec.sentAt <= startedAt) rec.lastAttemptAt = at;
    store.save();
  }

  /** Wait for [promise], but not for long: the request is answered with what is saved, and `reading` says more is coming. */
  function waitBriefly(promise) {
    let timer = null;
    const enough = new Promise((resolve) => { timer = timers.setTimeout(resolve, READ_WAIT_MS); });
    return Promise.race([promise, enough]).finally(() => timers.clearTimeout(timer));
  }

  /** [refresh]: true = the person asked; 'auto' = the app's timer, which costs nothing or does not run.
   *  [have]: the `revision` the client holds; when it still stands, the messages are not sent again. */
  async function transcriptOf(id, refresh, have) {
    const g = gate();
    if (g.refused) return g.refused;
    const rec = LOCAL_ID_RE.test(String(id)) ? find(id) : null;
    if (!rec) return error(404, 'no such cloud session');
    let messages = msgs.read(rec.id) || [];
    const lost = !messages.length && rec.count > 0; // its file is gone: read again, however lately one ran
    const fresh = !lost && rec.lastAttemptAt !== null && now() - rec.lastAttemptAt < REFRESH_FRESH_MS;
    // #1003 - an archived one that was read says nothing new: the app's timer leaves it alone.
    const wanted = refresh === true || (refresh === 'auto' && !costly && !(rec.archived && rec.readAt));
    if (wanted && rec.status === 'created' && (reads.has(rec.id) || !fresh)) {
      await waitBriefly(read(rec, USER));
      messages = msgs.read(rec.id) || [];
    }
    const revision = revisionOf(messages);
    const unchanged = have === revision;
    return answer(200, { messages: unchanged ? [] : messages, revision, unchanged, agent: 'claude', cursor: null, hasMore: false, taskList: null, session: view(rec) });
  }

  function remove(id) {
    const g = gate();
    if (g.refused) return g.refused;
    const i = LOCAL_ID_RE.test(String(id)) ? g.list.findIndex((r) => r.id === id) : -1;
    if (i < 0) return error(404, 'no such cloud session');
    if (g.list[i].status === 'starting') return error(409, 'the session is still starting');
    if (!store.forget(i, { at: now() })) return unreadable();
    return answer(200, { ok: true });
  }

  /** #992 - star and rename: `{ title?, favorite?, rank?, after? }`. Everything is checked before anything is
   *  changed. Neither edit is a change of the conversation: the background reads stay as they are. */
  function update(id, body) {
    const g = gate();
    if (g.refused) return g.refused;
    const rec = LOCAL_ID_RE.test(String(id)) ? find(id) : null;
    if (!rec) return error(404, 'no such cloud session');
    const { title, favorite, rank, after } = isObject(body) ? body : {};
    if (title === undefined && favorite === undefined && rank === undefined) return error(400, 'nothing to change: send title, favorite or rank');
    if (favorite !== undefined && typeof favorite !== 'boolean') return error(400, 'favorite must be a boolean');
    if (rank !== undefined && !Number.isFinite(rank)) return error(400, 'rank must be a number');
    if (rank !== undefined && favorite !== true) return error(400, 'rank goes only with favorite: true');
    if (after !== undefined && after !== null && marks.time(after) === null) return error(400, 'after must be a time in milliseconds');
    const name = title === undefined ? null : marks.checkName(title);
    if (name && !name.ok) return error(400, name.error);
    const before = { star: rec.star, name: rec.name };
    const at = now();
    if (name) rec.name = { text: name.text, at: marks.stampFor(at, rec.name, after) };
    if (favorite !== undefined) {
      const to = !favorite ? null : rank !== undefined ? Math.trunc(rank) : marks.nextRank(g.list, at);
      rec.star = { rank: to, at: marks.stampFor(at, rec.star, after) };
    }
    if (!store.save()) { Object.assign(rec, before); return unreadable(); }
    return answer(200, { session: view(rec) });
  }

  /** Is [r] due a background read? A running one, one never read, or one whose last read failed (a
   *  passing network fault must not freeze its state); the 24 h stop holds for all of them but a waiting one. */
  function due(r, at) {
    if (r.status !== 'created' || r.archived || !r.sessionId || reads.has(r.id) || peers.covered(r)) return false;
    const state = stateOf(r);
    if (state !== 'running' && state !== 'unknown' && state !== 'waiting') return false;
    if (at - r.lastChangeAt >= (r.waiting ? WAIT_STOP_MS : BG_STOP_MS)) return false;
    const usual = r.unchanged >= BG_SLOW_AFTER ? BG_SLOW_MS : BG_EVERY_MS;
    return at - r.bgFrom >= (r.soon > 0 ? SOON_MS[SOON_MS.length - r.soon] || SOON_MS[0] : usual);
  }

  /** One look for background reads; returns their promises. */
  function tick() {
    if (stopped || !config().enabled) return [];
    const at = now();
    sweepAlerts(at);
    const started = costly ? [] : (records() || []).filter((r) => due(r, at)).map((r) => read(r, BACKGROUND));
    // After the reads, which share its lane.
    if (!sweepCostly && (sweptAt === null || at - sweptAt >= sweepWait)) sweep();
    return started;
  }

  function shutdown() {
    stopped = true;
    peers.stop();
    for (const t of [ticker, syncTicker]) if (t !== null) timers.clearInterval(t);
    cli.shutdown();
  }

  sweepCloneRoot(cloneRoot(readCloudConfig(deps.config())));
  records(); // a start the last process left behind is answered for at once
  if (deps.background !== false) {
    ticker = timers.setInterval(() => { try { tick(); } catch (e) { log(`[cloud] tick failed: ${e.message}`); } }, TICK_MS);
    if (ticker && ticker.unref) ticker.unref();
  }

  if (deps.fetchPeer && (deps.background !== false || deps.syncEveryMs)) {
    const sync = () => peers.sync().catch((e) => log(`[cloud] copying from a peer failed: ${e.message}`));
    sync(); // at once: what was removed elsewhere while this server was down must not be listed again
    syncTicker = timers.setInterval(sync, deps.syncEveryMs || TICK_MS);
    if (syncTicker && syncTicker.unref) syncTicker.unref();
  }

  return { overview, hidden, shared, sync: peers.sync, start, send, archive, transcript: transcriptOf, update, remove, tick, sweep, shutdown };
}

module.exports = {
  createCloudSessions, readCloudConfig, checkText, createQueue, waitingAlert,
  MAX_TEXT, MAX_SESSIONS, SWEEP_EVERY_MS, SWEEP_MIN_GAP_MS, SWEEP_MAX_WAIT_MS, AWAIT_MS, SOON_MS, BG_EVERY_MS, BG_SLOW_MS, BG_STOP_MS, WAIT_STOP_MS, REFRESH_FRESH_MS, READ_WAIT_MS, TICK_MS,
};
