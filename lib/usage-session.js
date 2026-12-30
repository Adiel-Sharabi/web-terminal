'use strict';
// --- One Claude session's usage, from its transcript (#529) ----------------------------
//
// Pure: lines in, a summary out - no file, no clock, no model. The collector
// (lib/usage-collector.js) streams a transcript's lines into an accumulator and keeps
// the summary. What is kept is numbers, times and counts: NEVER a prompt's text, a tool's
// output or a path beyond the session's own cwd.
//
// The rules mirror claude-memory's usage-monitor.js (the roll-up that has been written
// daily), so the two agree: a message is counted once by `message.id|requestId` (Claude
// writes each content block of a message on its own line; the LAST line carries the final
// usage); `<synthetic>` messages cost nothing; units are lib/usage-weights.js's.
//
// A session's transcript is the main `<sid>.jsonl` plus `<sid>/subagents/agent-*.jsonl`
// (each with a `.meta.json` sidecar naming its type). A main-file line flagged
// `isSidechain` counts with the subagents.

const { unitsOf, cacheWriteUnitsOf, promptClass, opensBugHunter, WAKE_IDLE_MS } = require('./usage-weights');
const { isCorrection } = require('./usage-correction');
const { askAnswered } = require('./session-brief');
const { CHECKIN_PROMPT_TAG, unwrapPasted } = require('./user-turn');
const { wakeCause, idleBand, callKind, changedNothing, isAutoCause, emptyBy } = require('./usage-wake');
const { weekOf } = require('./usage-week');
const { longTierOver } = require('./model-prices');
const { createMadeCounter } = require('./usage-made');
const { createCallTally } = require('./usage-project');
const { levelOf, createEffortTally } = require('./usage-effort');

const DEFAULT_ACTIVE_GAP_MS = 5 * 60e3;
/** At most this many per-wait durations are kept in a record (the longest, when there are more). */
const MAX_WAITS = 200;
/** #630 - the context bands a model call is counted in, by what THAT call sent (input + cache read + cache
 *  write): `[key, label, up to and including]`. */
const CALL_BANDS = Object.freeze([['under100k', 'under 100k', 99999], ['to200k', '100-200k', 200000], ['over200k', 'over 200k', Infinity]]);
/** #630 - at most this many tools are named in a record's `toolOut`; the rest are summed as "other". */
const MAX_TOOLS = 12;

const pad = (n) => String(n).padStart(2, '0');
/** The machine's local calendar day of [t] - the day the roll-up files use. */
function localDay(t) {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Cheap pre-filter for a raw transcript line: only these are worth a JSON.parse. `bridge-session` marks a
 *  Remote Control session (the `remote` class); without it here the class could never be seen. */
function wanted(line) {
  return line.indexOf('"usage"') >= 0 || line.indexOf('"type":"user"') >= 0 || line.indexOf('compact_boundary') >= 0
    || line.indexOf('"type":"bridge-session"') >= 0;
}

/** The text of a user turn, or null when it is a tool result (not a prompt). */
function promptText(message) {
  const c = message && message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c) && !c.some((b) => b && b.type === 'tool_result')) {
    const b = c.find((x) => x && x.type === 'text');
    return b && typeof b.text === 'string' ? b.text : null;
  }
  return null;
}

/** How the session was launched, from the `entrypoint` Claude writes on its transcript lines: `cli` (the terminal
 *  UI), `claude-desktop`, `sdk-cli` (a headless `claude -p`), `sdk-ts` / `sdk-py` (the Agent SDK). It does not change
 *  within a session. Only a short lower-case word is kept: it goes into no record, only into the class. */
function entrypointOf(o) {
  return o && typeof o.entrypoint === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(o.entrypoint) ? o.entrypoint : null;
}

/** A session a script ran, not a person at a terminal: `claude -p` or the Agent SDK. */
const isHeadless = (entrypoint) => typeof entrypoint === 'string' && /^sdk-/.test(entrypoint);

/** The characters of text a tool result carries. An image is not text and is not counted. */
function textChars(content) {
  if (typeof content === 'string') return content.length;
  if (!Array.isArray(content)) return 0;
  return content.reduce((n, b) => n + (b && b.type === 'text' && typeof b.text === 'string' ? b.text.length : 0), 0);
}

