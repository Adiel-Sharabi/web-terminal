// #659 - a new session's FIRST PROMPT, typed by the server once the agent can take it.
//
// A first prompt used to ride only in the launch command (`claude ... '<prompt>'`), and the
// server keeps 500 characters of a command (POST /api/sessions). #650 made a longer one open
// an empty session and paste the prompt into the app's compose bar, for the person to send.
// The owner asked for it to be SENT: start the session with no prompt, then give it this one
// as its first prompt.
//
// So `firstPrompt` on POST /api/sessions is held by the server and typed (typePrompt: one
// line + CR; the worker brackets a long body and gaps the CR, #213) when the agent is READY
// (the worker's `agentReady`: composer drawn and settled, #147/#404). Never before: a prompt
// written at the shell goes to bash and is gone. Never onto an unsent draft (#479): it waits.
// This module is the rule; server.js holds the map and the ticker.
//
// It is the person's own words given at create time, exactly like a prompt in the launch
// command, so it passes the same gates the command does (the create's hold and freeze) and
// none of the server's own-prompt gates (check-in quiet periods, the usage freeze's writers).

/** The longest first prompt taken: Mission Control's brief limit (lib/mc-start.js, #650). */
const FIRST_PROMPT_MAX = 8000;

/** How long a held prompt waits for its agent. A folder-trust selector (#190) withholds
 *  readiness until the person answers it, so this is long; past it the prompt is dropped. */
const FIRST_PROMPT_WAIT_MS = 30 * 60 * 1000;

/** The body's `firstPrompt`: `{ok: true, text}` (text null when absent or blank) or
 *  `{ok: false, error}`. Control characters become spaces and the ends are trimmed: the prompt
 *  is typed as ONE line, as a launch-command prompt is (ai-terminal launch_command.dart). */
function firstPromptOf(raw) {
  if (raw === undefined || raw === null) return { ok: true, text: null };
  if (typeof raw !== 'string') return { ok: false, error: 'firstPrompt must be a string' };
  const text = Array.from(raw, (c) => {
    const u = c.codePointAt(0);
    return u < 0x20 || u === 0x7f ? ' ' : c;
  }).join('').trim();
  if (!text) return { ok: true, text: null };
  if (text.length > FIRST_PROMPT_MAX) return { ok: false, error: `firstPrompt is ${text.length} characters; the limit is ${FIRST_PROMPT_MAX}` };
  return { ok: true, text };
}

/** What to do with a held prompt now. [held] `{text, at}`; [session] the worker's row, or
 *  null when the session is gone; [draft] whether its composer holds an unsent draft.
 *  -> 'type' | 'wait' | 'drop' */
function firstPromptStep(held, session, { now, draft }) {
  if (!session) return 'drop';
  if (now - held.at > FIRST_PROMPT_WAIT_MS) return 'drop';
  if (session.agentReady === false) return 'wait';
  if (draft) return 'wait';
  return 'type';
}

module.exports = { FIRST_PROMPT_MAX, FIRST_PROMPT_WAIT_MS, firstPromptOf, firstPromptStep };
