// @ts-check
// #773 - lib/duet-bridge.js: the RULES of the Duet bridge kit, proven without a server, a machine or a claude.
// Edge cases 1-17, 35, 36 and 39 of handoffs/brief-763-G1-kit.md. The script that does the I/O is
// tests/duet-bridge-cli.spec.js. Every gate here was shown to fail with one change (the mutations are named in the tests).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const D = require('../lib/duet-bridge');
const T = require('../lib/wt-mcp-tools');
const R = require('../lib/wt-mcp-remote');
const agents = require('../lib/agents');
const { patch } = require('../scripts/install-hooks');
const { resolveRestoreRunCommand } = require('../lib/restore-command');
const { autoCommandOf } = require('../lib/auto-command');

const ROOT = path.join(__dirname, '..');
const BASE = { servers: [{ name: 'Alpha', url: 'https://alpha.example.test' }] };
const parse = (o) => D.parseBridgeConfig(typeof o === 'string' ? o : JSON.stringify(o));
const refusal = (o) => { try { parse(o); } catch (e) { expect(e).toBeInstanceOf(D.BridgeRefusal); return e.message; } return null; };
const lay = D.layout(path.join(os.tmpdir(), 'wt-bridge-kit-layout'));
const hooks = patch({}).settings.hooks;
const files = { mcp: path.join(lay.home, 'mcp.json'), settings: path.join(lay.home, 'settings.json'), systemPrompt: path.join(lay.home, 'system-prompt.md') };
const NEW_ID = '11111111-2222-4333-8444-555555555555';
const readRepo = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const walk = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])) : []);

test.describe('bridge.json', () => {
  test('1: an unknown key at any level is refused and named', () => {
    expect(refusal({ ...BASE, x: 1 })).toMatch(/"x"/);
    expect(refusal({ servers: [{ name: 'Alpha', url: 'https://alpha.example.test', colour: 'red' }] })).toMatch(/"colour"/);
    expect(refusal({ ...BASE, ado: { mode: 'read', extra: 1 } })).toMatch(/"extra"/);
    expect(refusal({ servers: [{ name: 'Alpha', url: 'https://alpha.example.test', tokenFile: 'x' }] })).toMatch(/"tokenFile"/); // the token FILE is derived, never configured
    for (const t of ['', '   ', 'not json', '[]', '"s"', 'null']) expect(refusal(t), t).not.toBeNull();
  });

  test('2: a literal token is refused (as #772), and the refusal never repeats the value', () => {
    const secret = `wts_${'Q'.repeat(43)}`;
    const msg = refusal({ servers: [{ name: 'Alpha', url: 'https://alpha.example.test', token: secret }] });
    expect(msg).toMatch(/servers\[0\]\.token/);
    expect(msg).not.toContain(secret);
    // mutation: delete the hasOwnProperty('token') line of parseBridgeConfig -> the unknown-key rule still refuses, but with another message
    expect(msg).toMatch(/never put a token/);
  });

  test('3: BOM, CRLF and Hebrew parse, and the title reaches the argv byte for byte', () => {
    const title = 'גשר Duet - בדיקה';
    const text = `\uFEFF${JSON.stringify({ ...BASE, title }, null, 2).replace(/\n/g, '\r\n')}`;
    const cfg = parse(text);
    expect(cfg.title).toBe(title);
    const argv = D.buildArgv(cfg, { session: { mode: 'new', id: NEW_ID }, files });
    const i = argv.indexOf('--name');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(Buffer.from(argv[i + 1], 'utf8').equals(Buffer.from(title, 'utf8'))).toBe(true);
    for (const bad of ['', 'x'.repeat(101), 'a\nb', 'a\u0007b']) expect(refusal({ ...BASE, title: bad }), JSON.stringify(bad)).toMatch(/title/);
  });

  test('6: the model - absent is sonnet, a model name is kept, a malformed one is refused by the owner\'s rule', () => {
    expect(parse(BASE).model).toBe('sonnet');
    expect(parse({ ...BASE, model: 'opus' }).model).toBe('opus');
    expect(refusal({ ...BASE, model: 'not a model!' })).toMatch(/^model:/);
    expect(refusal({ ...BASE, model: 5 })).toMatch(/^model:/);
  });

  test('7: ado.mode defaults from the tool list (wt_ado present -> card, absent -> read), anything else is refused', () => {
    const has = T.TOOLS.some((t) => t.name === 'wt_ado');
    expect(parse(BASE).ado.mode).toBe(has ? 'card' : 'read');
    expect(D.defaultAdoMode(T.TOOLS.filter((t) => t.name !== 'wt_ado'))).toBe('read');
    expect(D.defaultAdoMode(T.TOOLS)).toBe('card');
    expect(D.parseBridgeConfig(JSON.stringify(BASE), { tools: T.TOOLS.filter((t) => t.name !== 'wt_ado') }).ado.mode).toBe('read');
    for (const m of D.ADO_MODES) expect(parse({ ...BASE, ado: { mode: m } }).ado.mode).toBe(m);
    expect(refusal({ ...BASE, ado: { mode: 'write' } })).toMatch(/ado\.mode/);
  });

  test('config values: hosts, ntfy (a NAME, never a topic), ado command and args', () => {
    expect(parse(BASE).hosts).toBe('any');
    expect(parse({ ...BASE, hosts: ['Alpha', 'Beta'] }).hosts).toEqual(['Alpha', 'Beta']);
    for (const h of [[], 'Alpha', ['bad/name'], [5], ['x'.repeat(41)]]) expect(refusal({ ...BASE, hosts: h }), JSON.stringify(h)).toMatch(/hosts/);
    expect(parse(BASE).ntfy).toBe(D.DEFAULT_NTFY);
    expect(refusal({ ...BASE, ntfy: 'https://ntfy.example.test/topic' })).toMatch(/ntfy/);
    expect(refusal({ ...BASE, ado: { command: '' } })).toMatch(/ado\.command/);
    expect(refusal({ ...BASE, ado: { args: [5] } })).toMatch(/ado\.args/);
    expect(parse({ ...BASE, ado: { command: 'npx', args: ['-y', 'some-mcp'] } }).ado).toMatchObject({ command: 'npx', args: ['-y', 'some-mcp'] });
  });

  test('servers and authority follow #772\'s rules (imported, not copied): zero, three, a duplicate, a non-http url, an authority outside the list', () => {
    expect(refusal({ servers: [] })).not.toBeNull();
    expect(refusal({ servers: [BASE.servers[0], { name: 'Beta', url: 'https://beta.example.test' }, { name: 'Gamma', url: 'https://gamma.example.test' }] })).not.toBeNull();
    expect(refusal({ servers: [BASE.servers[0], BASE.servers[0]] })).not.toBeNull();
    expect(refusal({ servers: [{ name: 'Alpha', url: 'ftp://alpha.example.test' }] })).not.toBeNull();
    expect(refusal({ ...BASE, authority: 'https://elsewhere.example.test' })).not.toBeNull();
    expect(parse({ ...BASE, authority: 'https://alpha.example.test/' }).authority).toBe('https://alpha.example.test');
  });
});

