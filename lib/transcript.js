'use strict';
// Best-effort extraction of Claude's last assistant message from a Claude Code
// transcript JSONL, so a phone push can quote what Claude actually said/asked
// rather than a generic "needs approval" / "is done". Reads only the file tail
// and walks backward to the newest assistant turn that carries text content
// (tool-use-only turns are skipped — we want prose). Any failure (missing file,
// malformed lines) returns '' and the caller pushes its normal message unchanged.
const fs = require('fs');
// The `role:user` rule, in its own dependency-free module precisely so this file
// can use it: requiring lib/recap.js here would close the cycle
// recap -> speech -> transcript (#149).
const { classifyUserTurn, typedTextOf, unwrapPastes } = require('./user-turn');

const TAIL_BYTES = 262144; // last 256KB is plenty for the final few turns
const DEFAULT_MAX = 200;

// --- M1: transcript_path validation ------------------------------------------
// A hook can hand us an arbitrary `transcript_path`; /attention + the ntfy detail
// then read and expose its content. Before trusting one, server.js realpath's the
// candidate + the Claude projects root and asks this pure predicate whether the
// (already resolved) path is a legitimate transcript to read: it must end in
// `.jsonl` AND sit strictly under the projects root. Kept pure (no fs) so the
// containment/extension decision is exhaustively unit-testable — traversal
// attempts, wrong extension, the exact-root edge, and win32 case-insensitivity.
// `platform` is injectable so both OS rules can be tested on any host.
function isAllowedTranscriptPath(resolvedPath, resolvedRoot, platform = process.platform) {
  if (typeof resolvedPath !== 'string' || typeof resolvedRoot !== 'string') return false;
  if (!resolvedPath || !resolvedRoot) return false;
  const isWin = platform === 'win32';
  const casefold = (s) => (isWin ? s.toLowerCase() : s);
  // Extension gate first — only Claude transcript JSONL files.
  if (!casefold(resolvedPath).endsWith('.jsonl')) return false;
  // Normalize separators (win32 accepts both '/' and '\') + case, then strip any
  // trailing separator from the root so the containment compare is unambiguous.
  const sep = isWin ? '\\' : '/';
  const norm = (p) => casefold(isWin ? p.replace(/\//g, '\\') : p);
  const root = norm(resolvedRoot).replace(/[\\/]+$/, '');
  const target = norm(resolvedPath);
  // Strictly inside: the char right after the root must be a separator. This also
  // blocks the "…/projects-evil/x.jsonl" prefix-collision (root itself, with no
  // trailing file, is not a transcript, so equality is intentionally rejected).
  return target.startsWith(root + sep);
}

// #353 - which conversation turn a transcript line IS, decided by the record's own
// `type`, never by `message.role`. The role only says who a message is FROM, and
// a message can be written down more than once: claude 2.1.300 added
// `api-request-blob` lines, a copy of each message as it was sent to the API
// (`{type, sessionId, hash, message:{role, content}}`, no timestamp). Reading the
// role alone made every copy a second bubble - your prompt twice, the first with
// no time - and could hand lastAssistantText an older reply re-sent as history.
// Measured over 161 transcripts: every line carrying a role has a `type`, and only
// `user`/`assistant` records are turns. Anything else is null - a copy, or a
// record type nobody has looked at yet, which is safer unshown than shown twice.
function _turnRole(obj) {
  return obj && (obj.type === 'user' || obj.type === 'assistant') ? obj.type : null;
}

// Pull the concatenated text blocks out of one transcript line's object, but
// only if it is an assistant turn. Handles both the array-of-blocks content
// shape and the (older) plain-string content shape.
function _assistantText(obj) {
  if (_turnRole(obj) !== 'assistant') return '';
  const m = obj.message;
  const content = m && m.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter(b => b && b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join(' ')
      .trim();
  }
  return '';
}

// The id of the API message an assistant line belongs to (`message.id`), or null. Bounded: it is
// a wire field, and a hand-edited file must not make it a way to carry bulk.
function _messageId(obj) {
  const id = obj && obj.message && obj.message.id;
  return typeof id === 'string' && id.length > 0 && id.length <= 100 ? id : null;
}

// --- G5: structured transcript pagination ------------------------------------
// The companion app's chat view needs the whole conversation as typed turns, not
// just the last message. These helpers are PURE (no fs) so the parsing, tool-use
// extraction, cursor codec, and backward paginator are all exhaustively unit-
// testable; server.js supplies the file I/O (a chunk reader) at call time.

const TURN_TEXT_CAP = 65536;        // 64KB per turn (truncate + '…')
const TOOL_PREVIEW_CAP = 80;        // first ~80 chars of the stringified tool input
const TOOL_INPUT_CAP = 2000;        // per-field cap of a tool_use input (rich cards)
const TOOL_RESULT_CAP = 4000;       // cap of a tool_result's text (rich cards)
const DEFAULT_PAGE = 50;            // turns per page when the client omits `limit`
const MAX_PAGE = 200;               // hard cap so one request can't pull the world
const SCAN_CHUNK = 262144;          // 256KB backward-read chunk

// Defensive ANSI/escape-sequence strip. Transcript prose is normally clean, but a
// tool result or pasted blob can carry terminal control bytes; the chat view must
// render plain text, never move the cursor or set colors. The rule itself lives in
// `lib/ansi.js` — it is re-exported below, so `lib/speech.js` and
// `lib/transcript-codex.js` keep importing it from here exactly as before.
const { stripAnsi } = require('./ansi');
const { clipAtWord } = require('./clip-text');

// --- #42: cwd -> Claude project-dir encoding (SINGLE source of truth) ---------
// Claude Code stores a project's transcripts under
// <claudeHome>/.claude/projects/<dir>, where <dir> is the working directory with
// EVERY non-alphanumeric character replaced by '-' — drive colon, path separators,
// underscores, dots, spaces, unicode all become '-'; case is preserved; runs are
// NOT collapsed (each char -> one dash). Verified empirically against
// ~/.claude/projects, e.g. C:\dev\Acme_Core -> C--dev-Acme-Core and
// C:\dev\acme\.claude-tmp -> C--dev-acme--claude-tmp.
// This is the ONE encoder: server.js (deriveTranscriptPath) and pty-worker.js
// (Claude-session-from-dir detection) both call it. The old inline copies only
// replaced '\'/'/', leaving '_'/'.'/space intact, so any such cwd resolved to a
// non-existent dir and the Chat lens vanished for that session (#42).
function claudeProjectDirName(cwd) {
  return typeof cwd === 'string' ? cwd.replace(/[^a-zA-Z0-9]/g, '-') : '';
}

// Cap one turn's text: strip control sequences, then bound the length so a single
// runaway turn can't bloat a page. Mirrors lastAssistantText's ellipsis contract
// (result length === cap when truncated).
function _capTurnText(s) {
  const clean = stripAnsi(s);
  return clean.length > TURN_TEXT_CAP ? clean.slice(0, TURN_TEXT_CAP - 1) + '…' : clean;
}

// Pull user-turn text out of one line object: string content, or the text blocks
// of an array content. tool_result blocks are plumbing (not conversation) and are
// ignored here — a user line carrying ONLY tool_result(s) yields '' and is skipped
// by the caller. Never returns assistant text (role-gated by parseTranscriptTurn).
function _userText(obj) {
  const m = obj && obj.message;
  const content = m && m.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .filter(b => b && b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n')
      .trim();
  }
  return '';
}

// --- #249: a prompt sent while the agent is WORKING is not a `role:user` line -
// Claude Code records a prompt submitted mid-turn as an ATTACHMENT — never as a
// user message:
//
//   {"type":"attachment","timestamp":"…",
//    "attachment":{"type":"queued_command","prompt":"…",
//                  "commandMode":"prompt","origin":{"kind":"human"}, …}}
//
// So a parser that reads only `user`/`assistant` lines never sees the prompt at
// all, and the ONLY thing showing it in the chat lens was the client's optimistic
// "Queued" echo (#31) — which renders after every transcript turn and after the
// working indicator, i.e. BELOW everything the agent produced in reply to it.
// That is the reported wrong order. Worse, the echo reconciles by comparing
// itself against a turn's `typedText` (#149): against a turn that does not exist
// it can never match, so once the session leaves `working` the echo's 90s safety
// timeout DELETES it and the prompt leaves chat entirely.
//
// Measured over 972 transcripts / 641 `queued_command` records: 80 of the 87
// human-typed ones have no matching `role:user` turn anywhere in their session,
// and exactly one has a match nearby — a genuine second send, after the turn was
// interrupted and the user re-typed the sentence 28s later. So emitting a turn
// here duplicates nothing that was measured.
//
// TWO GATES, both from that corpus, both narrowing rather than sniffing:
//  * `commandMode === 'prompt'` — the other value is `task-notification` (520 of
//    the 641), harness plumbing. Admitting them would add 520 muted rows
//    (`classifyUserTurn` reads one as `system`, so this is noise rather than a
//    mislabelled bubble), and 34 of them RESTATE a notification that already
//    arrives as a real `role:user` turn — matched on the `<task-id>` they share,
//    which is the only sound comparison: not one of the 520 is textually
//    identical to a user turn, so a prefix match answers whatever length you
//    pick and means nothing.
//
// THE SECOND GATE IS GONE, AND ITS JOB MOVED RATHER THAN VANISHED (#250). It read
// `origin.kind === 'human'`, excluding the 35 `peer` records — another agent's
// message, wrapped in `<agent-message from="…">` or `<cross-session-message …>`.
// Neither signature was known to `classifyUserTurn`, so such a prompt read as
// `human` and admitting one would have put a peer's words in a "You" bubble. The
// cost of refusing was that a teammate message sent mid-turn was invisible in the
// chat lens — #249's own symptom, for a different sender. Now that
// `lib/user-turn.js` knows both wrappers, the CLASSIFIER decides the bubble and
// this gate has nothing left to add: re-deriving "is this a peer" from `origin`
// beside a module that owns the question is the #227 mistake (sharing a module is
// not sharing an answer). `typedTextOf` yields '' for a teammate turn, so the
// "Queued" echo still cannot reconcile against somebody else's message.
//
// `origin.kind` is therefore READ BY NOBODY here. That is deliberate: the wrapper
// is in the prompt text itself, which is the thing the classifier gets to see, and
// a record whose origin says `peer` while its text carries no wrapper is one this
// module has never observed and would have no honest label for.
//
// The `rendered` field restates the prompt inside a `<system-reminder>` aimed at
// the agent. That is not what the user typed, so the turn is built from `prompt`
// alone — the same reason `typedText` exists rather than comparing raw text.
function _queuedPromptText(obj) {
  const a = obj && obj.attachment;
  if (!a || a.type !== 'queued_command') return '';
  if (a.commandMode !== 'prompt') return '';
  const p = a.prompt;
  if (typeof p === 'string') return p.trim();
  // A queued prompt carrying a pasted image arrives as content blocks. Text only
  // — the image is base64 bytes that must not be shipped to a client.
  if (Array.isArray(p)) {
    return p
      .filter(b => b && b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n')
      .trim();
  }
  return '';
}

// Collect the tool_use blocks of an assistant line as compact chips for the chat
// view: {name, inputPreview}. inputPreview is the first ~80 chars of the input
// JSON, ANSI-stripped, so the app can show "Bash: {"command":"npm test"…}" without
// shipping (or trusting) the full input. Non-assistant lines have no tool_use.
function _toolUses(obj) {
  const m = obj && obj.message;
  const content = m && m.content;
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const b of content) {
    if (!b || b.type !== 'tool_use') continue;
    let preview = '';
    try { preview = JSON.stringify(b.input == null ? {} : b.input); } catch { preview = ''; }
    preview = stripAnsi(preview);
    if (preview.length > TOOL_PREVIEW_CAP) preview = preview.slice(0, TOOL_PREVIEW_CAP - 1) + '…';
    // `id` pairs the tool_use with its later tool_result (see extractToolResults +
    // scanTurnsBackward); `input` is the ANSI-stripped, per-field-capped input so
    // the app can render rich cards (Bash command, Task description, file path…).
    out.push({
      name: (b && typeof b.name === 'string') ? b.name : '',
      inputPreview: preview,
      id: (b && typeof b.id === 'string') ? b.id : '',
      input: _capInput(b.input),
    });
  }
  return out;
}

// A tool_use `input` reduced for shipping to the chat: ANSI-stripped, with every
// string value (and any nested array/object, compact-stringified) capped so a
// giant command/patch can't bloat a turn. Non-objects → {}.
function _capInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const cap = (s) => {
    s = stripAnsi(String(s));
    return s.length > TOOL_INPUT_CAP ? s.slice(0, TOOL_INPUT_CAP - 1) + '…' : s;
  };
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === 'string') out[k] = cap(v);
    else if (typeof v === 'number' || typeof v === 'boolean' || v == null) out[k] = v;
    else { try { out[k] = cap(JSON.stringify(v)); } catch { out[k] = ''; } }
  }
  return out;
}

