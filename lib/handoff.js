'use strict';
// --- Hand a long-running session off to a fresh one (#340) -------------------------
//
// A Claude session that has run for days carries hundreds of thousands of tokens of
// context, and every turn re-reads all of it. Measured on this fleet (the #340 issue's
// comments): multi-day sessions are ~80% of main-session spend, and above ~700k the
// agent starts losing track of what it already read (redundant re-reads 16% vs ~5%).
// #393: a 400k auto-compact window is now live on every machine, so compaction (at about
// 367k) bounds every session, and a threshold above it can never be reached - the 500k
// this rule shipped with offered nothing after 2026-10-18. Compaction fires MID-TASK,
// wherever the context happens to fill; this rule is the chance to reset first.
//
// So the reset happens at a TASK BOUNDARY: the session is idle, its own report
// says it is waiting on someone else or done, and it is big. The old session writes a
// brief and says whether anything would be lost by closing it; a successor starts from
// the brief; the old one closes only once the successor is proven up and the verdict is
// clean. Every failure leaves the old session exactly where it was.
//
// This file owns every RULE: who is a candidate, the two prompts, what the agent may
// post back, and the run's transitions and timeouts. server.js owns the I/O (the PTY
// writes, the session create/kill, the store). Pure: no I/O, every clock is `now`.

const { clip, DELIVERED_STATES } = require('./session-brief');
const { HANDOFF_PROMPT_TAG: TAG } = require('./user-turn');
const { withoutLaunchPrompt } = require('./launch-prompt');
const { isService } = require('./service-session'); // #770
const { parseModel, withModel } = require('./model-flag');
const { occupancy } = require('./context-budget');
const { handedOffTo } = require('./handed-off');

// Context OCCUPANCY (tokens) at or above which a session is offered a hand-off has no
// default here (#393): unless `config.handoff.ctxThreshold` sets one, it is the session's
// own context budget (`metrics.budget.handoffAt`, lib/context-budget.js), so it moves
// with the agent's auto-compact window instead of sitting above it.
const DEFAULTS = Object.freeze({
  // #630 - the size at which a CHILD session (one with a lead) is offered a hand-off, whatever the general
  // size is: a child's task is narrow, its brief is short, and every call re-reads the whole context. It only
  // lowers the size, never raises it, and changes no other gate (still idle, still at a boundary).
  childCtxThreshold: 200000,
  // How long the agent's turn must have been over: a session that just stopped is
  // often about to be prompted again.
  idleMin: 10,
  // A REPORTED "self" wait (the session said it would wake itself) with nothing running
  // is a promise nothing can keep; once the session has been idle this long it is stale.
  staleSelfMin: 30,
  // #610 - how long before the agent's idle compaction (metrics.budget.idleCompact) a big
  // idle session is handed off whatever it waits on itself for. The scan runs every minute
  // (autoEveryMs), and the wrap-up turn is itself an API call that restarts the agent's
  // clock, so 15 leaves room for scans that are busy elsewhere. 0 turns the window off (it is then empty).
  preCompactLeadMin: 15,
  // The old session has this long to post its brief and verdict.
  wrapTimeoutMs: 15 * 60 * 1000,
  // The successor has this long, from the first prompt being sent, to start a turn.
  successorTimeoutMs: 3 * 60 * 1000,
  // The successor's composer must come up within this (the worker's own readiness
  // fallback is 45s, so this only trips on a launch that never produced a session).
  readyTimeoutMs: 90 * 1000,
  // Once the successor is up, the old session has this long to finish its own turn
  // before the run gives up on closing it and ends `kept` (still-busy).
  closeTimeoutMs: 15 * 60 * 1000,
  // #345 - how often the server looks for a session to hand off on its own.
  autoEveryMs: 60 * 1000,
  // #685 - the model an AUTOMATIC successor starts on when its launch command names none: it takes up the
  // work at a task boundary from a brief, which is routine (Opus was the main model of 17.5% of the routine
  // classes' spend, usage report 2026-12-15). `handoff.successorModel` names another; "" or false runs the
  // command as it was (the machine's own default).
  successorModel: 'sonnet',
  // #879 - a session kept open is asked ONCE more whether it can close, this long after it was kept (recheckBlock).
  // An hour: what kept it (a child, an unpushed branch) has usually ended by then. 0 turns it off.
  recheckMin: 60,
});

// A command the model flag would push past the launch limit is left as it was: the worker refuses a longer one.
const { AUTO_COMMAND_MAX } = require('./auto-command');

/// How much an automatically started successor must GROW before it may be handed off
/// automatically again. A successor starts with a system prompt, the project files and the
/// brief (~72k measured); a threshold (or a reading) that already counts that as big would
/// hand it off again within minutes, and its successor after it, without end.
const SUCCESSOR_MIN_GROWTH_TOKENS = 50000;

/// #630 - the longest an asked hand-off waits after the turn that asked (askDue).
const ASK_SETTLE_MAX_MIN = 1;

/// Brief files older than this are removed when a new hand-off starts. The successor
/// reads its brief at once; a week covers a person going back to look at it.
const BRIEF_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/// The run's states. In flight: wrapping -> spawning -> verifying -> closing. Terminal:
/// `kept` (the successor is up, the old session stayed because its verdict said
/// something would be lost) and `failed` (with a reason; the old session is untouched).
/// A run that SUCCEEDS has no terminal state on the old entry: the session closes.
const ACTIVE_STATES = Object.freeze(['wrapping', 'spawning', 'verifying', 'closing']);
const TERMINAL_STATES = Object.freeze(['kept', 'failed']);

