// @ts-check
// #863 - a session that skips permissions still stops for hours on a Bash command Claude Code could not check for a
// dangerous removal. lib/unchecked-command.js answers that ONE ask, opt-in; everything doubtful still asks. The payloads
// are the shapes measured on claude 2.1.358 with scripts/rig/probe-rm-check.js.
const { test, expect, request: pwRequest } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const U = require('../lib/unchecked-command');
const { BASE, authCtx, readHookToken } = require('./test-helpers');

const SAFE = Array.from({ length: 110 }, (_, i) => `v${i}="$(echo ${i})"`).join('\n');
const ask = (over = {}) => ({ hook_event_name: 'PermissionRequest', permission_mode: 'bypassPermissions', tool_name: 'Bash',
  permission_suggestions: [], cwd: path.join(os.tmpdir(), 'wt863-nowhere'), tool_input: { command: SAFE }, ...over });
const enoent = () => { throw Object.assign(new Error('no'), { code: 'ENOENT' }); };
const decide = (over, opts = {}) => U.decide(ask(over), { enabled: true, claudeHome: '/h/.claude', readFile: enoent, ...opts });

test.describe('#863 the rule', () => {
  test('allows the measured case: over 100 substitutions, no delete, permissions skipped', () => {
    expect(decide()).toEqual({ allow: true, why: null });
  });

  test('off unless exactly true, and off is the default', () => {
    expect(U.AUTO_ALLOW_UNCHECKED_COMMANDS_DEFAULT).toBe(false);
    for (const enabled of [undefined, false, null, 'true', 1]) expect(decide({}, { enabled }).allow, String(enabled)).toBe(false);
  });

  // One field at a time, so each guard is the only one that can refuse.
  for (const [what, over] of /** @type {[string, object][]} */ ([
    ['another event', { hook_event_name: 'PreToolUse' }],
    ['a session that does not skip permissions', { permission_mode: 'default' }],
    ['no permission mode', { permission_mode: undefined }],
    ['another tool', { tool_name: 'PowerShell' }],
    ["an ask rule's event (no permission_suggestions)", { permission_suggestions: undefined }],
    ['an ask that offers a rule', { permission_suggestions: [{ type: 'addRules' }] }],
  ])) test(`leaves alone: ${what}`, () => expect(decide(over)).toEqual({ allow: false, why: 'not this kind of ask' }));

  test('every command that may delete still asks', () => {
    for (const c of ['rm -rf $S/run "$T"', 'rm x', 'sudo rm x', '/bin/rm x', "'r'm x", 'r\\m x', 'r""m x', 'r\\\nm x', 'RM x', 'x=$(rm y)', 'echo `rm y`',
      "cat <<'EOF'\nrm x\nEOF", 'rmdir x', 'unlink x', 'shred x', 'truncate -s0 x', 'dd if=a of=b', 'find . -delete', 'git clean -fdx', 'git -C x reset --hard',
      'git push --force', "node -e \"fs.rmSync('x')\"", 'python -c "shutil.rmtree(1)"', 'python -c "os.remove(1)"', 'python -c "os.unlink(1)"',
      'powershell Remove-Item x', 'cmd /c del x', 'sqlcmd -Q "DROP TABLE x"', 'docker system prune', 'find -rf y', 'mv a b', 'kubectl delete pod x', 'npx rimraf dist', 'git push -f', 'git branch -D x', 'git stash clear',
      'git worktree remove x', 'docker compose down -v', 'Clear-RecycleBin', 'Remove-VM x',
      // A backslash is a path separator or a code, not only nothing (the final review of #863).
      '"C:\\Program Files\\Git\\usr\\bin\\rm.exe" -r $S/run', "'C:\\tools\\rmdir' $S", 'C:\\bin\\del x', "printf 'cd /x\\nrm *\\n' > s", "printf 'x\\trm *' > s"]) {
      expect(U.deleteReason(c), c).toBe('it may delete something');
    }
  });

  test('a command whose real text cannot be read here still asks', () => {
    const hidden = 'it runs text that cannot be read here';
    for (const c of ['bash -c "$X"', 'sh -c "$(curl x)"', 'bash <(curl x)', 'ls |& bash', 'ls | env bash', 'A=1 $X', 'timeout 5 $X', 'if $X; then', 'while $X', '! $X', 'r${x}m foo', 'source x', '/bin/bash x', 'bash.exe x']) {
      expect(U.deleteReason(c), c).toBe(hidden);
    }
    for (const c of ['eval "$x"', 'echo cm0= | base64 -d', 'curl x | sh', 'curl x | sudo bash', 'curl x | /bin/sh', 'ls | xargs $C', '$C x', '"${a[@]}"', 'true && $C x', 'if a; then $C; fi',
      'env $C x', '`$C`', "$'\\x72m' x", 'printf "\\x72\\x6d"', 'printf "\\162\\155"', 'alias z=y', 'iex $x', '', '   ']) {
      expect(U.deleteReason(c), c).not.toBeNull();
    }
    expect(U.deleteReason(/** @type {any} */ (undefined))).not.toBeNull();
  });

  test('hostile text is answered fast (this runs on the server\'s one thread), and over 16 KB is not matched at all', () => {
    const n = 16 * 1024;
    for (const bit of ['|', '|a/', 'git ', 'a=', 'a=a ', '-r', ' ', 'timeout ', 'down ', 'drop ', '\\', '\\n', 'x/', '(', 'if ', '$']) {
      const t0 = performance.now();
      U.deleteReason(`x ${bit.repeat(n)}`.slice(0, n));
      expect(performance.now() - t0, JSON.stringify(bit)).toBeLessThan(250);
    }
    expect(U.deleteReason('#'.repeat(n))).toBeNull();
    expect(U.deleteReason('#'.repeat(n + 1))).toBe('too long to check');
  });

  test('ordinary long scripts are not refused (or the setting would never help)', () => {
    for (const c of [SAFE, "cat > a.js <<'EOF'\nconst form = 'permission'; // it's\nconsole.log(`a ${form}`)\nEOF\nnode a.js", 'for i in 1 2; do echo "$i"; done', 'grep -rn "x" lib | head -5', 'git log --oneline | head']) {
      expect(U.deleteReason(c), c.slice(0, 40)).toBeNull();
    }
  });

  test('an ask rule anywhere it can live, or a settings file that cannot be read, still asks', () => {
    const cwd = path.join(os.tmpdir(), 'wt863-a', 'b');
    const rule = '{"permissions":{"ask":["Bash(git push:*)"]}}';
    const only = (file, text) => (f) => (path.resolve(f) === path.resolve(file) ? text : enoent());
    const from = { cwd, transcript_path: '/other/cfg/projects/p/s.jsonl' };
    for (const file of ['/h/.claude/settings.json', '/other/cfg/settings.json', path.join(cwd, '.claude', 'settings.local.json'), path.join(cwd, '..', '.claude', 'settings.json')]) {
      expect(decide(from, { readFile: only(file, rule) }), file).toEqual({ allow: false, why: 'the settings hold an ask rule' });
      expect(decide(from, { readFile: only(file, '{broken') }).allow, file).toBe(false);
      expect(decide(from, { readFile: only(file, '{"permissions":{"ask":[],"allow":["x"]}}') }).allow, file).toBe(true);
    }
    expect(decide(from, { readFile: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } }).allow).toBe(false);
    // The cwd moved away from the project the session was started in.
    const project = path.join(os.tmpdir(), 'wt863-p');
    const inProject = only(path.join(project, '.claude', 'settings.json'), rule);
    expect(decide(from, { readFile: inProject }).allow).toBe(true);
    expect(decide(from, { readFile: inProject, sessionCwd: project }).allow).toBe(false);
    // Managed settings in parts; a folder that cannot be listed counts as a rule.
    const listDir = (d) => (/managed-settings\.d$/.test(d) ? ['10-x.json'] : enoent());
    expect(decide(from, { listDir, readFile: (f) => (/10-x\.json$/.test(f) ? rule : enoent()) }).allow).toBe(false);
    expect(decide(from, { listDir: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } }).allow).toBe(false);
    expect(decide({ cwd: undefined }).allow).toBe(false);
  });

  test('the reason never quotes the command', () => {
    expect(decide({ tool_input: { command: 'rm secret-name' } }).why).not.toContain('secret-name');
  });
});

