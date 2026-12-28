'use strict';
// #975 - what a teleported cloud conversation says. PURE: text in, values out (lib/cloud-cli.js reads the file).
//
// `claude --teleport` writes a normal transcript, then appends lines of its own. Those are cut here
// before anything is read off it (measured, CLI 2.1.358 - docs/findings/operations.md, #975):
// a meta user line "This session is being continued from another machine...", the local `/usage`
// lines after it, and - when the cloud turn is unfinished - a FAKE assistant line before it.

const transcript = require('./transcript');

const MARKER = 'This session is being continued from another machine';
const FAKE_ANSWER = 'No response requested.';
const SYNTHETIC = '<synthetic>';
const INTERRUPTED = '[Request interrupted by user';
// `tool_use`, `pause_turn` and no reason at all are a turn still going.
const ENDING_STOPS = new Set(['end_turn', 'max_tokens', 'refusal', 'stop_sequence']);
const LAST_TEXT_CAP = 300;
const SKEW_MS = 2 * 60 * 1000; // the cloud's clock against this machine's
// #991 - what a teleported copy holds where a call has no result (measured): never an answer.
const STAND_IN = '[Tool call result not in this copy';
const APPROVAL_AFTER_MS = 3 * 60 * 1000;

function parse(line) {
  try {
    const o = JSON.parse(line);
    return o && typeof o === 'object' ? o : null;
  } catch { return null; }
}

function textOf(o) {
  const c = o && o.message && o.message.content;
  if (typeof c === 'string') return c.trim();
  if (!Array.isArray(c)) return '';
  return c.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim();
}

const isTurnLine = (o) => o.type === 'user' || o.type === 'assistant';
const isFakeAnswer = (o) => o.type === 'assistant' && !!o.message && o.message.model === SYNTHETIC && textOf(o) === FAKE_ANSWER;
const isLocalCommand = (o) => o.type === 'user'
  && /^<(local-command-caveat|local-command-stdout)>|^<command-name>\/(usage|cost)<\/command-name>/.test(textOf(o));

/** The conversation's own lines, as [{ line, o }]: nothing the teleport added. */
function ownLines(text) {
  const all = [];
  for (const line of String(text || '').split('\n')) {
    const o = line.trim() ? parse(line) : null;
    if (o && o.isSidechain !== true) all.push({ line, o });
  }
  const cut = all.findIndex(({ o }) => o.type === 'user' && o.isMeta === true && textOf(o).startsWith(MARKER));
  if (cut < 0) {
    // No marker (a CLI that changed): our own `/cost` must still not read as the last turn.
    let end = all.length;
    while (end > 0 && (!isTurnLine(all[end - 1].o) || isLocalCommand(all[end - 1].o) || isFakeAnswer(all[end - 1].o))) end--;
    return all.slice(0, end);
  }
  const kept = all.slice(0, cut);
  for (let i = kept.length - 1; i >= 0; i--) {
    const o = kept[i].o;
    if (!isTurnLine(o)) continue;
    if (isFakeAnswer(o)) kept.splice(i, 1);
    break;
  }
  return kept;
}

/** Has the last turn ended? An assistant line whose stop reason closes it, an API error line, or the user's
 *  interrupt; nothing yet is "no". The fake answer is not a turn of the conversation, marker or not. */
function turnEnded(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    const { line, o } = lines[i];
    if (isTurnLine(o)) {
      if (isFakeAnswer(o)) continue;
      if (o.type === 'user') return textOf(o).startsWith(INTERRUPTED);
      const m = o.message || {};
      return o.isApiErrorMessage === true || m.model === SYNTHETIC || ENDING_STOPS.has(m.stop_reason);
    }
    if (o.type === 'attachment' && transcript.parseTranscriptTurn(line)) return false; // a prompt queued mid-turn
  }
  return false;
}

// ---- what the session waits on (#991) ----

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isStandIn = (result) => typeof result === 'string' && result.startsWith(STAND_IN);

/** [messages] without the stand-ins saved as outputs. Every way messages come in goes through here: a read,
 *  our own files (older ones hold them), and a peer (an older one still sends them). */
function dropStandIns(messages) {
  const holds = (u) => !!u && isStandIn(u.result);
  return messages.map((t) => {
    if (!t || !Array.isArray(t.toolUses) || !t.toolUses.some(holds)) return t;
    return { ...t, toolUses: t.toolUses.map((u) => { if (!holds(u)) return u; const { result: _standIn, ...call } = u; return call; }) };
  });
}

const CALL_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const MCP_TOOL_RE = /^mcp__[A-Za-z0-9_.-]{1,200}$/;
// The cut never leaves the first half of a surrogate pair behind.
const clip = (s, max) => (s.length > max ? `${s.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…` : s);

