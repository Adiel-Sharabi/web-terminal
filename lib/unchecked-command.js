'use strict';
// #863 - a session that SKIPS permissions still stops on a Bash command Claude Code could not check
// for a dangerous removal ("can't rule out a dangerous removal"), and waits for hours. This is the
// rule for answering that one ask with "allow", from the PermissionRequest hook. OFF by default:
// the check exists because the command could not be read, so whether to pass it is the owner's call.
//
// Measured on claude 2.1.358 (scripts/rig/probe-rm-check.js): the hook fires at once with
// permission_mode `bypassPermissions`, and its "allow" runs the command with no dialog. The payload
// never says WHY it asks, and an `ask` rule of the owner's own raises the same event, so everything
// here fails toward ASKING: any word that may delete, any text that may hide one, any `ask` rule.
// Pure but for `askRuleReason`, which reads the settings files.

const fs = require('fs');
const path = require('path');

const AUTO_ALLOW_UNCHECKED_COMMANDS_DEFAULT = false;

// Over this many characters nothing is matched at all: the answer is no. It also bounds the time the patterns may take on
// this thread (every one of them must stay near linear: tests/unchecked-command.spec.js times hostile text).
const MAX_COMMAND = 16 * 1024;

// Matched anywhere, strings and heredocs included: a word in a message asks once too often, never too seldom.
const DELETES = [
  /(?:^|[^a-z0-9_])(?:rm|rmdir|rd|ri|del|erase|unlink|shred|srm|trash|truncate|dd|mkfs[a-z0-9.]*|wipefs|diskpart|format|fdisk|robocopy|rsync|mv|move)(?![a-z0-9_])/,
  /remove-|clear-|rimraf|rmtree|rmsync|rmdirsync|unlink|removedirs|os\.remove|delete|destroy|purge|prune|wipe|--force/,
  /\bdrop\s{1,9}(?:table|database|schema|view|index)|\bdown\b[^\n]{0,80}\s(?:-v\b|--volumes)/,
  /(?:^|\s)-[a-z]{0,9}(?:rf|fr)[a-z]{0,9}(?![a-z])/,
];
const GIT = /\bgit\b/;
const GIT_LOSES = /\b(?:clean|reset|checkout|restore|stash|push|branch\s{1,9}-d|(?:worktree|remote|submodule)\s{1,9}(?:remove|rm|deinit))\b/;
// Text whose real content cannot be read here: decoded, evaluated, handed to a shell, or run through a variable.
// A script FILE a shell runs (`./x.sh`) is not opened: the check itself does not ask about one either.
const START = '(?:^|[\\n;&|({`!]|(?:^|\\s)(?:if|while|until|then|do|else|elif|time|sudo|env|command|builtin|nohup|xargs|timeout\\s{1,9}\\S{1,20}|[a-z_]\\w{0,60}=[^\\s;&|(]{0,200})\\s)';
const HIDDEN = [
  /(?:^|[^a-z0-9_])(?:eval|source|base64|xxd|uudecode|iex|invoke-expression|fromcharcode|frombase64string|exec|alias)(?![a-z0-9_])/,
  /(?:^|[^a-z0-9_.-])(?:bash|sh|zsh|dash|ksh|pwsh|powershell|cmd|xargs|parallel|ssh|wsl)(?:\.exe)?(?![a-z0-9_.-])/,
  new RegExp(START + '[ \\t]{0,200}[\\w./-]{0,60}\\$[a-z_{(@*0-9]'),
];
const ESCAPED = /\\x[0-9a-f]|\\u[0-9a-f{]|\\[0-7]{2,3}|\$'/i; // a letter written as a code: read BEFORE the backslashes go

/** The ways [command] may read once its quotes are gone. A backslash is nothing (`r\m`), a path separator (`bin\rm.exe`) or
 *  the start of a code such as a newline (`\nrm x`), and which one is not known here: a word found in ANY of them counts. */
function readings(command) {
  const s = command.replace(/\\\r?\n/g, '').replace(/['"]/g, '').toLowerCase();
  return s.includes('\\') ? [s.replace(/\\/g, ''), s.replace(/\\/g, ' '), s.replace(/\\[abefnrtv]?/g, ' ')] : [s];
}

/** Why [command] is not provably free of a delete, or null when none was found. */
function deleteReason(command) {
  if (typeof command !== 'string' || !command.trim()) return 'no command';
  if (command.length > MAX_COMMAND) return 'too long to check';
  if (ESCAPED.test(command)) return 'a character written as a code';
  const texts = readings(command);
  if (texts.some((t) => DELETES.some((re) => re.test(t)) || (GIT.test(t) && GIT_LOSES.test(t)))) return 'it may delete something';
  if (texts.some((t) => HIDDEN.some((re) => re.test(t)))) return 'it runs text that cannot be read here';
  return null;
}

/** Is [body] the hook of this family: a Bash ask in a session that skips permissions? The event of an `ask` rule, or of a
 *  PreToolUse hook that answers "ask", carries no `permission_suggestions` at all; the removal check's carries an empty list. */
function isUncheckedCommandAsk(body) {
  return Boolean(body) && body.hook_event_name === 'PermissionRequest' && body.permission_mode === 'bypassPermissions'
    && body.tool_name === 'Bash' && Array.isArray(body.permission_suggestions) && body.permission_suggestions.length === 0;
}

const MANAGED_DIRS = process.platform === 'win32'
  ? ['C:/Program Files/ClaudeCode', 'C:/ProgramData/ClaudeCode']
  : ['/etc/claude-code', '/Library/Application Support/ClaudeCode'];

const absent = (e) => Boolean(e) && (e.code === 'ENOENT' || e.code === 'ENOTDIR');

/** The settings files that may hold an `ask` rule for this session: the user's (the folder its transcript is in, and
 *  [claudeHome]), the managed ones, and the project's from its cwd up
 *  and from the folder it was started in ([sessionCwd]): the cwd moves, the project does not. Throws on a folder it cannot list. */
function settingsFiles(body, claudeHome, sessionCwd, listDir) {
  const homes = new Set();
  if (claudeHome) homes.add(claudeHome);
  if (typeof body.transcript_path === 'string') {
    const m = /^(.*)[\\/]projects[\\/][^\\/]+[\\/]/.exec(body.transcript_path);
    if (m) homes.add(m[1]);
  }
  const files = [...homes].flatMap((h) => [path.join(h, 'settings.json'), path.join(h, 'settings.local.json')]);
  for (const m of MANAGED_DIRS) {
    files.push(path.join(m, 'managed-settings.json'));
    const extra = path.join(m, 'managed-settings.d');
    let names = [];
    try { names = listDir(extra); } catch (e) { if (!absent(e)) throw e; }
    files.push(...names.filter((n) => /\.json$/i.test(n)).map((n) => path.join(extra, n)));
  }
  for (const from of [body.cwd, sessionCwd].filter((c) => typeof c === 'string' && c)) {
    for (let d = path.resolve(from), last = null; d !== last; last = d, d = path.dirname(d)) {
      files.push(path.join(d, '.claude', 'settings.json'), path.join(d, '.claude', 'settings.local.json'));
    }
  }
  return [...new Set(files)];
}

/** Why an `ask` rule may be behind this ask, or null when no settings file holds one. A file that cannot be read counts. */
function askRuleReason(body, { claudeHome, sessionCwd, readFile = (f) => fs.readFileSync(f, 'utf8'), listDir = (d) => fs.readdirSync(d) } = {}) {
  if (typeof body.cwd !== 'string' || !body.cwd) return 'no working folder in the request';
  let files;
  try { files = settingsFiles(body, claudeHome, sessionCwd, listDir); } catch { return 'a settings file could not be read'; }
  for (const f of files) {
    let raw;
    try { raw = readFile(f); } catch (e) { if (absent(e)) continue; return 'a settings file could not be read'; }
    let ask;
    try { ask = (JSON.parse(raw.replace(/^\uFEFF/, '')).permissions || {}).ask; } catch { return 'a settings file could not be read'; }
    if (ask !== undefined && !(Array.isArray(ask) && ask.length === 0)) return 'the settings hold an ask rule';
  }
  return null;
}

/** Answer this ask? `{ allow, why }`; `why` never quotes the command. [enabled] must be exactly true. */
function decide(body, { enabled, ...where } = {}) {
  if (enabled !== true) return { allow: false, why: 'off' };
  if (!isUncheckedCommandAsk(body)) return { allow: false, why: 'not this kind of ask' };
  const why = deleteReason(body.tool_input && body.tool_input.command) || askRuleReason(body, where);
  return why ? { allow: false, why } : { allow: true, why: null };
}

const ALLOW_OUTPUT = Object.freeze({ hookSpecificOutput: Object.freeze({ hookEventName: 'PermissionRequest', decision: Object.freeze({ behavior: 'allow' }) }) });

module.exports = { AUTO_ALLOW_UNCHECKED_COMMANDS_DEFAULT, ALLOW_OUTPUT, decide, deleteReason, isUncheckedCommandAsk, askRuleReason };
