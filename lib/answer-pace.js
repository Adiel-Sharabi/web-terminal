'use strict';
// #271 - the SERVER paces an AskUserQuestion answer, not the client.
//
// An answer is a multi-second sequence of PTY writes with deliberate gaps between them
// (the companion's `buildAnswerFrames`): each key must reach the agent in its own read,
// because Claude folds one read into a paste and swallows a CR that shares it. The
// client used to drive that sequence itself over its terminal socket, and a phone
// replaces or drops that socket on every app pause and resume. On 2026-11-11 a phone
// reattached ten times in three minutes and the last keys of a multi-select answer
// (its Other text, the Enter and the submit digit) went nowhere, silently.
//
// So the client POSTs the frames ONCE and this module writes them, with the same gaps,
// from a process that does not vanish with the app. WHAT the keys are stays the
// client's call (the layout rules live with `buildAnswerFrames`); only WHEN moves here.
// The writes go through the same worker input path as a socket's keystrokes, so every
// rule the worker applies (#55 submit gap, #213 bracketing) applies unchanged.
//
// Pure apart from the injected `write` and `sleep`, so it is unit-testable.
const crypto = require('crypto');

/** Most frames one answer may carry: the longest measured shape is well under 40. */
const MAX_FRAMES = 256;
/** Longest gap one frame may ask for, ms. The client's own gaps are 250 and 600. */
const MAX_DELAY_MS = 5000;
/** Longest a whole answer may take to type, ms. */
const MAX_TOTAL_MS = 60000;

// #1026 - an answer pressed on a notification can be minutes old, so it names the question
// it answers (`expect.toolUseId`) and is typed only while THAT question is the one on
// screen. A body without `expect` (the in-app card) is typed as before.
const EXPECT_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
/** The one tool whose own permission hook does not stand in the way of its answer. */
const QUESTION_TOOL = 'AskUserQuestion';
/** The events of the agent that asked which end its permission request (#833). */
const PERMISSION_END_EVENTS = Object.freeze(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SubagentStop']);

/** [value] as JSON with its object keys sorted, so one tool input has one spelling. */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return String(JSON.stringify(value));
}

/**
 * Folds one hook into the permission requests still open for a session, ONE PER CALL: one agent
 * runs tools side by side, so "that agent did something else" says nothing about a dialog that is
 * still on screen, and a digit + CR would approve it. A request ends only when that very call
 * (agent, tool and input) reports done, when its agent stops, or when a person types a prompt.
 * One that was rejected or whose tool failed fires neither and stays until then: that only
 * refuses an answer, never types one.
 *
 * @param {Map<string, {asker: string, count: number}>} asks changed in place
 * @param {{ event: string, asker: string, tool?: string, input?: any, typedPrompt?: boolean }} hook
 */
function notePermissionAsk(asks, { event, asker, tool, input, typedPrompt }) {
  const key = () => `${asker}\n${tool}\n${crypto.createHash('sha1').update(canonicalJson(input)).digest('hex')}`;
  if (event === 'PermissionRequest') {
    if (!tool || tool === QUESTION_TOOL) return;
    const k = key();
    asks.set(k, { asker, count: (asks.get(k) || { count: 0 }).count + 1 });
  } else if (event === 'PostToolUse' && tool) {
    const k = key();
    const open = asks.get(k);
    if (!open) return;
    if (open.count > 1) asks.set(k, { asker, count: open.count - 1 });
    else asks.delete(k);
  } else if (event === 'UserPromptSubmit' && typedPrompt) {
    asks.clear();
  } else if (event === 'Stop' || (event === 'SubagentStop' && asker !== 'main')) {
    for (const [k, open] of asks) if (open.asker === asker) asks.delete(k);
  }
}

/**
 * Why an answer naming question [toolUseId] must not be typed now, or null.
 * [liveId] is the question captured from the hook and still standing (never the transcript's,
 * which may be a stale one under a permission prompt). [answeredId] is the last one an
 * answer was accepted for; leave it out between the frames of that same answer.
 *
 * @param {{ toolUseId: string, liveId?: string|null, answeredId?: string|null, asks?: Map<string,object>|null }} f
 * @returns {'question-changed'|'question-already-answered'|'permission-pending'|null}
 */
