'use strict';
// #773 - the Duet bridge KIT: the pure half. scripts/duet-bridge.js does the I/O (files, ACLs, servers, the
// claude process); every RULE lives here so tests/duet-bridge-kit.spec.js proves it without a machine.
//
// The bridge is ONE Claude Code session (its own login, its own CLAUDE_CONFIG_DIR) with Remote Control on:
// the owner's Duet app reaches web-terminal only through it. It holds a scoped `bridge` token per entry
// server (#769), reads the cluster and files start/send/close/ADO requests as cards (wt MCP in remote mode,
// #772) and has no shell, no file tools and no web tools. Per-machine state lives OUTSIDE the repo, in
// `~/.wt-bridge/`: nothing here names a host, an account or a person.
//
// Owners this file imports and never copies: lib/wt-mcp-remote.js (the entry-server rules, parseConfig),
// lib/wt-mcp-tools.js (tool names), lib/model-flag.js (the model name), lib/auto-command.js (the 500-char
// limit), lib/agents.js (the env markers a child must not inherit), lib/service-session.js (the service flag),
// scripts/install-hooks.js (the hook block).

const os = require('os');
const path = require('path');
const R = require('./wt-mcp-remote');
const T = require('./wt-mcp-tools');
const agents = require('./agents');
const { parseModel } = require('./model-flag');
const { autoCommandOf } = require('./auto-command');
const { serviceName } = require('./service-session');
const { TOKEN_PREFIX, TOKEN_SHAPE } = require('./wt-grants');

const SERVICE = 'duet-bridge';
/** The label of every bridge token (`scripts/wt-scoped-token.js create --label ...`). */
const TOKEN_LABEL = 'client:duet-bridge';
const TOKEN_DAYS = 90;
const TOKEN_GRANT = 'bridge';
/** The first server version whose session rows carry `service` (#770): an older one cannot tell a bridge apart. */
const MIN_SERVER_VERSION = '1.187.0';
const DEFAULT_TITLE = 'Duet bridge';
const DEFAULT_MODEL = 'sonnet';
const DEFAULT_NTFY = 'claudeAccountAutoSwitch.ntfy';
const READY_WAIT_MS = 90000;
const LOCK_MAX_AGE_MS = 10 * 60 * 1000;
const ARGV_MAX = 30000; // Windows CreateProcess takes 32767 characters in all
const WT_SERVER = 'wt';
const ADO_SERVER = 'azure-devops';
/** D18: the dangerous tools are REMOVED whatever the permission mode, so an injected line in a card or a work item
 *  can never reach a shell or a file. `--permission-mode dontAsk` then refuses everything not on the allow list WITHOUT
 *  asking: an approval prompt that Duet could present to the owner would let injected text ask him for an off-list
 *  tool [spike #768 Q4/Q6: whether Duet shows such a prompt at all was still open when this was written]. */
const PERMISSION_MODE = 'dontAsk';
/** The ONLY built-in tool the bridge has (`--tools`, measured on claude 2.1.353: `--tools ""` leaves the MCP tools alone and `ToolSearch` is what
 *  reaches an MCP tool the client defers when a server lists many, e.g. Azure DevOps). Every other built-in is absent, whatever its name. */
const BUILTIN_TOOLS = Object.freeze(['ToolSearch']);
/** The second layer: the built-ins claude 2.1.353 offers by default (its init message), plus the older names, REMOVED by name too. A new
 *  claude that adds a built-in is covered by `--tools`; this list is what an older one that ignores it would still refuse. */
