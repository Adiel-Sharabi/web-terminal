'use strict';
// --- The context budget: where a session's context actually runs out (#393) -------------
//
// Claude compacts at a point set by its `autoCompactWindow` setting, not at the model's
// window. Every rule that judges a session's context must judge it against THAT point, or
// it judges against a limit no session reaches. Two rules did: the auto hand-off offered at
// 500k (compaction fires first, so it never ran after 2026-10-18), and the companion's ctx
// colour warned at 50% of a 1M window (the largest value across 79 live sessions was 36%).
// This module is the one owner of the thresholds. server.js does the I/O (reading the
// setting, reading transcripts); this file is pure.
//
// MEASURED (2026-10-18..25, all three machines' transcripts): at autoCompactWindow=400000,
// sessions peaked at 366-367k and auto-compacted there, 268 times. So compaction fires at
// the window minus about 33k. With the setting UNSET Claude has its own default window, 400k
// since at least 2.1.334 (#627, the registry's `defaultWindow`); until October it was the
// model's: Office compacted at a median 967k of a 1M window (n=36, 2026-10-13).
// The two ratios below are stated against the same window:
//   warn     0.625 -> 250k at 400k, the point C:\dev\claude-memory\hooks\context-advisor.js
//            starts advising /clear (its ADVISE), so the colour and the advice agree.
//   handoff  0.75  -> 300k at 400k: room before 367k for the wrap-up turn to run.
// The hand-off point is CAPPED at HANDOFF_MAX_TOKENS, the rule's old fixed threshold: past
// ~700k a session starts losing track of what it read (lib/handoff.js), so a 1M window on a
// machine without the setting must not wait until 750k. The warn point keeps its ratio to the
// hand-off point under the cap (5/6), so there is always an amber band before red.

const COMPACT_BUFFER_TOKENS = 33000;
const WARN_RATIO = 0.625;
const HANDOFF_RATIO = 0.75;
const HANDOFF_MAX_TOKENS = 500000;

/// A compaction record is a short line (the largest of 176 measured was 3041 bytes). A
/// longer line that mentions one is a tool result quoting it, so it is never parsed.
const MAX_RECORD_LINE = 64 * 1024;

const _pos = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/// The agent's auto-compact window from its parsed settings file. Unset, invalid or no file:
/// the agent's own default ([policy].defaultWindow, #627), or null when it declares none. Null
/// too when auto-compaction is switched off: the model's window is then the limit. [policy] is
/// the registry's `contextBudget` declaration (lib/agents.js), so the key names live there.
function autoCompactWindowFrom(settings, policy) {
  if (!policy) return null;
  const s = settings && typeof settings === 'object' ? settings : {};
  if (policy.enabledSetting && s[policy.enabledSetting] === false) return null;
  return _pos(s[policy.windowSetting]) ?? _pos(policy.defaultWindow);
}

/// The thresholds, in tokens of context occupancy, or null when neither the setting nor
/// the model's window is known. Always warnAt <= handoffAt <= compactAt.
///   source       'autoCompactWindow' when that window (set, or the agent's default) decides,
///                'model' when the model's does
///   window       #627 the window the thresholds are stated against, and the one the agent's
///                own ctx% is a share of: a client estimating a % divides by THIS, not by
///                the model's. Absent when the model's window is unknown (the setting may
///                exceed it).
///   idleCompact  #610 {minTokens, afterMin}: the agent compacts an IDLE conversation of
///                minTokens or more afterMin minutes after its last API response. Present
///                only when the agent declares one ([idleCompact], the registry's
///                `contextBudget.idleCompact`, lib/agents.js).
function contextBudget({ ctxWindow, autoCompactWindow, idleCompact } = {}) {
  const model = _pos(ctxWindow);
  const setting = _pos(autoCompactWindow);
  const fromSetting = setting !== null && (model === null || setting < model);
  const base = fromSetting ? setting : model;
  if (base === null) return null;
  const compactAt = Math.max(base - COMPACT_BUFFER_TOKENS, 0);
  const handoffAt = Math.min(Math.round(base * HANDOFF_RATIO), HANDOFF_MAX_TOKENS, compactAt);
  const warnAt = Math.round(handoffAt * (WARN_RATIO / HANDOFF_RATIO));
  const out = { warnAt, handoffAt, compactAt, source: fromSetting ? 'autoCompactWindow' : 'model' };
  if (model !== null) out.window = base;
  const ic = idleCompact || {};
  if (_pos(ic.minTokens) !== null && _pos(ic.afterMin) !== null) out.idleCompact = { minTokens: ic.minTokens, afterMin: ic.afterMin };
  return out;
}

