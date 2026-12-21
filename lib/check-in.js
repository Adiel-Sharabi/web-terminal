'use strict';
// --- Check in on an idle session that may have lost its wake-up (#443, #456, #458) ---
//
// A session that reported "I will resume on my own" (wait: self) can lose the thing
// that was meant to wake it - a background shell, a Monitor, a wake-up, a child session -
// to a restart, a compaction, or a watcher that never existed. It then sits idle for hours
// with work still to do, and from the list it looks exactly like a session that finished.
//
// Milestone 1 made `backgroundTasks` count every waker, so #437's isStaleSelf
// (lib/handoff.js) now means "nothing alive can wake this session". This module asks such
// a session, ONCE per idle period, whether it is finished or should resume. The answer is
// STATE, not prose: the next wait the session reports (done / self with a live waker /
// you / external), read off its brief after the check-in's own turn ends. #456 and #458
// widened WHO is asked (checkInReading): any reported self-wait or external wait idle 2 h
// (#685; it was an hour); never a wait on the owner, nor a session that reported done.
//
// This file owns every RULE: when a check-in may be typed, the prompt, what counts as
// delivery and as the answer, and the field the session row publishes. server.js owns
// the I/O (the scan, the PTY write, the store, the log). Pure: no I/O, every clock is
// `now`. The timer lives in server.js, beside the hand-off's, so nothing here needs the
// worker and a deploy is a hot reload.

const crypto = require('crypto');
const { isStaleSelf, isActive, turnEndedAt, handoffConfig } = require('./handoff');
const { occupancy } = require('./context-budget');
const { isService } = require('./service-session'); // #770
const { CHECKIN_PROMPT_TAG: TAG } = require('./user-turn');
const { dueAt, lookupKey, fromLookup, CHECK_BY_MAX_MIN } = require('./wait-target');

const DEFAULTS = Object.freeze({
  // How long AFTER the session became stale (idle `handoff.staleSelfMin`, default 30,
  // with a reported self-wait and nothing alive) the check-in goes out. So the default
  // asks at 120 min idle. The reasoning (docs/findings/agents-codex.md #443): every waker
  // is now live work, so a stale-self has nothing that can wake it and every minute is
  // lost; but each check-in re-reads the whole context (~350k tokens on a big session),
  // and liveness still has blind spots (a child on another machine), so it is not asked
  // the moment it goes stale. #458 (owner's call): an idle hour was the point to ask;
  // #685 (owner's call): two hours - 47.5% of the hourly check-ins found nothing changed
  // (usage report 2026-12-15). Only this gap moves: `handoff.staleSelfMin` (30) is the
  // hand-off's own stale mark and stays, so afterMin is 90, not 30.
  afterMin: 90,
  // #456 - the backstop: a reported self-wait idle this long is asked EVEN WITH live work.
  // Live work is a process or a launch with no end yet, not proof it will ever wake the
  // session: a watcher whose filter swallows every event runs forever (7.5 h on 2026-11-09).
  // Legitimate waits run past it, so this asks some of them - one turn, and they answer
  // "self" - against hours lost when the waker is blind. #458 (owner's call): the same idle
  // time as above (#685: 2 h), so every reported self-wait is first asked at one idle time
  // and the readings only choose the words.
  withLiveWorkMin: 120,
  // #458 - a reported EXTERNAL wait (CI, a PR, another session, a person other than the
  // owner) idle this long is asked too: what it waited for may have come without waking it.
  // `you` and `done` are never asked - only the owner can unblock the first, and the
  // reply would push the question it asked out of view; the second has nothing pending.
  // #685: 2 h, like the self-waits.
  externalMin: 120,
  // #461 - a turn an API error CUT (no Stop since it began) whose error has stood this long
  // is asked too. The worker's auto-continue owns the first minute or so (three tries); after
  // it gives up, or for an error it never retries, nothing else would ever wake the session:
  // a cut turn reports no wait, so none of the readings above can see it.
  apiErrorMin: 60,
  // #463 - a check-in that was ANSWERED (its turn Stopped) with self, external or no wait may
  // be asked again in the same idle period: the answer often starts a fresh watcher, and that
  // one can miss its event too (3 h 23 min on 2026-11-15, after a check-in had fired). Asked
  // again once idle repeatMin after the last answer, doubling each time (1 h, 2 h, 4 h; #685 left it), and at
  // most maxPerPeriod check-ins per idle period. A wait on the owner or done, an Esc and a
  // check-in that never landed never repeat; a real turn still ends the period.
  repeatMin: 60,
  maxPerPeriod: 4,
  // #540 layer 1 - a repeat is also gated on a CHANGE (changeSignature). A session whose repeat is
  // due by the clock but unchanged is re-read for one at most this often, not every scan.
  changeCheckMin: 10,
  // #540 - an answer's baseline is the world at its first look; a look this long after the answer (a record an older
  // server answered, a server that was down) saw a world that may already have moved, so it records none and the
  // clock alone allows the repeat, once (repeatDue), as before #540.
  baselineWithinMin: 10,
  // #540 layer 3 - a check-in the pre-check says to type, into a session idle at least this long
  // (an hour re-writes its whole context as cache, ~$1 on a big one), starts the hand-off instead
  // when the hand-off rule offers one (handoffInstead). `handoffInstead: false` is the off switch.
  bigIdleMin: 60,
  // How often the server looks. At most ONE check-in per scan, so a fleet that comes
  // back from an outage with many stale sessions is asked one a minute, not all at once.
  everyMs: 60 * 1000,
  // Never while someone is at the keyboard: keystrokes reach the PTY with no hook, so a
  // half-typed line is invisible to every other gate and would be submitted WITH the
  // check-in (the hand-off's 'typing' rule, #345).
  typingQuietMin: 10,
  // A check-in that started no turn within this is reported as not delivered.
  deliverMs: 3 * 60 * 1000,
  // Delivered, then idle with no Stop for this long: interrupted (an Esc).
  interruptGraceMs: 30 * 1000,
});