const DENIED_BUILTINS = Object.freeze([
  'Bash', 'PowerShell', 'Monitor', 'Edit', 'Write', 'NotebookEdit', 'Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'Task', 'TaskStop', 'Agent',
  'CronCreate', 'CronDelete', 'CronList', 'EnterWorktree', 'ExitWorktree', 'ListAgents', 'LSP', 'McpTaskCheck', 'PushNotification', 'RemoteTrigger',
  'ReportFindings', 'SavePlugin', 'ScheduleWakeup', 'SendMessage', 'Skill', 'Workflow', 'TodoWrite', 'SendToProject', 'SendToProjectContext',
]);
/** Set in the launch environment AND in the derived settings: the bridge's claude must never update itself under the keeper. */
const FIXED_ENV = Object.freeze({ DISABLE_AUTOUPDATER: '1' });
/** Names that would hand the bridge a different identity than its own login (account contamination). */
const IDENTITY_ENV = Object.freeze(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']);

class BridgeRefusal extends Error {}

/** Any run that looks like a scoped token (`wts_` + 8 or more token characters), looser than the real shape on purpose (lib/wt-grants.js owns that). */
const TOKEN_RUN = `${TOKEN_PREFIX}[A-Za-z0-9_-]{8,}`;
const holdsToken = (text) => new RegExp(TOKEN_RUN).test(String(text));
/** [text] with every token-looking run replaced: no line this kit prints can carry a token. */
const scrubTokens = (text) => String(text).replace(new RegExp(TOKEN_RUN, 'g'), `${TOKEN_PREFIX}***`);

// ---------------------------------------------------------------- Azure DevOps tools

/** Read-only Azure DevOps MCP tools (names without the `mcp__azure-devops__` prefix). A tool is on this list only when
 *  it reads: tests/duet-bridge-kit.spec.js gates every name against `adoWriteLike`. */
const READ_ONLY_ADO_TOOLS = Object.freeze([
  'core_get_identity_ids', 'core_list_project_teams', 'core_list_projects',
  'repo_get_branch_by_name', 'repo_get_file_content', 'repo_get_pull_request_by_id', 'repo_get_pull_request_changes',
  'repo_get_repo_by_name_or_id', 'repo_list_branches_by_repo', 'repo_list_directory', 'repo_list_my_branches_by_repo',
  'repo_list_pull_request_thread_comments', 'repo_list_pull_request_threads', 'repo_list_pull_requests_by_commits',
  'repo_list_pull_requests_by_repo_or_project', 'repo_list_repos_by_project', 'repo_search_commits',
  'search_code', 'search_wiki', 'search_workitem',
  'wiki_get_page', 'wiki_get_page_content', 'wiki_get_wiki', 'wiki_list_pages', 'wiki_list_wikis',
  'wit_get_query', 'wit_get_query_results_by_id', 'wit_get_work_item', 'wit_get_work_item_type', 'wit_get_work_items_batch_by_ids',
  'wit_get_work_items_for_iteration', 'wit_list_backlog_work_items', 'wit_list_backlogs', 'wit_list_work_item_comments',
  'wit_list_work_item_revisions', 'wit_my_work_items', 'wit_query_by_wiql',
  'pipelines_get_build_changes', 'pipelines_get_build_definition_revisions', 'pipelines_get_build_definitions', 'pipelines_get_build_log',
  'pipelines_get_build_log_by_id', 'pipelines_get_build_status', 'pipelines_get_builds', 'pipelines_get_run', 'pipelines_list_artifacts',
  'pipelines_list_runs',
  'testplan_list_test_cases', 'testplan_list_test_plans', 'testplan_list_test_suites', 'testplan_show_test_results_from_build_id',
  'work_get_iteration_capacities', 'work_get_team_capacity', 'work_get_team_settings', 'work_list_iterations', 'work_list_team_iterations',
  'advsec_get_alert_details', 'advsec_get_alerts',
]);

/** The writes `ado.mode: "full"` allows, BY NAME (a server-wide wildcard is refused in every mode). */
const ADO_WRITE_TOOLS = Object.freeze([
  'wit_create_work_item', 'wit_update_work_item', 'wit_update_work_items_batch', 'wit_add_work_item_comment',
  'wit_add_child_work_items', 'wit_work_items_link',
]);

const WRITE_TOKENS = Object.freeze([
  'create', 'update', 'add', 'delete', 'vote', 'link', 'unlink', 'reply', 'assign', 'upload', 'download',
  'resolve', 'set', 'remove', 'close', 'queue', 'publish', 'move', 'cancel', 'approve', 'merge', 'push', 'post', 'send', 'submit', 'start', 'stop',
  'rename', 'restore', 'retry', 'rerun', 'trigger', 'complete', 'abandon', 'reopen', 'write', 'edit', 'patch', 'save', 'import', 'invoke',
]);

/** Does this ADO tool name (no prefix) look like a write? Whole `_` words, so `pipelines_get_run` reads and `pipelines_run_pipeline` writes. */
function adoWriteLike(name) {
  const t = String(name).split('_');
  return t.slice(1).some((w) => WRITE_TOKENS.includes(w)) || t[1] === 'run';
}

/** The names in [names] that are not on the read-only list or that look like writes. Empty = clean. */
function adoReadViolations(names) {
  return names.filter((n) => !READ_ONLY_ADO_TOOLS.includes(n) || adoWriteLike(n));
}

/** The default `ado.mode`: `card` once the wt MCP has `wt_ado` (#777), else `read`. Asked of the tool list, never a literal. */
function defaultAdoMode(tools = T.TOOLS) {
  return tools.some((t) => t.name === 'wt_ado') ? 'card' : 'read';
}

const ADO_MODES = Object.freeze(['read', 'card', 'full']);

// ---------------------------------------------------------------- config (bridge.json)

const TOP_KEYS = Object.freeze(['title', 'model', 'servers', 'authority', 'hosts', 'ntfy', 'ado']);
const SERVER_KEYS = Object.freeze(['name', 'url']);
const ADO_KEYS = Object.freeze(['mode', 'command', 'args']);
const HOST_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;
const NTFY_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}(\.[A-Za-z][A-Za-z0-9_]{0,31}){0,3}$/;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/;
const shown = (k) => String(k).slice(0, 30).replace(/[^\x20-\x7e]/g, '?');