test.describe('the kit files', () => {
  test('4: bridge.example.json parses under the config rules and names no real host, account, e-mail or path', () => {
    const text = readRepo('bridge', 'bridge.example.json');
    const cfg = parse(text);
    expect(cfg.servers.length).toBeGreaterThan(0);
    for (const s of cfg.servers) expect(s.url).toMatch(/example/i);
    expect(text).not.toMatch(/ts\.net|@|[A-Za-z]:\\Users\\|[A-Za-z]:\/Users\//i);
  });

  test('5: nothing under bridge/ names a machine, an account, an e-mail or a personal path', () => {
    const all = walk(path.join(ROOT, 'bridge'));
    expect(all.length).toBeGreaterThanOrEqual(4);
    for (const f of all) {
      const text = fs.readFileSync(f, 'utf8');
      const rel = path.relative(ROOT, f);
      expect(text, `${rel}: tailnet name`).not.toMatch(/\.ts\.net/i);
      expect(text, `${rel}: @`).not.toContain('@');
      expect(text, `${rel}: user path`).not.toMatch(/[A-Za-z]:[\\/]+Users[\\/]|\/home\/[a-z]|\/Users\/[A-Za-z]/);
      expect(text, `${rel}: ip address`).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/);
    }
  });

  test('bridge.schema.json lists exactly the keys the parser takes (one list, two readers)', () => {
    const schema = JSON.parse(readRepo('bridge', 'bridge.schema.json'));
    expect(Object.keys(schema.properties).sort()).toEqual([...D.TOP_KEYS].sort());
    expect(schema.additionalProperties).toBe(false);
    expect(schema.required).toEqual(['servers']);
    expect(Object.keys(schema.properties.servers.items.properties).sort()).toEqual(['name', 'url']);
    expect(schema.properties.servers.items.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties.ado.properties).sort()).toEqual(['args', 'command', 'mode']);
    expect(schema.properties.ado.additionalProperties).toBe(false);
    expect(schema.properties.ado.properties.mode.enum).toEqual(D.ADO_MODES);
    const example = JSON.parse(readRepo('bridge', 'bridge.example.json'));
    for (const k of Object.keys(example)) expect(D.TOP_KEYS, k).toContain(k);
  });

  test('the instruction files hold the rules Duet must follow (a grep gate: the real task limit, no invented ids, what an Approve card is for, no answer in the owner\'s name)', () => {
    const guide = readRepo('bridge', 'DUET-GUIDE.md');
    for (const re of [/Approve card/i, /never invent/i, /wt_sessions/, /overview/i, /wait/i, /NO APPROVE NEEDED/, /never answers a question/, /answer: true/]) expect(guide, String(re)).toMatch(re);
    expect(guide).toContain(`at most ${require('../lib/wt-mcp-tools').START_TASK_MAX} characters`);
    const claude = readRepo('bridge', 'CLAUDE.md');
    expect(claude).toMatch(/no shell|never run|not available/i);
  });
});