// The text of a tool_result's content (string, or the text/image blocks of an
// array), ANSI-stripped and capped. Images collapse to a `[image]` marker (the
// bytes aren't shipped). Used to attach a tool's OUTPUT to its tool_use.
function _resultText(content) {
  let text = '';
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    text = content
      .map((c) => {
        if (!c) return '';
        if (c.type === 'text' && typeof c.text === 'string') return c.text;
        if (c.type === 'image') return '[image]';
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  text = stripAnsi(text).trim();
  return text.length > TOOL_RESULT_CAP ? text.slice(0, TOOL_RESULT_CAP - 1) + '…' : text;
}

// Pull the tool_result blocks out of one JSONL line (they ride on user lines as
// plumbing). Returns [{ id: tool_use_id, text }]. PURE — unit-testable.
function extractToolResults(line) {
  let obj;
  try { obj = JSON.parse(line); } catch { return []; }
  const content = obj && obj.message && obj.message.content;
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const b of content) {
    if (!b || b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') continue;
    out.push({ id: b.tool_use_id, text: _resultText(b.content) });
  }
  return out;
}

// Total context tokens carried into this assistant turn's request: the fresh
// input plus both cache tiers. This is what fills the context window, so the app
// can derive an approximate ctx% for sessions whose live status line isn't
// posting (idle). Returns null when the line has no usage block.
function _ctxTokens(obj) {
  const u = (obj && obj.message && obj.message.usage) || (obj && obj.usage);
  if (!u || typeof u !== 'object') return null;
  const n = (v) => (typeof v === 'number' && v > 0 ? v : 0);
  const total =
    n(u.input_tokens) + n(u.cache_read_input_tokens) + n(u.cache_creation_input_tokens);
  return total > 0 ? total : null;
}

// Parse ONE transcript JSONL line into a typed chat turn, or null if the line is
// not conversational and should be skipped. Skips: JSON.parse failures; assistant
// lines with neither text nor tool_use; user lines with no text (e.g. tool_result-
// only plumbing). ts comes from the line's `timestamp` when present, else null.
// PURE — safe to unit-test with hand-written line strings.
function parseTranscriptTurn(line) {
  let obj;
  try { obj = JSON.parse(line); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  const role = _turnRole(obj);
  const ts = typeof obj.timestamp === 'string' ? obj.timestamp : null;

  if (role === 'assistant') {
    const text = _capTurnText(_assistantText(obj));
    const toolUses = _toolUses(obj);
    if (!text && toolUses.length === 0) return null; // nothing to show
    const turn = { role: 'assistant', text, toolUses, ts, ctxTokens: _ctxTokens(obj) };
    // #571 - Claude writes each content block of ONE message on its own line; the message's id
    // is what says which lines are one reply. Only when the line has one (Codex has none).
    const messageId = _messageId(obj);
    if (messageId) turn.messageId = messageId;
    return turn;
  }
  if (role === 'user') {
    const text = _capTurnText(_userText(obj));
    if (!text) return null; // tool_result-only / empty → plumbing, skip
    // #149 — what the user actually TYPED, alongside what is readable. The chat
    // lens's optimistic "Queued" echo has to recognise its own prompt coming back,
    // and neither `text` (reminder blocks stapled on, slash commands as a tag
    // trio) nor recap's `body` (which folds `<command-message>` prose in) can be
    // compared against. `''` for every turn the human did not type, which is what
    // stops an echo matching a teammate message. Derived from the already-capped
    // `text` so the two can never disagree about the same turn.
    // #163 — the record's OWN answer to "did a human write this?". A skill is
    // expanded into a `role:user` turn carrying the whole SKILL.md with no
    // wrapper, so no content signature can catch it; the harness marks such a
    // turn `isMeta`. This is the ONLY place with both the record and the rule, so
    // it is where the flag has to be read. The verdict is published as `userKind`
    // rather than kept private, because the companion carries a weaker twin of
    // the classifier and would otherwise need a fourth signature it cannot
    // derive — one owner for the rule, the clients read the answer.
    const isMeta = obj.isMeta === true;
    // #333 — a compaction summary is flagged on its record too, and its text no
    // longer always opens with the sentence the text signature anchors on.
    // Published as its own field (only when true) because `userKind` cannot say
    // it: the summary is `system`, like a hook or a notification, and the chat
    // lens folds THIS one away rather than printing pages of it.
    const isCompactSummary = obj.isCompactSummary === true;
    const opts = { isMeta, isCompactSummary };
    const turn = {
      role: 'user',
      text: unwrapPastes(text), // #296 - classified from the wrapped text above, shown without the wrapper
      typedText: _capTurnText(typedTextOf(text, opts)),
      userKind: classifyUserTurn(text, opts).kind,
      toolUses: [],
      ts,
    };
    if (isCompactSummary) turn.compactSummary = true;
    return turn;
  }
  // #249 — a prompt the user sent while the agent was working. See the note above
  // `_queuedPromptText`. Built into the SAME shape as a typed user turn, at its own
  // byte position, so it renders where it belongs (above the reply) and the chat
  // lens's "Queued" echo has something to reconcile against. Deliberately last:
  // every line that already parsed as a turn keeps parsing exactly as before.
  if (obj.type === 'attachment') {
    const text = _capTurnText(_queuedPromptText(obj));
    if (!text) return null;
    // #163's flag sits on the ATTACHMENT for this line shape, not on the record.
    // Measured over 641 `queued_command` records: top-level `isMeta` is set on
    // ZERO of them, `attachment.isMeta` on exactly the 34 peer ones and never on
    // the 87 human ones. Copying `obj.isMeta` from the `role:user` branch above —
    // where it IS the record's own field — would be a check that cannot fire.
    //
    // With the origin gate gone (#250) this flag is no longer redundant with
    // anything — it is the BACKSTOP under the wrapper signatures. It is set on all
    // 35 peer records and on none of the 96 human ones, so a peer message arriving
    // under some FOURTH wrapper nobody has seen classifies `meta` ("Injected",
    // muted, left-aligned) instead of `human`. Unlabelled is a poor outcome; a
    // "You" bubble for a peer's words is the bug, and this is what stops it being
    // reachable by an unrecognised shape.
    //
    // It is a backstop rather than the rule, and the tests say so: the peer specs
    // assert `teammate` SPECIFICALLY, never merely "not human". Asserting the
    // negation would pass on this flag alone and pin nothing about the signatures —
    // #249's vacuous-negative trap, in its new position.
    //
    // Which way it fails is unchanged: if a future version ever marks a
    // HUMAN-origin queued prompt `isMeta`, this publishes `typedText: ''` and the
    // prompt goes back to being invisible in chat. That is #249 itself returning,
    // so it is the first line to check if it ever does.
    const opts = { isMeta: obj.attachment.isMeta === true };
    return {
      role: 'user',
      text: unwrapPastes(text),
      typedText: _capTurnText(typedTextOf(text, opts)),
      userKind: classifyUserTurn(text, opts).kind,
      toolUses: [],
      ts,
    };
  }
  return null; // system / summary / other line types are not conversation
}

// Opaque cursor codec. A cursor is just a byte offset of a line START in the
// transcript file, base64'd so the client treats it as opaque. Decoding rejects
// anything that isn't a clean non-negative integer (caller then 400s).
function encodeCursor(offset) {
  return Buffer.from(String(offset), 'utf8').toString('base64');
}
function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || !cursor) return null;
  let s;
  try { s = Buffer.from(cursor, 'base64').toString('utf8'); } catch { return null; }
  if (!/^\d+$/.test(s)) return null;          // must be pure digits
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  // Round-trip guard: reject padding/whitespace tricks that decode to the same
  // digits but weren't produced by encodeCursor.
  if (encodeCursor(n) !== cursor) return null;
  return n;
}

// Backward paginator (PURE — I/O is injected). Walks the transcript from `before`
// (exclusive byte offset; file end when null) toward the file start, reading fixed
// chunks via readChunk(offset, length) -> Buffer, reconstructing complete lines
// across chunk boundaries, and collecting up to `limit` parseable turns. Because it
// reads only what a page needs, a tens-of-MB transcript costs a few chunks, not a
// full-file read.
//
// Returns { turns, cursor, hasMore }:
//   - turns : newest-LAST array of typed turns (collected newest-first, reversed).
//   - hasMore: true if we stopped on `limit` before reaching the file start (older
//     turns remain). false once byte 0 is consumed. NOTE: hasMore can be true while
//     the next page turns out empty — when only non-conversational lines (tool_result
//     plumbing, malformed) precede the cursor. The client simply gets a final empty
//     page with hasMore=false; no turns are ever lost.
//   - cursor : opaque token = the line-start offset of the OLDEST turn on this page,
//     to be passed back as `before` for the previous page. null when hasMore=false
//     or the page is empty.
//
// The paginator is AGENT-AGNOSTIC: chunking, line reassembly, the cursor codec and
// the tool_use<-tool_result pairing are identical for every coding agent, only the
// per-line JSON shape differs. `opts.parseLine` / `opts.extractResults` inject that
// shape (see lib/agents.js); both default to the Claude Code parsers below, so every
// existing caller is unaffected.
function scanTurnsBackward(readChunk, fileSize, opts = {}) {
  const limit = Math.max(1, Math.min(MAX_PAGE, opts.limit || DEFAULT_PAGE));
  const chunkSize = opts.chunkSize || SCAN_CHUNK;
  const parseLine = opts.parseLine || parseTranscriptTurn;
  const extractResults = opts.extractResults || extractToolResults;
  const end = (opts.before == null) ? fileSize : opts.before; // exclusive upper bound
  let bufStart = end;                 // buf holds bytes [bufStart, hi)
  let hi = end;
  let buf = Buffer.alloc(0);
  const turns = [];                   // newest-first
  let oldestStart = end;              // line-start offset of the oldest kept turn
  let reachedStart = false;
  const resultsById = new Map();      // tool_use_id -> output text (for rich cards)

  const take = (lineStart, lineBuf) => {
    const s = lineBuf.toString('utf8');
    // Scanning newest→oldest, a tool_result line is seen BEFORE its (older)
    // tool_use, so the map is ready to attach when the tool_use turn is built.
    for (const r of extractResults(s)) {
      if (!resultsById.has(r.id)) resultsById.set(r.id, r.text);
    }
    const turn = parseLine(s);
    if (turn) { turns.push(turn); oldestStart = lineStart; }
  };

  while (turns.length < limit) {
    const nl = buf.lastIndexOf(0x0a); // last '\n' in the loaded window
    if (nl === -1) {
      if (bufStart === 0) {
        // No newline before us and we're at the file head → buf is the first line.
        reachedStart = true;
        take(0, buf);
        break;
      }
      // Need more bytes to the left to find this line's start.
      const readLen = Math.min(chunkSize, bufStart);
      const chunk = readChunk(bufStart - readLen, readLen);
      buf = Buffer.concat([chunk, buf]);
      bufStart -= readLen;
      continue;
    }
    // The line to the RIGHT of this newline is complete: [bufStart+nl+1, hi).
    const lineStart = bufStart + nl + 1;
    take(lineStart, buf.slice(nl + 1));
    // Drop the processed line and its terminating newline; keep scanning left.
    buf = buf.slice(0, nl);
    hi = bufStart + nl;
  }

  // Attach each tool's captured output to its tool_use (by id).
  for (const t of turns) {
    for (const tu of t.toolUses || []) {
      if (tu.id && resultsById.has(tu.id)) tu.result = resultsById.get(tu.id);
    }
  }

  turns.reverse(); // newest-last for the chat view
  const hasMore = !reachedStart;
  const cursor = (hasMore && turns.length > 0) ? encodeCursor(oldestStart) : null;
  return { turns, cursor, hasMore };
}

// --- subagent trace: chat-mode parity with the terminal's subagent panel ------
// Claude Code stores each spawned subagent's OWN transcript beside the main one:
//   <projectsDir>/<projectDir>/<sessionId>/subagents/agent-<agentId>.jsonl
// with a sidecar agent-<agentId>.meta.json:
//   { agentType, description, toolUseId, parentAgentId?, spawnDepth }
// where `toolUseId` === the parent Task tool_use `id` in the main transcript. So a
// Task card in the chat view can drill into that subagent's turns. Crucially the
// subagent .jsonl uses the SAME per-line turn shape as the main transcript, so
// scanTurnsBackward / parseTranscriptTurn parse it UNCHANGED — one parser, no
// duplication (SSOT). server.js supplies the file I/O (readdir + read the metas +
// chunk-read the agent .jsonl); the helpers here stay PURE and unit-testable.

const SUBAGENT_STR_CAP = 400; // agentType/description are short labels

function _saStr(s) {
  if (typeof s !== 'string') return '';
  const clean = stripAnsi(s);
  return clean.length > SUBAGENT_STR_CAP ? clean.slice(0, SUBAGENT_STR_CAP - 1) + '…' : clean;
}

// Parse one agent-*.meta.json text into { agentType, description, toolUseId } (all
// capped strings), or null when it's malformed or carries no toolUseId — without a
// toolUseId it can't be linked to a Task tool_use, so it's unusable here. PURE.
function parseAgentMeta(text) {
  let obj;
  try { obj = JSON.parse(text); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  const toolUseId = typeof obj.toolUseId === 'string' ? obj.toolUseId : '';
  if (!toolUseId) return null;
  return {
    agentType: _saStr(obj.agentType),
    description: _saStr(obj.description),
    toolUseId,
  };
}

// The set of tool_use_ids that already carry a tool_result in a block of transcript
// text (i.e. the tool has FINISHED). This is the one signal for whether a Task's
// subagent is still running: a Task with no tool_result yet is in flight. PURE.
function collectResolvedIds(text) {
  const set = new Set();
  if (typeof text !== 'string' || !text) return set;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    for (const r of extractToolResults(line)) set.add(r.id);
  }
  return set;
}

// #441 - what Claude records as a tool call's result when the user turns it down with Esc:
// the line's own `toolUseResult` field (the plain rejection; "Chat about this" writes an
// "Error: ..." string there instead, and an answer writes an object). Measured on claude
// 2.1.319: a separate "[Request interrupted by user for tool use]" line follows ~8 ms
// later, so the field on the result line itself is read - no window between two writes.
const REJECTED_TOOL_USE = 'User rejected tool use';

// What became of ONE tool call (#423/#441): null while the text holds no tool_result for
// `id`, else { interrupted } - true when the result is the plain rejection Esc writes,
// after which Claude ends the turn and fires no hook. Matched by id only. PURE.
function toolResultOutcome(text, id) {
  if (typeof text !== 'string' || !text || typeof id !== 'string' || !id) return null;
  let out = null;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || !line.includes(id)) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const content = obj && obj.message && obj.message.content;
    if (!Array.isArray(content)) continue;
    if (content.some((b) => b && b.type === 'tool_result' && b.tool_use_id === id)) {
      out = { interrupted: obj.toolUseResult === REJECTED_TOOL_USE };
    }
  }
  return out;
}

