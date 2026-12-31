'use strict';
// --- #1046 Wake a coordinating routine (docs/WAKE.md) ----------------------------------------
// The cluster authority tells one Claude Code routine per project when a session has a result, is stuck, or has a
// question for the owner. Everything comes from state the server already holds: the supervisor's scan (raw session
// rows, its graph and orphan verdicts), its case rules and the stuck watch. No model decides anything, and nothing
// here types into, closes or changes a session. OFF by default; `dryRun` only logs.
//
// An EVENT is `{key, cls, project, sid, server, ...}` with cls 'a' result, 'b' stuck, 'c' question. `key` is what makes
// it once-only. [step] folds one scan into the saved state and answers what to send; [settle] folds in how it went.
// A batch is marked sent BEFORE it is posted, so a restart in between never pays for it twice.
//
// Pure: no I/O, no clock (every function takes `now`).

const crypto = require('crypto');
const { zonedParts } = require('./quiet-hours');
const { isService } = require('./service-session');
const { isUnfiledRef, refKey, DELIVERED_STATES } = require('./session-brief');
const projectsLib = require('./projects');

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const TIME_ZONE = 'Asia/Jerusalem';
/** The message is UNDER this many characters. */
const TEXT_LIMIT = 1500;
/** Something not sent for this long is news no more. */
const HOLD_MAX_MS = 3 * DAY;
/** How long a sent key is remembered after it was last seen standing. */
const SEEN_KEEP_MS = 60 * DAY;
/** A question that stopped standing this long ago may be asked again, and is then news. */
const QUESTION_KEEP_MS = DAY;
/** How long a request that gave a session its task is remembered. */
const TASKED_KEEP_MS = 30 * DAY;
const BACKOFF_MS = Object.freeze([30 * MIN, 60 * MIN, 2 * 60 * MIN, 6 * 60 * MIN]);
const DEFAULTS = Object.freeze({ groupMin: 10, perDay: 8, questionMin: 5, maxWeekPct: 80 });

const TRIGGER_RE = /^trig_[A-Za-z0-9_-]{1,80}$/;
const TOKEN_FILE_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const num = (v, lo, hi, d) => (Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d);

/** Config `wake`. A project entry that could not be sent to is left out and named in `errors`. */
function wakeConfig(raw) {
  const c = isObj(raw) ? raw : {};
  const dryRun = c.dryRun !== false;
  const errors = [];
  const projects = [];
  for (const [key, v] of Object.entries(isObj(c.projects) ? c.projects : {})) {
    const p = isObj(v) ? v : {};
    const dry = typeof p.dryRun === 'boolean' ? p.dryRun : dryRun;
    const trigger = typeof p.trigger === 'string' && TRIGGER_RE.test(p.trigger) ? p.trigger : null;
    const tokenFile = typeof p.tokenFile === 'string' && TOKEN_FILE_RE.test(p.tokenFile) ? p.tokenFile : null;
    if (!dry && !(trigger && tokenFile)) { errors.push(`${key}: needs "trigger" (trig_...) and "tokenFile" (a file name)`); continue; }
    projects.push({ key, isPath: /[\\/]/.test(key), trigger, tokenFile, dryRun: dry });
  }
  return {
    enabled: c.enabled === true,
    groupMin: num(c.groupMin, 1, 120, DEFAULTS.groupMin),
    perDay: Math.floor(num(c.perDay, 0, 100, DEFAULTS.perDay)),
    questionMin: num(c.questionMin, 0, 120, DEFAULTS.questionMin),
    maxWeekPct: num(c.maxWeekPct, 0, 100, DEFAULTS.maxWeekPct),
    account: typeof c.account === 'string' && c.account.trim() ? c.account.trim().toLowerCase() : null,
    projects,
    errors,
  };
}

const normDir = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** The configured entry a session belongs to, or null: a folder key wins (the longest), else the project id of
 *  lib/projects.js. [facts] `{cwd, origin, items, bound}`. */
