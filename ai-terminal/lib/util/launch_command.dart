// #603 - the command a New session starts when the person only describes what it should do.
//
// The app builds `claude --dangerously-skip-permissions <the description as ONE argument>`: the person
// never types a command. The session runs bash (Git Bash on Windows, `/bin/bash` elsewhere: the server's
// `shell` setting) and the command is typed at its prompt followed by CR, so the description must reach
// the shell as one argument whatever it holds, AND the server must be able to read it back:
//
//  - Plain single quotes, a quote written `'\''`. Inside them `$`, a backtick, `"` and `!` stay literal (no
//    expansion, no history expansion). NOT ANSI-C `$'...'`: the server drops a session's launch prompt on
//    every resume and hand-off (#360, `lib/launch-prompt.js`), and its reader refuses a `$` it cannot model,
//    so a `$'...'` prompt stayed on the resume line and the task was typed again after every restart
//    (final review of #603; `tests/issue603-described-launch.spec.js` pins these exact strings server-side).
//  - Every control character (a newline, CR, tab, ...) becomes a space: the command is ONE line (a raw
//    newline typed at the prompt would submit it half way), and a first prompt needs no line breaks.
//  - A description that starts with `-` gets a leading space, or Claude would read it as an option
//    (a pasted bullet, `--resume`). No `--` before it: a resume appends `--resume <id>` after the prompt.
//
// The server keeps the first 500 characters of an autoCommand (`POST /api/sessions`) and does not say so,
// which would cut the closing quote off: a command over the limit is never shortened to fit. #650: it
// starts Claude alone, and the description (`paste`, written as the person wrote it) goes to the server as
// the session's `firstPrompt`, which it types in once Claude is ready (#659); an older server that does
// not hold it gets the description pasted into the new session's compose bar, for the person to send.

/// What the server keeps of an autoCommand (`server.js`, `POST /api/sessions`: `substring(0, 500)`).
const int kAutoCommandMax = 500;

/// #659 - the longest `firstPrompt` the server types (lib/first-prompt.js FIRST_PROMPT_MAX; gated by
/// scripts/check-shared-constants.js). A longer description is pasted into the compose bar instead.
const int kFirstPromptMax = 8000;

/// What a New session starts Claude with: the mode the owner always uses.
const String kClaudeLaunch = 'claude --dangerously-skip-permissions';

/// [text] as the prompt Claude gets: control characters as spaces, trimmed, a leading `-` given a space.
String launchPromptText(String text) {
  final flat = String.fromCharCodes(text.runes.map((u) => u < 0x20 || u == 0x7F ? 0x20 : u)).trim();
  return flat.startsWith('-') ? ' $flat' : flat;
}

/// [text] as ONE single-quoted bash argument (see the file header). Total: any string quotes.
String bashArg(String text) => "'${launchPromptText(text).replaceAll("'", r"'\''")}'";

/// The command for a description: an empty description is no command (the caller keeps what it had). One
/// that would not fit the server's limit starts Claude alone, with [paste] = the description to paste (#650).
({String? command, String? paste}) claudeCommandFor(String description) {
  if (launchPromptText(description).isEmpty) return (command: null, paste: null);
  final command = '$kClaudeLaunch ${bashArg(description)}';
  if (command.length > kAutoCommandMax) return (command: kClaudeLaunch, paste: description.trim());
  return (command: command, paste: null);
}