// Attach a lightweight subagent stub — { agentType, description, running } — to
// every tool_use in `turns` whose id resolves to a subagent meta (lookupMeta). The
// meta's toolUseId IS the spawning tool_use's id, so the id match — not the tool
// NAME — is the authoritative "this spawned a subagent" signal: the CLI names it
// `Task`, but other Claude Code hosts name it `Agent`, and gating on a name would
// silently miss those. A subagent is `running` when it has produced no result yet:
// neither an in-page tool_result (scanTurnsBackward set tu.result) NOR one in the
// resolved-id set (isResolved(id), typically built from the parent tail). The two
// sources together are robust on any page — the live tail (no result → running)
// and deep-history pages (finished long ago → resolved). PURE (predicates
// injected); mutates + returns `turns`.
function attachSubagentStubs(turns, lookupMeta, isResolved) {
  for (const t of turns || []) {
    for (const tu of (t && t.toolUses) || []) {
      if (!tu || !tu.id) continue;
      const meta = lookupMeta(tu.id);
      if (!meta) continue;
      const resolved = (tu.result != null) || !!(isResolved && isResolved(tu.id));
      tu.subagent = {
        agentType: meta.agentType || '',
        description: meta.description || '',
        running: !resolved,
      };
    }
  }
  return turns;
}