/// Context occupancy in tokens: percentage x window, capped by `ctxTokens`. `ctxTokens` is
/// the status line's `total_input_tokens`, which can be a running total (too BIG), so it
/// never raises the reading. But Claude measures used_percentage against the EFFECTIVE
/// window (autoCompactWindow, 400k) while context_window_size still says the model's 1M:
/// a fresh 84,642-token session read 21% x 1M = 210k, over the 200k hand-off threshold, and
/// every successor handed off again after ten idle minutes (26095: 60 hand-offs). The
/// smaller of the two is the safe reading: a cumulative total cannot inflate it, a window
/// mismatch cannot either.
function occupancy(metrics) {
  const m = metrics || {};
  if (!Number.isFinite(m.ctx) || !Number.isFinite(m.ctxWindow) || m.ctxWindow <= 0) return null;
  const byPercent = Math.round((m.ctx / 100) * m.ctxWindow);
  const t = m.ctxTokens;
  return Number.isFinite(t) && t >= 0 && t < byPercent ? t : byPercent;
}

/// A fresh compaction-count scan of one transcript: bytes consumed, records counted, and
/// whether it is part-way through a line too long to be a record.
function emptyScan() { return { offset: 0, count: 0, skipping: false }; }

function _isRecord(line, record) {
  try {
    const o = JSON.parse(line);
    return Boolean(o && o.type === record.type && o.subtype === record.subtype);
  } catch { return false; }
}

/// Fold [buf] - the transcript's bytes from `state.offset` on - into the scan. Counts the
/// complete lines that ARE a compaction record (the registry's `compaction` {type,
/// subtype}): a line that only mentions one (a tool result, 46 of 222 lines measured)
/// does not count. Only lines holding the subtype are parsed. A trailing line with no
/// newline yet is left unconsumed, so the next read starts on it again - which is why a
/// read must be longer than MAX_RECORD_LINE: one shorter than its first line consumes
/// nothing (server.js reads 4MB).
function scanCompactions(state, buf, record) {
  const s = state || emptyScan();
  if (!record || !record.subtype) return s;
  const needle = Buffer.from(record.subtype, 'utf8');
  let { count, skipping } = s;
  let pos = 0;
  if (skipping) {
    const nl = buf.indexOf(10);
    if (nl < 0) return { offset: s.offset + buf.length, count, skipping: true };
    pos = nl + 1;
    skipping = false;
  }
  for (;;) {
    const hit = buf.indexOf(needle, pos);
    if (hit < 0) {
      const last = buf.lastIndexOf(10);
      if (last >= pos) pos = last + 1;
      break;
    }
    const lineStart = buf.lastIndexOf(10, hit) + 1;
    const lineEnd = buf.indexOf(10, hit);
    if (lineEnd < 0) { pos = Math.max(lineStart, pos); break; }
    if (lineEnd - lineStart <= MAX_RECORD_LINE && _isRecord(buf.toString('utf8', lineStart, lineEnd), record)) count += 1;
    pos = lineEnd + 1;
  }
  // An unfinished line longer than any record: skip it rather than re-read it forever.
  if (buf.length - pos > MAX_RECORD_LINE) return { offset: s.offset + buf.length, count, skipping: true };
  return { offset: s.offset + pos, count, skipping };
}

module.exports = {
  COMPACT_BUFFER_TOKENS, WARN_RATIO, HANDOFF_RATIO, HANDOFF_MAX_TOKENS, MAX_RECORD_LINE,
  autoCompactWindowFrom, contextBudget, occupancy, emptyScan, scanCompactions,
};