/// #630 - the triggers that are the automation at work: the scan's own, and a child that asked for its
/// hand-off after the server told it to. Read by the successor mark, the work-item event and the weekly count.
const AUTOMATIC_TRIGGERS = Object.freeze(['auto', 'self']);

/// The gates `force` may skip: the ones that are JUDGEMENT (long enough idle, at a
/// boundary, big enough, metrics known). Never the ones that are SAFETY: a session that
/// is mid-turn, asking a question, capped, compacting, booting or parked in a menu would
/// take the wrap-up prompt as navigation or queue it behind work in flight.
const FORCEABLE_GATES = Object.freeze(['recent', 'no-boundary', 'small', 'no-metrics']);

/// Item states that mean "this item needs nothing more from this session".
const FINISHED_ITEM_STATES = DELIVERED_STATES;

/// `liveConfig('handoff')` over the defaults. Bad values fall back to the default
/// rather than switching the rule off or making every session a candidate.
function handoffConfig(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const num = (k) => (typeof c[k] === 'number' && Number.isFinite(c[k]) && c[k] > 0 ? c[k] : DEFAULTS[k]);
  return {
    enabled: c.enabled !== false,
    // #345 - start a hand-off without a press when the rule offers one. On unless false.
    auto: c.auto !== false,
    // null = not set: the session's budget decides (handoffCandidate).
    childCtxThreshold: num('childCtxThreshold'),
    ctxThreshold: num('ctxThreshold') ?? null, idleMin: num('idleMin'), staleSelfMin: num('staleSelfMin'),
    preCompactLeadMin: c.preCompactLeadMin === 0 ? 0 : num('preCompactLeadMin'),
    recheckMin: c.recheckMin === 0 ? 0 : num('recheckMin'),
    wrapTimeoutMs: num('wrapTimeoutMs'), successorTimeoutMs: num('successorTimeoutMs'),
    readyTimeoutMs: num('readyTimeoutMs'), closeTimeoutMs: num('closeTimeoutMs'),
    autoEveryMs: num('autoEveryMs'),
    successorModel: c.successorModel === '' || c.successorModel === false ? null
      : (typeof c.successorModel === 'string' && parseModel(c.successorModel.trim()).model) || DEFAULTS.successorModel,
  };
}

/// The occupancy at which [metrics] is big enough: the explicit config, else the
/// session's published budget. null when neither is known.
function ctxThresholdFor(cfg, metrics) {
  if (cfg && Number.isFinite(cfg.ctxThreshold)) return cfg.ctxThreshold;
  const b = metrics && metrics.budget;
  return b && Number.isFinite(b.handoffAt) && b.handoffAt > 0 ? b.handoffAt : null;
}

function isActive(run) { return Boolean(run && ACTIVE_STATES.includes(run.state)); }

/// Is the work at a boundary, by the session's own report? Waiting on a third party
/// (a PR review, a CI run someone else owns) or nothing pending; or every item it names
/// needs nothing more from it.
function atBoundary(brief) {
  const b = brief || {};
  const w = b.wait;
  if (w && (w.on === 'external' || w.on === 'done')) return true;
  const items = Array.isArray(b.items) ? b.items : [];
  // #633 - `said`: a delivered item this session still calls open (fixing review comments) is not finished.
  return items.length > 0 && items.every((it) => it && FINISHED_ITEM_STATES.includes(it.said || it.state));
}

/// A REPORTED self wait (reason.source 'reported') is the session's promise to resume on
/// its own. With no live (non-stale) background task - and an armed usage cap would be
/// source 'usage-limit', never 'reported' - nothing can keep it, so once the session has
/// been idle `staleSelfMin` it is stale and counts as a task boundary. A self reason that
/// comes from a running task or an armed cap is never stale. Pure: `now` is passed in.
function isStaleSelf(row, stopped, now, c) {
  const r = row || {};
  const rs = r.reason;
  if (!rs || rs.kind !== 'self' || rs.source !== 'reported') return false;
  const live = (Array.isArray(r.backgroundTasks) ? r.backgroundTasks : []).filter((t) => t && !t.stale);
  if (live.length) return false;
  return stopped !== null && now - stopped >= c.staleSelfMin * 60 * 1000;
}

/// #610 - the live work a successor can start again from the brief: a command (a CI or PR
/// watch) and a Monitor. A child session would outlive its closed parent, unseen by the
/// successor; an async subagent's work and a pending wake-up or cron job would be lost.
const RESTARTABLE_WORK = Object.freeze(['command', 'monitor']);

/// Is every piece of this row's live work something a successor can start again (or is nothing running)?
function onlyRestartableWork(row) {
  const live = (Array.isArray(row && row.backgroundTasks) ? row.backgroundTasks : []).filter((t) => t && !t.stale);
  return live.every((t) => RESTARTABLE_WORK.includes(t.kind));
}