// --- #19: pending interactive question (AskUserQuestion) ---------------------
// Claude's AskUserQuestion is a tool call, so its full structure (questions,
// headers, options, multiSelect) is in the transcript as a `tool_use` block —
// no need to scrape the TUI screen. The companion app renders it as a native
// overlay. A question is PENDING until a matching `tool_result` (same
// tool_use_id) appears; once answered it stops being surfaced. PURE (text in,
// object out) so it's exhaustively unit-testable; server.js reads the tail.
const PQ_MAX_QUESTIONS = 10;
const PQ_MAX_OPTIONS = 24;
const PQ_STR_CAP = 800;
// The QUESTION text is the one string a person must read whole to answer: a real one is
// a paragraph (measured max 1221 chars over 116 calls, 7 of them cut mid-word at 800,
// #383). Its own budget, so labels and descriptions keep the tight cap. Bounded:
// PQ_MAX_QUESTIONS x 4000 = 40 KB per payload.
const PQ_QUESTION_CAP = 4000;
// A preview is a multi-line BLOCK (a code snippet, a diff, a mock-up), not a
// label or a one-line blurb, so it gets its own budget rather than sharing the
// 800 sized for those. Kept deliberately modest, and the number to weigh it
// against is the WORST CASE: PQ_MAX_QUESTIONS x PQ_MAX_OPTIONS on one payload
// takes the per-option budget from 1600 to 3600 bytes, so that ceiling moves
// ~384KB -> ~864KB — a 2.25x rise, not a wash. It is still bounded and still
// unreachable by any real prompt (three or four options, ~30 lines of code
// each), which is why the rise is acceptable rather than why it is small.
const PQ_PREVIEW_CAP = 2000;