/** bridge.json's [text] -> the config with every default filled. Throws BridgeRefusal: ONE plain line naming the key, never a token. */
function parseBridgeConfig(text, { tools = T.TOOLS } = {}) {
  if (typeof text !== 'string' || !text.trim()) throw new BridgeRefusal('bridge.json is empty: it needs "servers" (one or two entry servers)');
  let j;
  try { j = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new BridgeRefusal('bridge.json is not valid JSON'); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new BridgeRefusal('bridge.json must be one JSON object');
  const extra = Object.keys(j).find((k) => !TOP_KEYS.includes(k));
  if (extra) throw new BridgeRefusal(`unknown key "${shown(extra)}": bridge.json takes ${TOP_KEYS.join(', ')}`);

  let title = DEFAULT_TITLE;
  if (j.title !== undefined) {
    if (typeof j.title !== 'string' || !j.title.trim() || j.title.length > 100 || CONTROLS.test(j.title)) throw new BridgeRefusal('title: 1 to 100 characters, no control characters');
    title = j.title;
  }
  const m = parseModel(j.model === undefined || j.model === null ? DEFAULT_MODEL : j.model);
  if (m.error) throw new BridgeRefusal(`model: ${m.error}`);
  const model = m.model || DEFAULT_MODEL;

  if (!Array.isArray(j.servers) || !j.servers.length) throw new BridgeRefusal('servers: give one or two entry servers');
  const entries = j.servers.map((s, i) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new BridgeRefusal(`servers[${i}]: must be an object with name and url`);
    if (Object.prototype.hasOwnProperty.call(s, 'token')) throw new BridgeRefusal(`servers[${i}].token: never put a token in this file; "duet-bridge.js install" sets one up in tokens/ (or prints the command that mints one)`);
    const bad = Object.keys(s).find((k) => !SERVER_KEYS.includes(k));
    if (bad) throw new BridgeRefusal(`servers[${i}]: unknown key "${shown(bad)}" (takes ${SERVER_KEYS.join(', ')})`);
    return { name: s.name, url: s.url, tokenFile: 'tokens/placeholder' };
  });
  let parsed;
  try { parsed = R.parseConfig(JSON.stringify({ servers: entries, ...(j.authority !== undefined && j.authority !== null ? { authority: j.authority } : {}) })); } catch (e) {
    if (e instanceof R.ConfigRefusal) throw new BridgeRefusal(e.message);
    throw e;
  }
  const servers = parsed.servers.map((s) => ({ name: s.name, url: s.origin }));

  let hosts = 'any';
  if (j.hosts !== undefined) {
    if (j.hosts === 'any') hosts = 'any';
    else if (Array.isArray(j.hosts) && j.hosts.length && j.hosts.length <= 20 && j.hosts.every((h) => typeof h === 'string' && HOST_RE.test(h))) hosts = j.hosts.slice();
    else throw new BridgeRefusal('hosts: "any" (any cluster peer) or a list of cluster server names');
  }
  let ntfy = DEFAULT_NTFY;
  if (j.ntfy !== undefined) {
    if (typeof j.ntfy !== 'string' || !NTFY_RE.test(j.ntfy)) throw new BridgeRefusal('ntfy: the NAME of the server config key that holds the topic (letters, digits, dots), never the topic itself');
    ntfy = j.ntfy;
  }
  const ado = { mode: defaultAdoMode(tools), command: null, args: [] };
  if (j.ado !== undefined) {
    if (!j.ado || typeof j.ado !== 'object' || Array.isArray(j.ado)) throw new BridgeRefusal('ado: must be an object {mode, command, args}');
    const bad = Object.keys(j.ado).find((k) => !ADO_KEYS.includes(k));
    if (bad) throw new BridgeRefusal(`ado: unknown key "${shown(bad)}" (takes ${ADO_KEYS.join(', ')})`);
    if (j.ado.mode !== undefined) {
      if (!ADO_MODES.includes(j.ado.mode)) throw new BridgeRefusal(`ado.mode: one of ${ADO_MODES.join(', ')}`);
      ado.mode = j.ado.mode;
    }
    if (j.ado.command !== undefined) {
      if (typeof j.ado.command !== 'string' || !j.ado.command.trim() || j.ado.command.length > 500 || j.ado.command.includes('\0')) throw new BridgeRefusal('ado.command: the program that starts the Azure DevOps MCP server');
      ado.command = j.ado.command;
    }
    if (j.ado.args !== undefined) {
      if (!Array.isArray(j.ado.args) || j.ado.args.length > 20 || !j.ado.args.every((a) => typeof a === 'string' && a.length <= 500 && !a.includes('\0'))) throw new BridgeRefusal('ado.args: a list of strings');
      ado.args = j.ado.args.slice();
    }
  }
  return { title, model, servers, authority: parsed.authority, hosts, ntfy, ado };
}

/** A value that could be a credential written into a program's own command line: a secret-named flag, a known token prefix, a URL with a
 *  password, or a long unbroken run of letters AND digits (an Azure DevOps PAT). Errs towards "yes": what matches is set by hand. */
const SECRET_FLAG = /^-{1,2}(pat|token|secret|password|passwd|pwd|api-?key|key|bearer|credential)s?(=|$)/i;
const SECRET_PREFIX = /(gh[pousr]_|github_pat_|xox[baprs]-|sk-ant-|bearer\s+\S)/i;
function secretLike(value) {
  const v = String(value);
  if (SECRET_FLAG.test(v) || SECRET_PREFIX.test(v) || /:\/\/[^/\s]*:[^/\s]*@/.test(v) || holdsToken(v)) return true;
  return (v.match(/[A-Za-z0-9+_=-]{40,}/g) || []).some((run) => /[0-9]/.test(run) && /[A-Za-z]/.test(run));
}

/** The only options an `ado` command line may carry to another machine. None takes a credential as its value. */
const ADO_FLAGS = Object.freeze(['-y', '--yes', '/c', '/d', '-d', '--domains', '-a', '--authentication', '-t', '--tenant']);
const ADO_SCRIPT = /\.([cm]?js|cmd|exe|ps1|py)$/i;
const ADO_WORD = /^[A-Za-z0-9][\w.-]{0,63}$/;
const ADO_PACKAGE = /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*(@[A-Za-z0-9.^~-]+)?$/;

/** May this `ado` command line be copied to another host? Every part: a listed option, a plain word, a package name, or a script or
 *  program path - and nothing that looks like a secret. One unrecognised part keeps the whole line at home. */