test.describe('tools and the generated files', () => {
  const withAdo = (mode) => parse({ ...BASE, ado: { mode, command: 'npx', args: ['-y', 'some-mcp'] } });
  const adoNames = (allow) => allow.filter((a) => a.startsWith(`mcp__${D.ADO_SERVER}__`)).map((a) => a.slice(`mcp__${D.ADO_SERVER}__`.length));

  test('8: ado.mode read - every allowed Azure DevOps name is on the read-only list, and none of them looks like a write', () => {
    const names = adoNames(D.allowedTools(withAdo('read')));
    expect(names.length).toBeGreaterThan(20);
    expect(D.adoReadViolations(names)).toEqual([]);
    for (const n of D.READ_ONLY_ADO_TOOLS) expect(n, n).not.toMatch(/(create|update|add|delete|run|vote|link|unlink|reply|assign|upload|download)_/);
    expect(D.allowedTools(withAdo('read'))).not.toContain('mcp__wt__wt_ado'); // `read`: no Azure DevOps change may even be requested
    expect(D.allowListViolations(D.allowedTools(withAdo('read')), 'read')).toEqual([]);
    // mutation: one write name on the allow list is a violation in `read` and in `card`
    const dirty = [...D.allowedTools(withAdo('read')), 'mcp__azure-devops__wit_update_work_item'];
    expect(D.allowListViolations(dirty, 'read')).toHaveLength(1);
    expect(D.adoReadViolations(['wit_update_work_item', 'pipelines_run_pipeline', 'repo_create_pull_request', 'wit_get_work_item'])).toEqual(['wit_update_work_item', 'pipelines_run_pipeline', 'repo_create_pull_request']);
  });

  test('N6: the write words catch every mutating Azure DevOps tool of the real server and the verbs a later one might add; no read tool is caught', () => {
    // the mutating tools of the Azure DevOps MCP server as listed to this session (names without the `mcp__azure-devops__` prefix)
    const REAL_WRITES = ['pipelines_create_pipeline', 'pipelines_run_pipeline', 'pipelines_update_build_stage', 'pipelines_download_artifact', 'repo_create_branch', 'repo_create_pull_request',
      'repo_create_pull_request_thread', 'repo_reply_to_comment', 'repo_update_pull_request', 'repo_update_pull_request_reviewers', 'repo_update_pull_request_thread', 'repo_vote_pull_request',
      'testplan_add_test_cases_to_suite', 'testplan_create_test_case', 'testplan_create_test_plan', 'testplan_create_test_suite', 'testplan_update_test_case_steps',
      'wiki_create_or_update_page', 'wit_add_artifact_link', 'wit_add_child_work_items', 'wit_add_work_item_comment', 'wit_create_work_item', 'wit_link_work_item_to_pull_request',
      'wit_update_work_item', 'wit_update_work_item_comment', 'wit_update_work_items_batch', 'wit_work_item_unlink', 'wit_work_items_link', 'work_assign_iterations', 'work_create_iterations',
      'work_update_team_capacity'];
    for (const n of REAL_WRITES) expect(D.adoWriteLike(n), n).toBe(true);
    // verbs the old word list missed (the review's N6): each would have reached a read-only list unflagged
    for (const n of ['repo_resolve_thread', 'wit_set_state', 'wit_remove_link', 'wit_close_work_item', 'pipelines_queue_build', 'wiki_publish_page', 'wit_move_work_item', 'pipelines_cancel_build', 'repo_complete_pull_request', 'wit_restore_work_item']) {
      expect(D.adoWriteLike(n), n).toBe(true);
      expect(D.adoReadViolations([n])).toEqual([n]);
    }
    for (const n of D.READ_ONLY_ADO_TOOLS) expect(D.adoWriteLike(n), n).toBe(false);
  });

  test('N4: a token-looking run is found and scrubbed from any text; ordinary words are not', () => {
    const tok = `wts_${'A1b2-_C3'.repeat(5)}`;
    expect(D.holdsToken(`x ${tok} y`)).toBe(true);
    expect(D.holdsToken('wts_short')).toBe(false);
    expect(D.holdsToken('nothing here')).toBe(false);
    expect(D.scrubTokens(`a ${tok} b ${tok}`)).toBe('a wts_*** b wts_***');
    const env = D.buildEnv({ PATH: 'p', HAS: `before-${tok}`, KEEP: 'x', WT_MCP_CONFIG: 'other' }, { claudeHome: 'C:/h', wtMcpConfigFile: 'C:/w.json' });
    expect(env.HAS).toBeUndefined();
    expect(env.KEEP).toBe('x');
    expect(env.WT_MCP_CONFIG).toBe('C:/w.json');
  });

  test('9: ado.mode card has no Azure DevOps write name but wt_ado; full has the writes by name; a wildcard is refused in every mode', () => {
    const card = D.allowedTools(withAdo('card'));
    expect(card).toContain('mcp__wt__wt_ado');
    expect(adoNames(card).filter((n) => D.ADO_WRITE_TOOLS.includes(n) || D.adoWriteLike(n))).toEqual([]);
    const full = D.allowedTools(withAdo('full'));
    expect(adoNames(full).filter((n) => !D.READ_ONLY_ADO_TOOLS.includes(n)).sort()).toEqual([...D.ADO_WRITE_TOOLS].sort());
    expect(D.allowListViolations(full, 'full')).toEqual([]);
    expect(D.allowListViolations(full, 'card')).not.toEqual([]); // the same list is wrong under `card`
    for (const mode of D.ADO_MODES) for (const w of ['mcp__azure-devops', 'mcp__wt', 'mcp__wt__*', 'mcp__azure-devops__wit_*']) expect(D.allowListViolations([w], mode), `${mode} ${w}`).toHaveLength(1);
    // no ADO command configured: no ADO name at all
    expect(adoNames(D.allowedTools(parse(BASE)))).toEqual([]);
    expect(D.allowedTools(parse(BASE))).toContain('mcp__wt__wt_sessions');
  });

  test('every wt tool is allowed by exact name, and the dangerous built-ins are removed', () => {
    const allow = D.allowedTools(parse({ ...BASE, ado: { mode: 'card' } }));
    for (const t of T.TOOLS) expect(allow).toContain(`mcp__wt__${t.name}`);
    for (const a of allow) expect(a, a).not.toMatch(/\*/);
    for (const b of ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch']) expect(D.disallowedTools()).toContain(b);
    for (const a of allow) expect(D.disallowedTools(), a).not.toContain(a);
  });

  // M2 (Opus gate): claude 2.1.353's default built-in tools, read from its stream-json init message (`--tools default`). PowerShell and Monitor
  // were missing from the deny list; `--tools ToolSearch` is what keeps ANY built-in (named here or added by a later claude) away.
  const CLAUDE_2_1_353_BUILTINS = ['Task', 'Bash', 'CronCreate', 'CronDelete', 'CronList', 'Edit', 'EnterWorktree', 'ExitWorktree', 'Glob', 'Grep', 'ListAgents', 'LSP', 'McpTaskCheck',
    'Monitor', 'NotebookEdit', 'PowerShell', 'PushNotification', 'Read', 'RemoteTrigger', 'ReportFindings', 'SavePlugin', 'ScheduleWakeup', 'SendMessage', 'Skill', 'TaskStop',
    'ToolSearch', 'WebSearch', 'Workflow', 'Write'];
  test('M2: every built-in tool claude 2.1.353 offers is removed by name except ToolSearch, and the argv names ToolSearch as the ONLY built-in', () => {
    for (const b of CLAUDE_2_1_353_BUILTINS.filter((x) => !D.BUILTIN_TOOLS.includes(x))) expect(D.disallowedTools(), b).toContain(b);
    for (const b of D.BUILTIN_TOOLS) expect(D.disallowedTools(), b).not.toContain(b);
    expect(D.BUILTIN_TOOLS).toEqual(['ToolSearch']);
    const cfg = parse({ ...BASE, ado: { mode: 'card', command: 'npx', args: ['-y', 'x'] } });
    const argv = D.buildArgv(cfg, { session: { mode: 'new', id: NEW_ID }, files });
    expect(argv[argv.indexOf('--tools') + 1]).toBe('ToolSearch');
    for (const a of D.allowedTools(cfg)) expect(a, a).toMatch(/^mcp__/); // the allow list names no built-in
    expect(D.derivedSettings(cfg, { hooks }).permissions.deny).toEqual(D.disallowedTools());
  });

  test('10: the generated wt-mcp.json parses with #772\'s own parser and holds token FILE paths only', () => {
    const cfg = parse({ servers: [BASE.servers[0], { name: 'Beta', url: 'https://beta.example.test' }], authority: 'https://beta.example.test' });
    const wt = D.wtMcpConfig(cfg, lay);
    const back = R.parseConfig(JSON.stringify(wt));
    expect(back.servers.map((s) => [s.name, s.tokenFile])).toEqual([['Alpha', D.tokenPath(lay, 'Alpha')], ['Beta', D.tokenPath(lay, 'Beta')]]);
    expect(back.authority).toBe('https://beta.example.test');
    expect(JSON.stringify(wt)).not.toMatch(/wts_|"token"/);
    expect(JSON.stringify(D.mcpConfig(cfg, lay, { repoRoot: ROOT, nodePath: process.execPath }))).not.toMatch(/wts_|"token"/);
  });

  test('the MCP config starts wt-mcp in remote mode with the derived file, and the Azure DevOps server only when a command is configured', () => {
    const none = D.mcpConfig(parse(BASE), lay, { repoRoot: ROOT, nodePath: 'node' });
    expect(Object.keys(none.mcpServers)).toEqual(['wt']);
    expect(none.mcpServers.wt.env.WT_MCP_CONFIG).toBe(lay.wtMcp);
    expect(none.mcpServers.wt.args[0]).toBe(path.join(ROOT, 'scripts', 'wt-mcp.js'));
    const ado = D.mcpConfig(withAdo('read'), lay, { repoRoot: ROOT, nodePath: 'node' });
    expect(ado.mcpServers['azure-devops']).toEqual({ command: 'npx', args: ['-y', 'some-mcp'] });
  });

  test('16: the derived settings carry the hooks, the fixed env and the permissions - and never a statusLine', () => {
    const s = D.derivedSettings(parse(BASE), { hooks });
    expect(Object.keys(s.hooks)).toEqual(Object.keys(hooks));
    expect(s.env.DISABLE_AUTOUPDATER).toBe('1');
    expect(s.permissions.defaultMode).toBe('dontAsk');
    expect(s.permissions.deny).toEqual(D.disallowedTools());
    expect(s.permissions.allow).toEqual(D.allowedTools(parse(BASE)));
    expect('statusLine' in s).toBe(false);
    // mutation: a statusLine in the template -> refused
    expect(() => D.derivedSettings(parse(BASE), { hooks, base: { statusLine: { type: 'command', command: 'x' } } })).toThrow(/statusLine/);
    expect(D.settingsViolations({ statusLine: {} })).toHaveLength(1);
    expect(D.settingsViolations({ env: {} })).toEqual([]);
    // a base that tries to open permissions is overruled, not trusted
    expect(D.derivedSettings(parse(BASE), { hooks, base: { permissions: { defaultMode: 'bypassPermissions', allow: ['Bash'] } } }).permissions).toMatchObject({ defaultMode: 'dontAsk', allow: D.allowedTools(parse(BASE)) });
  });
});

test.describe('launch', () => {
  test('11: the wrapper line is under 500 characters, quoted for bash, and a bash round trip returns the path exactly', () => {
    const repo = "C:/a b/it's $x `y` \"z\"";
    const cmd = D.launchCommand(repo);
    expect(autoCommandOf(cmd).error).toBeUndefined();
    expect(cmd).toMatch(/^node '.*' run$/);
    expect(D.launchRefusal(repo)).toBeNull();
    const quoted = cmd.slice('node '.length, -' run'.length);
    const want = `${repo}/scripts/duet-bridge.js`;
    expect(quoted).toBe(D.shq(want));
    const bash = [process.env.WT_TEST_BASH, 'C:/Program Files/Git/usr/bin/bash.exe', '/bin/bash', '/usr/bin/bash'].find((b) => b && fs.existsSync(b));
    test.skip(!bash, 'no bash to round-trip through');
    const r = spawnSync(/** @type {string} */ (bash), ['-c', `printf %s ${quoted}`], { encoding: 'utf8' });
    expect(r.stdout).toBe(want);
    expect(D.launchRefusal(`C:/${'d'.repeat(520)}`)).toMatch(/limit is 500/);
  });

  test('12: a restore re-runs the wrapper UNCHANGED; a checkout path holding the word claude is refused at start', () => {
    const cmd = D.launchCommand('C:/dev/web-terminal');
    expect(/\bclaude\b/i.test(cmd)).toBe(false);
    expect(resolveRestoreRunCommand({ autoCommand: cmd, claudeSessionId: '99999999-8888-4777-8666-555555555555' })).toBe(cmd);
    expect(resolveRestoreRunCommand({ autoCommand: cmd })).toBe(cmd);
    expect(D.launchRefusal('C:/dev/claude-stuff')).toMatch(/word "claude"/);
    // control: a line WITH the word is rewritten by the restore - which is exactly what the refusal prevents
    expect(resolveRestoreRunCommand({ autoCommand: D.launchCommand('C:/dev/claude-stuff'), claudeSessionId: '99999999-8888-4777-8666-555555555555' })).toMatch(/--resume 99999999/);
  });

  test('13: argv - the fixed flags, never --continue, --resume only for a valid saved id with a transcript, else --session-id', () => {
    const cfg = parse({ ...BASE, title: 'My bridge', model: 'opus' });
    const fresh = D.buildArgv(cfg, { session: D.chooseSession({ lastSessionText: null, hasTranscript: false, newId: NEW_ID }), files });
    const flag = (argv, f) => argv[argv.indexOf(f) + 1];
    expect(flag(fresh, '--name')).toBe('My bridge');
    expect(flag(fresh, '--model')).toBe('opus');
    expect(flag(fresh, '--mcp-config')).toBe(files.mcp);
    expect(flag(fresh, '--settings')).toBe(files.settings);
    expect(flag(fresh, '--permission-mode')).toBe('dontAsk');
    expect(flag(fresh, '--append-system-prompt-file')).toBe(files.systemPrompt);
    expect(flag(fresh, '--tools')).toBe('ToolSearch');
    expect(flag(fresh, '--system-prompt-snapshot')).toBe('off'); // S5: a resume replays the RECORDED prompt unless this is off (measured on 2.1.353)
    expect(flag(fresh, '--disallowedTools').split(',')).toContain('Bash');
    expect(flag(fresh, '--allowedTools').split(',')).toContain('mcp__wt__wt_sessions');
    for (const f of ['--remote-control', '--no-chrome', '--strict-mcp-config']) expect(fresh, f).toContain(f);
    expect(flag(fresh, '--session-id')).toBe(NEW_ID);
    expect(fresh).not.toContain('--resume');
    const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const resumed = D.buildArgv(cfg, { session: D.chooseSession({ lastSessionText: `${id.toUpperCase()}\n`, hasTranscript: true, newId: NEW_ID }), files });
    expect(flag(resumed, '--resume')).toBe(id);
    expect(flag(resumed, '--system-prompt-snapshot')).toBe('off');
    expect(flag(resumed, '--tools')).toBe('ToolSearch');
    expect(resumed).not.toContain('--session-id');
    for (const argv of [fresh, resumed]) for (const f of ['--continue', '-c', '--dangerously-skip-permissions']) expect(argv, f).not.toContain(f);
    // a saved id whose conversation is gone starts a NEW conversation under the SAME id (never resume into nothing)
    expect(D.chooseSession({ lastSessionText: id, hasTranscript: false, newId: NEW_ID })).toEqual({ mode: 'new', id });
    // mutation: a corrupt last-session -> fresh, never --continue
    for (const bad of ['', 'garbage', '../../etc/passwd', `${id}x`, '{}', undefined]) expect(D.chooseSession({ lastSessionText: bad, hasTranscript: true, newId: NEW_ID }), String(bad)).toEqual({ mode: 'new', id: NEW_ID });
  });

  test('14: the environment - own config dir, auto-update off, the derived wt config, and nothing of the starting session or another identity', () => {
    const dirty = {
      PATH: '/bin', HOME: '/h', CLAUDECODE: '1', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 't', CLAUDE_CODE_OAUTH_TOKEN: 'o',
      WT_MCP_CONFIG: '/old', CLAUDE_CONFIG_DIR: '/host/.claude', SOMETHING: `x${`wts_${'A'.repeat(43)}`}`, KEEP: 'yes', NUM: 5,
    };
    for (const n of agents.backgroundListingFor('claude').scrubEnv.names) dirty[n] = 'marker';
    const env = D.buildEnv(dirty, { claudeHome: lay.claudeHome, wtMcpConfigFile: lay.wtMcp });
    expect(env.CLAUDE_CONFIG_DIR).toBe(lay.claudeHome);
    expect(env.DISABLE_AUTOUPDATER).toBe('1');
    expect(env.WT_MCP_CONFIG).toBe(lay.wtMcp);
    expect(env.PATH).toBe('/bin');
    expect(env.KEEP).toBe('yes');
    for (const n of [...agents.backgroundListingFor('claude').scrubEnv.names, ...D.IDENTITY_ENV]) expect(env, n).not.toHaveProperty(n);
    expect(JSON.stringify(env)).not.toMatch(/wts_/);
    expect(env).not.toHaveProperty('SOMETHING');
    expect(env).not.toHaveProperty('NUM');
  });

  test('15: the bridge\'s config dir is never the host\'s ~/.claude, inside it, or around it; nor inside the checkout', () => {
    const user = path.join(os.tmpdir(), 'wt-bridge-user');
    expect(D.homeRefusal(path.join(user, '.wt-bridge'), user, ROOT)).toBeNull();
    expect(D.homeRefusal(path.join(user, '.claude'), user, ROOT)).toMatch(/~\/\.claude/);
    expect(D.homeRefusal(path.join(user, '.claude', 'bridge'), user, ROOT)).toMatch(/~\/\.claude/);
    expect(D.homeRefusal(user, user, ROOT)).toMatch(/~\/\.claude/);
    expect(D.homeRefusal(path.join(ROOT, 'state'), user, ROOT)).toMatch(/outside the repo/);
    expect(D.homeRefusal(path.join(user, '.CLAUDE'), user, ROOT)).toMatch(/~\/\.claude/); // case-insensitive file systems
    expect(D.layout(path.join(user, '.wt-bridge')).claudeHome).toBe(path.join(user, '.wt-bridge', 'claude-home'));
  });

  test('17: claude\'s argument list stays far under the Windows limit, even with every tool allowed and the two instruction files inlined', () => {
    const cfg = parse({ ...BASE, title: 'x'.repeat(100), ado: { mode: 'full', command: 'npx', args: ['-y', 'some-mcp'] } });
    const argv = D.buildArgv(cfg, { session: { mode: 'resume', id: NEW_ID }, files: { mcp: `C:/${'p'.repeat(200)}/mcp.json`, settings: `C:/${'p'.repeat(200)}/settings.json`, systemPrompt: `C:/${'p'.repeat(200)}/system-prompt.md` } });
    const guides = ['CLAUDE.md', 'DUET-GUIDE.md'].reduce((n, f) => n + readRepo('bridge', f).length, 0);
    expect(D.argvLength(argv) + guides).toBeLessThan(D.ARGV_MAX);
    expect(D.argvLength(['a', 'bb'])).toBe(1 + 3 + 2 + 3);
  });
});

test.describe('the claude registry', () => {
  const id1 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const id2 = 'ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  test('18 (rule): a new session id for OUR pid and the pinned start time is taken; another pid, another start time or a bad id never is', () => {
    const file = { pid: 42, procStart: 'T1', sessionId: id2 };
    expect(D.registryUpdate({ pid: 42, pinned: null, file, current: id1 })).toEqual({ pin: { procStart: 'T1' }, sessionId: id2 });
    expect(D.registryUpdate({ pid: 42, pinned: { procStart: 'T1' }, file, current: id2 }).sessionId).toBeNull(); // unchanged
    expect(D.registryUpdate({ pid: 42, pinned: { procStart: 'T0' }, file, current: id1 }).sessionId).toBeNull(); // a recycled pid
    expect(D.registryUpdate({ pid: 7, pinned: null, file, current: id1 }).sessionId).toBeNull();
    expect(D.registryUpdate({ pid: 42, pinned: null, file: { pid: 42, procStart: 'T1', sessionId: 'nope' }, current: id1 }).sessionId).toBeNull();
    expect(D.registryUpdate({ pid: 42, pinned: null, file: null, current: id1 }).sessionId).toBeNull();
  });

  test('N1: a registry file last written BEFORE the spawn is a leftover of an earlier process with the same pid: never pinned, never taken', () => {
    const file = { pid: 42, procStart: 'OLD', sessionId: id2 };
    expect(D.registryUpdate({ pid: 42, pinned: null, file, current: id1, mtime: 1000, spawnedAt: 5000 })).toEqual({ pin: null, sessionId: null });
    // the real file claude writes after the spawn is taken, and a pin once made is never undone by an older mtime
    expect(D.registryUpdate({ pid: 42, pinned: null, file: { ...file, procStart: 'NEW' }, current: id1, mtime: 6000, spawnedAt: 5000 })).toEqual({ pin: { procStart: 'NEW' }, sessionId: id2 });
    expect(D.registryUpdate({ pid: 42, pinned: { procStart: 'OLD' }, file, current: id1, mtime: 1000, spawnedAt: 5000 }).sessionId).toBe(id2);
  });
});