/** The biggest [MAX_TOOLS] tools of `name -> characters`, the rest as "other". */
function topTools(map) {
  const rows = [...map].sort((a, b) => b[1] - a[1]);
  const out = Object.fromEntries(rows.slice(0, MAX_TOOLS));
  const rest = rows.slice(MAX_TOOLS).reduce((n, [, c]) => n + c, 0);
  if (rest) out.other = (out.other || 0) + rest;
  return out;
}

const modelName = (m) => String(m).replace(/^claude-/, '');
const blank = () => ({ in: 0, out: 0, cr: 0, cw: 0, cw1h: 0 });
const addTok = (a, b) => { for (const k of Object.keys(a)) a[k] += b[k]; };

/** @param {{activeGapMs?: number}} [opts]
 *  @returns {{main(o: object): void, sub(o: object, type: string): void, finish(): object|null}} */
function createSessionAccumulator({ activeGapMs = DEFAULT_ACTIVE_GAP_MS } = {}) {
  const msgs = new Map();   // key -> a call: { t, model, main, type, tok, wake }
  const events = [];        // main-transcript events for the time split: [t, kind]
  let minT = Infinity;
  let maxT = -Infinity;
  let cwd = null;
  let branch = null;
  let firstClass = null;
  let entrypoint = null;
  let remote = false;       // a Remote Control session: Claude writes a `bridge-session` line into its transcript
  let startsBugHunter = false;
  let sawPrompt = false;
  let lastKind = 'human';   // what last prompted the session: 'human' or 'auto' (the prompt counts)
  let lastCause = 'human';  // #680: what last prompted a model call, by cause (lib/usage-wake.js): a wake-up's cause
  let turn = null;          // #680: the woken turn being followed until it ends: { tools, writes }, counts of main-thread tool calls
  let lastT = null;         // the last main assistant message (a new key)
  let boundaries = 0;
  const made = createMadeCounter(); // #632: commits and pull requests, main and subagents
  const named = createCallTally();  // #679: the paths each tool call named, as strings (no file system, never in a summary)
  let summaries = 0;
  const prompts = { human: 0, auto: 0 };
  // Quality signals (#529): counts only - no text, no tool input leaves this function.
  const quality = { toolCalls: 0, toolErrors: 0, deniedTools: 0, retriesSameTool: 0, humanCorrections: 0, compactionsMidTask: 0 };
  const toolUses = new Map(); // tool_use id -> '[name, input]' as JSON (to see the same call fail twice in a row)
  const toolNames = new Map(); // tool_use id -> tool name, for the size of its result
  const toolOut = new Map(); // #630 - tool name -> characters of text its results put into the context (sizes only)
  const seenUse = new Set();
  let lastResult = null;     // { key, error } of the previous tool result
  // #611 - per week: answers given from a card, questions put to the owner, check-ins received. #634: also the
  // prompts, corrections and largest context of that week, so none is booked to the week the session began in.
  // Counts only.
  const weekly = {};
  const weekAt = (t) => { const w = weekOf(t); return w ? (weekly[w] ??= { cards: 0, asked: 0, checkins: 0, human: 0, auto: 0, corr: 0, peakCtx: 0 }) : null; };
  const tally = (t, what) => { const w = weekAt(t); if (w) w[what]++; };

  const seen = (o) => {
    const t = Date.parse(o.timestamp);
    if (Number.isFinite(t)) { if (t < minT) minT = t; if (t > maxT) maxT = t; }
    return t;
  };

  function call(o, { main, type, agent }) {
    const m = o.message;
    if (!m || !m.usage || !m.model || m.model === '<synthetic>') return;
    const t = seen(o);
    if (!Number.isFinite(t)) return;
    const u = m.usage;
    const cc = u.cache_creation || {};
    const key = `${m.id || o.uuid}|${o.requestId || ''}`;
    let wake = null;
    if (main && !msgs.has(key)) {
      if (lastT != null && t - lastT > WAKE_IDLE_MS) {
        // a wake-up (#680): its cause is what last prompted the session; the woken turn is followed until it ends
        turn = { tools: 0, writes: 0 };
        wake = { cause: lastCause, idle: idleBand(t - lastT), turn };
      }
      lastT = t;
    }
    const prev = msgs.get(key);
    msgs.set(key, {
      t, model: modelName(m.model), effort: levelOf(o), main, type, agent,
      tok: { in: u.input_tokens || 0, out: u.output_tokens || 0, cr: u.cache_read_input_tokens || 0, cw: u.cache_creation_input_tokens || 0, cw1h: cc.ephemeral_1h_input_tokens || 0 },
      wake: wake || (prev && prev.wake) || null,
    });
  }

  /** The tool calls an assistant line carries (each content block is its own line, so a call is
   *  seen once by its id). */
  function toolUsesOf(message, t) {
    if (!Array.isArray(message.content)) return;
    for (const b of message.content) {
      if (!b || b.type !== 'tool_use' || typeof b.id !== 'string' || seenUse.has(b.id)) continue;
      seenUse.add(b.id);
      quality.toolCalls++;
      if (turn) { const kind = callKind(b.name, b.input); if (kind !== 'report') { turn.tools++; if (kind === 'write') turn.writes++; } }
      if (b.name === 'AskUserQuestion') tally(t, 'asked');
      let input = '';
      try { input = JSON.stringify(b.input === undefined ? null : b.input).slice(0, 4000); } catch { /* unkeyable: never a "same call" */ }
      toolUses.set(b.id, JSON.stringify([b.name, input]));
      toolNames.set(b.id, String(b.name || 'unknown').slice(0, 60));
      if (toolUses.size > 4000) { const old = toolUses.keys().next().value; toolUses.delete(old); toolNames.delete(old); }
    }
  }

  /** The tool results of a user line: errors, refusals by the person, and the same call failing
   *  twice in a row (a retry loop). */
  function toolResults(o) {
    const c = o.message && o.message.content;
    if (!Array.isArray(c)) return;
    const denied = o.toolUseResult === 'User rejected tool use';
    for (const b of c) {
      if (!b || b.type !== 'tool_result') continue;
      const key = toolUses.get(b.tool_use_id) || null;
      const name = toolNames.get(b.tool_use_id);
      const chars = textChars(b.content);
      if (name && chars) toolOut.set(name, (toolOut.get(name) || 0) + chars);
      const error = b.is_error === true;
      if (error && (denied || /^The user doesn't want to proceed/.test(typeof b.content === 'string' ? b.content : ''))) quality.deniedTools++;
      else if (error) {
        quality.toolErrors++;
        if (key && lastResult && lastResult.error && lastResult.key === key) quality.retriesSameTool++;
      }
      lastResult = { key, error };
    }
  }

  /** The tool calls an assistant line carries, for the project a session that started outside a repository took (#679):
   *  main, sidechain and subagent lines alike; the folder of the line comes with each call. */
  function noteCalls(o) {
    const c = o.message && o.message.content;
    if (!Array.isArray(c)) return;
    for (const b of c) if (b && b.type === 'tool_use') named.call(b.id, o.cwd, b.name, b.input);
  }

  /** One parsed line of the MAIN transcript. */
  function main(o) {
    if (!o || typeof o !== 'object') return;
    if (typeof o.cwd === 'string' && o.cwd && !cwd) cwd = o.cwd;
    if (typeof o.gitBranch === 'string' && o.gitBranch && o.gitBranch !== 'HEAD') branch = o.gitBranch;
    if (!entrypoint) entrypoint = entrypointOf(o);
    if (o.type === 'bridge-session') remote = true;
    if (o.type === 'system' && o.subtype === 'compact_boundary') {
      boundaries++; seen(o);
      if (o.compactMetadata && o.compactMetadata.trigger === 'auto') quality.compactionsMidTask++; // the context filled mid-task; a manual /compact is a choice
      return;
    }
    if (o.type === 'user' && !o.isSidechain && o.isMeta && o.message) {
      // #680: Claude writes another session's message, and a scheduled wake-up (a loop, a cron), as META lines (never a prompt of the
      // person's); each is still what wakes the session, so the wake-up it begins is "message" or "scheduled", not whatever prompted
      // the session before. Nothing else about them is read, and any other meta line leaves the cause as it was.
      const mc = wakeCause(promptText(o.message) ?? '', o);
      if (mc === 'message' || mc === 'scheduled') { lastCause = mc; turn = null; }
    }
    if (o.type === 'user' && !o.isSidechain && !o.isMeta && o.message) {
      const t = seen(o);
      if (o.isCompactSummary) { summaries++; return; }
      const txt = promptText(o.message);
      if (txt == null) { toolResults(o); made.results(o.message.content); if (Number.isFinite(t)) events.push([t, 'u']); return; }
      const opening = unwrapPasted(txt).trimStart(); // #1021
      if (askAnswered(opening)) tally(t, 'cards');
      else if (opening.startsWith(CHECKIN_PROMPT_TAG)) tally(t, 'checkins');
      const cause = wakeCause(txt, o); // #680: null for a local command's echo, which is no prompt
      if (cause) { lastCause = cause; turn = null; } // a prompt ends the woken turn
      const k = promptClass(txt);
      if (!k) return;
      lastKind = k === 'human' ? 'human' : 'auto';
      prompts[lastKind]++;
      tally(t, lastKind);
      if (k === 'human' && sawPrompt && isCorrection(txt)) { quality.humanCorrections++; tally(t, 'corr'); }
      if (!sawPrompt) { sawPrompt = true; firstClass = k; startsBugHunter = opensBugHunter(txt); }
      if (Number.isFinite(t)) events.push([t, k === 'human' ? 'h' : 'x']);
      return;
    }
    if (o.isSidechain && o.type === 'user' && o.message) made.results(o.message.content);
    if (o.type === 'assistant' && o.message) {
      made.uses(o.message.content);
      noteCalls(o);
      if (o.isSidechain) { call(o, { main: false, type: 'sidechain', agent: 'sidechain' }); return; }
      const t = seen(o);
      if (Number.isFinite(t)) events.push([t, o.message.stop_reason === 'end_turn' ? 'e' : 'a']);
      call(o, { main: true, type: null, agent: null }); // before the tool calls: the line that wakes the session may carry one (#680)
      toolUsesOf(o.message, t);
      if (o.message.stop_reason === 'end_turn') turn = null; // the woken turn is over
    }
  }

  /** One parsed line of a SUBAGENT transcript of [type] (the sidecar's `agentType`);
   *  [agent] names the file, so a type's agents are counted once each. */
  function sub(o, type, agent) {
    if (!o || typeof o !== 'object') return;
    if (o.type === 'user') { if (o.message) made.results(o.message.content); return; }
    if (o.type !== 'assistant') return;
    if (o.message) made.uses(o.message.content);
    noteCalls(o);
    call(o, { main: false, type: type || 'unknown', agent: agent || type || 'unknown' });
  }

  function timeSplit() {
    const ev = events.slice().sort((a, b) => a[0] - b[0]);
    const time = { activeMs: 0, idleMs: 0, waitYouMs: 0, waits: 0, waitsMin: [] };
    for (let i = 1; i < ev.length; i++) {
      const gap = ev[i][0] - ev[i - 1][0];
      if (gap <= 0) continue;
      if (gap <= activeGapMs) time.activeMs += gap;
      else if (ev[i][1] === 'h' && ev[i - 1][1] === 'e') { time.waitYouMs += gap; time.waits++; time.waitsMin.push(Math.max(1, Math.round(gap / 60e3))); }
      else time.idleMs += gap;
    }
    if (time.waitsMin.length > MAX_WAITS) time.waitsMin = time.waitsMin.sort((a, b) => b - a).slice(0, MAX_WAITS);
    return time;
  }

  /** The summary, or null when the session made no model call. */
  function finish() {
    if (!msgs.size) return null;
    const tok = blank();
    const byModel = {};
    const mainModels = {}; // #632: the main transcript's own units per model: which model did the work
    const efforts = createEffortTally(); // #998: calls and units per model and effort level
    const byDay = {};
    const subAgg = { agents: new Set(), units: 0, byType: {} };
    const wakes = { n: 0, units: 0, auto: { n: 0, units: 0 } };
    const wakeBy = {}; // #680: cause -> counts (see lib/usage-wake.js)
    let units = 0;
    let peakCtx = 0;
    let opusMain = 0; // the session's own model, apart from what its subagents ran on (#634)
    const ctxBands = Object.fromEntries(CALL_BANDS.map(([k]) => [k, { calls: 0, cr: 0, cw: 0, cw1h: 0 }]));
    const firstCall = new Map(); // thread (the main one, or one subagent) -> its first call
    for (const r of msgs.values()) {
      const ctx = r.tok.in + r.tok.cr + r.tok.cw;
      const band = ctxBands[CALL_BANDS.find(([, , max]) => ctx <= max)[0]];
      band.calls++; band.cr += r.tok.cr; band.cw += r.tok.cw; band.cw1h += r.tok.cw1h;
      const thread = r.main ? 'main' : `sub|${r.type}|${r.agent}`;
      if (!firstCall.has(thread) || r.t < firstCall.get(thread).t) firstCall.set(thread, r);
      const u = unitsOf(r.tok);
      units += u;
      for (const k of Object.keys(tok)) tok[k] += r.tok[k];
      const mm = byModel[r.model] ??= { calls: 0, units: 0, tok: blank(), long: null };
      mm.calls++; mm.units += u;
      efforts.add({ model: r.model, effort: r.effort, units: u, main: r.main });
      addTok(mm.tok, r.tok);
      const over = longTierOver(r.model);
      if (over !== null && r.tok.in + r.tok.cr + r.tok.cw > over) addTok(mm.long ??= blank(), r.tok);
      if (r.main) mainModels[r.model] = (mainModels[r.model] || 0) + u;
      const day = localDay(r.t);
      byDay[day] = (byDay[day] || 0) + u;
      if (r.main) {
        if (/opus/i.test(r.model)) opusMain += u;
        const ctx = r.tok.in + r.tok.cr + r.tok.cw;
        peakCtx = Math.max(peakCtx, ctx);
        const wk = weekAt(r.t);
        if (wk) wk.peakCtx = Math.max(wk.peakCtx, ctx);
        if (r.wake) {
          const w = cacheWriteUnitsOf(r.tok);
          wakes.n++; wakes.units += w;
          if (isAutoCause(r.wake.cause)) { wakes.auto.n++; wakes.auto.units += w; }
          const b = wakeBy[r.wake.cause] ??= emptyBy();
          b.n++; b.units += w; b.tools += r.wake.turn.tools;
          if (r.wake.idle >= 0) b.idle[r.wake.idle]++;
          if (changedNothing(r.wake.turn)) b.nothing++;
        }
      } else {
        subAgg.units += u;
        const bt = subAgg.byType[r.type] ??= { agents: new Set(), units: 0 };
        bt.agents.add(r.agent); bt.units += u;
        subAgg.agents.add(`${r.type}|${r.agent}`);
      }
    }
    // #630 - a cold start: the first call of the session and of each subagent, costed by the cache write it paid.
    const cold = { n: 0, units: 0, subN: 0, subUnits: 0 };
    for (const r of firstCall.values()) {
      const w = cacheWriteUnitsOf(r.tok);
      cold.n++; cold.units += w;
      if (!r.main) { cold.subN++; cold.subUnits += w; }
    }
    const R = Math.round;
    const roundAll = (o, f) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]));
    // a model's own tokens are kept only when there is more than one: else they are the session's
    const many = Object.keys(byModel).length > 1;
    const produced = made.value();
    return {
      start: new Date(minT).toISOString(), end: new Date(maxT).toISOString(), cwd, branch,
      tok, units: R(units), opusMain: R(opusMain),
      models: roundAll(byModel, (v) => ({ calls: v.calls, units: R(v.units), ...(many ? { tok: v.tok } : {}), ...(v.long ? { long: v.long } : {}) })),
      efforts: efforts.value(),
      ...(subAgg.units > 0 ? { mainModels: roundAll(mainModels, R) } : {}),
      ...(produced ? { made: produced } : {}),
      sub: { n: subAgg.agents.size, units: R(subAgg.units), byType: roundAll(subAgg.byType, (v) => ({ n: v.agents.size, units: R(v.units) })) },
      prompts: { ...prompts },
      wakes: { n: wakes.n, units: R(wakes.units), auto: { n: wakes.auto.n, units: R(wakes.auto.units) }, ...(wakes.n ? { by: roundAll(wakeBy, (v) => ({ ...v, units: R(v.units) })) } : {}) },
      time: timeSplit(),
      compactions: Math.max(boundaries, summaries),
      quality: { ...quality },
      peakCtx,
      byDay: roundAll(byDay, R),
      ctxBands,
      cold: { n: cold.n, units: R(cold.units), subN: cold.subN, subUnits: R(cold.subUnits) },
      ...(toolOut.size ? { toolOut: topTools(toolOut) } : {}),
      facts: { firstClass, startsBugHunter, entrypoint, remote },
      ...(Object.keys(weekly).length ? { weekly } : {}),
    };
  }

  /** The path sets of this session's tool calls (lib/usage-project.js `namedProject` reads them); NOT part of `finish()`. */
  return { main, sub, finish, named: () => named.sets };
}

module.exports = { DEFAULT_ACTIVE_GAP_MS, MAX_WAITS, CALL_BANDS, localDay, wanted, promptText, entrypointOf, isHeadless, createSessionAccumulator };
