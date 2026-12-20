// The one limit on a session's launch command (`autoCommand`), and what happens over it: REFUSED,
// never cut. The command is typed at a shell prompt, so a cut one is not a shorter command but a
// broken one: the Duet bridge's 600-character line was stored without its closing quote and without
// `--remote-control`, and every cold restart typed it plus ` --resume <id>` into bash, which answered
// "syntax error near unexpected token `('". Nothing had said so when it was saved.
//
// A leaf, shared by the routes (server.js), the worker that stores and types the command
// (pty-worker.js), and the builders that must fit it (lib/mc-start.js, lib/handoff.js). The
// companion's `kAutoCommandMax` is the same number (scripts/check-shared-constants.js).

const AUTO_COMMAND_MAX = 500;

/** A launch command as given: `{cmd}` whole (absent = ''), or `{error}` when it is over the limit. */
function autoCommandOf(raw) {
  const cmd = String(raw || '');
  if (cmd.length <= AUTO_COMMAND_MAX) return { cmd };
  return { error: `the launch command is ${cmd.length} characters; the limit is ${AUTO_COMMAND_MAX} (move long text to a file, e.g. --append-system-prompt-file)` };
}

module.exports = { AUTO_COMMAND_MAX, autoCommandOf };