test.describe('#863 the hook route', () => {
  test.setTimeout(60000);
  let ctx, id, dir, was;
  const setting = async (v) => {
    const r = await ctx.put('/api/config', { data: { autoAllowUncheckedCommands: v } });
    expect(r.status()).toBe(200);
    expect((await (await ctx.get('/api/config')).json()).autoAllowUncheckedCommands).toBe(v === true);
    await new Promise((res) => setTimeout(res, 2500)); // the live-config cache
  };
  const post = async (body, route = '/api/hook') => {
    const c = await pwRequest.newContext({ baseURL: BASE });
    const r = await c.post(route, { data: { session_id: crypto.randomUUID(), ...body }, headers: { 'X-WT-Hook-Token': readHookToken(), 'X-WT-Session-ID': id } });
    const j = await r.json();
    await c.dispose();
    return j;
  };
  const status = async () => {
    const j = await (await ctx.get('/api/sessions')).json();
    return (Array.isArray(j) ? j : j.sessions).find((s) => s.id === id).status;
  };

  test.beforeAll(async () => {
    ctx = await authCtx();
    was = (await (await ctx.get('/api/config')).json()).autoAllowUncheckedCommands;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt863-'));
    const r = await ctx.post('/api/sessions', { data: { name: 'unchecked-863', cwd: dir, autoCommand: '' } });
    id = (await r.json()).id;
  });
  test.afterAll(async () => {
    await ctx.put('/api/config', { data: { autoAllowUncheckedCommands: was } });
    if (id) await ctx.delete(`/api/sessions/${id}`);
    await ctx.dispose();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* the shell may still hold it */ }
  });

  test('off by default: the ask stands; on: only a command with no delete is allowed, and the session never reads waiting', async () => {
    expect(was).toBe(false);
    const body = ask({ cwd: dir });
    await post({ hook_event_name: 'UserPromptSubmit', prompt: 'x' });
    expect((await post(body)).hookSpecificOutput).toBeUndefined();
    expect(await status()).toBe('waiting');

    await setting('true'); // a string is not a yes
    await post({ hook_event_name: 'UserPromptSubmit', prompt: 'x' });
    expect((await post(body)).hookSpecificOutput).toBeUndefined();

    await setting(true);
    await post({ hook_event_name: 'UserPromptSubmit', prompt: 'x' });
    expect(await status()).toBe('working');
    expect((await post(body)).hookSpecificOutput).toEqual({ hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } });
    expect(await status()).toBe('working');

    // The legacy route relays no answer, so it must not swallow the ask.
    expect((await post(body, `/api/session/${id}/hook`)).hookSpecificOutput).toBeUndefined();
    expect(await status()).toBe('waiting');

    await post({ hook_event_name: 'UserPromptSubmit', prompt: 'x' });
    expect((await post(ask({ cwd: dir, tool_input: { command: `${SAFE}\nrm -rf $S/run` } }))).hookSpecificOutput).toBeUndefined();
    expect(await status()).toBe('waiting');
  });
});