// #662 - Claude marks the option it recommends in the option's own label ("Yes (Recommended)"; the
// AskUserQuestion tool asks for exactly that). THE rule: the shaped option carries it as
// `recommended: true`, and Mission Control's ask (lib/mc-questions.js) reads the same predicate.
const RECOMMENDED_RE = /\(recommended\)/i;
function isRecommendedLabel(label) {
  return typeof label === 'string' && RECOMMENDED_RE.test(label);
}

function _pqCap(s, cap) {
  if (typeof s !== 'string') return '';
  const clean = stripAnsi(s);
  return clean.length > cap ? clean.slice(0, cap - 1) + '…' : clean;
}

function _pqStr(s) {
  return _pqCap(s, PQ_STR_CAP);
}

function _pqQuestion(s) {
  return typeof s === 'string' ? clipAtWord(stripAnsi(s), PQ_QUESTION_CAP) : '';
}

// Shape an AskUserQuestion tool_use `input` into the app-facing question list,
// bounding counts/lengths and dropping malformed/empty entries.
//
// `hasPreview` is the one derived field here, and it is load-bearing rather than
// decorative: when ANY option of a question carries a `preview`, Claude renders
// that question SIDE-BY-SIDE (option list left, preview box right) instead of as
// a compact list, and the two layouts answer to different keys — a row digit
// SELECTS in the compact layout but only MOVES THE HIGHLIGHT in the side-by-side
// one. A client that cannot see the layout cannot build a correct key sequence,
// which is exactly how a two-question prompt whose first question had previews
// came to submit with that question blank. Layout is per-QUESTION, not
// per-prompt: measured 2026-08-03 against claude 2.1.220, a previewed Q1
// rendered side-by-side while the same prompt's preview-less multi-select Q2
// rendered compact.
//
// The preview BODY rides along too (#145), capped on its own budget. It used to
// be dropped here — correctly, while `hasPreview` existed only to pick a key
// sequence and nothing rendered the body. That stopped being true the moment
// the overlay could show it, and the side-by-side layout is precisely the one
// where the preview carries the decision: reported 2026-08-19, a three-option
// prompt whose labels were "Land #182" / "Play closed track upload" / "Leave
// it" kept every package name, snippet and blocker in the preview box, so the
// chat lens was strictly less informative than the terminal.
//
// `hasPreview` is derived from the RAW option list, NOT from the shaped one, and
// that ordering is load-bearing. The shaped list can LOSE a preview three ways —
// its option had no label and was filtered out, it fell past PQ_MAX_OPTIONS, or
// the body was a non-string / whitespace and so was never attached. (Capping is
// NOT one of them: _pqCap truncates, it can never empty a non-empty preview.)
// Recomputing the flag downstream would let any of those three silently flip the
// question to the compact layout — and the layout decides what every answer key
// MEANS (#19/#84/#143).
function _shapeQuestions(input) {
  const qs = input && Array.isArray(input.questions) ? input.questions : [];
  const out = [];
  for (const q of qs.slice(0, PQ_MAX_QUESTIONS)) {
    if (!q || typeof q !== 'object') continue;
    const options = Array.isArray(q.options) ? q.options : [];
    const kept = options.slice(0, PQ_MAX_OPTIONS);
    const shaped = {
      header: _pqStr(q.header),
      question: _pqQuestion(q.question),
      multiSelect: q.multiSelect === true,
      // `options`, NOT `kept` — the RAW list, before the PQ_MAX_OPTIONS slice.
      // Claude lays the question out from ALL of its options, so a preview
      // carried only by one past the cap still makes the selector side-by-side
      // while this flag would have called it compact. See the rule above; it
      // named the slice as one of the three ways the shaped list loses a
      // preview, and reading `kept` here was precisely that mistake.
      hasPreview: options.some(o => o && typeof o.preview === 'string' && o.preview.trim() !== ''),
      options: kept
        .map(o => {
          const opt = { label: _pqStr(o && o.label), description: _pqStr(o && o.description) };
          // Attached only when there is something to render, so a client never
          // has to tell "no preview" from "an empty one".
          const preview = _pqCap(o && o.preview, PQ_PREVIEW_CAP);
          if (preview.trim() !== '') opt.preview = preview;
          // #662 - present only when true, so an option without it reads as before.
          if (isRecommendedLabel(opt.label)) opt.recommended = true;
          return opt;
        })
        .filter(o => o.label),
    };
    if (shaped.options.length > 0) out.push(shaped);
  }
  return out;
}