test.describe('ACLs', () => {
  const ME = 'S-1-5-21-111-222-333-1001';
  const OTHER = 'S-1-5-21-111-222-333-1004';
  const sddl = (flags, ...aces) => `C:\\x\r\nD:${flags}${aces.map((a) => `(${a})`).join('')}\r\n`;
  const A = (sid, f = 'FA', inh = 'OICI') => `A;${inh};${f};;;${sid}`;
  const dir = { mySid: ME, requireProtected: true };

  test('35: owner + SYSTEM + Administrators with inheritance off passes; every other trustee or inherited grants fail', () => {
    expect(D.aclVerdict(sddl('PAI', A('SY'), A('BA'), A(ME)), dir)).toEqual({ ok: true, why: '' });
    expect(D.aclVerdict(sddl('P', A('S-1-5-18'), A('S-1-5-32-544'), A(ME)), dir).ok).toBe(true);
    // Office: the user profile grants a sandbox group read/execute and it arrives by inheritance
    const inherited = D.aclVerdict(sddl('AI', A('SY'), A('BA'), A(ME), A(OTHER, '0x1200a9', 'OICIID')), dir);
    expect(inherited.ok).toBe(false);
    expect(inherited.why).toMatch(/inheritance is on/);
    expect(inherited.why).toContain(OTHER);
    // inheritance off but a stray grant
    expect(D.aclVerdict(sddl('P', A('SY'), A(ME), A(OTHER, '0x1200a9')), dir).why).toContain(OTHER);
    for (const sid of ['WD', 'BU', 'AU', 'S-1-1-0', 'S-1-5-32-545', 'IU']) expect(D.aclVerdict(sddl('P', A('SY'), A(ME), A(sid)), dir).ok, sid).toBe(false);
    // a deny entry is never a leak; a file (no inheritance flag required) may carry inheritance from its protected folder
    expect(D.aclVerdict(sddl('P', A('SY'), A(ME), `D;;FA;;;${OTHER}`), dir).ok).toBe(true);
    expect(D.aclVerdict(sddl('AI', A('SY'), A(ME, 'FA', 'ID')), { mySid: ME, requireProtected: false }).ok).toBe(true);
    // a stranger's SID as the "current user" does not pass (the check is of THIS user, not "some user")
    expect(D.aclVerdict(sddl('P', A('SY'), A(ME)), { mySid: OTHER, requireProtected: true }).ok).toBe(false);
    // the machine's built-in Administrator account (RID 500) is written `LA` in SDDL, never as its SID: when THAT is the current user (a CI runner) it passes;
    // for any other user `LA` is somebody else's account and fails
    const ADMIN500 = 'S-1-5-21-111-222-333-500';
    expect(D.aclVerdict(sddl('P', A('SY'), A('BA'), A('LA')), { mySid: ADMIN500, requireProtected: true })).toEqual({ ok: true, why: '' });
    expect(D.aclVerdict(sddl('P', A('SY'), A('BA'), A('LA')), dir).why).toBe('LA has access');
    expect(D.aclVerdict(sddl('P', A('SY'), A('LA')), { mySid: 'S-1-5-21-111-222-333-5000', requireProtected: true }).ok).toBe(false);
    expect(D.aclVerdict(sddl('P', A('SY'), A('LA'), A(OTHER)), { mySid: ADMIN500, requireProtected: true }).why).toContain(OTHER);
    expect(D.aclVerdict('', dir)).toEqual({ ok: false, why: 'no DACL could be read' });
    expect(D.aclVerdict('nothing useful', dir).ok).toBe(false);
  });

  test('35 (posix): owned by the current user with no group or other bits', () => {
    expect(D.aclVerdictPosix({ mode: 0o40700, uid: 1000 }, 1000).ok).toBe(true);
    expect(D.aclVerdictPosix({ mode: 0o100600, uid: 1000 }, 1000).ok).toBe(true);
    expect(D.aclVerdictPosix({ mode: 0o40755, uid: 1000 }, 1000).why).toMatch(/mode 755/);
    expect(D.aclVerdictPosix({ mode: 0o100640, uid: 1000 }, 1000).ok).toBe(false);
    expect(D.aclVerdictPosix({ mode: 0o40700, uid: 0 }, 1000).why).toMatch(/not owned/);
  });

  test('S4: the members are read from `net localgroup Administrators` WITHOUT its closing status line, in any language', () => {
    const out = (members, footer) => ['Alias name     Administrators', 'Comment        Administrators have complete and unrestricted access to the computer/domain', '', 'Members', '',
      '-------------------------------------------------------------------------------', ...members, footer, ''].join('\r\n');
    expect(D.adminMembersOf(out(['Administrator', 'alice'], 'The command completed successfully.'))).toEqual(['Administrator', 'alice']);
    expect(D.adminMembersOf(out(['Administrator', 'alice'], 'Der Befehl wurde erfolgreich ausgef\u00fchrt.'))).toEqual(['Administrator', 'alice']); // localized footer
    expect(D.adminMembersOf(out(['CORP\\Domain Admins', 'PC\\bob'], 'The command completed successfully.'))).toEqual(['CORP\\Domain Admins', 'PC\\bob']);
    expect(D.adminMembersOf(out([], 'The command completed successfully.'))).toEqual([]);
    expect(D.adminMembersOf('')).toEqual([]);
    expect(D.adminMembersOf('no rule here\r\nat all')).toEqual([]);
    // the consequence the review found: with the footer read as a member EVERY host warned
    expect(D.sharedAdminMembers(D.adminMembersOf(out(['Administrator', 'PC\\me'], 'The command completed successfully.')), 'PC\\me')).toEqual([]);
  });

  test('36: an Administrators group with another member is a shared host; the built-in Administrator account and the user are not', () => {
    expect(D.sharedAdminMembers(['PC\\me', 'PC\\Administrator'], 'PC\\me')).toEqual([]);
    expect(D.sharedAdminMembers(['DOMAIN\\Domain Admins', 'PC\\me'], 'PC\\me')).toEqual(['DOMAIN\\Domain Admins']);
    expect(D.sharedAdminMembers(['PC\\ME', 'PC\\other'], 'pc\\me')).toEqual(['PC\\other']);
    expect(D.sharedAdminMembers([], 'PC\\me')).toEqual([]);
  });
});