function adoCarriable(command, args = []) {
  const path_ = (v) => ADO_SCRIPT.test(v) && !/[=&|;<>"'%]|\s[-/]/.test(v) && (!/\s/.test(v) || /^([A-Za-z]:[\\/]|\/|\\\\)/.test(v));
  const part = (v) => !secretLike(v) && (ADO_FLAGS.includes(v) || ADO_WORD.test(v) || ADO_PACKAGE.test(v) || path_(v));
  return [command, ...(args || [])].every((v) => v === undefined || part(String(v)));
}

/** #846 - bridge.json as another host may be given it (`install --from`): settings only. `{config, left}`: [config] the file's own object,
 *  [left] what stayed behind, in words. No token or login is copied between machines, so an `ado` command line is sent only when
 *  EVERY part of it is recognised (adoCarriable): a filter for what a secret looks like misses the next shape. Throws what parseBridgeConfig throws. */
function carriedConfig(text) {
  parseBridgeConfig(text);
  const config = JSON.parse(String(text).replace(/^\uFEFF/, ''));
  const left = [];
  const ado = config.ado;
  if (ado && (ado.command !== undefined || ado.args !== undefined) && !adoCarriable(ado.command, ado.args)) {
    delete ado.command;
    delete ado.args;
    left.push('ado.command and ado.args are not copied, because a part of them could be a credential: set them by hand');
  }
  return { config, left };
}

/** #820 - why this bridge cannot READ Azure DevOps, or null when it can. The read tools exist only when `ado.command` names a program. */
function adoReadsOff(cfg) {
  if (cfg.ado.command) return null;
  return 'Azure DevOps reads are off: bridge.json has no "ado.command", so the bridge has no tool that reads work items or pull requests. Set "ado.command" and "ado.args" there (the program and its credential must be on this machine), then restart the bridge';
}

// ---------------------------------------------------------------- tools

/** The tool names the bridge may use, from the config. Exact names only: never a server-wide wildcard (D18). */
function allowedTools(cfg, tools = T.TOOLS) {
  const out = [];
  for (const t of tools) {
    if (t.name === 'wt_ado' && cfg.ado.mode === 'read') continue; // `read`: no Azure DevOps change may even be requested
    out.push(`mcp__${WT_SERVER}__${t.name}`);
  }
  if (cfg.ado.command) {
    for (const n of READ_ONLY_ADO_TOOLS) out.push(`mcp__${ADO_SERVER}__${n}`);
    if (cfg.ado.mode === 'full') for (const n of ADO_WRITE_TOOLS) out.push(`mcp__${ADO_SERVER}__${n}`);
  }
  return out;
}

/** What is wrong with the allow list [allow] under [mode]: a wildcard, an ADO name that is a write outside `full`, or one not known. */
function allowListViolations(allow, mode) {
  const bad = [];
  const adoPrefix = `mcp__${ADO_SERVER}__`;
  for (const a of allow) {
    if (a === `mcp__${ADO_SERVER}` || a === `mcp__${WT_SERVER}` || /\*/.test(a)) { bad.push(`${a} (a wildcard)`); continue; }
    if (!a.startsWith(adoPrefix)) continue;
    const n = a.slice(adoPrefix.length);
    if (READ_ONLY_ADO_TOOLS.includes(n)) continue;
    if (mode === 'full' && ADO_WRITE_TOOLS.includes(n)) continue;
    bad.push(`${a} (not allowed in ado.mode ${mode})`);
  }
  return bad;
}

/** The tools removed outright. */
const disallowedTools = () => DENIED_BUILTINS.slice();

// ---------------------------------------------------------------- paths and the derived files

/** The per-machine state's layout under [home] (default `~/.wt-bridge`; WT_BRIDGE_HOME redirects it for tests). */
function layout(home) {
  const j = (...p) => path.join(home, ...p);
  return {
    home,
    config: j('bridge.json'),
    tokens: j('tokens'),
    claudeHome: j('claude-home'),
    lastSession: j('last-session'),
    stopped: j('stopped'),
    lock: j('lock'),
    seen: j('seen.json'),
    wtMcp: j('wt-mcp.json'),
    mcp: j('mcp.json'),
    settings: j('settings.json'),
    systemPrompt: j('system-prompt.md'),
    keeperLock: j('keeper.lock'), // #774: the keeper's single-instance lock, its heartbeat and its log (the keeper owns them, nothing else writes them)
    keeperJson: j('keeper.json'),
    keeperLog: j('logs', 'keeper.log'),
  };
}
/** What a kit `restart` writes into the `stopped` marker while it works (#773), and what the keeper (#774) recognises as a restart that died half way. ONE definition. */
const RESTART_MARKER = Object.freeze({ by: 'duet-bridge restart', reason: 'restart in progress' });
/** Is [m] (a marker object or its JSON text) the kit's own "restart in progress" marker, in its exact words? Nothing else (a stop, a move, a hand-written one) ever is. */
function isRestartMarker(m) {
  let o = m;
  if (typeof m === 'string') { try { o = JSON.parse(m); } catch { return false; } }
  return Boolean(o) && typeof o === 'object' && !Array.isArray(o) && o.by === RESTART_MARKER.by && o.reason === RESTART_MARKER.reason;
}
const tokenPath = (lay, serverName) => path.join(lay.tokens, `${serverName}.token`);
/** #846: the token `install` made and has not published yet, as `{token, origin}`; a re-run finishes it. */
const pendingTokenPath = (lay, serverName) => `${tokenPath(lay, serverName)}.pending`;

/** The bridge's per-machine folder on this machine: `~/.wt-bridge`, or `WT_BRIDGE_HOME` (tests). ONE owner: the kit and the server (#817) ask here. */
const bridgeHome = (env = process.env, userHome = os.homedir()) => (env.WT_BRIDGE_HOME ? path.resolve(env.WT_BRIDGE_HOME) : path.join(userHome, '.wt-bridge'));

/** Why [bridgeHome] cannot be used: it would put the bridge's login inside the host's own `~/.claude` (the account switch writes there) or inside the repo. null = fine. */
function homeRefusal(bridgeHome, userHome, repoRoot) {
  const norm = (p) => path.resolve(p).replace(/[\\/]+$/, '').toLowerCase();
  const inside = (child, parent) => child === parent || child.startsWith(parent + path.sep.toLowerCase()) || child.startsWith(`${parent}/`);
  const b = norm(bridgeHome);
  const claude = norm(path.join(userHome, '.claude'));
  if (inside(b, claude) || inside(claude, b)) return 'the bridge folder is, or holds, the host\'s own ~/.claude: the host\'s account switch would reach the bridge\'s login';
  if (repoRoot && inside(b, norm(repoRoot))) return 'the bridge folder is inside the web-terminal checkout: per-machine state (tokens, login) stays outside the repo';
  return null;
}

const FILE_NAMES = Object.freeze(['wt-mcp.json', 'mcp.json', 'settings.json', 'system-prompt.md']);

/** The wt MCP's own remote config (lib/wt-mcp-remote.js): token FILE paths only, never a token. */
function wtMcpConfig(cfg, lay) {
  return { servers: cfg.servers.map((s) => ({ name: s.name, url: s.url, tokenFile: tokenPath(lay, s.name) })), ...(cfg.authority ? { authority: cfg.authority } : {}) };
}

/** The MCP config passed with --mcp-config (with --strict-mcp-config nothing else loads). */
function mcpConfig(cfg, lay, { repoRoot, nodePath }) {
  const servers = {
    [WT_SERVER]: { command: nodePath, args: [path.join(repoRoot, 'scripts', 'wt-mcp.js')], env: { WT_MCP_CONFIG: lay.wtMcp } },
  };
  if (cfg.ado.command) servers[ADO_SERVER] = { command: cfg.ado.command, args: cfg.ado.args.slice() };
  return { mcpServers: servers };
}

/** What a derived settings.json must never hold. A statusLine would post the bridge's limit to the host's auto-switch (spike Q5). */
function settingsViolations(settings) {
  const bad = [];
  if (settings && Object.prototype.hasOwnProperty.call(settings, 'statusLine')) bad.push('statusLine (it would feed the bridge account into the host\'s auto-switch)');
  return bad;
}

/** The settings.json passed with --settings: web-terminal's hooks (so the host sees the bridge's status, readiness and questions,
 *  `hooks` = scripts/install-hooks.js `patch({}).settings.hooks`), the fixed env and the permissions. Throws on a forbidden key. */
function derivedSettings(cfg, { hooks, base = {} }) {
  const s = { ...base, env: { ...(base.env || {}), ...FIXED_ENV }, hooks, permissions: { ...(base.permissions || {}), defaultMode: PERMISSION_MODE, allow: allowedTools(cfg), deny: disallowedTools() } };
  const bad = settingsViolations(s);
  if (bad.length) throw new BridgeRefusal(`the bridge settings must not hold ${bad.join(', ')}`);
  return s;
}

// ---------------------------------------------------------------- launch

/** [s] as one bash single-quoted word. */
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** The command the bridge's web-terminal session runs (D3): a wrapper that builds claude's argv itself, so no quoting of the title,
 *  a path with a space or Hebrew text ever crosses a shell, and a cold-restart RESTORE re-runs the same line. */
function launchCommand(repoRoot) {
  return `node ${shq(path.join(repoRoot, 'scripts', 'duet-bridge.js').replace(/\\/g, '/'))} run`;
}

/** The launch command or why it cannot be the session's: over the 500-character limit, or it holds the word `claude`
 *  (lib/restore-command.js rewrites any such command into `... --resume <id>` on a restore, which would land on the wrapper). */
function launchRefusal(repoRoot) {
  const cmd = launchCommand(repoRoot);
  const fit = autoCommandOf(cmd);
  if (fit.error) return fit.error;
  if (/\bclaude\b/i.test(cmd)) return 'the checkout\'s path holds the word "claude": a restore would rewrite the launch line; use a checkout path without it';
  return null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Which conversation the next claude takes (D6). Never `--continue`: it picks the most recent conversation of a shared cwd.
 *  [lastSessionText]: the file's text or null. [hasTranscript]: does claude-home hold that conversation. */
function chooseSession({ lastSessionText, hasTranscript, newId }) {
  const last = typeof lastSessionText === 'string' ? lastSessionText.trim() : '';
  if (UUID_RE.test(last)) return hasTranscript ? { mode: 'resume', id: last.toLowerCase() } : { mode: 'new', id: last.toLowerCase() };
  return { mode: 'new', id: newId };
}

/** claude's argument list as an ARRAY (no shell, no quoting). */
function buildArgv(cfg, { session, files }) {
  const argv = [
    '--model', cfg.model,
    '--name', cfg.title,
    '--remote-control',
    '--no-chrome',
    '--strict-mcp-config', '--mcp-config', files.mcp,
    '--settings', files.settings,
    '--permission-mode', PERMISSION_MODE,
    '--tools', BUILTIN_TOOLS.join(','),
    '--system-prompt-snapshot', 'off', // measured on 2.1.353: a resume replays the RECORDED prompt unless this is off, so a guide change would never arrive
    '--allowedTools', allowedTools(cfg).join(','),
    '--disallowedTools', disallowedTools().join(','),
    '--append-system-prompt-file', files.systemPrompt,
  ];
  argv.push(session.mode === 'resume' ? '--resume' : '--session-id', session.id);
  return argv;
}

/** The environment claude runs in: the host's, minus the markers of whatever session started the wrapper, minus any other
 *  identity or token, plus the bridge's own config dir. */
function buildEnv(base, { claudeHome, wtMcpConfigFile }) {
  const env = {};
  const scrub = new Set([...agents.backgroundListingFor('claude').scrubEnv.names, ...IDENTITY_ENV]);
  for (const [k, v] of Object.entries(base || {})) {
    if (scrub.has(k) || typeof v !== 'string' || holdsToken(v) || k === 'WT_MCP_CONFIG') continue;
    env[k] = v;
  }
  return { ...env, ...FIXED_ENV, CLAUDE_CONFIG_DIR: claudeHome, WT_MCP_CONFIG: wtMcpConfigFile };
}

/** The total length claude's argument list takes on Windows. */
const argvLength = (argv) => argv.reduce((n, a) => n + String(a).length + 3, 0);

// ---------------------------------------------------------------- the claude registry (D6)

/** Read the session registry file [file] (`claude-home/sessions/<pid>.json`) of the child [pid]: the new session id to record, or null.
 *  [pinned]: `{procStart}` remembered when the child's file was first seen; a file of another pid or another start time is never ours.
 *  [mtime], [spawnedAt]: a file last written before the child was spawned is a LEFTOVER of an earlier process that had this pid (pid reuse): never pinned. */
function registryUpdate({ pid, pinned, file, current, mtime = null, spawnedAt = null }) {
  if (!file || typeof file !== 'object' || file.pid !== pid || typeof file.sessionId !== 'string' || !UUID_RE.test(file.sessionId)) return { pin: pinned || null, sessionId: null };
  if (!pinned && mtime !== null && spawnedAt !== null && mtime < spawnedAt) return { pin: null, sessionId: null };
  const pin = pinned || { procStart: file.procStart };
  if (file.procStart !== pin.procStart) return { pin, sessionId: null };
  return { pin, sessionId: file.sessionId.toLowerCase() !== current ? file.sessionId.toLowerCase() : null };
}

// ---------------------------------------------------------------- ACLs

const OWNER_ONLY_SIDS = Object.freeze(['SY', 'BA', 'S-1-5-18', 'S-1-5-32-544', 'OW', 'CO', 'S-1-3-4', 'S-1-3-0']);

/** The SDDL writes a well-known account by its two-letter alias, never by its SID: the machine's built-in Administrator account (RID 500)
 *  is `LA`. A user that IS that account (a CI runner's login) therefore shows up as `LA`, not as [mySid]. */
const sddlAliasOf = (sid) => (/^S-1-5-21-\d+-\d+-\d+-500$/.test(String(sid)) ? 'LA' : null);

/** The verdict on an SDDL string [sddl] (icacls /save, locale-independent): every trustee must be the current user [mySid], SYSTEM or
 *  Administrators; a folder must also have inheritance OFF (`P`), so a parent's grant can never arrive. */
function aclVerdict(sddl, { mySid, requireProtected }) {
  const m = /^D:([A-Z]*)((?:\([^)]*\))*)/m.exec(String(sddl));
  if (!m) return { ok: false, why: 'no DACL could be read' };
  const flags = m[1];
  const problems = [];
  if (requireProtected && !flags.includes('P')) problems.push('inheritance is on (a parent folder\'s grants arrive)');
  for (const ace of m[2].match(/\([^)]*\)/g) || []) {
    const parts = ace.slice(1, -1).split(';');
    if (parts[0] !== 'A') continue; // a deny entry is never a leak
    const sid = parts[5];
    if (!OWNER_ONLY_SIDS.includes(sid) && sid !== mySid && sid !== sddlAliasOf(mySid)) problems.push(`${sid} has access`);
  }
  return problems.length ? { ok: false, why: problems.join('; ') } : { ok: true, why: '' };
}