/// `liveConfig('checkIn')` over the defaults. Default ON (the owner's call); `enabled:
/// false` is the fleet off switch. Bad values fall back to the default.
function checkInConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const num = (k) => (typeof c[k] === 'number' && Number.isFinite(c[k]) && c[k] > 0 ? c[k] : DEFAULTS[k]);
  return { enabled: c.enabled !== false, afterMin: num('afterMin'), withLiveWorkMin: num('withLiveWorkMin'), externalMin: num('externalMin'),
    apiErrorMin: num('apiErrorMin'), everyMs: num('everyMs'), repeatMin: num('repeatMin'),
    maxPerPeriod: Math.max(1, Math.floor(num('maxPerPeriod'))),
    changeCheckMin: num('changeCheckMin'), baselineWithinMin: num('baselineWithinMin'), bigIdleMin: num('bigIdleMin'), handoffInstead: c.handoffInstead !== false,
    typingQuietMin: num('typingQuietMin'), deliverMs: num('deliverMs'), interruptGraceMs: num('interruptGraceMs') };
}

/// Is the idle period the last check-in was sent in still the current one? It ends when
/// a turn starts AFTER the check-in's own (a person's prompt, a task notification, a
/// wake-up firing): the session was active again. The check-in's turn does not end it -
/// that would re-ask a session that answered "self" with nothing running, every period.
/// Not delivered (no turn started): the period lasts until any turn starts.
function periodOpen(rec, turnAt) {
  if (!rec || !Number.isFinite(rec.sentAt)) return false;
  const own = Number.isFinite(rec.deliveredAt) ? rec.deliveredAt : rec.sentAt;
  return !(Number.isFinite(turnAt) && turnAt > own);
}

/// How many check-ins this idle period has had TYPED, the latest [rec] included. A record from
/// before #463 carries no count: it was the first. 0 is a virtual check-in (skipRecord) with
/// none typed before it.
function askCount(rec) {
  return rec && Number.isInteger(rec.n) && rec.n >= 0 ? rec.n : 1;
}

/// #463 - may the session be asked AGAIN in the idle period [rec] was sent in, as far as the
/// CLOCK and the count go? Only after an answer (a Stop ended the check-in's turn - an Esc or
/// a check-in that never landed has none), never when that answer was a wait on the owner or
/// done, idle repeatMin x 2^(n-1) since it, and fewer than maxPerPeriod asks so far.
/// #540 - that is only the ladder's clock: repeatDue adds the change it waits for.
function repeatTimeDue(rec, now, cfg) {
  const c = cfg || checkInConfig(null);
  if (!repeatPossible(rec, c) || !Number.isFinite(now)) return false;
  return now - rec.endedAt >= c.repeatMin * 2 ** Math.max(0, askCount(rec) - 1) * 60 * 1000;
}
/// Could a repeat EVER follow [rec]: answered, not by a wait on the owner or done, not at the cap.
function repeatPossible(rec, cfg) {
  const c = cfg || checkInConfig(null);
  if (!rec || !Number.isFinite(rec.endedAt)) return false;
  const on = rec.answer && rec.answer.on;
  if (on === 'you' || on === 'done') return false;
  return askCount(rec) < c.maxPerPeriod;
}

/// #540 layer 1 - WHAT THE SESSION'S WORLD LOOKED LIKE when a check-in was answered, as seven short
/// hashes, so a later look can name what moved. Measured over 14 days (handoffs/check-in-log.jsonl):
/// about 120 of ~170 check-ins got back the wait the session had already reported, and each one on
/// a session idle an hour re-writes its whole context as cache. The ladder (#463) asked again on
/// the clock alone; it now asks again only when one of these moved:
///   w  its reported wait (who it waits on, in what words, on what target, with what checkBy)
///   o  whether that wait's checkBy has passed: an overdue wait is a change, though nothing else moved
///   i  the work items it reports (ref, state, stage: a PR opening or merging is a stage)
///   b  the background work still listed as running, by id (a task ending or starting; child
///      sessions are listed there too)
///   k  its direct child sessions (live or not, and when each last stopped)
///   t  the tracker's own state of those items and their linked PRs (server.js, from the cache;
///      '' when none is known)
///   c  the CI state of the open PRs among them (server.js, lib/wait-target.js fromLookup: running,
///      finished and how many passed; '' when none is open). A session waiting on CI is woken by it
///      finishing while the PR stays open, which the PR's own state never shows.
/// A new turn is NOT here: a turn after the check-in's own ends the idle period (periodOpen), and
/// the next check-in is the first of a new one. Pure: [tracker] and [ci] are strings the caller built,
/// or null when the read FAILED: a part that could not be read is null here and changedParts ignores
/// it - a timeout or a 401 is not a change.
function sigHash(s) { return crypto.createHash('sha1').update(String(s)).digest('hex').slice(0, 8); }
const readPart = (v) => (typeof v === 'string' ? sigHash(v) : null);
function changeSignature(row, { children, tracker, ci, now } = {}) {
  const r = row || {};
  const b = r.brief || {};
  const wt = b.wait && typeof b.wait === 'object' ? b.wait : null;
  const w = wt ? `${wt.on}|${String(wt.what || '').slice(0, 200)}|${wt.target ? JSON.stringify(wt.target) : ''}|${Number.isInteger(wt.checkBy) ? wt.checkBy : ''}` : '';
  const due = dueAt(wt);
  const o = due !== null && Number.isFinite(now) ? (now >= due ? 'overdue' : 'pending') : '';
  const items = (Array.isArray(b.items) ? b.items : []).filter((it) => it && typeof it === 'object')
    .map((it) => `${it.ref}|${it.state || ''}|${it.stage || ''}`).sort().join(';');
  const bg = (Array.isArray(r.backgroundTasks) ? r.backgroundTasks : []).filter((t) => t && !t.stale)
    .map((t) => String(t.id)).sort().join(',');
  const kids = (Array.isArray(children) ? children : []).filter(Boolean)
    .map((k) => `${k.id}|${k.live}|${Number.isFinite(k.endedAt) ? k.endedAt : ''}`).sort().join(';');
  return { w: sigHash(w), o: sigHash(o), i: sigHash(items), b: sigHash(bg), k: sigHash(kids), t: readPart(tracker), c: readPart(ci) };
}
/// #540 - the `c` part's inputs: the open PRs among the tracker [metas] (lib/tracker-meta.js Meta: the PRs each
/// item links, and an item that IS an open GitHub PR) as `ci` wait targets (lib/wait-target.js), the shape the
/// server's one reader of CI takes. At most [max], each PR once.
function ciTargets(metas, max = 4) {
  const out = [];
  const add = (provider, repo, pr) => {
    const t = { kind: 'ci', provider, repo, pr };
    if (typeof repo === 'string' && repo && Number.isInteger(pr) && !out.some((x) => lookupKey(x) === lookupKey(t))) out.push(t);
  };
  for (const m of Array.isArray(metas) ? metas : []) {
    if (!m || m.fetchedAt === null) continue;
    for (const p of Array.isArray(m.prs) ? m.prs : []) if (p && p.state === 'open') add(m.tracker, p.repo, p.number);
    const own = /#(\d+)$/.exec(String(m.key || ''));
    if (m.tracker === 'github' && m.type === 'Pull request' && m.state === 'open' && own) add('github', m.repo, Number(own[1]));
  }
  return out.slice(0, max);
}
/// One target's text in the `c` part, from the answer of the server's lookup of it (`{kind, json}`, or `{state}` when
/// the lookup failed): what lib/wait-target.js fromLookup makes of it - running, or finished and how many passed - or
/// null when it could not be read (a failed lookup, an answer it cannot place): never a state a later look differs from.
function ciPart(t, answer) {
  if (!t || !answer || answer.state) return null;
  const r = fromLookup(answer.kind, answer.json, { target: t });
  return r.state === 'unknown' || r.sig === null || r.sig === undefined ? null : `${t.repo}#${t.pr}|${r.sig}|${r.fact}`;
}