/// #610 - is this idle session inside the window before the agent compacts it on its own
/// (`metrics.budget.idleCompact`: big enough, idle `afterMin - preCompactLeadMin` and not yet
/// `afterMin`)? The compaction is coming whatever the session waits on, so inside the window
/// a wait on ITSELF and an unreported boundary no longer hold the hand-off back, and the size
/// bar is the compaction's own - but only while all its live work is RESTARTABLE_WORK. Past
/// `afterMin` it has compacted (the status line may still show the old size) or it will not.
/// The wrap-up verdict still keeps a session whose running job would be lost (wrapUpPrompt).
function beforeIdleCompaction(row, stopped, now, c, ctxTokens) {
  const r = row || {};
  const ic = r.metrics && r.metrics.budget && r.metrics.budget.idleCompact;
  if (!ic || stopped === null || !Number.isFinite(ctxTokens) || ctxTokens < ic.minTokens) return false;
  if (!onlyRestartableWork(r)) return false;
  const idle = now - stopped;
  return idle >= Math.max(ic.afterMin - c.preCompactLeadMin, 0) * 60 * 1000 && idle < ic.afterMin * 60 * 1000;
}

/// When the agent's latest turn ENDED, from a row's brief, or null while one runs (or
/// before any turn). Every idle clock (the hand-off's, #443's check-in) counts from here.
function turnEndedAt(brief) {
  const b = brief || {};
  return Number.isFinite(b.stoppedAt) && (!Number.isFinite(b.turnAt) || b.stoppedAt >= b.turnAt) ? b.stoppedAt : null;
}

/// The `handoff` field on a shaped session row. Reads ONLY published row fields, so the
/// two row shapers (and a peer's rows) can never disagree. null = this agent does not
/// support hand-off at all (a client offers nothing); otherwise `suggest` says whether
/// to offer it now, `why` names the first gate that said no, and `run` is the hand-off
/// in progress or its terminal outcome.
///
/// @param {object} row  { agent, status, waitingFor, compacting, agentReady, usageLimit,
///                      backgroundTasks, metrics, brief, reason, spawn }
/// @param {{now:number, cfg:object, supported:boolean, terms?:object}} opts  `supported` is the
///        registry's answer for row.agent (lib/agents.js handsOff) - asked by the caller
///        so this module stays free of the registry. #525 `terms` `{ctxThreshold, block}`: a
///        session's own terms (the supervisor's dispatcher, lib/supervisor-cases.js
///        dispatcherHandoffTerms). `block` (a gate name, or null) replaces the boundary gate:
///        the caller knows when this session's work is between items. `ctxThreshold` lowers
///        the size gate, never raises it. #630 `asked`: the session itself asked, at a step it calls
///        finished, so the JUDGEMENT gates (idle time, boundary, size) are skipped and a wait on itself
///        holds it only for work a successor cannot start again. No safety gate is skipped.
function handoffCandidate(row, { now, cfg, supported, terms = null, asked = false }) {
  if (!supported) return null;
  const r = row || {};
  const c = cfg || handoffConfig(null);
  const b = r.brief || {};
  const run = b.handoff || null;
  const ctxTokens = occupancy(r.metrics);
  let beforeCompaction = false;
  const out = (why) => ({ suggest: !why, why: why || null, ctxTokens, run, beforeCompaction });
  if (!c.enabled) return out('disabled');
  // #770: a keeper recreates a service session; a successor would be a second one. Not in FORCEABLE_GATES.
  if (isService(r)) return out('service');
  if (isActive(run)) return out('in-progress');
  if (b.hidden) return out('hidden');
  if (r.status !== 'idle') return out('not-idle');
  if (r.waitingFor) return out('waiting');
  if (r.compacting) return out('compacting');
  if (r.agentReady === false) return out('not-ready');
  if (r.usageLimit && r.usageLimit.waiting) return out('capped');
  const stopped = turnEndedAt(b);
  const staleSelf = isStaleSelf(r, stopped, now, c);
  // Not on a caller's own terms (#525's dispatcher is closed with no wrap-up, so no verdict
  // could keep a running job): the window is the general rule's.
  beforeCompaction = !terms && beforeIdleCompaction(r, stopped, now, c, ctxTokens);
  const selfOk = staleSelf || beforeCompaction || (asked && onlyRestartableWork(r));
  if (r.reason && (r.reason.kind === 'menu' || r.reason.kind === 'you' || (r.reason.kind === 'self' && !selfOk))) return out(`reason-${r.reason.kind}`);
  if (asked) return out(null);
  if (stopped === null || now - stopped < c.idleMin * 60 * 1000) return out('recent');
  if (terms) { if (terms.block) return out(terms.block); } else if (!staleSelf && !beforeCompaction && !atBoundary(b)) return out('no-boundary');
  const own = terms && Number.isFinite(terms.ctxThreshold) && terms.ctxThreshold > 0 ? terms.ctxThreshold : null;
  const general = sizeThresholdFor(c, r);
  const threshold = own === null ? general : general === null ? own : Math.min(own, general);
  if (ctxTokens === null || threshold === null) return out('no-metrics');
  if (ctxTokens < threshold && !beforeCompaction) return out('small');
  return out(null);
}

/// The size at which [row] ({metrics, spawn}) is big enough: the general one (ctxThresholdFor), or a
/// CHILD's own when that is smaller (#630). null when neither is known.
function sizeThresholdFor(cfg, row) {
  const r = row || {};
  const general = ctxThresholdFor(cfg, r.metrics);
  if (!(r.spawn && r.spawn.parentId && cfg && Number.isFinite(cfg.childCtxThreshold))) return general;
  return general === null ? cfg.childCtxThreshold : Math.min(general, cfg.childCtxThreshold);
}