/** The same rule on POSIX: owned by the current user, no group or other bits. */
function aclVerdictPosix({ mode, uid }, myUid) {
  if (uid !== myUid) return { ok: false, why: 'not owned by the current user' };
  if ((mode & 0o077) !== 0) return { ok: false, why: `group or other can access it (mode ${(mode & 0o777).toString(8)})` };
  return { ok: true, why: '' };
}

/** The members in the text of `net localgroup Administrators`: the lines after the dashed rule, minus the closing status line (`The command
 *  completed successfully.`, localized, and NOT preceded by a blank line, so it is always the last non-blank line and is dropped by position). */
function adminMembersOf(text) {
  const lines = String(text).split(/\r?\n/);
  const rule = lines.findIndex((l) => /^-{5,}\s*$/.test(l));
  if (rule < 0) return [];
  const body = lines.slice(rule + 1).map((l) => l.trim()).filter(Boolean);
  body.pop();
  return body;
}

/** Members of the Administrators group other than [me]: a shared admin group means another person could read the bridge's files. */
function sharedAdminMembers(members, me) {
  const short = (x) => String(x).toLowerCase().split('\\').pop();
  // The built-in "Administrator" account is in the group on every machine (and is disabled by default): not another person.
  return members.filter((m) => short(m) && short(m) !== short(me) && short(m) !== 'administrator');
}