function projectFor(facts, cfg, knownProjects) {
  const cwd = normDir(facts.cwd);
  let best = null;
  for (const p of cfg.projects) {
    if (!p.isPath) continue;
    const dir = normDir(p.key);
    if ((cwd === dir || cwd.startsWith(`${dir}/`)) && (!best || dir.length > normDir(best.key).length)) best = p;
  }
  if (best) return best.key;
  const id = projectsLib.projectOfSession(facts, knownProjects || []);
  return cfg.projects.some((p) => !p.isPath && p.key === id) ? id : null;
}

// --- what a scan shows -------------------------------------------------------------------------

/** How far an item has got, 0 = not a result: 1 a pull request, 2 committed or ready for test, 3 merged or done. */
function rankOf(item) {
  if (item.stage === 'merged' || item.stage === 'tested' || item.state === 'done') return 3;
  if (DELIVERED_STATES.includes(item.state)) return 2;
  return item.stage === 'pr-open' ? 1 : 0;
}
const rankWords = (item, rank) => (rank === 3 ? (item.stage === 'merged' ? 'merged' : item.state === 'done' ? 'done' : 'tested')
  : rank === 2 ? item.state : 'has a pull request open');

const digest = (s) => crypto.createHash('sha1').update(String(s).replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex').slice(0, 10);

/** The latest time a session is known to have done anything (its turns and reports), or 0. */
function activityOf(n) {
  return Math.max(0, ...[n.turnAt, n.stoppedAt, n.reportAt, n.nowAt].filter(Number.isFinite));
}

const unfinished = (items) => items.some((i) => i && i.ref && !isUnfiledRef(i.ref) && !DELIVERED_STATES.includes(i.state));

const str = (v) => (typeof v === 'string' ? v : '');
const when = (v) => (Number.isFinite(v) ? v : null);
const records = (v) => (Array.isArray(v) ? v.filter(isObj) : []);

/** A row as this module reads it. A peer's row is data: only strings and finite numbers are taken over, so nothing in it
 *  can throw when it is put into a line or a key. */
function cleanRow(row) {
  const brief = isObj(row.brief) ? row.brief : {};
  const wait = isObj(brief.wait) ? brief.wait : null;
  const spawn = isObj(row.spawn) ? row.spawn : {};
  return {
    id: str(row.id), name: str(row.name), cwd: str(row.cwd), status: str(row.status), waitingFor: str(row.waitingFor),
    model: str(row.metrics && row.metrics.model) || null, probe: Boolean(spawn.probe),
    replaces: (Array.isArray(spawn.replaces) ? spawn.replaces : []).map((x) => str(x).toLowerCase()).filter(Boolean),
    reason: isObj(row.reason) ? { kind: str(row.reason.kind), source: str(row.reason.source) } : null,
    brief: {
      headline: str(brief.headline) || null, did: str(brief.did && brief.did.text) || null,
      items: records(brief.items).map((i) => ({ ref: str(i.ref), key: str(i.key), state: str(i.state) || null, stage: str(i.stage) || null, title: str(i.title), note: str(i.note) })).filter((i) => i.ref),
      asks: records(brief.asks).map((a) => ({ question: str(a.question), at: when(a.at) })).filter((a) => a.question),
      wait: wait ? { on: str(wait.on), what: str(wait.what), since: when(wait.since), at: when(wait.at), question: str(wait.decision && wait.decision.question) } : null,
    },
  };
}
const itemLines = (items) => items.slice(0, 6).map((i) => ({ ref: i.key || i.ref, state: i.state, stage: i.stage, note: i.note }));

/** A ref that names its repository or tracker by itself. */
const QUALIFIED_RE = /^(ado:\d+|[\w.-]+\/[\w.-]+#\d+)$/;
/** What makes a result once-only. From the ref AS REPORTED, a bare one with its folder: the row's own `key` is bare until
 *  the machine has asked git for its origin and qualified after, so it can only be a second name for the same thing. */
function resultKeys(cwd, item, rank) {
  const raw = refKey(item.ref);
  const key = `a|${QUALIFIED_RE.test(raw) ? raw : `${normDir(cwd)}|${raw}`}|${rank}`;
  const known = refKey(item.key);
  const alias = QUALIFIED_RE.test(known) ? `a|${known}|${rank}` : null;
  return { key, aliases: alias && alias !== key ? [alias] : [] };
}

/** The sessions that were given a task by a start or message request: `{sid: {card, at}}`, the newest one of each.
 *  [saved] (`state.tasked`, by card id) is brought up to date: old cards are dropped from the dispatcher. */
function taskedFrom(saved, cards, now) {
  for (const k of Object.values(cards || {})) {
    // An `answer` passes on the owner's own words to a question: not a task.
    if (!k || k.decision !== 'approve' || k.answer || !k.id) continue;
    const sid = k.cls === 'start' ? k.started && k.started.sessionId : k.cls === 'message' ? k.sessionId : null;
    if (sid) saved[k.id] ??= { sid: String(sid).toLowerCase(), at: Number.isFinite(k.decidedAt) ? k.decidedAt : now };
  }
  const bySid = {};
  for (const [card, t] of Object.entries(saved)) {
    if (!(now - t.at <= TASKED_KEEP_MS)) { delete saved[card]; continue; }
    if (!bySid[t.sid] || t.at > bySid[t.sid].at) bySid[t.sid] = { card, at: t.at };
  }
  return bySid;
}

/** Every event that is TRUE in this scan.
 *  [servers] `[{name, ok, sessions}]` (the supervisor's poll), [graph]/[verdicts] made from it, [cases]
 *  lib/supervisor-cases.js caseCandidates, [stuck] the stuck watch's new lines, [tasked] [taskedFrom]'s answer,
 *  [projectOf](row, server) the configured project key or null.
 *  Returns `{events, activity: Map(sid -> ms), answered: Set(server)}`. */
function eventsOf({ servers, graph, verdicts = {}, cases = [], stuck = [], tasked = {}, projectOf }) {
  const nodes = new Map(((graph && graph.nodes) || []).map((n) => [n.id, n]));
  const caseById = new Map(cases.map((c) => [c.id, c]));
  const events = [];
  const clean = new Map(); // sid -> cleanRow, of every row read
  const activity = new Map();
  const answered = new Set();
  for (const server of servers || []) {
    if (!server || !server.ok) continue;
    answered.add(server.name);
    for (const row of server.sessions || []) {
      const id = row && typeof row.id === 'string' ? row.id.toLowerCase() : null;
      const n = id && nodes.get(id);
      // The coordinator itself must never wake itself: no service session, and not the fleet's supervisor or a probe.
      if (!n || n.server !== server.name || n.role === 'supervisor' || isService(n)) continue;
      const r = cleanRow(row);
      if (r.probe) continue;
      activity.set(id, activityOf(n));
      const project = projectOf(r, server.name);
      if (!project) continue;
      clean.set(id, { r, project });
      const brief = r.brief;
      const items = brief.items.filter((i) => !isUnfiledRef(i.ref));
      const wait = brief.wait;
      const base = {
        project, sid: id, server: server.name, name: r.name, model: r.model, status: r.status,
        headline: brief.headline, tldr: brief.did, items: itemLines(items),
      };
      const add = (cls, key, what, extra) => events.push({ ...base, cls, key, what, ...extra });
      const orphan = Boolean(verdicts[id] && verdicts[id].state === 'orphan');
      // A child reports to its parent, and only the parent reports. A lead not seen this scan is not yet a lead gone.
      const child = Boolean(n.parentId) && !orphan;

      // (c) a question for the owner: a child's too, it is put to the owner, not to the parent. Keyed by the folder and
      // the words, so a successor session or a report made again is the same question.
      const question = (q, extra) => add('c', `c|${server.name}|${normDir(r.cwd)}|${digest(q)}`, q, extra);
      for (const a of brief.asks) question(a.question, { at: a.at });
      let asked = brief.asks.length > 0;
      if (wait && wait.on === 'you' && r.reason && r.reason.kind === 'you' && r.reason.source === 'reported') {
        const q = wait.question || wait.what || 'waits on you';
        asked = true;
        if (!brief.asks.some((a) => digest(a.question) === digest(q))) question(q, { at: wait.since || wait.at });
      }
      if (!asked && (r.waitingFor === 'question' || r.waitingFor === 'permission')) {
        add('c', `c|${id}|prompt`, r.waitingFor === 'permission' ? 'waits at a permission prompt' : 'has a question open on its screen', { episodic: true });
      }

      if (child) continue;

      // (a) a real result.
      for (const i of items) {
        const rank = rankOf(i);
        if (!rank) continue;
        const ref = i.key || i.ref;
        const { key, aliases } = resultKeys(r.cwd, i, rank);
        add('a', key, `${ref}${i.title ? ` "${i.title}"` : ''} ${rankWords(i, rank)}`, { ref, rank, aliases });
      }
      // Once per request, also when a successor session finishes it. A "done" from before the request is not its answer
      // (a minute's slack: two machines' clocks).
      const given = [id, ...r.replaces].map((x) => tasked[x]).filter(Boolean).sort((x, y) => y.at - x.at)[0];
      if (given && wait && wait.on === 'done' && n.status !== 'working' && Math.max(wait.at || 0, wait.since || 0) >= given.at - MIN) {
        add('a', `a|task|${given.card}`, `finished the task it was given: ${wait.what || 'answer ready'}`);
      }

      // (b) stuck.
      const c = caseById.get(id);
      if (c && c.rule === 'R3' && !c.sameAnswer && wait) {
        add('b', `b|${id}|late|${wait.since || wait.at}`, `past its own check time, waiting on "${wait.what}"`);
      } else if (c && c.rule === 'R6') add('b', `b|${id}|hung|${c.turnAt || 0}`, 'its turn looks hung: working, and silent');
      else if (c && c.rule === 'R7') add('b', `b|${id}|dead|${c.seenAt}`, 'its agent died');
      if (orphan && (unfinished(items) || (wait && (wait.on === 'self' || wait.on === 'external')))) {
        add('b', `b|${id}|lead|${verdicts[id].parentId}`, 'its lead session is gone and its work is open');
      }
    }
  }
  // The stuck watch writes a line once, so its events are [sticky]: held until sent, dropped when the session acts again.
  for (const line of stuck) {
    if (!line || line.event !== 'stuck') continue;
    const n = nodes.get(line.id);
    // Only a session read above: not a child's own silence, and nothing of a service, a probe or another project.
    const found = n && !n.parentId && clean.get(n.id);
    if (!found) continue;
    const { r, project } = found;
    events.push({
      cls: 'b', key: `b|${n.id}|quiet|${line.since}`, project, sid: n.id, server: n.server, sticky: true, since: line.since,
      what: `quiet for ${Math.round(line.silentMs / (60 * MIN))} h with unfinished work`,
      name: r.name, model: r.model, status: r.status, headline: r.brief.headline, tldr: r.brief.did, items: itemLines(r.brief.items),
    });
  }
  return { events, activity, answered };
}

// --- time --------------------------------------------------------------------------------------

/** Nothing 22:00-08:00, nor from Friday 14:00 to Saturday 20:00, Israel time. The caller adds the server's own quiet
 *  rule (festivals, a mute). */
function quietForWake(now) {
  const p = zonedParts(now, TIME_ZONE);
  return p.hh >= 22 || p.hh < 8 || (p.wd === 5 && p.hh >= 14) || (p.wd === 6 && p.hh < 20);
}
const dayOf = (t) => { const p = zonedParts(t, TIME_ZONE); return `${p.y}-${p.m}-${p.d}`; };

// --- the message -------------------------------------------------------------------------------

const SECRET_RES = [
  /\b(gh[pousr]_|github_pat_|xox[baprs]-|sk-ant-|sk-|wts_)[A-Za-z0-9_-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g,
  /(:\/\/[^/\s:@]+:)[^/\s@]+(@)/g,
  // A name that ends in a secret's word, bare or quoted: MY_TOKEN=, ADO_PAT=, "password": "x".
  /(?:password|passwd|pwd|token|secret|api[_-]?key|access[_-]?key|(?<![A-Za-z])pat)\\*["']?\s*[=:]\s*(?:"[^"]*"|'[^']*'|\S+)/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*/g,
  // A long unbroken run of letters and digits (an access token); a commit hash is hex and stays.
  /\b(?![0-9a-f]{40}\b)(?=[A-Za-z0-9+_=]*[0-9])(?=[A-Za-z0-9+_=]*[A-Za-z])[A-Za-z0-9+_=]{40,}/g,
];
/** [s] with anything that reads as a credential removed, on one line. */
function scrub(s) {
  let out = String(s || '');
  for (const re of SECRET_RES) out = out.replace(re, (m, a, b) => (typeof a === 'string' && typeof b === 'string' && a.startsWith('://') ? `${a}[removed]${b}` : '[removed]'));
  return out.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
}
const clip = (s, n) => { const t = scrub(s); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

const CLASS_WORD = { c: 'QUESTION', b: 'STUCK', a: 'RESULT' };
const CLASS_ORDER = { c: 0, b: 1, a: 2 };

/** One session's lines at [level] 0 (everything) to 3 (names and events only, short). */
function blockOf(events, level) {
  const e = events[events.length - 1];
  const out = [`- ${clip(e.name, level > 2 ? 30 : 60) || '(no name)'} [${e.sid.slice(0, 8)}] on ${clip(e.server, 24)}`
    + `${e.model ? `, ${clip(e.model, 24)}` : ''}${e.status ? `, ${clip(e.status, 12)}` : ''}`];
  const shown = [...events].sort((x, y) => CLASS_ORDER[x.cls] - CLASS_ORDER[y.cls]);
  const cap = level > 2 ? 2 : 6;
  for (const x of shown.slice(0, cap)) out.push(`  ${CLASS_WORD[x.cls]}: ${clip(x.what, level > 2 ? 90 : 220)}`);
  if (shown.length > cap) out.push(`  +${shown.length - cap} more`);
  if (level < 2) {
    const items = (e.items || []).map((i) => `${i.ref} ${i.stage || i.state || ''}`.trim()).join('; ');
    if (items) out.push(`  items: ${clip(items, 200)}`);
    if (e.headline) out.push(`  headline: ${clip(e.headline, 160)}`);
  }
  if (level < 1 && e.tldr) out.push(`  tl;dr: ${clip(e.tldr, 300)}`);
  return out.join('\n');
}

/** The message for [events] of one project: under TEXT_LIMIT characters, questions first. */
function messageFor(project, events, { since = null } = {}) {
  const by = new Map();
  for (const e of events) { if (!by.has(e.sid)) by.set(e.sid, []); by.get(e.sid).push(e); }
  const sessions = [...by.values()].sort((x, y) => Math.min(...x.map((e) => CLASS_ORDER[e.cls])) - Math.min(...y.map((e) => CLASS_ORDER[e.cls])));
  const head = `web-terminal news, project ${clip(project, 60)}: ${sessions.length} session(s).`;
  const foot = since ? `\nWhat else changed: wt_sessions since=${since}` : '';
  const room = TEXT_LIMIT - 1 - head.length - foot.length;
  for (let level = 0; level <= 3; level++) {
    const body = sessions.map((s) => blockOf(s, level)).join('\n');
    if (body.length + 1 <= room) return `${head}\n${body}${foot}`;
  }
  // Still too long: as many whole sessions as fit, and the ids of the rest.
  let body = '';
  let kept = 0;
  const rest = (from) => { const left = sessions.slice(from); return left.length ? `\n+${left.length} more: ${left.slice(0, 20).map((s) => s[0].sid.slice(0, 8)).join(' ')}` : ''; };
  for (const s of sessions) {
    const next = `${body}\n${blockOf(s, 3)}`;
    if (next.length + rest(kept + 1).length > room) break;
    body = next; kept++;
  }
  return `${head}${body}${rest(kept)}${foot}`.slice(0, TEXT_LIMIT - 1);
}

// --- the fold ----------------------------------------------------------------------------------

function emptyState() { return { v: 1, at: 0, baselined: {}, seen: {}, pending: {}, projects: {}, tasked: {}, stuckTold: {} }; }

/** A saved state read back, or a fresh one. */
function readState(raw) {
  const s = emptyState();
  if (!isObj(raw) || raw.v !== 1) return s;
  for (const k of Object.keys(s)) if (k !== 'v' && isObj(raw[k])) s[k] = raw[k];
  if (Number.isFinite(raw.at)) s.at = raw.at;
  return s;
}

/** An event's key and its other names. */
const idsOf = (e) => [e.key, ...(e.aliases || [])];

/** One scan. [scan] is [eventsOf]'s answer; [quiet]: nothing may be sent; [over]: the billed account is past its share
 *  of the week, so only questions go. Returns `{state, sends: [{project, events, text, at}]}`; [state] already counts
 *  the sends as made. */
function step(prev, { scan, cfg, now, quiet = false, over = false }) {
  const s = JSON.parse(JSON.stringify(prev || emptyState()));
  const current = new Map(scan.events.map((e) => [e.key, e]));
  // Not watched for days (switched off, a machine asleep): what piled up meanwhile is history too.
  if (s.at && now - s.at > HOLD_MAX_MS) s.baselined = {};
  s.at = now;
  const fresh = (kind, name) => !s.baselined[`${kind}:${name}`];
  const keys = new Set(cfg.projects.map((p) => p.key));

  // A project taken out and put back starts from history again.
  for (const b of Object.keys(s.baselined)) if (b.startsWith('p:') && !keys.has(b.slice(2))) delete s.baselined[b];

  for (const e of current.values()) {
    const ids = idsOf(e);
    const mark = () => { for (const k of ids) s.seen[k] = { ...s.seen[k], at: now }; };
    // What was already there when watching began is history; a question still open is not.
    if (e.cls !== 'c' && (fresh('s', e.server) || fresh('p', e.project))) { mark(); continue; }
    if (ids.some((k) => s.seen[k])) { mark(); for (const k of ids) delete s.pending[k]; continue; }
    if (e.cls === 'b') {
      // The same stuck session, with nothing done since it was last told: the same state twice.
      const told = s.stuckTold[e.sid];
      if (told && (scan.activity.get(e.sid) || 0) <= told.activity) { mark(); continue; }
    }
    // The same thing already waiting, perhaps under another of its names.
    const twin = Object.keys(s.pending).find((k) => idsOf(s.pending[k]).some((i) => ids.includes(i)));
    let queuedAt = now;
    let aliases = e.aliases;
    if (twin) {
      queuedAt = s.pending[twin].queuedAt;
      const all = [...new Set([...idsOf(s.pending[twin]), ...ids])].filter((k) => k !== e.key);
      if (all.length) aliases = all;
      delete s.pending[twin];
    }
    s.pending[e.key] = { ...e, ...(aliases ? { aliases } : {}), queuedAt };
  }
  for (const name of scan.answered) s.baselined[`s:${name}`] = 1;
  for (const k of keys) s.baselined[`p:${k}`] = 1;

  for (const [key, e] of Object.entries(s.pending)) {
    let drop = now - e.queuedAt > HOLD_MAX_MS || !keys.has(e.project);
    // A question answered or a stuck session that moved on. A machine that did not answer proves nothing.
    if (!drop && e.cls !== 'a' && scan.answered.has(e.server)) {
      drop = e.sticky ? !scan.activity.has(e.sid) || scan.activity.get(e.sid) > e.since : !current.has(key);
    }
    if (drop) delete s.pending[key];
  }
  for (const [key, v] of Object.entries(s.seen)) {
    // A question's mark: gone with its prompt, or a day after its words stopped standing on a machine that answered.
    const ended = v.server && scan.answered.has(v.server) && !current.has(key) && (v.episodic || now - v.at > QUESTION_KEEP_MS);
    if (ended || now - v.at > SEEN_KEEP_MS) delete s.seen[key];
  }
  for (const [sid, t] of Object.entries(s.stuckTold)) if (now - t.at > SEEN_KEEP_MS) delete s.stuckTold[sid];

  const sends = [];
  if (quiet) return { state: s, sends };
  for (const project of keys) {
    const p = s.projects[project] || (s.projects[project] = { fires: [], fails: 0, retryAt: 0, lastAt: null });
    p.fires = p.fires.filter((t) => dayOf(t) === dayOf(now));
    const due = Object.values(s.pending).filter((e) => e.project === project && (!over || e.cls === 'c')
      // A question answered within minutes was never news.
      && (e.cls !== 'c' || now - (e.at || e.queuedAt) >= cfg.questionMin * MIN));
    if (!due.length || p.fires.length >= cfg.perDay || now < p.retryAt) continue;
    if (now - Math.min(...due.map((e) => e.queuedAt)) < cfg.groupMin * MIN) continue;
    for (const e of due) {
      delete s.pending[e.key];
      for (const k of idsOf(e)) s.seen[k] = { at: now, ...(e.cls === 'c' ? { server: e.server } : {}), ...(e.episodic ? { episodic: true } : {}) };
      if (e.cls === 'b') s.stuckTold[e.sid] = { at: now, activity: scan.activity.get(e.sid) || 0 };
    }
    p.fires.push(now);
    sends.push({ project, events: due, at: now, text: messageFor(project, due, { since: p.lastAt }) });
  }
  return { state: s, sends };
}

/** How [send] went: 'sent'; 'unknown' (it may have started a run: never sent again); 'failed' (it surely did not:
 *  kept for a later group, after a growing pause). */
function settle(prev, send, outcome, now) {
  const s = JSON.parse(JSON.stringify(prev));
  const p = s.projects[send.project] || (s.projects[send.project] = { fires: [], fails: 0, retryAt: 0, lastAt: null });
  if (outcome !== 'failed') {
    Object.assign(p, { fails: 0, retryAt: 0, lastAt: send.at });
    return s;
  }
  p.fires = p.fires.filter((t) => t !== send.at);
  p.fails += 1;
  p.retryAt = now + BACKOFF_MS[Math.min(p.fails, BACKOFF_MS.length) - 1];
  for (const e of send.events) {
    for (const k of idsOf(e)) delete s.seen[k];
    delete s.stuckTold[e.sid];
    s.pending[e.key] = e;
  }
  return s;
}

/** The billed account's share of its week, or null when nothing says. [accounts] lib/account-usage.js buildView's. */
function weekUsed(accounts, wanted, now) {
  if (!wanted) return null;
  const hits = (accounts || []).filter((a) => a && typeof a.account === 'string' && a.account.toLowerCase().includes(wanted));
  if (hits.length !== 1) return null;
  const a = hits[0];
  return Number.isFinite(a.used) && !(a.reset && a.reset <= now) ? a.used : null;
}

module.exports = {
  DEFAULTS, TEXT_LIMIT, HOLD_MAX_MS, BACKOFF_MS, TRIGGER_RE, TOKEN_FILE_RE,
  wakeConfig, projectFor, rankOf, activityOf, taskedFrom, eventsOf, quietForWake, scrub, messageFor, emptyState, readState, step, settle, weekUsed,
};