/// Which parts of the signature differ from the [base] a check-in's answer recorded. [] when
/// nothing moved - and when either side is missing: a change is something SEEN, never assumed.
/// That holds per part: one that could not be read (null) on either side is carried, not a change.
function changedParts(base, sig) {
  if (!base || typeof base !== 'object' || !sig || typeof sig !== 'object') return [];
  return Object.keys(sig).filter((k) => base[k] != null && sig[k] != null && base[k] !== sig[k]);
}

/// #540 layer 1 - may the session be asked AGAIN: the ladder's clock (repeatTimeDue) AND a change
/// since the answer (changedParts). [sig] is changeSignature of the row now. No change is no repeat.
/// An answer with NO baseline (an older server answered it, or its first look came too late to
/// trust: needsBaseline) counts as changed, once: nobody saw the world at the answer, so the clock
/// alone asks, as it did before #540. The answer to THAT check-in gets its baseline.
function repeatDue(rec, now, cfg, sig) {
  if (!repeatTimeDue(rec, now, cfg)) return false;
  return !rec.base || changedParts(rec.base, sig).length > 0;
}

/// Already asked in this idle period, and no repeat is due yet.
function askedThisPeriod(rec, turnAt, now, cfg, sig) {
  return periodOpen(rec, turnAt) && !repeatDue(rec, now, cfg, sig);
}

/// #540 - an answered check-in whose baseline (changeSignature at the answer) is not recorded
/// yet, and which a repeat could still follow: the server records it at its first look at the
/// idle session, which is why the cheap pre-filter lets such a session through. Only a look within
/// baselineWithinMin of the answer: later, the world may already have moved, so no baseline is
/// recorded and repeatDue asks on the clock alone.
function needsBaseline(rec, cfg, now) {
  const c = cfg || checkInConfig(null);
  return Boolean(rec && !rec.base && repeatPossible(rec, c)
    && (!Number.isFinite(now) || now - rec.endedAt <= c.baselineWithinMin * 60 * 1000));
}

/// #461 - did an API error CUT this session's turn, and has it stood apiErrorMin with nothing
/// retrying it? Cut = a turn began, no Stop since (Claude fires none for a turn an API error
/// ends), and the error was seen during that turn - so an "API Error" line printed by a
/// turn that then ended normally (a session echoing the phrase) is never one. `apiErrorAt`
/// is the worker's; a row without it (an older worker) fails closed: not cut.
function cutTurn(row) {
  const r = row || {};
  const b = r.brief || {};
  return r.apiError === true && Number.isFinite(r.apiErrorAt) && Number.isFinite(b.turnAt)
    && turnEndedAt(b) === null && r.apiErrorAt >= b.turnAt;
}
function apiErrorCut(row, now, cfg) {
  const c = cfg || checkInConfig(null);
  const r = row || {};
  const b = r.brief || {};
  if (!cutTurn(r) || !Number.isFinite(now)) return false;
  // #458 still binds: a wait on the owner (or done) reported in this turn before it was cut
  // is never asked - the reply would push the question out of view. The raw entry keeps it
  // under `reported`, the published brief as `wait`.
  const w = b.wait || (b.reported && b.reported.wait);
  if (w && (w.on === 'you' || w.on === 'done') && Number.isFinite(w.at) && w.at >= b.turnAt) return false;
  // Once per RUN of cut turns, not per idle period: the worker's continue ladder starts turns
  // of its own, each of which ends the period, so during an outage the period alone would ask
  // again every apiErrorMin. One check-in until a turn ends (a Stop after it was sent).
  const ci = b.checkIn;
  if (ci && ci.why === 'api-error' && Number.isFinite(ci.sentAt) && !(Number.isFinite(b.stoppedAt) && b.stoppedAt > ci.sentAt)) return false;
  return now - r.apiErrorAt >= c.apiErrorMin * 60 * 1000;
}

/// When the idle period a check-in counts began: the turn's end, or for a turn an API error
/// cut (which has no end) the error. null while a turn runs.
function idleSince(row, why) {
  const r = row || {};
  if (why === 'api-error') return Number.isFinite(r.apiErrorAt) ? r.apiErrorAt : null;
  return turnEndedAt(r.brief || {});
}