// ---------------------------------------------------------------- servers and rows

const versionParts = (v) => (/^(\d+)\.(\d+)\.(\d+)/.exec(String(v)) || []).slice(1).map(Number);
/** Is the server version text [v] (`1.189.0 (860da99)`) at least [min]? An unreadable version is NOT. */
function versionAtLeast(v, min = MIN_SERVER_VERSION) {
  const a = versionParts(v);
  const b = versionParts(min);
  if (a.length !== 3) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return true;
}

/** What the servers' versions say about starting a bridge (#770 added `service` to the session rows, #769 the scoped tokens).
 *  A BLOCKER only for the host's own server and the entry servers: they must accept `service` and serve the bridge token.
 *  Any other older peer is a WARNING (it cannot report a bridge session, so the duplicate guard is blind there), never a blocker:
 *  one peer that is never hot-reloaded would otherwise block `start` for ever. A server that is down is startBlockers' business.
 *  [servers]: `GET /api/cluster/sessions` `servers[]` (url null = the server that answered, i.e. the host). */
function versionBlockers(servers, { selfName = '', entryNames = [], entryUrls = [] } = {}) {
  const blockers = [];
  const warnings = [];
  const lower = (x) => String(x).toLowerCase();
  const urlKey = (u) => String(u).replace(/\/+$/, '').toLowerCase();
  for (const s of servers || []) {
    if (!s || s.online === false || versionAtLeast(s.version)) continue;
    const name = String(s.name);
    const own = s.url === null || (selfName && lower(name) === lower(selfName));
    const entry = entryNames.some((n) => lower(n) === lower(name)) || (s.url && entryUrls.some((u) => urlKey(u) === urlKey(s.url)));
    const shownVersion = versionParts(s.version).length === 3 ? versionParts(s.version).join('.') : 'an unreadable version';
    if (own || entry) blockers.push(`${name} runs ${shownVersion}: ${own ? 'the host\'s server' : 'an entry server'} needs ${MIN_SERVER_VERSION} or later (service sessions and bridge tokens)`);
    else warnings.push(`${name} runs ${shownVersion}: it cannot report a bridge session, so a bridge running there would not be seen`);
  }
  return { blockers, warnings };
}