function readOption(o) {
  if (!isObject(o) || typeof o.label !== 'string' || !o.label) return null;
  return { label: clip(o.label, 200), description: typeof o.description === 'string' ? clip(o.description, 500) : '' };
}
function readQuestion(q) {
  if (!isObject(q) || typeof q.question !== 'string' || !q.question || !Array.isArray(q.options)) return null;
  const options = q.options.slice(0, 8).map(readOption);
  if (options.includes(null)) return null;
  return { question: clip(q.question, 500), header: typeof q.header === 'string' ? clip(q.header, 100) : '', multiSelect: q.multiSelect === true, options };
}
/** `waiting` as a client gets it, capped; null for anything that is not one. Reads a call's input and a peer's word. */
function readWaiting(v) {
  if (!isObject(v) || typeof v.id !== 'string' || !CALL_ID_RE.test(v.id)) return null;
  if (v.kind === 'approval') return typeof v.tool === 'string' && MCP_TOOL_RE.test(v.tool) ? { kind: 'approval', id: v.id, tool: v.tool } : null;
  if (v.kind !== 'question' || !Array.isArray(v.questions) || !v.questions.length) return null;
  const questions = v.questions.slice(0, 4).map(readQuestion);
  return questions.includes(null) ? null : { kind: 'question', id: v.id, questions };
}

/** A prompt somebody gave, or their interrupt: the calls before it are over. */
function isNewPrompt(line, o) {
  const turn = transcript.parseTranscriptTurn(line);
  return !!turn && (turn.userKind === 'human' || turn.userKind === 'command' || textOf(o).startsWith(INTERRUPTED));
}

/** The tool calls of the LAST assistant message that are still open. Its blocks are one line each, under
 *  one message id. A queued message and a system line close nothing: the call stays open behind them. */
function openCalls(lines) {
  const open = new Map(); // tool_use id -> call
  let message = null;
  for (const { line, o } of lines) {
    if (o.type === 'assistant') {
      if (isFakeAnswer(o)) continue;
      const m = o.message || {};
      if (!m.id || m.id !== message) open.clear();
      message = m.id || null;
      for (const b of Array.isArray(m.content) ? m.content : []) {
        if (b && b.type === 'tool_use' && typeof b.id === 'string') open.set(b.id, { id: b.id, name: b.name, input: b.input, at: Date.parse(o.timestamp) });
      }
    } else if (o.type === 'user') {
      for (const r of transcript.extractToolResults(line)) if (!isStandIn(r.text)) open.delete(r.id);
      if (isNewPrompt(line, o)) open.clear();
    }
  }
  return [...open.values()];
}

/** `{ waiting, young }`. A question is certain. A call of a connector with no result for some minutes MAY wait
 *  for an approval (a read cannot tell it from one still running); a younger one is `young`: look again.
 *  A built-in tool is never taken for one: a shell command or an agent runs that long. */
function waitingOn(lines, now) {
  const open = openCalls(lines);
  for (const c of open) {
    if (c.name !== 'AskUserQuestion') continue;
    const waiting = readWaiting({ kind: 'question', id: c.id, questions: c.input && c.input.questions });
    if (waiting) return { waiting, young: false };
  }
  let young = false;
  for (const c of open) {
    if (typeof c.name !== 'string' || !c.name.startsWith('mcp__')) continue;
    const age = now - c.at; // NaN without a time: an age that cannot be shown is neither
    if (age < APPROVAL_AFTER_MS) young = true;
    if (!(age >= APPROVAL_AFTER_MS)) continue;
    const waiting = readWaiting({ kind: 'approval', id: c.id, tool: c.name });
    if (waiting) return { waiting, young: false };
  }
  return { waiting: null, young };
}

/** `{ messages, ended, waiting, young }` - every message, each exactly as GET /api/sessions/:id/transcript gives them. */
function readConversation(text, now = Date.now()) {
  const lines = ownLines(text);
  const results = new Map(); // tool_use id -> its output
  const messages = [];
  for (const { line } of lines) {
    for (const r of transcript.extractToolResults(line)) results.set(r.id, r.text);
    const turn = transcript.parseTranscriptTurn(line);
    if (turn) messages.push(turn);
  }
  for (const u of messages.flatMap((t) => t.toolUses || [])) {
    if (u.id && results.has(u.id)) u.result = results.get(u.id);
  }
  return { messages: dropStandIns(messages), ended: turnEnded(lines), ...waitingOn(lines, now) };
}

// ---- one read after another (#985) ----
// A read returns only what the cloud session still holds: once it compacts its context, that is the summary
// and what came after. So a read is merged into what was saved, and never replaces it.

const GAP_TEXT = 'Some messages may be missing here: the cloud session shortened its history between two reads.';
const baseKey = (t) => JSON.stringify([t.role, t.ts || t.text, t.messageId || '', (t.toolUses || []).map((u) => u.id), t.gap === true]);

/** Names for the turns of these lists, the same turn alike in each. Turns nothing else tells apart also
 *  go by their words, and by their order. */
