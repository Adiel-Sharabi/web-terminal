'use strict';
// #834 - find `<conversation-id>.jsonl` under a Claude projects root, for the session whose
// transcript is not where its cwd says (lib/agents.js claude resolveTranscript).
//
// This runs SYNCHRONOUSLY on the server's loop, and a conversation with no file is asked about
// again on every poll and every supervisor scan. A recursive walk of a real tree (5,500 folders,
// about 200 ms a call) held the loop for seconds at a time. So:
//   - one level only: Claude writes `<root>/<encoded-cwd>/<id>.jsonl`. Everything deeper is a
//     conversation's own subfolder (subagents, tool results), never a transcript of this name;
//   - a miss is remembered for a short while. The cwd's own path is checked before this is
//     called, so only a transcript that appears ELSEWHERE is seen up to that much later.

const path = require('path');

const MISS_TTL_MS = 10000;
const MISS_CAP = 1000;

/** A finder `(root, name) => path | ''`. [fs] and [now] are injectable for the spec. */
function createBasenameFinder({ fs = require('fs'), now = Date.now, missTtlMs = MISS_TTL_MS } = {}) {
  const missed = new Map(); // "<root>\n<name>" -> when it was last not found
  return function findByBasename(root, name) {
    if (!name || name !== path.basename(name)) return ''; // a NAME, never a path: the walk this replaced matched entry names only
    const key = `${root}\n${name}`;
    const at = missed.get(key);
    if (at !== undefined && now() - at < missTtlMs) return '';
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { /* no root: a miss */ }
    for (const e of entries) {
      const p = e.isDirectory() ? path.join(root, e.name, name) : path.join(root, e.name);
      if (e.isDirectory() ? fs.existsSync(p) : e.name === name) {
        missed.delete(key);
        return p;
      }
    }
    if (missed.size >= MISS_CAP) missed.clear();
    missed.set(key, now());
    return '';
  };
}

module.exports = { createBasenameFinder, MISS_TTL_MS };
