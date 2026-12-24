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

// Read on the text with its quotes and backslashes taken out, so 'r'm and r\m read as rm. Matched
// anywhere, strings and heredocs included: a word in a message asks once too often, never too seldom.
const DELETES = [
  /(?:^|[^a-z0-9_])(?:rm|rmdir|rd|ri|del|erase|unlink|shred|srm|trash|truncate|dd|mkfs[a-z0-9.]*|wipefs|diskpart|format|fdisk|robocopy|rsync|mv|move)(?![a-z0-9_])/,
  /remove-item|rmtree|rmsync|rmdirsync|unlink|removedirs|os\.remove|clear-content|delete|destroy|purge|prune|wipe|--force/,
  /\bdrop\s+(?:table|database|schema|view|index)|\bgit\b[^\n]*\b(?:clean|reset|checkout|restore)\b/,
  /(?:^|\s)-[a-z]*(?:rf|fr)[a-z]*(?![a-z])/,
];
// Text whose real content cannot be read here: decoded, evaluated, fetched into a shell, or run through a variable.
const HIDDEN = [
  /(?:^|[^a-z0-9_])(?:eval|base64|xxd|uudecode|iex|invoke-expression|fromcharcode|frombase64string|exec|alias)(?![a-z0-9_])/,
  /\|\s*(?:sudo\s+)?(?:\S*\/)?(?:ba|z|da|k)?sh\b|\|\s*(?:pwsh|powershell|cmd|xargs|parallel)\b/,
  /(?:^|[\n;&|({`]|\b(?:then|do|else|time|sudo|env|command|builtin|nohup|xargs)\s)\s*\$[a-z_{(@*0-9]/,
];
const ESCAPED = /\\x[0-9a-f]|\\u[0-9a-f{]|\\[0-7]{2,3}|\$'/i; // a letter written as a code: read BEFORE the backslashes go

/** Why [command] is not provably free of a delete, or null when none was found. */
function deleteReason(command) {
  if (typeof command !== 'string' || !command.trim()) return 'no command';
  if (ESCAPED.test(command)) return 'a character written as a code';
  const text = command.replace(/\\\r?\n/g, '').replace(/['"\\]/g, '').toLowerCase();
  if (DELETES.some((re) => re.test(text))) return 'it may delete something';
  if (HIDDEN.some((re) => re.test(text))) return 'it runs text that cannot be read here';
  return null;
}

/** Is [body] the hook of this family: a Bash ask in a session that skips permissions? An `ask` rule's event carries no
 *  `permission_suggestions` at all; the removal check's carries an empty list. */
function isUncheckedCommandAsk(body) {
  return Boolean(body) && body.hook_event_name === 'PermissionRequest' && body.permission_mode === 'bypassPermissions'
    && body.tool_name === 'Bash' && Array.isArray(body.permission_suggestions) && body.permission_suggestions.length === 0;
}

const MANAGED = process.platform === 'win32'
  ? ['C:/Program Files/ClaudeCode/managed-settings.json', 'C:/ProgramData/ClaudeCode/managed-settings.json']
  : ['/etc/claude-code/managed-settings.json', '/Library/Application Support/ClaudeCode/managed-settings.json'];

/** The settings files that may hold an `ask` rule for this session: the user's (the folder its transcript is in, and
 *  [claudeHome]), the managed ones, and the project's from its cwd up. */
function settingsFiles(body, claudeHome) {
  const homes = new Set();
  if (claudeHome) homes.add(claudeHome);
  if (typeof body.transcript_path === 'string') {
    const m = /^(.*)[\\/]projects[\\/][^\\/]+[\\/]/.exec(body.transcript_path);
    if (m) homes.add(m[1]);
  }
  const files = [...homes].flatMap((h) => [path.join(h, 'settings.json'), path.join(h, 'settings.local.json')]).concat(MANAGED);
  for (let d = path.resolve(body.cwd), last = null; d !== last; last = d, d = path.dirname(d)) {
    files.push(path.join(d, '.claude', 'settings.json'), path.join(d, '.claude', 'settings.local.json'));
  }
  return [...new Set(files)];
}

/** Why an `ask` rule may be behind this ask, or null when no settings file holds one. A file that cannot be read counts. */
function askRuleReason(body, { claudeHome, readFile = (f) => fs.readFileSync(f, 'utf8') } = {}) {
  if (typeof body.cwd !== 'string' || !body.cwd) return 'no working folder in the request';
  for (const f of settingsFiles(body, claudeHome)) {
    let raw;
    try { raw = readFile(f); } catch (e) { if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) continue; return 'a settings file could not be read'; }
    let ask;
    try { ask = (JSON.parse(raw.replace(/^\uFEFF/, '')).permissions || {}).ask; } catch { return 'a settings file could not be read'; }
    if (ask !== undefined && !(Array.isArray(ask) && ask.length === 0)) return 'the settings hold an ask rule';
  }
  return null;
}

/** Answer this ask? `{ allow, why }`; `why` never quotes the command. [enabled] must be exactly true. */
function decide(body, { enabled, claudeHome, readFile } = {}) {
  if (enabled !== true) return { allow: false, why: 'off' };
  if (!isUncheckedCommandAsk(body)) return { allow: false, why: 'not this kind of ask' };
  const why = deleteReason(body.tool_input && body.tool_input.command) || askRuleReason(body, { claudeHome, readFile });
  return why ? { allow: false, why } : { allow: true, why: null };
}

const ALLOW_OUTPUT = Object.freeze({ hookSpecificOutput: Object.freeze({ hookEventName: 'PermissionRequest', decision: Object.freeze({ behavior: 'allow' }) }) });

module.exports = { AUTO_ALLOW_UNCHECKED_COMMANDS_DEFAULT, ALLOW_OUTPUT, decide, deleteReason, isUncheckedCommandAsk, askRuleReason };