// --- #630 A big child hands itself off ----------------------------------------------------
// The scan only reaches a session that is IDLE at a boundary, and a child on one long task is
// neither until it is done. So a child past the child size is told ONCE, in the answer to one of
// its own tool hooks (it is mid-turn), to ask at its next finished step; it asks
// (scripts/wt-handoff.js ask), and the ORDINARY hand-off starts when that turn ends. The child
// picks the step, so nothing is ever typed into a task.

/// What stands in the way of both the note and the ask, beyond each one's own gate. Each of the three
/// may be a function: it is then asked only when it is reached (the note is judged on every tool hook).
function askGates(entry, cfg, { dispatcher = false, service = false, hold = false, frozen = false }) {
  const is = (v) => (typeof v === 'function' ? v() : v);
  // The scan's own "no": the off switches, a run in flight or ended, a person's Cancel or Dismiss.
  const no = autoBlock(entry, cfg, {});
  if (no) return no;
  if (is(dispatcher)) return 'dispatcher';
  if (is(service)) return 'service'; // #770
  if (is(hold)) return 'restart-hold';
  return is(frozen) ? 'usage-freeze' : null;
}

/// Why NOT to put the note on this hook, or null. Size and agent are the caller's: each costs a read.
/// `body` is the hook's: `agent_id` marks a subagent's tool call (#61), which is not the session's step.
function selfNoteBlock(entry, cfg, { body = null, parentId = null, ...gates } = {}) {
  if (body && body.agent_id) return 'subagent';
  if (!parentId) return 'no-lead';
  const e = entry || {};
  if (e.selfHandoffNote) return 'sent';
  if (e.hidden) return 'hidden';
  return askGates(e, cfg, gates);
}

/// The successor of an automatic hand-off: its size when FIRST seen on a tool hook. Not noteStartSize's
/// (the end of its first turn): a child's first turn can be the whole long task. Returns [entry] itself
/// when there is nothing to record.
function noteFirstSize(entry, ctxTokens) {
  const a = entry && entry.autoSuccessor;
  if (!a || Number.isFinite(a.firstTokens) || !(Number.isFinite(ctxTokens) && ctxTokens > 0)) return entry;
  return { ...entry, autoSuccessor: { ...a, firstTokens: ctxTokens } };
}

/// Is the session big enough for the note: the child size, and for the successor of an automatic hand-off
/// also SUCCESSOR_MIN_GROWTH_TOKENS past its first reading (never past its budget's own hand-off point),
/// or one that starts near the size would hand off again at once, and its successor after it. This is
/// the growth check for an asked hand-off: autoBlock's is not asked again at its start.
function selfNoteSizeDue(entry, ctxTokens, { threshold = null, handoffAt = null } = {}) {
  if (!Number.isFinite(ctxTokens) || !Number.isFinite(threshold) || ctxTokens < threshold) return false;
  const a = entry && entry.autoSuccessor;
  if (!a) return true;
  if (!Number.isFinite(a.firstTokens)) return false;
  return ctxTokens >= Math.min(a.firstTokens + SUCCESSOR_MIN_GROWTH_TOKENS, Number.isFinite(handoffAt) && handoffAt > 0 ? handoffAt : Infinity);
}

/// The note. Claude reads it as hook context, so it says it is automatic.
function selfHandoffNote({ threshold, scriptPath }) {
  const s = String(scriptPath).replace(/\\/g, '/');
  return [
    `[web-terminal: automatic note, sent once] This session's context is past ${Math.round(threshold / 1000)}k tokens, and every call re-reads all of it.`,
    'Do not stop mid-task. At your next finished step (work committed or saved, no question open to anyone, nothing running that a fresh session could not start again)',
    `run: node "${s}" ask`,
    'and then end your turn. web-terminal will ask you for a brief and start a fresh session that carries on from it.',
    'If your whole task is nearly done, finish it instead.',
  ].join(' ');
}

/// Why the session's ask is refused, or null. Only a session that was told may ask.
function askBlock(entry, cfg, gates = {}) {
  if (!(entry && entry.selfHandoffNote)) return 'not-asked';
  return askGates(entry, cfg, gates);
}

/// A recorded ask (`entry.handoffAsk`) follows the session's hooks: the Stop that ends the turn it was
/// made in makes it DUE; a new turn drops it (someone or something has more for the session, and it asks
/// again at its next finished step). While the asking turn runs, only the TOLD conversation's hooks count (a
/// nested `claude -p` inherits the hook variables); once it is over any prompt drops the ask, since after
/// /clear or a relaunch the session speaks with a new id. Returns [entry] itself when nothing changes.
function noteAskHook(entry, event, body, now) {
  const a = entry && entry.handoffAsk;
  if (!a) return entry;
  const told = entry.selfHandoffNote && entry.selfHandoffNote.conversation;
  const own = !(told && body && body.session_id && body.session_id !== told);
  if (event === 'UserPromptSubmit' && (own || Number.isFinite(a.endedAt))) {
    const { handoffAsk, ...rest } = entry;
    return rest;
  }
  if (!own || event !== 'Stop' || Number.isFinite(a.endedAt)) return entry;
  return { ...entry, handoffAsk: { ...a, endedAt: now } };
}

