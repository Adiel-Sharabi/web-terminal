'use strict';

/// The worker-thread entry of the fleet usage collector (#529): the heavy, blocking reads - every
/// session transcript, the bug-hunter run dirs, the project inventory - happen here, never on the loop
/// that serves requests. The main thread (lib/usage-service.js) owns the state, the store and every
/// write; this thread only READS and answers.
///
/// Protocol: `{ id, op, req }` in; `{ id, result }` or `{ id, error }` out. The handlers are exported so
/// a test (and WT_TEST) can run them inline without a thread.
const fs = require('fs');
const { scanTranscripts } = require('./usage-collector');
const { discoverRunDirs, scanBhDirs } = require('./usage-bh');
const { inventoryOf } = require('./usage-project');
const { readLogs, rollupLogs } = require('./usage-week');

const handlers = {
  /** `{claudeDir, known, now, budgetMs, activeGapMs, projectCache, skipDirs}` -> `{sessions, left, projectCache}` */
  async scan(req) {
    const cache = new Map(Object.entries(req.projectCache || {}));
    const r = await scanTranscripts({ claudeDir: req.claudeDir, known: req.known || {}, now: req.now, budgetMs: req.budgetMs, activeGapMs: req.activeGapMs, projectCache: cache, skipDirs: req.skipDirs || [] });
    return { ...r, projectCache: Object.fromEntries([...cache].slice(-5000)) };
  },
  /** `{origin, roots, dirs}` -> `{items}` (the run dirs: `dirs` when named, else every `<root>/<repo>/.claude/bug-hunter` and `bug-hunter-1a`) */
  async bh(req) {
    const dirs = Array.isArray(req.dirs) && req.dirs.length ? req.dirs : discoverRunDirs(req.roots || []);
    return { items: scanBhDirs(dirs, { origin: req.origin }), runDirs: dirs.length };
  },
  /** `{logs: {deviceOps: path, ...}}` -> `{weeks, items, meta}` (#611, lib/usage-week.js) */
  async weeks(req) {
    return rollupLogs(readLogs(req.logs || {}));
  },
  /** `{roots}` -> `{projects, families}` (each project's Azure DevOps organisation, where it has one: #679) */
  async inventory(req) {
    return inventoryOf(req.roots || [], fs);
  },
};

function createHandler({ post }) {
  return async function onMessage(m) {
    if (!m || typeof m !== 'object' || typeof m.op !== 'string' || !handlers[m.op]) { if (m && m.id !== undefined) post({ id: m.id, error: 'unknown op' }); return; }
    try { post({ id: m.id, result: await handlers[m.op](m.req || {}) }); } catch (e) { post({ id: m.id, error: (e && e.message) || 'failed' }); }
  };
}

const { parentPort } = require('worker_threads');
if (parentPort) {
  const port = parentPort;
  port.on('message', createHandler({ post: (msg) => port.postMessage(msg) }));
}

module.exports = { handlers, createHandler };
