'use strict';
// --- Wake-ups by cause (#680) --------------------------------------------------------------
//
// A wake-up is the first main-session model call after more than an hour without one (lib/usage-weights.js
// `WAKE_IDLE_MS`); its cost is that call's cache write. This file is the ONE owner of three more facts about it:
//
//   1. its CAUSE: what prompted the call. A person's typed prompt is `human`; anything else is automatic, and
//      says which automation it was. The tags web-terminal's own prompts open with are lib/user-turn.js's (the owner
//      of what a user turn IS); nothing here repeats them.
//   2. whether it was WORTH it: did the woken turn change anything in the world beyond looking and reporting.
//   3. the IDLE TIME before it, in bands.
//
// Pure: strings and numbers in, strings and numbers out. What is KEPT of a wake-up is counts only (lib/usage-session.js
// puts them into the session record as `wakes.by`); no prompt text, no command, no path leaves this file.

const {
  classifyUserTurn, USER_KINDS, TASK_NOTIFICATION_OPEN,
  HANDOFF_PROMPT_TAG, MAINTENANCE_PROMPT_TAG, CHECKIN_PROMPT_TAG, SUPERVISOR_PROMPT_TAG, DUET_PROMPT_TAG, DUET_ASK_PROMPT_TAG, DUET_ANSWER_PROMPT_TAG, USAGE_FREEZE_PROMPT_TAG,
} = require('./user-turn');
const { WAKE_IDLE_MS, promptClass, stripLeadingReminder } = require('./usage-weights');

/** The causes of a wake-up, in the order a report lists ties. `auto: false` is the one a person typed. */
const WAKE_CAUSES = Object.freeze([
  { id: 'human', label: 'you typed a prompt', plain: 'prompts you typed', auto: false },
  { id: 'check-in', label: 'a check-in asked the idle session', plain: 'check-ins', auto: true },
  { id: 'task-notification', label: 'a background task finished', plain: 'finished background tasks', auto: true },
  { id: 'supervisor', label: 'the supervisor prompted it', plain: 'the supervisor', auto: true },
  { id: 'restart', label: 'a restart hold asked it', plain: 'restart holds', auto: true },
  { id: 'hand-off', label: 'an automatic hand-off', plain: 'automatic hand-offs', auto: true },
  { id: 'usage-freeze', label: 'a usage-freeze notice', plain: 'usage-freeze notices', auto: true },
  { id: 'message', label: 'a message from another session', plain: 'messages from other sessions', auto: true },
  { id: 'scheduled', label: 'a scheduled wake-up (loop, cron)', plain: 'scheduled wake-ups', auto: true },
  { id: 'other', label: 'another automation (a script, a review, a pipeline check)', plain: 'other automation', auto: true },
]);
const CAUSE_IDS = new Set(WAKE_CAUSES.map((c) => c.id));
const isAutoCause = (id) => id !== 'human' && CAUSE_IDS.has(id);
/** The label a record without a cause map gets for its automatic wake-ups (an older server wrote it). */
const NOT_RECORDED = Object.freeze({ id: 'not-recorded', label: 'cause not recorded (an older server wrote it)', plain: 'wake-ups from records that do not say why', auto: true });

/** The tag each of web-terminal's own prompts opens with, and the cause it gives. */
const TAG_CAUSES = Object.freeze([
  [DUET_ANSWER_PROMPT_TAG, 'message'], // first: it opens with the supervisor's tag
  [CHECKIN_PROMPT_TAG, 'check-in'], [SUPERVISOR_PROMPT_TAG, 'supervisor'], [HANDOFF_PROMPT_TAG, 'hand-off'],
  [MAINTENANCE_PROMPT_TAG, 'restart'], [USAGE_FREEZE_PROMPT_TAG, 'usage-freeze'], [DUET_PROMPT_TAG, 'message'], [DUET_ASK_PROMPT_TAG, 'message'],
]);

/** Did the harness fire this user line on a schedule (ScheduleWakeup, /loop, cron)? Its TEXT is the loop's own prompt, which
 *  nothing tells from a typed one, so this reads the line's own fields: `turnOrigin: 'scheduled'`, and the `wakeupSource` /
 *  `scheduledTaskId` a scheduled line carries. These three are the only fields read beyond lib/user-turn.js. */
const isScheduledLine = (o) => Boolean(o && typeof o === 'object' && (o.turnOrigin === 'scheduled' || o.wakeupSource || o.scheduledTaskId));

/** What prompted a model call: one of WAKE_CAUSES' ids, or `null` for a user line that is no prompt (a local command's echo).
 *  [text] is the user turn's text, [line] its parsed transcript line (for the scheduled fields).
 *
 *  `human` is the default, and it is the safe side: a typed prompt is NEVER automatic. Every automatic cause is a prefix match on
 *  the turn's OPENING (the tag, the notification, the peer's wrapper), so a person's sentence that merely quotes one mid-text
 *  stays human. Known limit: a prompt another session typed through the API without a tag (a lead's "From your parent (...):")
 *  has nothing to tell it from a person's, and reads as `human`. */