/// Has the turn that asked been over for a moment, with no turn since? An asked hand-off skips the idle
/// minutes every other session is held for; this short settle (a minute, less where `idleMin` is) leaves
/// room for another Stop hook that holds the turn open.
function askDue(entry, now, cfg) {
  const ended = entry && entry.handoffAsk ? entry.handoffAsk.endedAt : null;
  if (!Number.isFinite(ended)) return false;
  const c = cfg || handoffConfig(null);
  return now - ended >= Math.min(c.idleMin, ASK_SETTLE_MAX_MIN) * 60 * 1000;
}

/// Why the server may NOT start a hand-off on its own for this session (#345), or null.
/// Whether one is OFFERED is handoffCandidate's; this is whether nobody already said no.
/// A person's Cancel or Dismiss (`handoffDeclinedAt`), and a run that ended kept or
/// failed, stand until a person TYPES into the session again (`prompt.at`; a task
/// notification is not a person). Without that, a wrap-up that fails would be retried
/// every ten minutes forever, and a session kept for unsaved work would grow a new
/// successor on every retry.
/// And never while someone is at the keyboard: keystrokes reach the PTY with no hook, so a
/// half-typed prompt is invisible to every other gate, and the wrap-up typed onto the same
/// line would be submitted WITH it. [inputAt] is the last keystroke any client sent
/// (server.js; in memory, so unknown after a reload, when the hook gates still hold).
/// [ctxTokens], when known, is judged against the size an automatic successor started with
/// (noteStartSize): `not-grown`. It never holds a session past [handoffAt], its budget's own
/// hand-off point: start + growth could otherwise sit above the compaction point and never be
/// reached.
/// @param {object} entry  the session's raw brief entry (server.js briefStore)
function autoBlock(entry, cfg, { now, inputAt, draft = false, ctxTokens = null, handoffAt = null } = {}) {
  const c = cfg || handoffConfig(null);
  if (!c.enabled || !c.auto) return 'auto-off';
  const e = entry || {};
  const run = e.handoff || null;
  if (isActive(run)) return 'in-progress';
  if (Number.isFinite(inputAt) && Number.isFinite(now) && now - inputAt < c.idleMin * 60 * 1000) return 'typing';
  // #479 - the wrap-up prompt's CR would submit a person's unsent draft with it.
  if (draft) return 'draft';
  if (declinedStanding(e)) return 'declined';
  if (run && TERMINAL_STATES.includes(run.state) && standsUntilTyped(e, run.at)) return 'tried';
  const base = e.autoSuccessor ? e.autoSuccessor.startTokens : null;
  if (Number.isFinite(base) && Number.isFinite(ctxTokens)) {
    const need = Math.min(base + SUCCESSOR_MIN_GROWTH_TOKENS, Number.isFinite(handoffAt) && handoffAt > 0 ? handoffAt : Infinity);
    if (ctxTokens < need) return 'not-grown';
  }
  return null;
}

/// An automatic successor's brief entry with the size it STARTED with: the first reading
/// above zero at a Stop (the end of its first turn), or else at the automatic start itself (the
/// status push can trail an idle successor's Stop). The caller picks the moment; the first one
/// recorded stays. Returns [entry] itself when there is nothing to record.
function noteStartSize(entry, ctxTokens) {
  const a = entry && entry.autoSuccessor;
  if (!a || Number.isFinite(a.startTokens) || !(Number.isFinite(ctxTokens) && ctxTokens > 0)) return entry;
  return { ...entry, autoSuccessor: { ...a, startTokens: ctxTokens } };
}

/// Does a mark set at [t] still stand on brief entry [e]: set, and no person TYPED since?
function standsUntilTyped(e, t) {
  const typedAt = e && e.prompt && Number.isFinite(e.prompt.at) ? e.prompt.at : null;
  return Number.isFinite(t) && !(typedAt !== null && typedAt > t);
}

/// Does a person's Cancel or Dismiss of a hand-off still stand (autoBlock 'declined')?
/// #470 - the supervisor's replacement honours it too.
function declinedStanding(entry) {
  return standsUntilTyped(entry || {}, (entry || {}).handoffDeclinedAt);
}

/// One line of the hand-off log (#345): every start and every outcome, so automatic
/// hand-offs can be judged afterwards (and the feature reverted if they are bad).
/// `event` is started | closed | kept | failed | cancelled | dismissed | exited.
function logRecord(event, id, run, now, extra) {
  const r = run || {};
  return {
    at: new Date(now).toISOString(), event, id,
    trigger: r.trigger || null,
    ...(extra || {}),
    state: r.state || null, reason: r.reason || null,
    verdict: r.verdict || null, successorId: r.successorId || null, successorName: r.successorName || null,
    briefFile: r.briefFile || null,
    tookMs: Number.isFinite(r.startedAt) ? now - r.startedAt : null,
  };
}

/// The hand-off brief's file. Named by the server, never by the agent, so a post cannot
/// point the successor at an arbitrary path. One per old session id (a UUID).
function briefFileName(oldId) {
  return `handoff-${oldId}.md`;
}