/** The live duet-bridge rows of a cluster graph (`GET /api/cluster/sessions`). A row is data, never trusted: the name goes through the owner's rule. */
function bridgeRows(graph) {
  return ((graph && graph.sessions) || []).filter((r) => r && serviceName(r) === SERVICE).map((r) => ({
    id: String(r.id), server: String(r.server || ''), agentGone: Boolean(r.agentGone), agentReady: r.agentReady !== false,
    blocked: r.blockedPrompt && r.blockedPrompt.id ? String(r.blockedPrompt.id) : null,
    createdAt: Number(r.spawn && r.spawn.createdAt) || 0, status: r.status || null,
  }));
}

/** [a] is later than [b] in the order both sides apply (D14): `(createdAt, id)`. */
const laterThan = (a, b) => (a.createdAt !== b.createdAt ? a.createdAt > b.createdAt : a.id > b.id);

/** Does a `servers[]` entry say this server was NOT read? It did not answer, its session list could not be read, or it refused this
 *  server's cluster token (`online:true, needsAuth:true, sessions:[]`: no bridge could be seen there). One rule for startBlockers and updateSeen. */
const serverDown = (s) => Boolean(s) && (s.online === false || s.sessionsRead === false || s.needsAuth === true);

/** What the cluster graph says about starting a bridge: `{blockers: [string], warnings: [string]}`. [seen]: what the last good read
 *  of each server said (`{name: {at, bridges}}`), the only memory of a server that does not answer (D10). [ignoreDown]: names the owner overrode. */
function startBlockers(graph, { seen = {}, ignoreDown = [], except = [] } = {}) {
  const blockers = [];
  const warnings = [];
  for (const r of bridgeRows(graph)) {
    if (except.includes(r.id)) continue;
    blockers.push(r.agentGone
      ? `${r.server} lists a bridge session (${r.id.slice(0, 8)}) whose claude has ended: run "duet-bridge.js stop --host ${r.server}" first`
      : `${r.server} already runs a bridge session (${r.id.slice(0, 8)})`);
  }
  for (const s of (graph && graph.servers) || []) {
    if (!serverDown(s)) continue;
    const name = String(s.name);
    if (ignoreDown.includes(name)) { warnings.push(`${name} does not answer: ignored by your request; if a bridge runs there it stays up`); continue; }
    const last = seen[name];
    if (last && Number(last.bridges) === 0) warnings.push(`${name} does not answer; its last reading showed no bridge`);
    else blockers.push(last ? `${name} does not answer and its last reading showed a bridge: a host that cannot be reached can still reach claude.ai (use --ignore-down ${name} to override)`
      : `${name} does not answer and nothing is known about it: a host that cannot be reached can still reach claude.ai (use --ignore-down ${name} to override)`);
  }
  return { blockers, warnings };
}

/** The `seen` memory after reading [graph]: every server that answered now says how many bridges it held. */
function updateSeen(seen, graph, now) {
  const next = { ...seen };
  const rows = bridgeRows(graph);
  for (const s of (graph && graph.servers) || []) {
    if (s && !serverDown(s)) next[String(s.name)] = { at: now, bridges: rows.filter((r) => r.server === String(s.name)).length };
  }
  return next;
}

/** After this host created its bridge, who must go (D14): the row in [rows] that is the LATER of two live ones deletes itself.
 *  `{loser, known}`: loser = the id that must go, or null (only one, or this one is the earlier); known = false when this host's own row
 *  is not in [rows] (a read that missed it): the check could not run, which is never read as "no duplicate". */
function duplicateLoser(rows, ownId, except = []) {
  const live = rows.filter((r) => !except.includes(r.id) && !r.agentGone);
  const own = live.find((r) => r.id === ownId);
  if (!own) return { loser: null, known: false };
  return { loser: live.some((r) => r.id !== ownId && laterThan(own, r)) ? own.id : null, known: true };
}

/** May [host] be named by `--host`/`--to`: a known cluster name, inside `hosts` when that is a list (D20). `{ok}` or `{error}`. */
function hostCheck(host, clusterNames, hosts) {
  const known = clusterNames.find((n) => n.toLowerCase() === String(host).toLowerCase());
  if (!known) return { error: `"${String(host).slice(0, 40)}" is not a server of this cluster (${clusterNames.join(', ')})` };
  if (hosts !== 'any' && !hosts.some((h) => h.toLowerCase() === known.toLowerCase())) return { error: `${known} is not in bridge.json "hosts" (${hosts.join(', ')})` };
  return { ok: true, host: known };
}

// ---------------------------------------------------------------- #846 enrolment: the token is made HERE, the entry server gets its hash

const originOf = (url) => { try { return new URL(url).origin; } catch { return null; } };

/** A pending file's [text] -> the token to finish with, or null: damaged, or made for another address (never sent to a new one). */
function pendingToken(text, origin) {
  let j;
  try { j = JSON.parse(text); } catch { return null; }
  return j && typeof j === 'object' && typeof j.token === 'string' && TOKEN_SHAPE.test(j.token) && j.origin === origin ? j.token : null;
}

const lastLine = (text) => String(text || '').trim().split('\n').pop().trim();
/** Exec answers under which the command did not run. */
const NOTHING_RAN = Object.freeze({
  400: 'it refused the command', 401: 'it refused this server\'s cluster token', 403: 'it refused this server\'s cluster token',
  404: 'remote exec is off there', 413: 'it refused the command', 429: 'its limit for remote commands is used up',
});

