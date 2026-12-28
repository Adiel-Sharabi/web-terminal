'use strict';
// --- What a cloud session cost, for the usage ledger (#997) ----------------------------------
//
// A cloud session (#975) runs on Anthropic's machine and leaves no transcript here. Each read of it brings its
// transcript for a moment (lib/cloud-cli.js), with every message's model, tokens and effort level. This module turns
// those reads into ONE ledger record per cloud session, counted by the accumulator every other session is counted by.
//
// A READ IS NOT THE WHOLE SESSION. Once the cloud session compacts, a read holds the last call before that and what
// came after; the session's own running cost does not travel either (`cost-state` is zero after a teleport). So the
// calls of every read are kept here, one file per session, and the record is made of them all: a later, shorter read
// adds what is new and takes nothing away. Calls that no read saw are lost, and `cloud.partial` says so.
//
// NEVER TWICE. A call is known by its message and request id. The record's session id is the cloud session's, so two
// servers that both read it hold two records of one session, and the report counts the fuller one
// (`oneRecordPerSession`). A read's own transcript that was once counted as a session of this machine (`copies`) is
// written over with zeros.
//
// Kept: ids, times, models, token counts, the repository and the title the cloud list shows - no line of the conversation.
// HOT-RELOAD ONLY: loaded by server.js, never by pty-worker.js.

const fs = require('fs');
const path = require('path');
const { ownLines } = require('./cloud-transcript');
const { createSessionAccumulator } = require('./usage-session');
const { unitsOf } = require('./usage-weights');

const CLASS = 'cloud';
const COPY_CLASS = 'cloud-copy';
const SESSION_RE = /^session_[A-Za-z0-9]{1,100}$/;
const AGENT_TOOLS = new Set(['Agent', 'Task']);

const sidOf = (sessionId) => `cloud:${sessionId}`;
/** The key the project of every other session has: the repository's name, lower case (lib/usage-project.js). */
const projectOf = (repo) => String(repo).split('/').pop().toLowerCase();
const blank = () => ({ v: 1, repo: null, title: null, partial: false, starts: [], agents: [], compactions: {}, calls: {} });

/** The parts of an assistant line the accumulator counts, and nothing else. */
function slimCall(o) {
  const u = o.message.usage;
  return {
    type: 'assistant', uuid: o.uuid, requestId: o.requestId, timestamp: o.timestamp, effort: o.effort,
    message: {
      id: o.message.id, model: o.message.model, stop_reason: o.message.stop_reason,
      usage: {
        input_tokens: u.input_tokens, output_tokens: u.output_tokens, cache_read_input_tokens: u.cache_read_input_tokens, cache_creation_input_tokens: u.cache_creation_input_tokens,
        cache_creation: { ephemeral_1h_input_tokens: (u.cache_creation || {}).ephemeral_1h_input_tokens },
      },
    },
  };
}

const unitsOfCall = ({ message: { usage: u } }) => unitsOf({
  in: u.input_tokens || 0, out: u.output_tokens || 0, cr: u.cache_read_input_tokens || 0, cw: u.cache_creation_input_tokens || 0, cw1h: u.cache_creation.ephemeral_1h_input_tokens || 0,
});
/** [into] with [calls] added. A call seen twice keeps the line with more usage: a message grows while it is written, and a
 *  session that goes on after a compaction can carry its last call from before again, with zeros for its usage. */
function addCalls(into, calls) {
  for (const [key, c] of Object.entries(calls)) if (!Object.hasOwn(into, key) || unitsOfCall(c) >= unitsOfCall(into[key])) into[key] = c;
  return into;
}

/** What one read's transcript [text] says: `{calls, compactions, agents, start}`. `start` is the time a session record
 *  made of this very file would begin at. */
function readUsage(text) {
  const calls = {};
  const compactions = {};
  const agents = new Set();
  const whole = createSessionAccumulator();
  for (const { o } of ownLines(text)) {
    whole.main(o);
    if (o.type === 'system' && o.subtype === 'compact_boundary') compactions[o.uuid || o.timestamp] = { type: o.type, subtype: o.subtype, uuid: o.uuid, timestamp: o.timestamp };
    if (o.type !== 'assistant' || !o.message) continue;
    for (const b of Array.isArray(o.message.content) ? o.message.content : []) if (b && b.type === 'tool_use' && AGENT_TOOLS.has(b.name)) agents.add(b.id);
    // a message is written a block at a time and its last line carries the final usage
    if (o.message.usage && o.message.model !== '<synthetic>') addCalls(calls, { [`${o.message.id || o.uuid}|${o.requestId || ''}`]: slimCall(o) });
  }
  const counted = whole.finish();
  return { calls, compactions, agents: [...agents], start: counted ? counted.start : null };
}