/// The prompt typed into the OLD session. Single line on purpose: one frame, the text a
/// bracketed paste for Claude (#626, lib/submit-frames.js typedPromptFrame), then the CR.
/// GitHub comments need the owner's approval of the draft, so the wrap-up never posts
/// one: the brief file and the dashboard report carry the state instead.
function wrapUpPrompt({ briefFile, scriptPath }) {
  const s = String(scriptPath).replace(/\\/g, '/');
  return [
    `${TAG} This session is being handed off to a fresh session to save context.`,
    'Do not start new work. Do these four steps, then stop:',
    '(1) Bring the tracker up to date for every work item you are on. Azure DevOps: the usual short comment and notes attachment.',
    'GitHub issues: post NO comment (comments need approval); the brief is enough.',
    `(2) Write a self-contained brief for your successor to ${briefFile} - the goal, where things stand, the exact next steps,`,
    'branches, PRs and worktrees involved, what you are waiting on and how to check it, and the key files. Your successor has none of your context.',
    '(3) Check whether anything would be lost if this session closed now: uncommitted or unpushed changes, a worktree, or a background job only you know about.',
    'A background command or monitor still running stops when this session closes: say in the brief how to start it again; canClose false only if that would lose work (a long build or test run).',
    'A subagent, child session, wake-up or cron job still running is lost or orphaned when this session closes: canClose false.',
    `(4) Post your verdict to node "${s}" exactly as you send a dashboard report (the JSON in a quoted heredoc on stdin):`,
    '{"canClose": true, "why": "one line"} - canClose false if anything would be lost, and say what in why.',
  ].join(' ');
}

/// The first prompt typed into the SUCCESSOR, once its composer is up.
function successorPrompt({ briefFile, oldName }) {
  const n = clip(oldName || 'the previous session', 80).replace(/"/g, "'");
  return `${TAG} You continue the work of the session "${n}", which was handed off to save context. `
    + `Read the brief at ${briefFile} first and carry on from it: it says what is done, what is next, and what to wait on. `
    + 'Then report your work items to the dashboard as usual.';
}

const _escRe = (f) => f.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/// The command that starts a FRESH conversation from a session's launch command: every
/// flag that would put it back on an existing conversation is removed. WHICH flags those
/// are is the agent's, declared in the registry (lib/agents.js `handoff.resumeFlags`):
/// `withValue` take an id (`--resume <id>`, `--resume=<id>`), `bare` take none. null when
/// the result does not launch the agent at all (the caller then tries the default
/// command), or when the agent declares no flags (nothing to say what is safe to keep).
/// #360: the OLD session's launch prompt goes too (`grammar` is the registry's
/// `launchGrammar`) - the successor's task is the brief, not the one the old session
/// was started with and has long since worked on.
function freshLaunchCommand(autoCommand, launches, policy, grammar) {
  if (typeof autoCommand !== 'string' || !autoCommand.trim()) return null;
  const flags = policy && policy.resumeFlags;
  if (!flags) return null;
  let cmd = withoutLaunchPrompt(autoCommand, grammar, launches);
  for (const f of flags.withValue || []) {
    cmd = cmd.replace(new RegExp(`\\s+${_escRe(f)}(?=[\\s=]|$)(?:[\\s=]+(?!-)\\S+)?`, 'g'), '');
  }
  for (const f of flags.bare || []) cmd = cmd.replace(new RegExp(`\\s+${_escRe(f)}(?=\\s|$)`, 'g'), '');
  cmd = cmd.replace(/\s+/g, ' ').trim();
  return cmd && launches(cmd) ? cmd : null;
}

/// #685 - the command an AUTOMATIC successor runs: [fresh] on `cfg.successorModel`, unless the command names a
/// model already (its own choice wins), the successor resumes its conversation (`resumed`: a dead agent's
/// replacement keeps the conversation's model) or a person pressed Hand off (the session is theirs and so is
/// its model: only the server's own and the session's own hand-offs, AUTOMATIC_TRIGGERS, are routine). A command
/// with no claude call, or one the flag would push past the launch limit, runs as it was.
function successorCommand(fresh, { trigger, resumed = false, cfg } = {}) {
  const model = cfg && cfg.successorModel;
  if (!model || resumed || !AUTOMATIC_TRIGGERS.includes(trigger)) return fresh;
  const placed = withModel(fresh, model);
  return placed.length <= AUTO_COMMAND_MAX ? placed : fresh;
}

/// The successor's name. A second hand-off of "x (2)" names "x (3)", not "x (2) (2)".
function successorName(oldName) {
  const n = typeof oldName === 'string' && oldName.trim() ? oldName.trim() : 'Session';
  const m = n.match(/^(.*) \((\d+)\)$/);
  return clip(m ? `${m[1]} (${Number(m[2]) + 1})` : `${n} (2)`, 100);
}

/// What the old session posts through scripts/wt-handoff.js. Returns `{verdict}` or an
/// `{error}` written for the AGENT to read and fix.
function validateHandoffReport(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'body must be a JSON object like {"canClose": true, "why": "one line"}' };
  if (typeof body.canClose !== 'boolean') return { error: '"canClose" must be true or false' };
  const why = clip(body.why, 200);
  if (!body.canClose && !why) return { error: 'canClose is false: say in "why" what would be lost' };
  return { verdict: { canClose: body.canClose, why: why || null } };
}

/// A new run, persisted on the old session's brief entry.
/// `trigger` (#345) says who started it: auto (the server), manual (a press), forced,
/// supervisor (#470: a replacement, lib/replacement.js).
function startRun(now, briefFile, trigger) {
  return { state: 'wrapping', startedAt: now, at: now, reason: null, briefFile, verdict: null,
    verdictAt: null, successorId: null, successorName: null, sentAt: null,
    trigger: [...AUTOMATIC_TRIGGERS, 'manual', 'forced', 'supervisor'].includes(trigger) ? trigger : 'manual' };
}

