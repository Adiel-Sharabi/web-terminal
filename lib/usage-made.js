'use strict';
// --- What a session produced: commits and pull requests (#632) -------------------------------
//
// Read from the tool calls of a transcript (the main one and its subagents'): a `git commit` that did
// not fail, and the pull request a command or the Azure DevOps tool created. Kept is a COUNT of commits
// and the pull requests' ids - never a command, a message or any output. Pure.
//
// A commit made by a script is not seen: only a command that names it is.

// Where a command word can begin: the start, or after a separator. These run over whole commands on the
// collector's thread, so no two parts of a pattern may match the same text (that backtracks for ever).
const AT = String.raw`(?:^|[\n;&|({])[ \t]*`;
const VALUE = String.raw`(?:[^\s"']|"[^"]*"|'[^']*')+`; // of -C / -c: a word, quoted parts included
const COMMIT_RE = new RegExp(String.raw`${AT}git(?:\s+-[Cc]\s+${VALUE})*\s+commit(?![-\w])`);
const GH_PR_RE = new RegExp(String.raw`${AT}gh\s+pr\s+create(?![-\w])`);
const ADO_SCRIPT_RE = /\b(?:land-via-pr|create-pr)[\w-]*\.ps1\b/i;
const ADO_TOOL = 'mcp__azure-devops__repo_create_pull_request';
const NOTHING_RE = /nothing to commit|nothing added to commit|no changes added to commit|Aborting commit/i;
const SHELLS = new Set(['Bash', 'PowerShell']);
const MAX_PRS = 20;
const MAX_PENDING = 2000;

const textOf = (content) => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n') : '');

/** What a tool call will be asked for when its result arrives, or null. */
function wants(name, input) {
  if (name === ADO_TOOL) return { adoTool: true };
  if (!SHELLS.has(name)) return null;
  const cmd = input && typeof input.command === 'string' ? input.command : '';
  const w = {
    commit: COMMIT_RE.test(cmd) && !/--dry-run\b/.test(cmd),
    ghPr: GH_PR_RE.test(cmd),
    adoScript: ADO_SCRIPT_RE.test(cmd),
  };
  return w.commit || w.ghPr || w.adoScript ? w : null;
}

function createMadeCounter() {
  const pending = new Map(); // tool_use id -> what its result may show
  const answered = new Set(); // a line copied into a transcript again is not counted again
  const prs = new Set();
  let commits = 0;
  const addPr = (id) => { if (prs.size < MAX_PRS) prs.add(id); };

  return {
    /** The content blocks of an assistant line. */
    uses(content) {
      if (!Array.isArray(content)) return;
      for (const b of content) {
        if (!b || b.type !== 'tool_use' || typeof b.id !== 'string' || answered.has(b.id)) continue;
        const w = wants(b.name, b.input);
        if (!w) continue;
        pending.set(b.id, w);
        if (pending.size > MAX_PENDING) pending.delete(pending.keys().next().value);
      }
    },
    /** The content blocks of a user line (the tool results). */
    results(content) {
      if (!Array.isArray(content)) return;
      for (const b of content) {
        if (!b || b.type !== 'tool_result' || !pending.has(b.tool_use_id)) continue;
        const w = pending.get(b.tool_use_id);
        pending.delete(b.tool_use_id);
        answered.add(b.tool_use_id);
        if (b.is_error === true) continue;
        const text = textOf(b.content);
        if (w.commit && !NOTHING_RE.test(text)) commits++;
        if (w.ghPr) {
          const m = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(text);
          if (m) addPr(`${m[1]}/${m[2]}#${m[3]}`.toLowerCase());
        }
        if (w.adoScript) for (const m of text.matchAll(/\/pullrequest\/(\d+)/gi)) addPr(`ado-pr:${m[1]}`);
        if (w.adoTool) {
          const m = /"pullRequestId"\s*:\s*(\d+)/.exec(text);
          if (m) addPr(`ado-pr:${m[1]}`);
        }
      }
    },
    /** `{commits, prs}`, or null when it produced neither. */
    value: () => (commits || prs.size ? { commits, prs: [...prs] } : null),
  };
}

module.exports = { createMadeCounter };