function nameTurns(lists) {
  const twice = new Set();
  for (const list of lists) {
    const seen = new Set();
    for (const k of list.map(baseKey)) { if (seen.has(k)) twice.add(k); seen.add(k); }
  }
  return lists.map((list) => {
    const count = new Map();
    return list.map((t) => {
      let k = baseKey(t);
      if (twice.has(k)) k += t.text;
      const n = count.get(k) || 0;
      count.set(k, n + 1);
      return `${k}#${n}`;
    });
  });
}

/** The newer reading of one turn; an output only the older one has is kept. */
function newerTurn(old, turn) {
  const results = new Map((old.toolUses || []).filter((u) => u.result !== undefined).map((u) => [u.id, u.result]));
  if (!(turn.toolUses || []).some((u) => u.result === undefined && results.has(u.id))) return turn;
  return { ...turn, toolUses: turn.toolUses.map((u) => (u.result === undefined && results.has(u.id) ? { ...u, result: results.get(u.id) } : u)) };
}

/** [saved] with [fresh] merged in: every saved turn stays, in order, and is replaced only by a newer reading
 *  of itself. Two reads with nothing in common may have missed something in between: that is said there. */
function mergeConversation(saved, fresh) {
  if (!saved.length || !fresh.length) return saved.length ? saved : fresh;
  const [savedNames, freshNames] = nameTurns([saved, fresh]);
  const at = new Map(freshNames.map((k, i) => [k, i]));
  const known = new Set(savedNames);
  const out = [];
  let next = 0;
  saved.forEach((t, i) => {
    const j = at.get(savedNames[i]);
    if (j === undefined) {
      // A turn only the new read has, and older than this one, goes before it.
      while (next < fresh.length && !known.has(freshNames[next]) && fresh[next].ts && t.ts && fresh[next].ts < t.ts) out.push(fresh[next++]);
      out.push(t);
    } else if (j >= next) {
      out.push(...fresh.slice(next, j), newerTurn(t, fresh[j]));
      next = j + 1;
    }
  });
  if (!freshNames.some((k) => known.has(k))) {
    out.push({ role: 'user', text: GAP_TEXT, typedText: '', userKind: 'system', toolUses: [], ts: fresh[next] ? fresh[next].ts : null, gap: true });
  }
  out.push(...fresh.slice(next));
  return out;
}

const resultsIn = (list) => list.reduce((n, t) => n + (t.toolUses || []).filter((u) => u.result !== undefined).length, 0);

/** #988 - our copy with another server's merged in. [theirsNewer]: theirs was read later, so its reading of a
 *  turn wins. An older or equal copy that adds nothing gives back OURS itself: two servers that order the
 *  same turns differently would otherwise rewrite each other for ever. */
function mergeCopies(ours, theirs, theirsNewer) {
  if (!theirs.length) return ours;
  const merged = theirsNewer ? mergeConversation(ours, theirs) : mergeConversation(theirs, ours);
  if (!theirsNewer && merged.length <= ours.length && resultsIn(merged) <= resultsIn(ours)) return ours;
  return merged;
}

const norm = (s) => transcript.stripAnsi(String(s || '')).replace(/\s+/g, ' ').trim();

/** The user turns that hold [sent]. */
function turnsHolding(messages, sent) {
  const want = norm(sent);
  if (!want) return [];
  return (messages || []).filter((t) => t && t.role === 'user'
    && (norm(t.typedText || t.text) === want || (want.length >= 20 && norm(t.text).includes(want))));
}

/** What to remember when [sent] goes out, so an older turn with the same words never counts. */
function awaitingFor(messages, sent, since) {
  return { text: sent, since, known: turnsHolding(messages, sent).map((t) => t.ts) };
}

/** Is the message of [awaiting] in this read? */
function hasArrived(messages, awaiting) {
  return turnsHolding(messages, awaiting.text).some((t) => {
    if (t.ts && (awaiting.known || []).includes(t.ts)) return false;
    const at = t.ts ? Date.parse(t.ts) : NaN;
    return Number.isNaN(at) || at >= awaiting.since - SKEW_MS;
  });
}

function lastText(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const t = messages[i];
    if (t.role === 'assistant' && t.text) return t.text.length > LAST_TEXT_CAP ? `${t.text.slice(0, LAST_TEXT_CAP - 1)}…` : t.text;
  }
  return null;
}

/** Has anything moved between two reads? */
function signature(messages, ended) {
  const last = messages[messages.length - 1];
  return `${messages.length}|${ended ? 1 : 0}|${last ? `${last.ts}|${(last.text || '').length}|${(last.toolUses || []).length}` : ''}`;
}

module.exports = { ownLines, readConversation, dropStandIns, readWaiting, APPROVAL_AFTER_MS, mergeConversation, mergeCopies, GAP_TEXT, awaitingFor, hasArrived, lastText, signature, MARKER };