test.describe('servers and rows', () => {
  const row = (o) => ({ id: 'a1b2c3d4-0000-4000-8000-000000000001', server: 'Alpha', service: 'duet-bridge', agentReady: true, spawn: { createdAt: 100 }, ...o });
  const graph = (rows, servers = [{ name: 'Alpha', online: true, sessionsRead: true }]) => ({ sessions: rows, servers });

  test('only a live duet-bridge row counts; a row whose service name is not a valid name, or another service, never does', () => {
    expect(D.bridgeRows(graph([row({}), row({ id: 'x', service: 'other' }), row({ id: 'y', service: null }), row({ id: 'z', service: 'DUET bridge' }), null])).map((r) => r.id)).toEqual(['a1b2c3d4-0000-4000-8000-000000000001']);
    expect(D.bridgeRows(null)).toEqual([]);
    expect(D.bridgeRows(graph([row({ blockedPrompt: { id: 'folder-trust' } })]))[0].blocked).toBe('folder-trust');
  });

  test('startBlockers: a live bridge blocks and is named; a stale one says how to remove it; `except` skips the old one in a move', () => {
    const live = D.startBlockers(graph([row({})]), {});
    expect(live.blockers).toHaveLength(1);
    expect(live.blockers[0]).toMatch(/Alpha already runs a bridge session \(a1b2c3d4\)/);
    const stale = D.startBlockers(graph([row({ agentGone: true })]), {});
    expect(stale.blockers[0]).toMatch(/duet-bridge\.js stop --host Alpha/);
    expect(D.startBlockers(graph([row({})]), { except: ['a1b2c3d4-0000-4000-8000-000000000001'] }).blockers).toEqual([]);
    expect(D.startBlockers(graph([]), {}).blockers).toEqual([]);
  });

  test('22 (rule): a server that does not answer blocks unless its last reading showed no bridge or the owner named it', () => {
    const down = graph([], [{ name: 'Alpha', online: true, sessionsRead: true }, { name: 'Beta', online: false }]);
    expect(D.startBlockers(down, { seen: { Beta: { at: 1, bridges: 1 } } }).blockers[0]).toMatch(/Beta does not answer and its last reading showed a bridge/);
    expect(D.startBlockers(down, {}).blockers[0]).toMatch(/nothing is known about it/);
    const none = D.startBlockers(down, { seen: { Beta: { at: 1, bridges: 0 } } });
    expect(none.blockers).toEqual([]);
    expect(none.warnings[0]).toMatch(/Beta does not answer/);
    const ign = D.startBlockers(down, { seen: { Beta: { at: 1, bridges: 1 } }, ignoreDown: ['Beta'] });
    expect(ign.blockers).toEqual([]);
    expect(ign.warnings[0]).toMatch(/ignored by your request/);
    // `--ignore-down Beta` never covers another server
    expect(D.startBlockers(graph([], [{ name: 'Gamma', sessionsRead: false }]), { ignoreDown: ['Beta'] }).blockers).toHaveLength(1);
  });

  test('S2: a peer that refused this server\'s cluster token (online, needsAuth, no sessions) is DOWN: it blocks, and it is never recorded as "no bridge"', () => {
    const refused = graph([], [{ name: 'Alpha', online: true, sessionsRead: true }, { name: 'Beta', online: true, needsAuth: true }]);
    expect(D.startBlockers(refused, {}).blockers[0]).toMatch(/Beta does not answer and nothing is known about it/);
    expect(D.startBlockers(refused, { seen: { Beta: { at: 1, bridges: 1 } } }).blockers[0]).toMatch(/last reading showed a bridge/);
    expect(D.startBlockers(refused, { ignoreDown: ['Beta'] }).blockers).toEqual([]);
    expect(D.updateSeen({}, refused, 50)).toEqual({ Alpha: { at: 50, bridges: 0 } }); // Beta is not recorded
    expect(D.startBlockers(graph([], [{ name: 'Beta', online: true, needsAuth: false, sessionsRead: true }]), {}).blockers).toEqual([]);
  });

  test('versionBlockers: an old host or entry server blocks; any other old peer only warns (a peer nobody reloads must not block `start` for ever)', () => {
    const servers = [
      { name: 'Host', url: null, online: true, version: '1.190.0 (37a96fc)' },
      { name: 'Entry', url: 'https://entry.example.test/', online: true, version: '1.190.0' },
      { name: 'Old', url: 'https://old.example.test', online: true, version: '1.185.0 (abc1234)' },
      { name: 'Down', url: 'https://down.example.test', online: false, version: null },
    ];
    const ctx = { selfName: 'Host', entryNames: ['Entry'], entryUrls: ['https://entry.example.test'] };
    const ok = D.versionBlockers(servers, ctx);
    expect(ok.blockers).toEqual([]);
    expect(ok.warnings).toHaveLength(1);
    expect(ok.warnings[0]).toMatch(/Old runs 1\.185\.0: it cannot report a bridge session/);
    // the host itself (url null) and an entry server (by name, or by url when the cluster name differs) block
    expect(D.versionBlockers([{ ...servers[0], version: '1.186.9' }], ctx).blockers[0]).toMatch(/Host runs 1\.186\.9: the host's server needs 1\.187\.0/);
    expect(D.versionBlockers([{ ...servers[1], version: '1.100.0' }], ctx).blockers[0]).toMatch(/Entry runs 1\.100\.0: an entry server needs 1\.187\.0/);
    expect(D.versionBlockers([{ name: 'Renamed', url: 'https://entry.example.test', online: true, version: '1.1.0' }], { entryUrls: ctx.entryUrls }).blockers).toHaveLength(1);
    // an unreadable version is NOT accepted; a down server is startBlockers' business, never a version blocker
    expect(D.versionBlockers([{ name: 'Host', url: null, online: true }], ctx).blockers[0]).toMatch(/an unreadable version/);
    expect(D.versionBlockers([{ name: 'Down', url: 'https://down.example.test', online: false, version: '1.0.0' }], ctx)).toEqual({ blockers: [], warnings: [] });
    expect(D.versionBlockers(null, ctx)).toEqual({ blockers: [], warnings: [] });
    expect(D.versionAtLeast('1.187.0 (x)')).toBe(true);
    expect(D.versionAtLeast('1.186.99')).toBe(false);
    expect(D.versionAtLeast('2.0.0')).toBe(true);
    expect(D.versionAtLeast('garbage')).toBe(false);
  });

  test('updateSeen records the bridge count of every server that answered, and nothing for one that did not', () => {
    const g = graph([row({}), row({ id: 'q', server: 'Beta' })], [{ name: 'Alpha', online: true, sessionsRead: true }, { name: 'Beta', online: true, sessionsRead: true }, { name: 'Gamma', online: false }]);
    expect(D.updateSeen({ Gamma: { at: 1, bridges: 0 } }, g, 50)).toEqual({ Gamma: { at: 1, bridges: 0 }, Alpha: { at: 50, bridges: 1 }, Beta: { at: 50, bridges: 1 } });
  });

  test('25 (rule): of two live bridges the LATER (createdAt, id) is the one that deletes itself, whichever host asks', () => {
    const a = D.bridgeRows(graph([row({ id: 'aaa', spawn: { createdAt: 100 } }), row({ id: 'bbb', server: 'Beta', spawn: { createdAt: 200 } })]));
    expect(D.duplicateLoser(a, 'bbb')).toEqual({ loser: 'bbb', known: true });
    expect(D.duplicateLoser(a, 'aaa')).toEqual({ loser: null, known: true });
    const tie = D.bridgeRows(graph([row({ id: 'aaa', spawn: { createdAt: 5 } }), row({ id: 'bbb', spawn: { createdAt: 5 } })]));
    expect(D.duplicateLoser(tie, 'bbb').loser).toBe('bbb');
    expect(D.duplicateLoser(tie, 'aaa').loser).toBeNull();
    expect(D.duplicateLoser(a.slice(0, 1), 'aaa')).toEqual({ loser: null, known: true });
    // N2: this host's own row missing from the list is "cannot tell", never "no duplicate"
    expect(D.duplicateLoser(a, 'missing')).toEqual({ loser: null, known: false });
    expect(D.duplicateLoser([], 'aaa').known).toBe(false);
    // a dead row or one excepted (the old bridge of a move) is no duplicate
    expect(D.duplicateLoser(D.bridgeRows(graph([row({ id: 'aaa', spawn: { createdAt: 100 }, agentGone: true }), row({ id: 'bbb', spawn: { createdAt: 200 } })])), 'bbb').loser).toBeNull();
    expect(D.duplicateLoser(a, 'bbb', ['aaa']).loser).toBeNull();
  });

  test('29 (rule): --host/--to must be a known cluster name, and inside `hosts` when that is a list', () => {
    const names = ['Alpha', 'Beta Machine'];
    expect(D.hostCheck('beta machine', names, 'any')).toEqual({ ok: true, host: 'Beta Machine' });
    expect(D.hostCheck('Gamma', names, 'any').error).toMatch(/not a server of this cluster/);
    expect(D.hostCheck('Beta Machine', names, ['Alpha']).error).toMatch(/not in bridge\.json "hosts"/);
    expect(D.hostCheck('ALPHA', names, ['alpha'])).toEqual({ ok: true, host: 'Alpha' });
    expect(D.hostCheck('x'.repeat(500), names, 'any').error.length).toBeLessThan(200);
  });

  test('20 (rule): a server older than 1.187.0 cannot tell a bridge apart; an unreadable version is refused', () => {
    expect(D.MIN_SERVER_VERSION).toBe('1.187.0');
    for (const v of ['1.187.0', '1.190.0 (37a96fc)', '1.187.1', '2.0.0', '1.200.0']) expect(D.versionAtLeast(v), v).toBe(true);
    for (const v of ['1.186.9', '1.99.0', '0.999.0', '', null, undefined, 'v1.190', 'x']) expect(D.versionAtLeast(v), String(v)).toBe(false);
  });

  test('31 (rule): a row is starting, stuck or stale - never "down" while it starts', () => {
    const base = { agentGone: false, agentReady: true, blocked: null };
    expect(D.rowState(base).state).toBe('running');
    expect(D.rowState({ ...base, agentReady: false }, { age: 20000 })).toMatchObject({ state: 'starting', text: 'starting (since 20 s)' });
    expect(D.rowState({ ...base, agentReady: false }, { age: D.READY_WAIT_MS + 1 }).state).toBe('stuck');
    expect(D.rowState({ ...base, agentReady: false, blocked: 'folder-trust' }).text).toMatch(/folder-trust/);
    expect(D.rowState({ ...base, blocked: 'folder-trust' }).state).toBe('stuck');
    expect(D.rowState({ ...base, agentGone: true }).state).toBe('stale');
  });

  test('24 (rule): a lock is held only by a live pid inside its age; a dead pid, an old lock, or junk is taken over', () => {
    const now = 1_000_000;
    const alive = () => true;
    const dead = () => false;
    expect(D.lockHeld({ pid: 5, at: now - 1000 }, { now, isAlive: alive })).toBe(true);
    expect(D.lockHeld({ pid: 5, at: now - 1000 }, { now, isAlive: dead })).toBe(false);
    expect(D.lockHeld({ pid: 5, at: now - D.LOCK_MAX_AGE_MS - 1 }, { now, isAlive: alive })).toBe(false);
    for (const junk of [null, 'x', {}, { pid: '5' }, { pid: 1.5 }]) expect(D.lockHeld(junk, { now, isAlive: alive }), JSON.stringify(junk)).toBe(false);
  });

  test('stopMarker clips what the keeper reads; daysLeft counts whole days and says null when unknown', () => {
    const m = D.stopMarker({ by: 'b'.repeat(80), reason: 'r'.repeat(300), now: 7 });
    expect(m).toEqual({ at: 7, by: 'b'.repeat(40), reason: 'r'.repeat(120) });
    expect(D.daysLeft(Date.now() + 5.5 * 86400000, Date.now())).toBe(5);
    expect(D.daysLeft(Date.now() - 86400000, Date.now())).toBeLessThan(0);
    expect(D.daysLeft(null, 0)).toBeNull();
    expect(D.daysLeft(NaN, 0)).toBeNull();
  });
});

test.describe('gates on the source', () => {
  test('39: nothing ever types into the bridge\'s composer - the runner\'s typeInto is defined once and has no caller', () => {
    const script = readRepo('scripts', 'duet-bridge.js');
    const hits = script.split('\n').filter((l) => /typeInto\s*\(/.test(l));
    expect(hits, 'typeInto( appears only in its definition').toHaveLength(1);
    expect(hits[0]).toMatch(/^\s*(async\s+)?typeInto\s*\(/);
    expect(readRepo('lib', 'duet-bridge.js')).not.toMatch(/typeInto/);
    for (const f of walk(path.join(ROOT, 'scripts')).concat(walk(path.join(ROOT, 'lib')))) {
      if (!/\.js$/.test(f) || f.endsWith('duet-bridge.js')) continue;
      expect(fs.readFileSync(f, 'utf8'), path.relative(ROOT, f)).not.toMatch(/\.typeInto\s*\(/);
    }
  });

  test('the kit holds no token, host name or account: the lib and the script have no literal wts_ token and no tailnet name', () => {
    for (const f of [['lib', 'duet-bridge.js'], ['scripts', 'duet-bridge.js']]) {
      const text = readRepo(...f);
      expect(text, f.join('/')).not.toMatch(/wts_[A-Za-z0-9_-]{20,}/);
      expect(text, f.join('/')).not.toMatch(/\.ts\.net/);
    }
  });

  test('the script never builds a path under the host\'s own ~/.claude (only lib/duet-bridge.js homeRefusal names it, to REFUSE it)', () => {
    const text = readRepo('scripts', 'duet-bridge.js').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    expect(text).not.toMatch(/['"]\.claude['"]/);
    const lib = readRepo('lib', 'duet-bridge.js').split('\n').filter((l) => /['"]\.claude['"]/.test(l));
    expect(lib).toHaveLength(1);
    expect(lib[0]).toMatch(/const claude = norm\(/);
  });
});

test.describe('scripts/wt-api.js call', () => {
  test('call takes an optional timeout (a remote start runs longer than the 60 s default); the default is unchanged', async () => {
    const http = require('http');
    const W = require('../scripts/wt-api');
    const srv = http.createServer((req, res) => { setTimeout(() => { res.setHeader('Content-Type', 'application/json'); res.end('{"ok":true}'); }, 400); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const t = { url: `http://127.0.0.1:${srv.address().port}`, token: 'x' };
    try {
      await expect(W.call(t, 'GET', '/slow', undefined, 100)).rejects.toThrow();
      expect((await W.call(t, 'GET', '/slow', undefined, 5000)).json).toEqual({ ok: true });
      expect((await W.call(t, 'GET', '/slow')).json).toEqual({ ok: true });
    } finally { await new Promise((r) => srv.close(r)); }
  });
});

// #846: what `install --from` may carry. A miss here sends a credential to another machine.
test('secretLike: a credential on an ado command line is recognised, an ordinary command line is not', () => {
  const base32 = 'abcdefghij2345672345abcdefghij2345672345abcdefghij23'; // 52 letters and digits, the shape of a PAT
  for (const v of ['--pat', '--pat=x', '--token', '--api-key', '--password=hunter2', '-key', base32, `PAT=${base32}`, `Bearer abc.def`, 'ghp_abcdefghij', 'https://me:secret@example.test/x']) {
    expect(D.secretLike(v), v).toBe(true);
  }
  for (const v of ['node', 'npx', '-y', '@azure-devops/mcp', 'some-org', '--authentication', 'envvar', '--token-env-var', 'C:/dev/claude-memory/ado-mcp.js',
    'C:\\Program Files\\nodejs\\node.exe', '123e4567-e89b-12d3-a456-426614174000', '--organization=contoso', 'https://dev.azure.com/contoso']) {
    expect(D.secretLike(v), v).toBe(false);
  }
});

test('adoCarriable: an ado command line is copied only when every part of it is recognised', () => {
  for (const [command, args] of [
    ['node', ['C:/dev/tools/ado-mcp.js']], ['node', ['C:\\Program Files\\tools\\ado.js', 'some-org', '--authentication', 'envvar']],
    ['npx', ['-y', '@azure-devops/mcp', 'contoso', '-d', 'core', 'work-items']], ['cmd', ['/c', 'npx', '-y', '@azure-devops/mcp@latest', 'contoso']],
    ['C:\\Program Files\\nodejs\\node.exe', ['ado.js']],
  ]) expect(D.adoCarriable(command, args), `${command} ${args.join(' ')}`).toBe(true);
  // Each of these passed a filter for what a secret looks like. None is recognised, so none leaves the machine.
  for (const args of [
    ['ado.js', '--client-secret', 'abc8Q~abcdefghij0123456789abcdefghij'], ['ado.js', '--access-token', 'hunter2secretvalue'], ['ado.js', '--auth-token=zz91kfjq02'],
    ['ado.js', '--personal-access-token', 'short1234'], ['/c', 'node ado.js --pat hunter2'], ['/c', 'set AZURE_DEVOPS_EXT_PAT=shortpw12&& npx x'],
    ['-p', 'hunter2'], ['ado.js', 'PAT=short1234'], ['/c', 'node ado.js -p hunter2 x.js'], ['ado.js', 'abcdefghij2345672345abcdefghij2345672345abcdefghij23'],
  ]) {
    expect(D.adoCarriable('node', args), args.join(' ')).toBe(false);
    const out = D.carriedConfig(JSON.stringify({ servers: [{ name: 'A', url: 'https://a.example.test' }], ado: { mode: 'card', command: 'node', args } }));
    expect(out.config.ado, args.join(' ')).toEqual({ mode: 'card' });
    expect(out.left).toHaveLength(1);
  }
});

// ---------------------------------------------------------------- #846: the rules of the automatic token set-up

test.describe('#846 enrolment rules', () => {
  const ID = '0123456789ab';
  const ran = (stdout, exitCode = 0, stderr = '') => ({ status: 200, stdout, stderr, exitCode });
  const line = (o) => `noise from the shell\n${JSON.stringify({ verb: 'enroll', ...o })}\n`;
  const kind = (run) => D.enrolAnswer(run, ID).kind;

  test('the answer: registered only on ok with OUR id; "no" only where nothing provably ran; all else unknown', () => {
    expect(kind(ran(line({ ok: true, id: ID })))).toBe('ok');
    expect(kind(ran(line({ ok: false, reason: 'x' }), 1))).toBe('no');
    for (const status of [400, 401, 403, 404, 413, 429, 302, 307]) expect(kind({ status }), String(status)).toBe('no');
    for (const error of ['ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT']) expect(kind({ status: 0, error }), error).toBe('no');
    expect(kind({ status: 0, notSent: true, error: 'ENOENT' })).toBe('no');
    for (const run of [{ status: 0, error: 'timed out' }, { status: 0, error: 'ECONNRESET' }, { status: 500 }, { status: 502 },
      ran('', 1), ran('not json', 0), ran(line({ ok: true, id: 'ffffffffffff' })), ran(`${line({ ok: true, id: ID })}trailing noise\n`)]) {
      expect(kind(run), JSON.stringify(run)).toBe('unknown');
    }
  });

  test('a script with no "enroll" (usage, exit 2, nothing on stdout) is a "no"; a refusal with the same exit code is read from its JSON', () => {
    const old = D.enrolAnswer(ran('', 2, 'usage: wt-scoped-token.js create ... | list | revoke'), ID);
    expect(old).toMatchObject({ kind: 'no', old: true });
    expect(D.enrolAnswer(ran(line({ ok: false, reason: 'hash' }), 2), ID).old).toBeUndefined();
  });

  test('a script that did not run (no such file, no node) is a "no" that says so; only the script\'s own refusal is marked as one', () => {
    const missing = "node:internal/modules/cjs/loader:1\nError: Cannot find module 'C:\\x\\scripts\\wt-scoped-token.js'\n";
    expect(D.enrolAnswer(ran('', 1, missing), ID)).toMatchObject({ kind: 'no', noScript: true });
    expect(D.enrolAnswer(ran('', 127, 'bash: line 1: node: command not found'), ID)).toMatchObject({ kind: 'no', noScript: true });
    // another module missing, or the same words with another exit code, proves nothing
    expect(kind(ran('', 1, "Error: Cannot find module 'left-pad'"))).toBe('unknown');
    expect(kind(ran('', -1, missing))).toBe('unknown');
    expect(D.enrolAnswer(ran(line({ ok: false, reason: 'x' }), 1), ID).refused).toBe(true);
    for (const run of [{ status: 429 }, { status: 0, error: 'ECONNREFUSED' }, ran('', 127)]) expect(D.enrolAnswer(run, ID).refused).toBeUndefined();
  });

  test('what to do next', () => {
    const ok = { state: 'ok', id: ID, grants: ['bridge'] };
    const next = (k, self) => D.enrolNext(k, self, ID);
    expect(next('ok', ok)).toBe('publish');
    expect(next('unknown', ok)).toBe('publish');
    for (const self of [{ ...ok, id: 'ffffffffffff' }, { ...ok, grants: ['read'] }]) for (const k of ['ok', 'unknown']) expect(next(k, self)).toBe('keep');
    expect(next('ok', { state: 'refused' })).toBe('revoke');
    for (const state of ['down', 'redirect']) expect(next('ok', { state })).toBe('publish-unproven');
    for (const state of ['refused', 'down', 'redirect']) expect(next('unknown', { state })).toBe('keep');
  });

  test('revoke is done only when the script says so for that id', () => {
    expect(D.revokeDone(`revoked token ${ID}\n`, ID)).toBe(true);
    expect(D.revokeDone(`no token with id ${ID}\n`, ID)).toBe(true);
    for (const out of ['', 'revoked token ffffffffffff', undefined]) expect(D.revokeDone(out, ID)).toBe(false);
  });

  test('a pending token is reused only for the origin it was made for, and only when it is a token', () => {
    const token = `wts_${'a'.repeat(43)}`;
    const text = JSON.stringify({ token, origin: 'https://a.example' });
    expect(D.pendingToken(text, 'https://a.example')).toBe(token);
    expect(D.pendingToken(text, 'https://b.example')).toBeNull();
    for (const bad of [null, '', 'not json', '[]', 'null', JSON.stringify({ token: 'nope', origin: 'https://a.example' })]) expect(D.pendingToken(bad, 'https://a.example')).toBeNull();
  });
});