function wakeCause(text, line) {
  if (isScheduledLine(line)) return 'scheduled';
  const body = stripLeadingReminder(text);
  if (/^<local-command/.test(body)) return null;
  if (body.startsWith(TASK_NOTIFICATION_OPEN)) return 'task-notification';
  const turn = classifyUserTurn(body);
  if (turn.kind === USER_KINDS.TEAMMATE) return 'message';
  for (const [tag, cause] of TAG_CAUSES) if (body.startsWith(tag)) return cause;
  if (turn.kind === USER_KINDS.SYSTEM) return 'other';
  // The older automation prefixes the usage ledger already names (a review, a pipeline check, a mission-control line); a typed
  // slash command is the person's own turn.
  const cls = promptClass(body);
  if (cls === 'duet-start') return 'message'; // #1021
  return cls === 'human' || cls === 'slash' ? 'human' : 'other';
}

/** The idle bands before a wake-up, `[id, label, up to and including]`. Each upper edge belongs to its own band; a gap of
 *  exactly an hour is not a wake-up at all (the rule is "more than"). */
const IDLE_BANDS = Object.freeze([
  ['1-1.5h', '1-1.5 h', 90 * 60e3],
  ['1.5-3h', '1.5-3 h', 180 * 60e3],
  ['3-8h', '3-8 h', 480 * 60e3],
  ['over8h', 'over 8 h', Infinity],
]);
/** The band index (0..3) of an idle gap in ms, or -1 when it is not long enough to be a wake-up. */
function idleBand(ms) {
  if (!(ms > WAKE_IDLE_MS)) return -1;
  return IDLE_BANDS.findIndex(([, , max]) => ms <= max);
}

// --- worth it ---------------------------------------------------------------------------------
// The predicate, stated once. A woken turn CHANGED NOTHING when, leaving out the session's own reports back to web-terminal,
//   it made at most MAX_LOOKS main-thread tool calls AND none of them is a write-kind tool.
// It judges by the tool's NAME and a count - it never reads a shell command's meaning - so a Bash call that changes something
// (a commit, a DELETE) counts as a look, and a turn that read a lot to answer "still waiting" counts as work. Both are known;
// the PR records how often the predicate agreed with a reading of real wake-ups.
const MAX_LOOKS = 3;
/** Tools whose use changes something (a file, a session, a schedule, a task), whatever their arguments. */
const WRITE_TOOLS = new Set(['Edit', 'Write', 'NotebookEdit', 'Agent', 'TaskStop', 'ScheduleWakeup', 'Monitor', 'CronCreate']);
/** A shell command that is the session reporting back to web-terminal: the dashboard report, or the answer to a restart hold. */
const REPORT_RE = /wt-report\.js|wt-maintenance\.js\s+answer/;

/** What a tool call is for the predicate: `report` (not counted), `write`, or `look`. */
function callKind(name, input) {
  if (WRITE_TOOLS.has(name)) return 'write';
  if ((name === 'Bash' || name === 'PowerShell') && input && typeof input.command === 'string' && REPORT_RE.test(input.command)) return 'report';
  return 'look';
}

/** @param {{tools: number, writes: number}} turn  the woken turn's counted calls (reports left out) */
const changedNothing = (turn) => turn.writes === 0 && turn.tools <= MAX_LOOKS;

// --- the report's tally -----------------------------------------------------------------------------
const emptyBy = () => ({ n: 0, units: 0, nothing: 0, tools: 0, idle: [0, 0, 0, 0] });
const R1 = (x) => Math.round(x * 10) / 10;