/// Why a hand-off keeps the server from typing into a session ([b] its brief entry), or null.
///   handoff     a run is in progress: it types its own prompts.
///   handed-off  A hand-off that ended `kept` left a successor doing the work: "pick it back
///               up" would be wrong until the session has been active again (a turn after the
///               run ended). So would a `failed` one: its wrap-up either started a turn (it was
///               told to stop) or may still sit unsubmitted in the composer (a lost CR, #404),
///               where a typed CR would submit both as one prompt. Only a run whose prompt the
///               worker link REFUSED (`typed: false`, nothing written) blocks nothing. A
///               missing time blocks (fail closed).
/// #466 - shared with the gated prompt route (lib/safe-prompt.js).
function handoffBlock(b) {
  const e = b || {};
  if (isActive(e.handoff)) return 'handoff';
  const ho = e.handoff;
  if (ho && (ho.state === 'kept' || (ho.state === 'failed' && ho.typed !== false))
      && !(Number.isFinite(ho.at) && Number.isFinite(e.turnAt) && e.turnAt > ho.at)) return 'handed-off';
  return null;
}

/// Does the worker's auto-continue own this session's next prompt? An API error that cut the
/// turn has that owner while it is fresh. #461: once it has stood apiErrorMin, nobody owns it
/// - the check-in's reading asks. A flag over a turn that then ENDED is only a sighting (an
/// echo, a redraw) and blocks nothing. A row with no apiErrorAt (an older worker) cannot
/// tell: owned (fail closed). #466 - the gated prompt route asks the same question.
function apiErrorOwned(row, now, cfg) {
  const c = cfg || checkInConfig(null);
  const r = row || {};
  return Boolean(r.apiError && (!Number.isFinite(r.apiErrorAt)
    || (cutTurn(r) && Number.isFinite(now) && now - r.apiErrorAt < c.apiErrorMin * 60 * 1000)));
}

/// Did a person type into the session less than [quietMin] minutes ago? Keystrokes are
/// remembered in memory only, so [startedAt] (this process's start) counts as one: after a
/// reload nobody can say whether a draft was typed just before it. #466 - the gated prompt
/// route asks the same question, so it is answered here, once.
function typedRecently(inputAt, startedAt, now, quietMin) {
  const typed = Math.max(Number.isFinite(inputAt) ? inputAt : -Infinity, Number.isFinite(startedAt) ? startedAt : -Infinity);
  return Number.isFinite(typed) && Number.isFinite(now) && now - typed < quietMin * 60 * 1000;
}

/// Why the server may NOT type a check-in into this session now, or null when it may.
/// Reads ONLY published row fields (the same row the hand-off rule reads), plus what the
/// row cannot carry: whether someone is typing, and whether a restart hold is on.
/// Every SAFETY gate (mid-turn, asking you something, compacting, booting, capped, in a
/// menu) is the same set the restart hold and the hand-off refuse on: text typed there
/// would answer a selector, queue behind a turn, or be lost. A gate that says "not now"
/// is retried by the next scan - deferred, never skipped: nothing is consumed until the
/// prompt is actually typed.
/// @param {object} row  a shaped row: { agent, status, waitingFor, compacting, agentReady,
///        blockedPrompt, inMenu, capBlocked, autoResumeArmed, usageLimit, backgroundTasks,
///        reason, brief: { turnAt, stoppedAt, wait, handoff, checkIn, checkInOff } }
/// @param {{now:number, cfg?:object, hcfg?:object, supported:boolean, inputAt?:number,
///        hold?:boolean, children?:Array<{live:boolean, endedAt:?number}>, draft?:boolean,
///        tracker?:?string, ci?:?string}} opts   #540 `tracker` and `ci`: the tracker's and the CI's state of
///        the session's items (server.js), two of the parts of changeSignature; null = the read failed.
///        `draft`: #479, an unsent draft sits in the composer (lib/composer-draft.js hasDraft).
///        `supported` is the registry's answer (lib/agents.js checksIn), asked by the
///        caller so this module stays free of the registry. `children`: the session's
///        DIRECT child sessions (lib/background-tasks.js childVerdicts) and when each one's
///        latest turn ended; absent = none. #609 `targetState`: the server's own reading of
///        the wait's target (lib/wait-target.js states; null = not read), see targetPending.
function checkInBlock(row, { now, cfg, hcfg, supported, inputAt, startedAt, hold, liveKnown = true, children, draft = false, tracker, ci, targetState = null } = {}) {
  const c = cfg || checkInConfig(null);
  const h = hcfg || handoffConfig(null);
  const r = row || {};
  const b = r.brief || {};
  if (!c.enabled) return 'disabled';
  if (isService(r)) return 'service'; // #770: nobody attends it, and it is recreated by its keeper
  if (!supported) return 'unsupported';
  if (b.checkInOff) return 'off';
  // Both type their own prompts into the session; a third would land in their turn.
  if (hold) return 'restart-hold';
  const hb = handoffBlock(b);
  if (hb) return hb;
  if (r.status !== 'idle') return 'not-idle';
  if (r.waitingFor) return 'waiting';
  if (r.compacting) return 'compacting';
  if (r.agentReady === false || r.blockedPrompt) return 'not-ready';
  if (r.inMenu) return 'menu';
  if (r.capBlocked || r.autoResumeArmed || (r.usageLimit && r.usageLimit.waiting)) return 'capped';
  if (apiErrorOwned(r, now, c)) return 'api-error';
  if (periodOpen(b.checkIn, b.turnAt)) {
    if (!repeatTimeDue(b.checkIn, now, c)) return 'asked';
    // #540 - the clock allows another, the world has not moved since the answer. (A failed read
    // of the live work is 'cannot-tell' below: nothing is typed either way.)
    if (!repeatDue(b.checkIn, now, c, changeSignature(r, { children, tracker, ci, now }))) return 'unchanged';
  }
  // Keystrokes are remembered in memory only: after a reload or restart nobody can say
  // whether a person typed just before it, so the quiet period counts from the start.
  if (typedRecently(inputAt, startedAt, now, c.typingQuietMin)) return 'typing';
  // #479 - a person's unsent text is in the composer: the check-in's CR would submit it with
  // the check-in (lib/composer-draft.js). Deferred like every gate here, never consumed.
  if (draft) return 'draft';
  // Fail CLOSED: "nothing alive" must be a reading, never a read that failed (a
  // transcript that cannot be found or read, no process snapshot yet).
  if (!liveKnown) return 'cannot-tell';
  const why = checkInReading(r, { now, cfg: c, hcfg: h, children });
  // #609 - an external wait whose target the server itself reads as not happened yet: asking
  // only re-reads the session's context to hear "still waiting". Its change is what wakes it.
  if (why) return why === 'external' && targetPending(b.wait, targetState, now) ? 'target-pending' : null;
  // Stale by the hand-off's predicate but not yet past afterMin: 'recent'. Anything else
  // (you / done, no report, live work or an external wait not yet past a reading) is not stale.
  return isStaleSelf(r, turnEndedAt(b), now, h) ? 'recent' : 'not-stale';
}