// Find the newest unanswered AskUserQuestion tool_use in a block of transcript
// text and return { toolUseId, questions } — or null when none is pending.
function pendingQuestion(text) {
  if (typeof text !== 'string' || !text) return null;
  const resolved = new Set();  // tool_use_ids that already have a tool_result
  const asks = [];             // { id, questions } in file order
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const content = obj && obj.message && obj.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'tool_use' && b.name === 'AskUserQuestion' && typeof b.id === 'string') {
        const questions = _shapeQuestions(b.input);
        if (questions.length > 0) asks.push({ id: b.id, questions });
      } else if (b.type === 'tool_result' && typeof b.tool_use_id === 'string') {
        resolved.add(b.tool_use_id);
      }
    }
  }
  for (let i = asks.length - 1; i >= 0; i--) {
    if (!resolved.has(asks[i].id)) {
      return { toolUseId: asks[i].id, questions: asks[i].questions };
    }
  }
  return null;
}

function lastAssistantText(transcriptPath, maxLen = DEFAULT_MAX) {
  const out = lastAssistantRaw(transcriptPath).replace(/\s+/g, ' ').trim();
  return out.length > maxLen ? out.slice(0, maxLen - 1).trimEnd() + '…' : out;
}

/// The last assistant message as written: its line breaks kept (a TL;DR heading needs them), not cut.
function lastAssistantRaw(transcriptPath) {
  try {
    if (!transcriptPath) return '';
    const size = fs.statSync(transcriptPath).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const len = size - start;
    if (len <= 0) return '';
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(transcriptPath, 'r');
    try { fs.readSync(fd, buf, 0, len, start); } finally { fs.closeSync(fd); }
    let text = buf.toString('utf8');
    // If we started mid-file, drop the leading partial line.
    if (start > 0) { const nl = text.indexOf('\n'); if (nl >= 0) text = text.slice(nl + 1); }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const out = _assistantText(obj).trim();
      if (out) return out;
    }
    return '';
  } catch { return ''; }
}