function expectRefusal({ toolUseId, liveId, answeredId, asks }) {
  if (!liveId || liveId !== toolUseId) return 'question-changed';
  if (answeredId === toolUseId) return 'question-already-answered';
  if (asks && asks.size > 0) return 'permission-pending';
  return null;
}

/**
 * Validates a POSTed answer body. Returns `{ frames, totalMs, expect? }` or `{ error }`.
 * Refuses rather than repairs (CLAUDE.md "refuse and explain"): a malformed frame is
 * never coerced, clamped or dropped, because a partly typed answer is worse than none.
 *
 * @param {any} body the parsed JSON body: `{ frames: [{ keys, delayMs }] }`
 * @param {number} inputMax the per-socket input cap (`WS_INPUT_MAX`), applied to the
 *   frames' total, so this route can never write more than one socket message could
 */
function validateAnswer(body, inputMax) {
  const frames = body && body.frames;
  if (!Array.isArray(frames) || frames.length === 0) return { error: 'frames must be a non-empty array' };
  if (frames.length > MAX_FRAMES) return { error: `at most ${MAX_FRAMES} frames` };
  const out = [];
  let chars = 0;
  let totalMs = 0;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    if (!f || typeof f !== 'object') return { error: `frame ${i} is not an object` };
    if (typeof f.keys !== 'string' || f.keys.length === 0) return { error: `frame ${i} has no keys` };
    const d = f.delayMs === undefined ? 0 : f.delayMs;
    if (!Number.isInteger(d) || d < 0 || d > MAX_DELAY_MS) {
      return { error: `frame ${i} delayMs must be an integer from 0 to ${MAX_DELAY_MS}` };
    }
    chars += f.keys.length;
    // The last frame's delay is never waited (nothing follows it).
    if (i < frames.length - 1) totalMs += d;
    out.push({ keys: f.keys, delayMs: d });
  }
  if (chars > inputMax) return { error: `frames carry ${chars} characters, over the ${inputMax} cap` };
  if (totalMs > MAX_TOTAL_MS) return { error: `frames take ${totalMs} ms, over the ${MAX_TOTAL_MS} ms cap` };
  if (body.expect === undefined) return { frames: out, totalMs };
  const toolUseId = body.expect && body.expect.toolUseId;
  if (typeof toolUseId !== 'string' || !EXPECT_ID_RE.test(toolUseId)) {
    return { error: 'expect.toolUseId must be the id of a pending question' };
  }
  return { frames: out, totalMs, expect: { toolUseId } };
}

/**
 * One answer at a time per session. A second one while the first is being typed would
 * interleave two key sequences in one selector, so it is refused, never queued.
 */
function createPacer() {
  const inFlight = new Set();
  return {
    busy: (id) => inFlight.has(id),
    /**
     * Writes [frames] for session [id], waiting each frame's delay before the next
     * (none after the last). Stops at the first write that reports nothing was
     * written (`write` returns false: the worker link is down), since the keys after
     * a lost one would land in the wrong place. `false` must mean LOST, never a
     * socket's backpressure signal (whose bytes are still delivered). Resolves
     * `{ written, stopped }`.
     *
     * @param {string} id
     * @param {{ keys: string, delayMs: number }[]} frames already validated
     * @param {{ write: (keys: string) => boolean, sleep: (ms: number) => Promise<void> }} io
     */
    async run(id, frames, io) {
      if (inFlight.has(id)) throw new Error('an answer is already being typed into this session');
      inFlight.add(id);
      let written = 0;
      try {
        for (let i = 0; i < frames.length; i++) {
          if (io.write(frames[i].keys) === false) return { written, stopped: true };
          written++;
          if (i < frames.length - 1 && frames[i].delayMs > 0) await io.sleep(frames[i].delayMs);
        }
        return { written, stopped: false };
      } finally {
        inFlight.delete(id);
      }
    },
  };
}

module.exports = { validateAnswer, createPacer, notePermissionAsk, expectRefusal, PERMISSION_END_EVENTS, MAX_FRAMES, MAX_DELAY_MS, MAX_TOTAL_MS };