/// Is [cur] still the run [expected] was read as - same run (start time), same state?
/// The server writes a run only when this holds, so a Cancel (or a new run) that landed
/// while it awaited the worker always wins over its stale view.
function sameRun(cur, expected) {
  // #879 - and the same verdict: an answered recheck is still `closing`.
  return Boolean(cur && expected && cur.startedAt === expected.startedAt && cur.state === expected.state
    && (cur.verdictAt || null) === (expected.verdictAt || null));
}

// --- #879 A kept session is asked once more ------------------------------------------------
// `kept` was final: a session that stayed open because a child still ran stayed for good after the child
// ended, and three generations of one job piled up side by side. The server cannot judge "would anything be
// lost" itself (the reason is the agent's prose), so once nothing runs under the session any more it asks the
// agent the same question ONCE more. The run goes back to `closing` with `recheckAt` set, and the ordinary
// close rules (closeDecision) end it; a second "no" is final, and closing it is then the owner's call.

/// The reasons that can pass by themselves. `in-use` is not one: a person worked on in it, so it is theirs.
const RECHECK_REASONS = Object.freeze(['unsaved-work', 'still-busy']);

/// Has the agent not yet answered the second question?
function awaitsRecheck(run) {
  return Boolean(run && run.state === 'closing' && Number.isFinite(run.recheckAt)
    && !(Number.isFinite(run.verdictAt) && run.verdictAt >= run.recheckAt));
}

/// What still holds a kept session, or null: read before it is asked AND again before it is closed. [f] are the
/// server's facts: `successorLive`, `children` (does a live child session of it, or of one it replaced, run
/// here), `work` (its running work, null = could not tell), `waitsOnOwner`, `viewers`, `typing`, `draft`,
/// `agentGone`. Everything unknown holds it.
function keptHold(f) {
  if (f.successorLive !== true) return 'successor-gone';
  if (f.children !== false) return 'live-child';
  if (!Array.isArray(f.work)) return 'work-unknown';
  if (f.work.length) return 'live-work';
  if (f.waitsOnOwner !== false) return 'open-asks';
  if (f.viewers !== 0) return 'viewer';
  if (f.typing !== false) return 'typing';
  if (f.draft !== false) return 'draft';
  if (f.agentGone !== false) return 'agent-gone';
  return null;
}

/// Why a kept session is NOT asked again now, or null. The entry alone answers the first gates ([facts] null, the
/// scan's cheap look); then keptHold, and `facts.gate`: what stands in the way of typing into it now
/// (handoffCandidate `asked`), null for nothing.
function recheckBlock(entry, facts, now, cfg) {
  const c = cfg || handoffConfig(null);
  const run = entry && entry.handoff;
  if (!c.enabled || !c.auto || !c.recheckMin) return 'off';
  // handedOffTo: ended `kept` with a successor, and no turn begun since (that one is at work, not a leftover).
  if (!handedOffTo(entry) || run.dead === true || !RECHECK_REASONS.includes(run.reason)) return 'not-kept';
  if (Number.isFinite(run.recheckAt)) return 'asked';
  if (now - run.at < c.recheckMin * 60 * 1000) return 'recent';
  if (!facts) return null;
  return keptHold(facts) || (facts.gate === null ? null : facts.gate || 'gate-unknown');
}

/// The last look before a recheck's "yes" closes the session (closeDecision already said kill): the same facts,
/// read again, and `personAt`, the last time a person typed or prompted there. The brief was written long ago, so
/// whatever a person put in since the question is known to nobody else. `why` says which fact kept it.
function recheckClose(run, facts, now, cfg) {
  const c = cfg || handoffConfig(null);
  if (Number.isFinite(facts.personAt) && facts.personAt > run.recheckAt) return { action: 'keep', reason: 'in-use', why: 'typed' };
  const why = keptHold(facts);
  if (!why) return { action: 'kill' };
  if (why === 'work-unknown' && now - run.at <= c.closeTimeoutMs) return { action: 'wait' };
  return { action: 'keep', reason: ['viewer', 'typing', 'draft'].includes(why) ? 'in-use' : 'unsaved-work', why };
}

/// Where a recheck ends when it is kept. A question the worker link refused was perhaps never typed, and nobody
/// answered it: it may be asked again.
function endRecheck(run, reason, now) {
  const next = transition(run, 'kept', now, { reason });
  if (run.typed === false && awaitsRecheck(run)) { delete next.recheckAt; delete next.typed; }
  return next;
}

/// The run while the second question is open. The first verdict stays on it until a new one replaces it, so an
/// unanswered question ends exactly as the run stood before.
function startRecheck(run, now) {
  return transition(run, 'closing', now, { recheckAt: now });
}

/// The second question. One line, like every prompt the server types.
function recheckPrompt({ run, scriptPath }) {
  const s = String(scriptPath).replace(/\\/g, '/');
  const quoted = (t, n) => `"${clip(t, n).replace(/"/g, "'")}"`;
  const why = run.verdict && run.verdict.canClose === false ? run.verdict.why : null;
  return [
    `${TAG} Your work continues in the session ${quoted(run.successorName || run.successorId, 80)}. This one stayed open`
      + (why ? ` because you said: ${quoted(why, 200)}.` : ' because its last turn had not ended.'),
    'No child session on this machine and no background job is seen under it now. Start no new work. Check once more whether anything would be lost if it closed now:',
    'uncommitted or unpushed changes, a worktree or a fact only you know about and your successor does not, a child session you started on another machine that still runs.',
    `Then post your verdict to node "${s}" (the JSON in a quoted heredoc on stdin) and stop:`,
    '{"canClose": true, "why": "one line"} - canClose false if anything would still be lost, and say what in why.',
  ].join(' ');
}