/** [saved] with one more [read] of the same session. */
function mergeUsage(saved, read, { repo, title }) {
  const known = Object.keys(saved.calls);
  // The last call before a compaction is still in the read. When none of its calls was known, some came and went unseen.
  const unseen = Object.keys(read.compactions).length > 0 && !Object.keys(read.calls).some((k) => Object.hasOwn(saved.calls, k));
  return {
    v: 1, repo, title: title || saved.title,
    partial: saved.partial || (unseen && (known.length > 0 || Object.keys(read.calls).length > 0)),
    starts: [...new Set([...saved.starts, read.start].filter(Boolean))].slice(-50),
    agents: [...new Set([...saved.agents, ...read.agents])],
    compactions: { ...saved.compactions, ...read.compactions },
    calls: addCalls({ ...saved.calls }, read.calls),
  };
}

/** The ledger draft of a cloud session, or null while no call of it is known. */
function cloudDraft(usage, { origin, sessionId }) {
  const acc = createSessionAccumulator();
  for (const o of [...Object.values(usage.calls), ...Object.values(usage.compactions)].sort((a, b) => (a.timestamp < b.timestamp ? -1 : 1))) acc.main(o);
  const s = acc.finish();
  if (!s) return null;
  return {
    type: 'session', key: `${origin}|${sidOf(sessionId)}`, sid: sidOf(sessionId), start: s.start, end: s.end,
    project: projectOf(usage.repo), wtId: null, name: usage.title, cls: CLASS,
    tok: s.tok, units: s.units, opusMain: s.opusMain, models: s.models, efforts: s.efforts, byDay: s.byDay,
    peakCtx: s.peakCtx, compactions: s.compactions, ctxBands: s.ctxBands, cold: s.cold,
    cloud: { partial: usage.partial, agents: usage.agents.length },
  };
}

/** The records of [origin] that are a read's transcript counted as a session: a script's session of the same project
 *  that begins at the very millisecond a read of this cloud session does, and whose units are exactly those of the cloud
 *  session's calls in its time. One that did any work of its own has more, and stands. Each comes back as a draft that
 *  counts nothing. */
function copyDrafts(usage, records, { origin, sessionId }) {
  const starts = new Set(usage.starts);
  const between = (r) => Object.values(usage.calls).filter((c) => c.timestamp >= r.start && c.timestamp <= r.end).reduce((n, c) => n + unitsOfCall(c), 0);
  return records.filter((r) => r.type === 'session' && r.origin === origin && r.cls === 'headless' && !r.wtId
    && r.project === projectOf(usage.repo) && starts.has(r.start) && r.units > 0 && Math.abs(r.units - between(r)) <= 1)
    .map((r) => ({
      type: 'session', key: r.key, sid: r.sid, start: r.start, end: r.end, project: r.project, wtId: null, name: null, cls: COPY_CLASS,
      copyOf: sidOf(sessionId), tok: { in: 0, out: 0, cr: 0, cw: 0, cw1h: 0 }, units: 0, models: {}, byDay: {},
    }));
}

/** The calls kept of each cloud session, one file each. A file that is there and cannot be opened throws, and nothing
 *  is written over it; one that is damaged is put aside, and what it held counts as not seen. */
function createCloudUsageStore(dir, { log = () => {}, now = Date.now } = {}) {
  const fileOf = (id) => path.join(dir, `${id}.json`);
  function read(id) {
    let text;
    try { text = fs.readFileSync(fileOf(id), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return blank(); throw e; }
    try {
      const u = JSON.parse(text);
      if (u && u.v === 1 && u.calls && u.compactions && Array.isArray(u.starts) && Array.isArray(u.agents)) return u;
    } catch { /* damaged */ }
    fs.renameSync(fileOf(id), `${fileOf(id)}.corrupt-${now()}`);
    log(`the saved usage of ${id} was damaged: put aside, what it held is counted as not seen`);
    return { ...blank(), partial: true };
  }
  return {
    read,
    /** `{id, changedAt}` of every session kept. */
    list: () => {
      let names;
      try { names = fs.readdirSync(dir); } catch { return []; }
      return names.filter((n) => n.endsWith('.json') && SESSION_RE.test(n.slice(0, -5)))
        .map((n) => { try { return { id: n.slice(0, -5), changedAt: fs.statSync(path.join(dir, n)).mtimeMs }; } catch { return null; } }).filter(Boolean);
    },
    /** Add one read's transcript [raw] to what is kept of [sessionId]. */
    add({ sessionId, repo, title, raw }) {
      if (!SESSION_RE.test(sessionId)) throw new Error('not a cloud session id');
      const saved = read(sessionId);
      const next = mergeUsage(saved, readUsage(raw), { repo, title });
      // a read that shows nothing new changes no file, so the file's time says when there last was something to record
      if (!Object.keys(next.calls).length || JSON.stringify(next) === JSON.stringify(saved)) return;
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${fileOf(sessionId)}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next));
      fs.renameSync(tmp, fileOf(sessionId));
    },
  };
}

module.exports = { CLASS, COPY_CLASS, sidOf, readUsage, mergeUsage, cloudDraft, copyDrafts, createCloudUsageStore, blank };