/** What one `wt-scoped-token.js enroll` run says about the token with [id]. [run]: `{status, error, notSent, stdout, stderr, exitCode}`
 *  (status 200 = the command ran; a local run answers the same shape). -> `{kind, why, old?, noScript?, refused?}`: 'ok' it is
 *  registered, 'no' THIS call provably registered nothing, 'unknown' (a lost or unreadable answer). `refused`: the script itself
 *  answered; any other 'no' never reached the store, so it says nothing about what an earlier call did. The exit code alone
 *  decides nothing (a timeout and a refusal both give 1): a script that did not run is known by what node or the shell printed. */
function enrolAnswer(run, id) {
  if (run.notSent || (!run.status && R.NOT_SENT_CODES.includes(run.error))) return { kind: 'no', why: 'it could not be reached' };
  if (run.status >= 300 && run.status < 400) return { kind: 'no', why: 'it answered with a redirect, which is not followed' };
  if (NOTHING_RAN[run.status]) return { kind: 'no', why: NOTHING_RAN[run.status] };
  if (run.status !== 200) return { kind: 'unknown', why: run.status ? `HTTP ${run.status}` : String(run.error || 'no answer') };
  let j = null;
  try { j = JSON.parse(lastLine(run.stdout)); } catch { /* judged below */ }
  if (j && j.verb === 'enroll') {
    if (j.ok === true && j.id === id) return { kind: 'ok', why: '' };
    if (j.ok === false) return { kind: 'no', why: String(j.reason || 'refused'), refused: true };
  } else {
    const err = String(run.stderr);
    if (run.exitCode === 2 && /usage: wt-scoped-token\.js/.test(err)) return { kind: 'no', why: 'its script has no "enroll"', old: true };
    if (run.exitCode === 127) return { kind: 'no', why: 'node is not on the PATH of its remote commands', noScript: true };
    if (run.exitCode === 1 && /Cannot find module [^\n]*wt-scoped-token\.js/.test(err)) return { kind: 'no', why: 'there is no scripts/wt-scoped-token.js at that path', noScript: true };
  }
  return { kind: 'unknown', why: String(run.stderr || run.stdout || 'no readable answer') };
}

/** After an enrol answer that is not 'no', and what the entry server's own `/self` said of the token:
 *  'publish' | 'publish-unproven' | 'revoke' (registered where that server does not read) | 'keep' (the pending file, for a re-run). */
function enrolNext(kind, self, id) {
  if (self.state === 'ok') return self.id === id && self.grants.includes(TOKEN_GRANT) ? 'publish' : 'keep';
  if (kind !== 'ok') return 'keep';
  return self.state === 'refused' ? 'revoke' : 'publish-unproven';
}

/** Did `revoke --id` leave no token with [id]? "no token with id" counts. */
const revokeDone = (stdout, id) => [`revoked token ${id}`, `no token with id ${id}`].includes(lastLine(stdout));

// ---------------------------------------------------------------- lock, marker, status

/** Is the lock [lock] (`{pid, at}`) held by a live start? Stale when its pid is gone or it is older than LOCK_MAX_AGE_MS. */
function lockHeld(lock, { now, isAlive }) {
  if (!lock || typeof lock !== 'object' || !Number.isInteger(lock.pid)) return false;
  if (now - Number(lock.at || 0) > LOCK_MAX_AGE_MS) return false;
  return isAlive(lock.pid);
}

/** A stop marker: `{at, by, reason}` (the keeper, #774, reads it). */
const stopMarker = ({ by, reason, now }) => ({ at: now, by: String(by).slice(0, 40), reason: String(reason).slice(0, 120) });

/** One row's state for `status`: running | starting | stuck | stale. [age]: ms since the session was created (0 = unknown). */
function rowState(row, { age = 0 } = {}) {
  if (row.agentGone) return { state: 'stale', text: 'the session is listed but claude has ended' };
  if (row.blocked) return { state: 'stuck', text: `stuck: a start screen (${row.blocked}) is waiting for the owner` };
  if (!row.agentReady) {
    if (age > READY_WAIT_MS) return { state: 'stuck', text: `not ready after ${Math.round(age / 1000)} s` };
    return { state: 'starting', text: `starting (since ${Math.round(age / 1000)} s)` };
  }
  return { state: 'running', text: 'running' };
}

const daysLeft = (ms, now) => (typeof ms === 'number' && Number.isFinite(ms) ? Math.floor((ms - now) / 86400000) : null);

module.exports = {
  SERVICE, TOKEN_LABEL, TOKEN_DAYS, TOKEN_GRANT, MIN_SERVER_VERSION, DEFAULT_TITLE, DEFAULT_MODEL, DEFAULT_NTFY, READY_WAIT_MS, LOCK_MAX_AGE_MS, ARGV_MAX,
  RESTART_MARKER, isRestartMarker, WT_SERVER, ADO_SERVER, PERMISSION_MODE, DENIED_BUILTINS, FIXED_ENV, IDENTITY_ENV, FILE_NAMES, UUID_RE, TOP_KEYS, ADO_MODES,
  BridgeRefusal, READ_ONLY_ADO_TOOLS, ADO_WRITE_TOOLS, adoWriteLike, adoReadViolations, defaultAdoMode,
  parseBridgeConfig, secretLike, adoCarriable, carriedConfig, adoReadsOff, allowedTools, allowListViolations, disallowedTools,
  layout, bridgeHome, tokenPath, pendingTokenPath, originOf, pendingToken, enrolAnswer, enrolNext, revokeDone, homeRefusal, wtMcpConfig, mcpConfig, derivedSettings, settingsViolations,
  holdsToken, scrubTokens, shq, BUILTIN_TOOLS, adminMembersOf, launchCommand, launchRefusal, chooseSession, buildArgv, buildEnv, argvLength, registryUpdate,
  aclVerdict, aclVerdictPosix, sharedAdminMembers,
  versionAtLeast, versionBlockers, bridgeRows, laterThan, serverDown, startBlockers, updateSeen, duplicateLoser, hostCheck,
  lockHeld, stopMarker, rowState, daysLeft,
};