module.exports = {
  lastAssistantText,
  lastAssistantRaw,
  isAllowedTranscriptPath,
  // G5 structured transcript
  parseTranscriptTurn,
  scanTurnsBackward,
  extractToolResults,
  encodeCursor,
  decodeCursor,
  stripAnsi,
  claudeProjectDirName,
  DEFAULT_PAGE,
  MAX_PAGE,
  // Shared sanitise/cap primitives. The per-agent parsers (lib/transcript-codex.js)
  // MUST reuse these rather than re-deriving the caps, so one turn/tool/result size
  // limit governs every agent's transcript.
  capTurnText: _capTurnText,
  capInput: _capInput,
  resultText: _resultText,
  // subagent trace (chat-mode parity with the terminal subagent panel)
  parseAgentMeta,
  collectResolvedIds,
  toolResultOutcome,
  attachSubagentStubs,
  // #19 pending interactive question
  pendingQuestion,
  // Shape an AskUserQuestion tool_input into the app-facing question list. Used
  // by the live PreToolUse-hook path (server.js) as well as the transcript scan.
  shapeQuestions: _shapeQuestions,
  isRecommendedLabel,
  // Exported so the spec asserts against the real budget instead of restating
  // the number — the one thing that would let the cap drift unnoticed (#145).
  PQ_PREVIEW_CAP,
  PQ_QUESTION_CAP,
  // Same reason (#143): the spec builds an option list one past the cap to pin
  // that `hasPreview` is read from the RAW options and not from the slice.
  PQ_MAX_OPTIONS,
};
