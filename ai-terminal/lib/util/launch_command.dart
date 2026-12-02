// #603 - the command a New session starts when the person only describes what it should do.
//
// The app builds `claude --dangerously-skip-permissions <the description as ONE argument>`: the person
// never types a command. The session runs bash (Git Bash on Windows, `/bin/bash` elsewhere: the server's
// `shell` setting) and the command is typed at its prompt followed by CR, so the description must reach
// the shell as one argument whatever it holds:
//
//  - ANSI-C quoting, `$'...'`, because it is ONE line: a raw newline typed at the prompt would submit the
//    line half way. Only the backslash and the single quote need an escape; `$`, a backtick and `"` stay
//    literal inside it, and `!` is not history-expanded there (measured on bash 4.4, interactive).
//  - A newline, CR, tab and every other control character are written as an escape, never raw.
//
// The server keeps the first 500 characters of an autoCommand (`POST /api/sessions`) and does not say so,
// which would cut the closing quote off: a command over the limit is REFUSED here, with the reason, and
// never shortened to fit.

/// What the server keeps of an autoCommand (`server.js`, `POST /api/sessions`: `substring(0, 500)`).
const int kAutoCommandMax = 500;

/// What a New session starts Claude with: the mode the owner always uses.
const String kClaudeLaunch = 'claude --dangerously-skip-permissions';

/// [text] as ONE bash argument (see the file header). Total: any string quotes.
String bashArg(String text) {
  final out = StringBuffer(r"$'");
  for (final unit in text.runes) {
    switch (unit) {
      case 0x5C: // backslash
        out.write(r'\\');
      case 0x27: // single quote
        out.write(r"\'");
      case 0x0A:
        out.write(r'\n');
      case 0x0D:
        out.write(r'\r');
      case 0x09:
        out.write(r'\t');
      default:
        if (unit < 0x20 || unit == 0x7F) {
          out.write('\\x${unit.toRadixString(16).padLeft(2, '0')}');
        } else {
          out.writeCharCode(unit);
        }
    }
  }
  out.write("'");
  return out.toString();
}

/// The command for a description, or why there is none: an empty description is no command (the caller
/// keeps what it had), and one that would not fit the server's limit is refused with the numbers.
({String? command, String? error}) claudeCommandFor(String description) {
  final text = description.trim();
  if (text.isEmpty) return (command: null, error: null);
  final command = '$kClaudeLaunch ${bashArg(text)}';
  if (command.length > kAutoCommandMax) {
    return (
      command: null,
      error: 'Too long for a command line: ${command.length} of $kAutoCommandMax characters once quoted. '
          'Say it shorter, or point Claude at a file.',
    );
  }
  return (command: command, error: null);
}