/** Adds up the wake-ups of the session records a report covers. [scale] is the share of a record inside the window. */
function createWakeTally() {
  const rows = new Map(WAKE_CAUSES.map((c) => [c.id, emptyBy()]));
  const unrecorded = emptyBy();
  return {
    /** @param {object|undefined} wakes a record's `wakes`  @param {number} f the share of the record inside the window */
    add(wakes, f) {
      const w = wakes || {};
      const by = w.by && typeof w.by === 'object' ? w.by : null;
      if (by) {
        for (const [id, v] of Object.entries(by)) {
          if (!v || typeof v !== 'object') continue;
          const r = rows.get(CAUSE_IDS.has(id) ? id : 'other'); // a cause this build does not know (a newer peer) is "other"
          r.n += (v.n || 0) * f; r.units += (v.units || 0) * f; r.nothing += (v.nothing || 0) * f; r.tools += (v.tools || 0) * f;
          for (let i = 0; i < 4; i++) r.idle[i] += ((Array.isArray(v.idle) && v.idle[i]) || 0) * f;
        }
        return;
      }
      // A record from before the map: the automatic wake-ups cannot be told apart, the others were typed by you as far as it knew.
      const autoN = (w.auto && w.auto.n) || 0; const autoU = (w.auto && w.auto.units) || 0;
      unrecorded.n += autoN * f; unrecorded.units += autoU * f;
      const h = rows.get('human');
      h.n += Math.max(0, (w.n || 0) - autoN) * f; h.units += Math.max(0, (w.units || 0) - autoU) * f;
    },
    /** @param {number} total the window's units  @returns the JSON the report carries */
    result(total) {
      const share = (u) => (total > 0 ? Math.round((1000 * u) / total) / 10 : 0);
      const M = (x) => R1(x / 1e6);
      const pct = (a, b) => (b > 0 ? Math.round((1000 * a) / b) / 10 : null);
      const row = (c, r) => ({
        cause: c.id, label: c.label, plain: c.plain, auto: c.auto, n: Math.round(r.n), unitsM: M(r.units), sharePct: share(r.units),
        nothingN: Math.round(r.nothing), nothingPct: pct(r.nothing, r.n), toolsPerWake: r.n ? R1(r.tools / r.n) : null,
        idle: r.idle.map(Math.round), units: r.units,
      });
      const listed = WAKE_CAUSES.map((c) => row(c, rows.get(c.id)));
      if (unrecorded.n > 0) listed.push({ ...row(NOT_RECORDED, unrecorded), nothingN: null, nothingPct: null, toolsPerWake: null, idle: null });
      const byCause = listed.filter((r) => r.n > 0).sort((a, b) => b.units - a.units).map(({ units: _u, ...x }) => x);
      // The figures that need a recorded cause: the automatic wake-ups that carry one, how many changed nothing, and the idle bands.
      const recAuto = WAKE_CAUSES.filter((c) => c.auto).map((c) => rows.get(c.id));
      const sumOf = (rs, k) => rs.reduce((n, r) => n + r[k], 0);
      const idleOf = (rs) => IDLE_BANDS.map(([id, label], i) => ({ band: id, label, n: Math.round(rs.reduce((n, r) => n + r.idle[i], 0)) }));
      const autoRecN = sumOf(recAuto, 'n');
      return {
        byCause,
        automatic: { recordedN: Math.round(autoRecN), nothingN: Math.round(sumOf(recAuto, 'nothing')), nothingPct: pct(sumOf(recAuto, 'nothing'), autoRecN), notRecordedN: Math.round(unrecorded.n), idle: idleOf(recAuto) },
        idle: idleOf([...rows.values()]),
      };
    },
  };
}

/** The wake-up lines of the text report. [wake] is the report's `wake` object. */
function renderWake(wake) {
  const o = [`Wake-ups ${wake.n} (${wake.autoN} by automation), ${wake.unitsM}M units = ${wake.sharePct}%, ${wake.perWakeKUnits}k units each`];
  if (!wake.byCause || !wake.byCause.length) return o;
  const cell = (x) => (x === null || x === undefined ? '-' : String(x));
  const head = `    ${'cause'.padEnd(58)} ${'n'.padStart(5)} ${'M units'.padStart(8)} ${'% of use'.padStart(8)} ${'nothing'.padStart(8)}   idle ${IDLE_BANDS.map(([, l]) => l).join(' | ')}`;
  o.push('  by cause (what prompted the call after the pause; "nothing" = the turn changed nothing, only looked and reported):', head);
  for (const r of wake.byCause) {
    o.push(`    ${r.label.padEnd(58)} ${cell(r.n).padStart(5)} ${cell(r.unitsM).padStart(8)} ${cell(r.sharePct).padStart(8)} ${(r.nothingPct === null ? '-' : `${r.nothingPct}%`).padStart(8)}   ${r.idle ? r.idle.join(' | ') : '-'}`);
  }
  const a = wake.automatic;
  if (a && a.recordedN > 0) o.push(`  automatic wake-ups with a recorded cause: ${a.recordedN}, ${a.nothingN} (${a.nothingPct}%) changed nothing; idle ${a.idle.map((b) => `${b.label} ${b.n}`).join(', ')}`);
  if (a && a.notRecordedN > 0) o.push(`  ${a.notRecordedN} automatic wake-ups come from records that carry no cause (an older server wrote them)`);
  return o;
}

module.exports = {
  WAKE_CAUSES, NOT_RECORDED, IDLE_BANDS, MAX_LOOKS, WRITE_TOOLS, isAutoCause, wakeCause, isScheduledLine, idleBand, callKind, changedNothing,
  createWakeTally, renderWake, emptyBy,
};