/// What `closing` does now, from the OLD session's live state. The verdict is posted from
/// INSIDE the wrap-up turn, so "the successor is up" alone would kill a session mid-turn.
///   keep  the verdict said something would be lost (unsaved-work); someone prompted it or
///         typed into it after the verdict (in-use: `old.inputAt` is the last keystroke); it
///         never finished its turn in time (still-busy); or (#470) a DEAD agent's run found
///         an agent running there again (agent-back: someone restarted it)
///   kill  its own turn is over and nothing new started since the verdict; or (#470) the
///         run replaces a DEAD agent (`run.dead`) and it is still gone (`old.agentGone`): a
///         turn the crash cut never ends, and the PTY holds only a shell. A dead run is
///         killed ONLY that way: idle with its turn over says nothing about a restarted agent
///   wait  otherwise (a dead run whose agent cannot be read now waits)
/// #879 - a run asked a second time waits for that answer; with none in `wrapTimeoutMs` it is kept for the reason it was kept before.
function closeDecision(run, old, now, cfg) {
  const c = cfg || handoffConfig(null);
  const o = old || {};
  if (awaitsRecheck(run)) return now - run.recheckAt > c.wrapTimeoutMs ? { action: 'keep', reason: run.reason || 'unsaved-work' } : { action: 'wait' };
  if (!(run && run.verdict && run.verdict.canClose)) return { action: 'keep', reason: 'unsaved-work' };
  const after = (t) => Number.isFinite(t) && Number.isFinite(run.verdictAt) && t > run.verdictAt;
  if (after(o.turnAt) || after(o.inputAt)) return { action: 'keep', reason: 'in-use' };
  if (run.dead === true) {
    if (o.agentGone === true) return { action: 'kill' };
    if (o.agentRunning === true) return { action: 'keep', reason: 'agent-back' };
    if (now - run.at > c.closeTimeoutMs) return { action: 'keep', reason: 'still-busy' };
    return { action: 'wait' };
  }
  const turnOver = !Number.isFinite(o.turnAt) || (Number.isFinite(o.stoppedAt) && o.stoppedAt >= o.turnAt);
  if (o.status === 'idle' && turnOver) return { action: 'kill' };
  if (now - run.at > c.closeTimeoutMs) return { action: 'keep', reason: 'still-busy' };
  return { action: 'wait' };
}

function transition(run, state, now, extra) {
  return { ...run, ...(extra || {}), state, at: now };
}

function fail(run, reason, now) {
  return transition(run, 'failed', now, { reason });
}

/// The timeout a run has overrun, or null. Wrapping is measured from the start;
/// spawning from when it began (a successor that never shows a composer); verifying
/// from the moment the first prompt was sent.
function overrun(run, now, cfg) {
  const c = cfg || handoffConfig(null);
  if (!run) return null;
  if (run.state === 'wrapping' && now - run.startedAt > c.wrapTimeoutMs) return 'no-brief';
  if (run.state === 'spawning' && now - run.at > c.readyTimeoutMs) return 'successor-not-ready';
  if (run.state === 'verifying' && now - (run.sentAt || run.at) > c.successorTimeoutMs) return 'successor-not-up';
  return null;
}

/// The run as published on the wire.
function publicRun(run) {
  if (!run || typeof run !== 'object') return null;
  const { state, reason, startedAt, at, successorId, successorName: sName, verdict, trigger } = run;
  return { state, reason: reason || null, startedAt: startedAt || null, at: at || null, trigger: trigger || null,
    successorId: successorId || null, successorName: sName || null,
    // #763 - when it wrote its brief: a turn after that is news to its successor (lib/handed-off.js).
    verdictAt: run.verdictAt || null,
    keptBecause: verdict && verdict.canClose === false ? verdict.why : null,
    // #443 - false when the worker link refused the wrap-up (nothing typed); the check-in
    // gate reads it from this row, so it must survive the shaping. null = typed or unknown.
    typed: run.typed === false ? false : null };
}

module.exports = {
  DEFAULTS, BRIEF_TTL_MS, ACTIVE_STATES, TERMINAL_STATES, FINISHED_ITEM_STATES, FORCEABLE_GATES,
  handoffConfig, successorCommand, isStaleSelf, turnEndedAt, occupancy, ctxThresholdFor, sizeThresholdFor, AUTOMATIC_TRIGGERS, selfNoteBlock, selfHandoffNote, selfNoteSizeDue, noteFirstSize, askBlock, noteAskHook, askDue, isActive, atBoundary, handoffCandidate, autoBlock, logRecord,
  briefFileName, wrapUpPrompt, successorPrompt, freshLaunchCommand, successorName,
  SUCCESSOR_MIN_GROWTH_TOKENS, noteStartSize,
  RECHECK_REASONS, awaitsRecheck, recheckBlock, recheckClose, endRecheck, startRecheck, recheckPrompt,
  validateHandoffReport, startRun, sameRun, closeDecision, declinedStanding, transition, fail, overrun, publicRun,
};