/// #609 - may an external wait's check-in hold off for its target? Only on a POSITIVE reading
/// that what it waits for has not happened ([state] 'pending', the server's own read of
/// wait.target) and only until the wait is overdue (its checkBy). Its change is what wakes it:
/// the supervisor's R1, or a later scan that reads it resolved and asks. Every other reading -
/// resolved, gone, unknown, no target, a read that failed - asks as before (fails closed).
/// A wait with no checkBy is held at most the longest checkBy (CHECK_BY_MAX_MIN, a week): some
/// pendings only mean nothing has started (no CI run yet), which a repo with no CI never leaves.
/// A self wait is never held: #456's backstops are about the session's OWN work.
function targetPending(wait, state, now) {
  if (!wait || wait.on !== 'external' || !wait.target || state !== 'pending' || !Number.isFinite(wait.at)) return false;
  const due = dueAt(wait);
  return Number.isFinite(now) && now < (due === null ? wait.at + CHECK_BY_MAX_MIN * 60 * 1000 : due);
}

/// WHY this session's wait may be asked about, or null. Only a REPORTED self or external
/// wait, and only after the turn that reported it ended; every safety gate is checkInBlock's.
///   stale-self       #443: nothing alive can wake it (the hand-off's isStaleSelf), idle
///                    staleSelfMin + afterMin.
///   children-parked  #456: it has child sessions and NONE is live (all idle with nothing
///                    running - finished, or waiting on someone, often on this lead), the
///                    last of them stopped and the session itself both idle staleSelfMin +
///                    afterMin. Its own watchers are ignored: whatever they watch, nothing
///                    is left to report to it. A child whose end is unknown fails closed.
///   long-self        #456 backstop: idle withLiveWorkMin, whatever is still listed as running.
///   external         #458: a reported external wait idle externalMin. What it waits for may
///                    have come without waking it; its live work and children do not matter.
///   api-error        #461: an API error cut the turn (no Stop since it began) and has stood
///                    apiErrorMin: the auto-continue gave up or never ran. No wait needed - a
///                    cut turn never got to report one.
///   live-unreported  #463: NO wait reported (a typed prompt cleared it and the reply reported
///                    none, or a woken turn started a new watcher without saying so), work is
///                    still listed as running (reason self, source background), idle
///                    withLiveWorkMin. Only a session that has reported before (reportAt), so a
///                    session that never uses the dashboard is not asked about its dev server.
function checkInReading(row, { now, cfg, hcfg, children } = {}) {
  const c = cfg || checkInConfig(null);
  const h = hcfg || handoffConfig(null);
  const r = row || {};
  const b = r.brief || {};
  if (apiErrorCut(r, now, c)) return 'api-error';
  const stopped = turnEndedAt(b);
  if (stopped === null || !Number.isFinite(now)) return null;
  const idle = now - stopped;
  if (b.wait && b.wait.on === 'external') return idle >= c.externalMin * 60 * 1000 ? 'external' : null;
  const settle = (h.staleSelfMin + c.afterMin) * 60 * 1000;
  if (isStaleSelf(r, stopped, now, h) && idle >= settle) return 'stale-self';
  if (!b.wait) {
    const rs = r.reason;
    // reporting 'on': with it off the brief publishes no wait at all, so "none" would be a
    // reading of nothing - and its answer could never show, so every repeat would ask again.
    return rs && rs.kind === 'self' && rs.source === 'background' && b.reporting === 'on' && Number.isFinite(b.reportAt)
      && idle >= c.withLiveWorkMin * 60 * 1000 ? 'live-unreported' : null;
  }
  if (b.wait.on !== 'self') return null;
  const kids = Array.isArray(children) ? children : [];
  if (kids.length && idle >= settle && kids.every((k) => k && k.live === false && Number.isFinite(k.endedAt))
      && now - Math.max(...kids.map((k) => k.endedAt)) >= settle) return 'children-parked';
  // Nothing alive (stale by the hand-off's predicate) reads as stale-self even when a
  // short backstop fires first: its words must never claim work is listed as running.
  if (idle >= c.withLiveWorkMin * 60 * 1000) return isStaleSelf(r, stopped, now, h) ? 'stale-self' : 'long-self';
  return null;
}

// Claude brackets (pastes) any submit over 512 BYTES (#213), and the check-in is
// recognised by its tag on the UserPromptSubmit prompt, so it stays at or under this.
const PROMPT_BYTES_MAX = 511;
const WHAT_MAX = 60;

function idlePhrase(min) {
  const m = Math.max(1, Math.round(Number(min) || 0));
  return m >= 120 ? `${Math.round(m / 60)} h` : `${m} min`;
}

