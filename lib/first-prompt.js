// #659 - a new session's FIRST PROMPT, typed by the server once the agent can take it.
//
// A first prompt used to ride only in the launch command (`claude ... '<prompt>'`), and the
// server keeps 500 characters of a command (POST /api/sessions). #650 made a longer one open
// an empty session and paste the prompt into the app's compose bar, for the person to send.
// The owner asked for it to be SENT: start the session with no prompt, then give it this one
// as its first prompt.
//
// So `firstPrompt` on POST /api/sessions is held by the server and typed (typePrompt: one
// line, a bracketed paste for Claude (#626), then the CR, which the worker gaps) when the agent can take
// it. Nobody presses Send, so nobody sees the screen first: every doubt WAITS.
//  - The worker's `agentReady` alone is not enough: its 45 s fallback is a ceiling, not a
//    detector (#147), and a `claude` that never started (not on PATH, crashed) would leave
//    bash at the prompt, where the text would RUN as a command. So the agent's process must
//    also be seen under the session (`agentRunning`: server.js sessionAgentState).
//  - Only an agent that declares a readiness marker, launched by a command, may hold one:
//    the create refuses the rest (server.js), since "ready from birth" proves nothing.
//  - Never onto an unsent draft (#479), a startup selector (#190), a panel (#316) or a
//    compaction; never while the usage is frozen or a restart hold winds sessions down.
// A held prompt is kept on disk (server.js) so a server reload does not lose it, and dropped
// only when its session is gone, or after FIRST_PROMPT_WAIT_MS with no selector waiting (the owner is then told).
//
// It is the person's own words, so it carries the launch-command prompt's shape: one line,
// control characters as spaces (the C0/C1 class safe-prompt.js refuses, shared from there).

const { CONTROL_CHARS } = require('./safe-prompt');

/** The longest first prompt taken: Mission Control's brief limit (lib/mc-start.js, #650);
 *  the companion's `kFirstPromptMax` (scripts/check-shared-constants.js). */
const FIRST_PROMPT_MAX = 8000;

/** How long a held prompt waits for its agent (longer while a startup selector waits for
 *  the person, below). Past it the prompt is dropped. */
const FIRST_PROMPT_WAIT_MS = 30 * 60 * 1000;

/** The body's `firstPrompt`: `{ok: true, text}` (text null when absent or blank) or
 *  `{ok: false, error}`. Control characters become spaces and the ends are trimmed. A
 *  leading `!` gets a space, or Claude's composer would read it as its bash mode. */
function firstPromptOf(raw) {
  if (raw === undefined || raw === null) return { ok: true, text: null };
  if (typeof raw !== 'string') return { ok: false, error: 'firstPrompt must be a string' };
  const flat = raw.replace(new RegExp(CONTROL_CHARS.source, 'g'), ' ').trim();
  if (!flat) return { ok: true, text: null };
  if (flat.length > FIRST_PROMPT_MAX) return { ok: false, error: `firstPrompt is ${flat.length} characters; the limit is ${FIRST_PROMPT_MAX}` };
  return { ok: true, text: flat.startsWith('!') ? ` ${flat}` : flat };
}

/** What to do with a held prompt now. [held] `{text, at}`; [session] the worker's row, or
 *  null when the session is gone. [ctx]: `now`, and the server's readings `draft` (an unsent
 *  draft in the composer), `agentRunning` (the agent's process is seen under the session),
 *  `frozen` (usage freeze) and `hold` (a restart hold). -> 'type' | 'wait' | 'drop' */
function firstPromptStep(held, session, { now, draft, agentRunning, frozen, hold }) {
  if (!session) return 'drop';
  if (frozen || hold) return 'wait'; // before its age: the server is what holds it back
  if (now - held.at > FIRST_PROMPT_WAIT_MS && !session.blockedPrompt) return 'drop';
  if (session.agentReady === false || agentRunning !== true) return 'wait';
  if (draft || session.blockedPrompt || session.inMenu || session.compacting) return 'wait';
  return 'type';
}

/** The held prompts as kept on disk: `{id: {text, at}}`, only well-formed entries. */
function keptPrompts(raw, isId) {
  const out = new Map();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, v] of Object.entries(raw)) {
    if (isId(id) && v && typeof v.text === 'string' && v.text && Number.isFinite(v.at)) out.set(id, { text: v.text, at: v.at });
  }
  return out;
}

module.exports = { FIRST_PROMPT_MAX, FIRST_PROMPT_WAIT_MS, firstPromptOf, firstPromptStep, keptPrompts };