/// The check-in, one line (typePrompt flattens newlines anyway). A question, never an
/// order: the session decides, and says so by the wait it reports.
/// [what] is the session's own words for its wait, clipped, quotes softened, and every
/// control character (C0, DEL, C1) made a space: this text goes to the PTY as keystrokes,
/// and an ESC or a bracketed-paste marker in a report must never act as one.
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]+/g;
// What each reading (checkInReading) tells the session. Never "nothing is running" when
// something is listed as running: the session would rightly distrust the whole question.
const PROMPT_TAILS = Object.freeze({
  'stale-self': ', but nothing that could wake you is running (no background shell, subagent, monitor, wake-up, cron or child session). '
    + 'If you are finished, report wait done. If a watcher or timer was lost, pick the work back up. '
    + 'If you need the owner, report wait you.',
  'children-parked': ', but every child session you opened on this machine has stopped (finished or waiting on someone, maybe you) and nothing woke you. '
    + 'Check on them and act. If all is finished, report wait done. If you need the owner, report wait you.',
  // #463 - nothing was reported, so it never says "you last reported"; [what] is the work listed.
  'live-unreported': ', but nothing has woken you. '
    + 'If it will still wake you, report wait self. If your watcher is stuck or missed its event, pick the work back up. '
    + 'If you are finished, report wait done. If you need the owner, report wait you.',
  'long-self': ', but nothing has woken you, though work is still listed as running. '
    + 'If it will still wake you, report wait self. If your watcher is stuck or missed its event, pick the work back up. '
    + 'If you are finished, report wait done. If you need the owner, report wait you.',
  // Never "nothing has woken you": a task notification ends only a self-wait, so an
  // external one can stand across turns that did wake the session (lib/session-brief.js).
  external: '. Check whether it has arrived or finished: if so, pick the work back up; if it is still pending, report wait external. '
    + 'If you are finished, report wait done. If you need the owner, report wait you.',
  // #461 - [what] is the error line itself: nothing was reported, the turn was cut.
  'api-error': ' and nothing retried it. If the work is unfinished, pick it back up where it stopped. '
    + 'If you are finished, report wait done. If you need the owner, report wait you.',
});
// What the session last reported, per reading: only the external one waited on someone else;
// a turn an API error cut reported nothing, so its head says what happened instead.
const lastReported = (why) => (why === 'api-error' ? 'Your last turn was cut off by an API error'
  : why === 'live-unreported' ? 'You reported no wait since your last prompt, and work is still listed as running'
  : `You last reported ${why === 'external' ? 'you were waiting on someone or something else' : 'you would resume on your own'}`);
function checkInPrompt({ idleMin, what, why } = {}) {
  let w = typeof what === 'string' ? what.replace(CONTROL_RE, ' ').replace(/"/g, "'").replace(/ {2,}/g, ' ').trim() : '';
  // #461 - never type the phrase the worker sniffs: the agent echoes its prompt, and that
  // echo would flag the very turn the check-in starts (#138: a writer must not trigger the
  // detector). The head already says it was an API error.
  if (why === 'api-error') w = w.replace(/^API\s*Error\s*:?\s*/i, '').replace(/API\s*Error/gi, 'API error');
  if (Array.from(w).length > WHAT_MAX) w = `${Array.from(w).slice(0, WHAT_MAX - 1).join('')}…`;
  const head = `${TAG} You have been idle ${idlePhrase(idleMin)}. ${lastReported(why)}`;
  const tail = PROMPT_TAILS[why] || PROMPT_TAILS['stale-self'];
  const said = w ? ` ("${w}")` : '';
  const full = head + said + tail;
  return Buffer.byteLength(full) <= PROMPT_BYTES_MAX ? full : head + tail;
}

/// The record a sent check-in starts, kept on the session's brief entry.
/// [why] is the reading that allowed it (checkInReading), kept for the log.
/// [n] (#463) is which check-in of the idle period this is: 1, or the last one's + 1.
function startRecord(now, idleMin, why = 'stale-self', n = 1) {
  return { sentAt: now, idleMin: Math.round(idleMin), why, n, deliveredAt: null, endedAt: null, answer: null };
}

/// #540 - [rec] with the baseline its answer left (changeSignature). Written once, by the server's
/// first look at the idle session after the answer; a later look never moves it.
function withBaseline(rec, sig) {
  return rec && !rec.base && sig && typeof sig === 'object' ? { ...rec, base: sig } : rec;
}
/// #540 - [rec] whose baseline holds a part that could not be read then (null) given that part from
/// [sig], a look that could: the part is carried from the first read that saw it, never a change.
function fillBaseline(rec, sig) {
  if (!rec || !rec.base || !sig || typeof sig !== 'object') return rec;
  const fill = Object.keys(sig).filter((k) => rec.base[k] == null && sig[k] != null);
  return fill.length ? { ...rec, base: { ...rec.base, ...Object.fromEntries(fill.map((k) => [k, sig[k]])) } } : rec;
}
/// #540 - [rec] noted as compared with the world at [now] and found unchanged: the next look is
/// changeCheckMin later (worthReading), not the next scan.
function withChecked(rec, now) {
  return rec && Number.isFinite(now) ? { ...rec, checkedAt: now } : rec;
}

const REASON_MAX = 200;
function clipReason(s) {
  const t = typeof s === 'string' ? s.replace(CONTROL_RE, ' ').replace(/ {2,}/g, ' ').trim() : '';
  return Array.from(t).length > REASON_MAX ? `${Array.from(t).slice(0, REASON_MAX - 1).join('')}…` : t;
}

/// #540 layer 2 - the record of a check-in the pre-check said NOT to type: a virtual check-in,
/// delivered and answered at once ([verdict] `skip`: the wait the session already reported
/// stands as its answer; `tell`: the answer is "you", the owner's). So the idle period, the
/// count and layer 1's change gate treat it as any answered check-in: the same session is not
/// asked again, by the model or by a prompt, until something changed. [prev] is the period's
/// previous record or null: nothing was TYPED, so the count carries over (0 when none was) and a
/// skip never uses up maxPerPeriod or doubles the wait before the next look - the ladder counts
/// the check-ins the session was actually asked.
function skipRecord(now, idleMin, why, prev, { verdict, reason, model, wait, baseline }) {
  const on = verdict === 'tell' ? 'you' : wait && typeof wait.on === 'string' ? wait.on : null;
  const what = verdict === 'tell' ? clipReason(reason) : wait && typeof wait.what === 'string' ? wait.what : '';
  return { ...startRecord(now, idleMin, why, prev ? askCount(prev) : 0), deliveredAt: now, endedAt: now,
    answer: on ? { on, what } : null, base: baseline || null,
    pre: { verdict, reason: clipReason(reason), model: model || null, at: now } };
}

/// #540 layer 3 - type the check-in, or start the existing hand-off (#340/#393) instead? Instead
/// when the pre-check said wake, the session has been idle at least bigIdleMin (waking it
/// re-writes its whole context as cache), and the hand-off rule itself offers it ([handoff] is
/// the row's handoffCandidate: big enough, at a boundary, idle, not waiting, not capped...). The
/// successor then answers from a brief, and the NEXT wake costs a small context. Never for a turn
/// an API error cut: that session needs its work continued where it stopped.
function handoffInstead({ verdict, why, idleMin, handoff, cfg }) {
  const c = cfg || checkInConfig(null);
  if (!c.handoffInstead || verdict !== 'wake' || why === 'api-error') return false;
  if (!Number.isFinite(idleMin) || idleMin < c.bigIdleMin) return false;
  return Boolean(handoff && handoff.suggest === true);
}

/// The context size (tokens) a row publishes, or null: what the ledger records beside every decision.
function ctxTokensOf(row) {
  return occupancy((row || {}).metrics);
}

/// #540 - one line for the usage ledger (~/.claude/usage-ledger.jsonl, the file claude-memory's
/// usage-monitor.js writes its 30-minute windows to; #529's panel reads it): what the check-in
/// scan decided about a session and how big its context was, so the cost of waking it is
/// weighed against what a wake taught (the check-in log's answers). The ledger's own shape: one
/// object per line with `at` (ISO) and `machine`; the session as its short id; numbers and
/// reasons only - never a prompt. decision: skipped (nothing asked), told (a card, nothing
/// typed), woken (the check-in typed), handed-off (the hand-off started instead). by: rule
/// (layer 1), precheck (layer 2) or handoff (layer 3).
const DECISIONS = Object.freeze(['skipped', 'told', 'woken', 'handed-off']);
function ledgerRecord({ now, machine, id, decision, by, why, n, idleMin, ctxTokens, verdict, reason, model, changed }) {
  return { at: new Date(now).toISOString(), machine: machine || null, event: 'check-in', decision, by: by || null,
    id: String(id || '').slice(0, 8), why: why || null, n: Number.isInteger(n) ? n : 1,
    idleMin: Number.isFinite(idleMin) ? Math.round(idleMin) : null,
    ctxK: Number.isFinite(ctxTokens) ? Math.round(ctxTokens / 1000) : null,
    ...(verdict ? { verdict } : {}), ...(reason ? { reason: clipReason(reason) } : {}), ...(model ? { model } : {}),
    ...(Array.isArray(changed) ? { changed } : {}) };
}

const isCheckInPrompt = (p) => typeof p === 'string' && p.trimStart().startsWith(TAG);

/// Fold one hook into the session's check-in record, AFTER lib/session-brief.js foldHook
/// has folded it into [entry] (same `now`), so `turnAt`/`stoppedAt`/`reported` are
/// already this hook's. DELIVERY is the agent's UserPromptSubmit carrying the tagged
/// prompt; the ANSWER is the wait it reported during that turn, read at the turn's Stop.
/// Returns the SAME entry when nothing changed.
function noteHook(entry, event, body, now) {
  const e = entry || {};
  const rec = e.checkIn;
  if (!rec || !Number.isFinite(rec.sentAt)) return e;
  const b = body && typeof body === 'object' ? body : {};
  // Only web-terminal types the tag, and every check-in starts a fresh record, so the
  // first tagged prompt after the send IS this check-in.
  if (event === 'UserPromptSubmit' && !Number.isFinite(rec.deliveredAt) && isCheckInPrompt(b.prompt)) {
    return { ...e, checkIn: { ...rec, deliveredAt: now } };
  }
  if (event === 'Stop' && Number.isFinite(rec.deliveredAt) && !Number.isFinite(rec.endedAt)
      && Number.isFinite(e.stoppedAt) && e.stoppedAt >= rec.deliveredAt && e.turnAt === rec.deliveredAt) {
    const w = e.reported && e.reported.wait;
    const answer = w && typeof w.on === 'string' && Number.isFinite(w.at) && w.at >= rec.deliveredAt
      ? { on: w.on, what: typeof w.what === 'string' ? w.what : '' } : null;
    return { ...e, checkIn: { ...rec, endedAt: now, answer } };
  }
  return e;
}

/// The record as the brief publishes it.
function publicRecord(rec) {
  if (!rec || typeof rec !== 'object' || !Number.isFinite(rec.sentAt)) return null;
  return { sentAt: rec.sentAt, idleMin: Number.isFinite(rec.idleMin) ? rec.idleMin : null,
    why: typeof rec.why === 'string' ? rec.why : null, n: askCount(rec),
    deliveredAt: Number.isFinite(rec.deliveredAt) ? rec.deliveredAt : null,
    endedAt: Number.isFinite(rec.endedAt) ? rec.endedAt : null,
    answer: rec.answer && typeof rec.answer.on === 'string' ? { on: rec.answer.on, what: rec.answer.what || '' } : null,
    // #540 - what the world looked like at the answer (checkInBlock's change gate reads it from the
    // published row), when it was last compared, and the pre-check's verdict if one decided.
    base: rec.base && typeof rec.base === 'object' ? rec.base : null,
    checkedAt: Number.isFinite(rec.checkedAt) ? rec.checkedAt : null,
    pre: rec.pre && typeof rec.pre.verdict === 'string' ? { verdict: rec.pre.verdict, reason: rec.pre.reason || '', model: rec.pre.model || null, at: Number.isFinite(rec.pre.at) ? rec.pre.at : null } : null };
}

/// What came back, as one word:
///   sent        typed, no turn has started yet
///   lost        typed, and no turn started within `deliverMs` (the submit never landed)
///   answering   its turn is running
///   interrupted its turn ended with no Stop (an Esc): no answer will come
///   done | you | external   the wait it reported in that turn
///   resumed     it reported self AND something alive can now wake it
///   stuck       it reported self again with nothing alive, or reported nothing at all
///               (but see #458 below: an external wait still standing reads external)
function outcome(rec, row, now, cfg) {
  const c = cfg || checkInConfig(null);
  // #540 - the pre-check decided nothing needed typing: the answer is no word of the session's.
  if (rec.pre && rec.pre.verdict === 'skip') return 'skipped';
  if (rec.pre && rec.pre.verdict === 'tell') return 'told';
  if (!Number.isFinite(rec.deliveredAt)) return Number.isFinite(now) && now - rec.sentAt > c.deliverMs ? 'lost' : 'sent';
  if (!Number.isFinite(rec.endedAt)) {
    // Delivered, idle again, and no Stop came: an Esc (Claude fires no hook on interrupt;
    // the worker flips it idle at once). The grace covers a Stop whose fold lands just
    // after the worker went idle.
    return row.status === 'idle' && Number.isFinite(now) && now - rec.deliveredAt > c.interruptGraceMs ? 'interrupted' : 'answering';
  }
  const on = rec.answer && rec.answer.on;
  if (on === 'done' || on === 'you' || on === 'external') return on;
  if (on === 'self') {
    const live = (Array.isArray(row.backgroundTasks) ? row.backgroundTasks : []).some((t) => t && !t.stale);
    return live ? 'resumed' : 'stuck';
  }
  // #458 - asked about an external wait and no report came: the check-in is a system turn,
  // which ends no external wait, so the wait it reported still stands and IS its state.
  // "stuck" would read "still nothing running", a self-wait's words.
  const standing = row.brief && row.brief.wait;
  if (rec.why === 'external' && standing && standing.on === 'external') return 'external';
  return 'stuck';
}

/// The `checkIn` field on a shaped session row: the last check-in and what came back,
/// while the idle period it was sent in lasts (once the session is active again it is
/// history, and the row shows the live state instead). null otherwise, and for an agent
/// that does not support check-ins. Reads ONLY published row fields.
function checkInField(row, { now, cfg, supported } = {}) {
  if (!supported) return null;
  const r = row || {};
  const b = r.brief || {};
  const rec = b.checkIn;
  if (!rec || !periodOpen(rec, b.turnAt)) return null;
  return { sentAt: rec.sentAt, idleMin: rec.idleMin, state: outcome(rec, r, now, cfg),
    answeredAt: rec.endedAt || null };
}

/// Typed but not yet started as a turn: the session still reads idle, so the other
/// writers (the hand-off scan, the restart hold) must not type behind it.
function inFlight(rec, now, cfg) {
  const c = cfg || checkInConfig(null);
  return Boolean(rec && Number.isFinite(rec.sentAt) && !Number.isFinite(rec.deliveredAt)
    && Number.isFinite(now) && now - rec.sentAt <= c.deliverMs);
}

/// Is this session worth reading a full row for? A cheap look at the raw brief entry
/// first, so the scan does not read metrics, transcripts and children for every idle
/// session every minute. Every condition here is one the full rule checks again.
/// [listed] is the worker's list row (apiError, apiErrorAt) for #461's reading, which needs no wait.
function worthReading(entry, { now, cfg, hcfg, listed } = {}) {
  const c = cfg || checkInConfig(null);
  const h = hcfg || handoffConfig(null);
  const e = entry || {};
  if (e.checkInOff) return false;
  if (periodOpen(e.checkIn, e.turnAt)) {
    // #540 - an answered check-in the world has not been compared with yet: the first look
    // records the baseline. Otherwise only the ladder's clock opens it, and a session found
    // unchanged is looked at again only every changeCheckMin.
    if (needsBaseline(e.checkIn, c, now)) return true;
    if (!repeatTimeDue(e.checkIn, now, c)) return false;
    if (Number.isFinite(e.checkIn.checkedAt) && now - e.checkIn.checkedAt < c.changeCheckMin * 60 * 1000) return false;
  }
  if (listed && apiErrorCut({ ...listed, brief: e }, now, c)) return true;
  const w = e.reported && e.reported.wait;
  const stopped = turnEndedAt(e);
  // #463 - no wait reported, by a session that has reported before: live-unreported may ask
  // it at withLiveWorkMin (whether work is listed as running is the full row's to say).
  if (!w && e.reported && Number.isFinite(e.reported.at)) {
    return stopped !== null && now - stopped >= c.withLiveWorkMin * 60 * 1000;
  }
  if (!(w && (w.on === 'self' || w.on === 'external'))) return false;
  // The earliest any reading can allow: externalMin for an external wait; for a self-wait,
  // staleSelfMin + afterMin or the #456 backstop.
  const min = w.on === 'external' ? c.externalMin : Math.min(h.staleSelfMin + c.afterMin, c.withLiveWorkMin);
  return stopped !== null && now - stopped >= min * 60 * 1000;
}

/// #463 - is a checkInBlock reason worth a line in check-in-skips.jsonl? Not the two that only
/// say "no reading yet" (`not-stale`, `recent`): every idle session with no wait that once
/// reported reaches the full rule, and logging those would be ~96 lines a day each. The rest
/// are gates that refused a session a reading may have wanted - the ones worth explaining.
function skipWorthLogging(reason) {
  return typeof reason === 'string' && reason !== 'not-stale' && reason !== 'recent';
}

/// One line of the check-in log (handoffs/check-in-log.jsonl): every check-in sent and
/// every answer, so "how many were really stuck vs done" can be measured afterwards.
function logRecord(event, id, rec, now, extra) {
  const r = rec || {};
  return { at: new Date(now).toISOString(), event, id, sentAt: r.sentAt || null, idleMin: r.idleMin || null,
    why: r.why || null, n: askCount(r), answer: (r.answer && r.answer.on) || null, ...(extra || {}) };
}

module.exports = {
  DEFAULTS, PROMPT_BYTES_MAX, DECISIONS, checkInConfig, periodOpen, askCount, repeatTimeDue, repeatPossible, repeatDue, askedThisPeriod,
  changeSignature, ciTargets, ciPart, changedParts, needsBaseline, withBaseline, fillBaseline, withChecked, skipRecord, handoffInstead, ctxTokensOf, ledgerRecord, clipReason, apiErrorCut, apiErrorOwned, idleSince, typedRecently, handoffBlock, checkInBlock, checkInReading, targetPending, checkInPrompt, startRecord,
  isCheckInPrompt, noteHook, publicRecord, outcome, checkInField, inFlight, worthReading, skipWorthLogging, logRecord,
};
