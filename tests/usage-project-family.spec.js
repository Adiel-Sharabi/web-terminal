// #679 - the project of a session that started outside a repository, and the family of a project.
// Rule 1: started inside a repository the project is unchanged; started outside it is the repository the tool calls named most
// (the line's folder, file-tool paths, absolute paths in a shell command; main transcript and subagents; one count per
// repository per call); none named, or a tie, stays (none). Rule 2: a project's family is the Azure DevOps organisation of its
// origin, carried once with the machine's inventory. Pure and file-backed; no server, no model.
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const proj = require('../lib/usage-project');
const col = require('../lib/usage-collector');
const { createSessionAccumulator } = require('../lib/usage-session');
const { createScoper } = require('../lib/usage-classify');
const { createUsageStore } = require('../lib/usage-store');
const { createUsageService } = require('../lib/usage-service');
const { createAgentSessionMap } = require('../lib/usage-agent-sessions');

const WIN = process.platform === 'win32';
const rmTmp = (d) => { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); } catch { /* left for the OS */ } };
const mk = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

// --- the same folder in the three forms a shell command spells it ---------------------------
const native = (p) => p;
const slashes = (p) => p.replace(/\\/g, '/');
const gitBash = (p) => p.replace(/^([A-Za-z]):[\\/]/, (m, d) => `/${d.toLowerCase()}/`).replace(/\\/g, '/');

// --- a tree: a parent folder holding repositories, as the large sessions started in ---------
const ADO = 'https://amadeus8.visualstudio.com/Amadeus8Core/_git/';
const repoAt = (dir, url) => { fs.mkdirSync(path.join(dir, '.git'), { recursive: true }); fs.writeFileSync(path.join(dir, '.git', 'config'), `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n`); };
function tree() {
  const root = mk('wt-679-');
  repoAt(path.join(root, 'alpha'), `${ADO}Alpha_Core`);
  repoAt(path.join(root, 'beta'), 'https://github.com/someone/beta.git');
  fs.mkdirSync(path.join(root, 'alpha', 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(root, 'alpha', 'src', 'a.txt'), 'x');
  fs.mkdirSync(path.join(root, 'scratch', 'probe'), { recursive: true });   // a plain folder: no repository
  // a worktree of alpha, with its own folder name
  const wt = path.join(root, 'alpha-wt');
  const gd = path.join(root, 'alpha', '.git', 'worktrees', 'alpha-wt');
  fs.mkdirSync(wt, { recursive: true }); fs.mkdirSync(gd, { recursive: true });
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${gd}\n`);
  fs.writeFileSync(path.join(gd, 'commondir'), '../..\n');
  return root;
}

// --- transcript lines -------------------------------------------------------------------------
let seq = 0;
const T0 = Date.parse('2026-12-10T08:00:00Z');
const stamp = () => new Date(T0 + (seq++) * 1000).toISOString();
/** An assistant line carrying one tool call, run from [cwd]. */
const call = (cwd, name, input, extra = {}) => {
  const n = seq;
  return { type: 'assistant', timestamp: stamp(), cwd, requestId: `r${n}`, message: { id: `m${n}`, model: 'claude-opus-5-5', stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 5 }, content: [{ type: 'tool_use', id: extra.id || `t${n}`, name, input }] } };
};
const sh = (cwd, command) => call(cwd, 'Bash', { command });
const prompt = (cwd) => ({ type: 'user', timestamp: stamp(), cwd, message: { role: 'user', content: 'work on the thing' } });

/** Write a session's transcript files and read them back through the real reader (the line filter, the parse, the summary). */
async function read({ main, subs = [], dirs } = {}) {
  const d = mk('wt-679-tx-');
  try {
    const w = (name, lines) => { const p = path.join(d, name); fs.writeFileSync(p, lines.map((l) => JSON.stringify(l)).join('\n') + '\n'); return p; };
    const listed = { main: { path: w('main.jsonl', main) }, subs: subs.map((s, i) => ({ path: w(`agent-${i}.jsonl`, s), agent: `agent-${i}` })) };
    return await col.summarizeSession(listed, { projectCache: new Map(), dirs });
  } finally { rmTmp(d); }
}

test.describe('#679 rule 1: the project of a session that started outside a repository', () => {
  let root;
  test.beforeEach(() => { seq = 0; root = tree(); });
  test.afterEach(() => rmTmp(root));
  const A = (...p) => path.join(root, 'alpha', ...p);
  const B = (...p) => path.join(root, 'beta', ...p);

  test('started inside a repository: unchanged, whatever the calls name', async () => {
    const s = await read({ main: [prompt(A('src')), ...Array.from({ length: 5 }, () => sh(A('src'), `cat ${B('x.txt')}`)), call(B(), 'Read', { file_path: B('x.txt') })] });
    expect(s.project).toBe('alpha_core');
  });

  test('started outside: the line\'s folder names the repository once the session has moved into it', async () => {
    const s = await read({ main: [prompt(root), call(root, 'TodoWrite', {}), call(A('src'), 'TodoWrite', {}), call(A(), 'TodoWrite', {})] });
    expect(s.project).toBe('alpha_core');
    // control: the same calls, never leaving the parent folder, name nothing
    expect((await read({ main: [prompt(root), call(root, 'TodoWrite', {}), call(root, 'TodoWrite', {})] })).project).toBe('(none)');
  });

  test('a path given to a file tool names it, absolute or relative to the folder the call ran from', async () => {
    for (const [tool, input] of [['Read', { file_path: A('src', 'a.txt') }], ['Edit', { file_path: A('src', 'a.txt'), old_string: 'x', new_string: 'y' }], ['Grep', { pattern: 'x', path: A('src') }],
      ['NotebookEdit', { notebook_path: A('n.ipynb') }], ['Glob', { pattern: '*.js', path: path.join('alpha', 'src') }]]) {
      const s = await read({ main: [prompt(root), call(root, tool, input)] });
      expect([tool, s.project]).toEqual([tool, 'alpha_core']);
    }
    // a file-tool path that is no repository names nothing
    expect((await read({ main: [prompt(root), call(root, 'Read', { file_path: path.join(root, 'scratch', 'probe', 'a.txt') })] })).project).toBe('(none)');
  });

  test('a shell command names it in each path form: native, forward slashes, Git Bash', async () => {
    const forms = WIN ? [native, slashes, gitBash] : [native];
    for (const form of forms) {
      const s = await read({ main: [prompt(root), sh(root, `cd ${form(A())} && git status`)] });
      expect([form.name, s.project]).toEqual([form.name, 'alpha_core']);
    }
    // the path also counts as an argument of a flag, in quotes, and in a PowerShell command
    expect((await read({ main: [prompt(root), sh(root, `git -C "${A()}" log --oneline`)] })).project).toBe('alpha_core');
    expect((await read({ main: [prompt(root), call(root, 'PowerShell', { command: `Get-ChildItem -Path '${A('src')}' | Select-Object Name` })] })).project).toBe('alpha_core');
    // control: a command that names no path names nothing
    expect((await read({ main: [prompt(root), sh(root, 'git status && npm test')] })).project).toBe('(none)');
  });

  test('a worktree counts for its repository, and a path that is gone or is a file still finds the repository above it', async () => {
    const wt = path.join(root, 'alpha-wt');
    expect((await read({ main: [prompt(root), sh(root, `ls ${wt}`)] })).project).toBe('alpha_core');
    expect((await read({ main: [prompt(root), sh(root, `cat ${A('no', 'such', 'dir', 'file.txt')}`)] })).project).toBe('alpha_core');
    expect((await read({ main: [prompt(root), sh(root, `cat ${A('src', 'a.txt')}`)] })).project).toBe('alpha_core');
  });

  test('a path in a command that is no repository counts for nothing', async () => {
    const plain = path.join(root, 'scratch', 'probe');
    const lots = Array.from({ length: 6 }, () => sh(root, `ls ${plain} && cd ${path.join(root, 'scratch')}`));
    expect((await read({ main: [prompt(root), ...lots] })).project).toBe('(none)');
    // a plain folder does not outvote a repository either
    expect((await read({ main: [prompt(root), ...lots, sh(root, `ls ${A()}`)] })).project).toBe('alpha_core');
    // text that only looks like a path: a URL, a relative path, a sed expression
    const text = sh(root, `curl https://github.com/c/${path.basename(root)} ; sed -i 's/c/d/' ./c/x ; echo a/b/c/d`);
    expect((await read({ main: [prompt(root), text] })).project).toBe('(none)');
  });

  test('the repository named most wins, and a tie stays (none)', async () => {
    const n = (cwd, repo, k) => Array.from({ length: k }, () => sh(cwd, `ls ${repo}`));
    expect((await read({ main: [prompt(root), ...n(root, A(), 3), ...n(root, B(), 2)] })).project).toBe('alpha_core');
    expect((await read({ main: [prompt(root), ...n(root, A(), 2), ...n(root, B(), 3)] })).project).toBe('beta');
    expect((await read({ main: [prompt(root), ...n(root, A(), 2), ...n(root, B(), 2)] })).project).toBe('(none)');
    // a tie for the top only; a third repository below it does not break it
    expect((await read({ main: [prompt(root), ...n(root, A(), 3), ...n(root, B(), 3), ...n(root, path.join(root, 'alpha-wt'), 0)] })).project).toBe('(none)');
  });

  test('one count per repository per call: a command naming a repository three times is one call', async () => {
    const three = sh(root, `cp ${A('a')} ${A('b')} ${A('c')}`);                     // alpha x3 in ONE call
    const s = await read({ main: [prompt(root), three, sh(root, `ls ${B()}`), sh(root, `ls ${B()}`)] });
    expect(s.project).toBe('beta');                                                // beta 2 calls, alpha 1 call
    // one call naming both counts for both
    expect((await read({ main: [prompt(root), sh(root, `diff ${A('x')} ${B('x')}`)] })).project).toBe('(none)');
  });

  test('a subagent\'s calls count, and a tool call that appears on two lines counts once', async () => {
    const subs = [[call(root, 'Bash', { command: `ls ${B()}` }), call(root, 'Bash', { command: `ls ${B()}` }), call(root, 'Bash', { command: `ls ${B()}` })]];
    expect((await read({ main: [prompt(root), sh(root, `ls ${A()}`)], subs })).project).toBe('beta');
    const dup = sh(root, `ls ${B()}`);
    const once = await read({ main: [prompt(root), dup, dup, dup, sh(root, `ls ${A()}`), sh(root, `ls ${A()}`)] });
    expect(once.project).toBe('alpha_core');                                       // beta's id appears on three lines: one call
  });

  test('no path reaches the summary or the record: only the key', async () => {
    const s = await read({ main: [prompt(root), sh(root, `ls ${A('src')}`)] });
    const rec = col.buildSessionRecord({ origin: 'Home', sid: 's1', summary: s, entry: null });
    expect(rec.project).toBe('alpha_core');
    expect(JSON.stringify({ ...s, cwd: null })).not.toContain(path.basename(root));   // the summary's own `cwd` is read before the record is built and never stored
    expect(JSON.stringify(rec)).not.toContain(path.basename(root));
    expect(rec.cwd).toBeUndefined();
  });

  test('the accumulator tallies calls without a file system, and the walk-up is shared with projectKey', () => {
    const a = createSessionAccumulator();
    a.main(prompt(root)); a.main(sh(root, `ls ${A()}`));
    expect([...a.named().values()]).toEqual([1]);
    expect(Object.keys(a.finish())).not.toContain('named');
    // the same folder answers the same from both (one walk-up, one cache of folders)
    const dirs = new Map();
    expect(proj.repoOf(A('src', 'deep'), { dirs }).key).toBe(proj.projectKey(A('src', 'deep'), { dirs }));
    expect(dirs.has(A('src', 'deep')) && dirs.has(A())).toBe(true);
    expect(proj.repoOf(path.join(root, 'scratch'), { dirs })).toBeNull();
  });

  test('the candidate paths of a call, as text (no lookup)', () => {
    const p = (command, platform = 'win32') => proj.pathsOfCall({ cwd: null, name: 'Bash', input: { command }, platform });
    expect(p('cd C:\\dev\\x && ls C:/dev/y/z.txt')).toEqual(['C:\\dev\\x', 'C:/dev/y/z.txt']);
    expect(p('cd /c/dev/x && git -C /d/work/y log')).toEqual(['C:/dev/x', 'D:/work/y']);
    expect(p('curl https://github.com/c/x ; ./c/x ; s/c/d/ ; a/b/c/d')).toEqual([]);
    expect(p('echo "C:\\\\dev\\\\x"')).toEqual(['C:\\\\dev\\\\x']);
    expect(p('cd /home/me/repo && ls', 'linux')).toEqual(['/home/me/repo']);
    expect(p('cd /c/dev/x', 'linux')).toEqual(['/c/dev/x']);
    expect(proj.pathsOfCall({ cwd: 'C:\\dev', name: 'TodoWrite', input: {}, platform: 'win32' })).toEqual(['C:\\dev']);
  });
});

test.describe('#679 rule 2: the family of a project', () => {
  test('one Azure DevOps organisation in both https forms, with a user, and in both ssh forms; nothing for GitHub, a path or no origin', () => {
    const f = proj.familyOfUrl;
    expect(f('https://dev.azure.com/amadeus8/Amadeus8Core/_git/am8_core')).toBe('amadeus8');
    expect(f('https://amadeus8@dev.azure.com/amadeus8/Amadeus8Core/_git/am8_core')).toBe('amadeus8');
    expect(f('https://amadeus8.visualstudio.com/Amadeus8Core/_git/am8_core')).toBe('amadeus8');
    expect(f('https://amadeus8.visualstudio.com/DefaultCollection/Amadeus8Core/_git/am8_core')).toBe('amadeus8');
    expect(f('https://Amadeus8.VisualStudio.com/x/_git/y')).toBe('amadeus8');
    expect(f('git@ssh.dev.azure.com:v3/amadeus8/Amadeus8Core/am8_core')).toBe('amadeus8');
    expect(f('amadeus8@vs-ssh.visualstudio.com:v3/amadeus8/Amadeus8Core/am8_core')).toBe('amadeus8');
    expect(f('ssh://git@ssh.dev.azure.com/v3/amadeus8/Amadeus8Core/am8_core')).toBe('amadeus8');
    expect(f('https://dev.azure.com/other-org/p/_git/r')).toBe('other-org');
    expect(f('https://github.com/Adiel-Sharabi/web-terminal.git')).toBeNull();
    expect(f('git@github.com:Adiel-Sharabi/web-terminal.git')).toBeNull();
    expect(f('C:\\repos\\thing')).toBeNull();
    expect(f('https://example.test/org/_git/Example_App.git')).toBeNull();
    expect(f(null)).toBeNull();
    expect(f('')).toBeNull();
  });

  test('a repository reports its family through the same read as its key; the inventory carries it for the repositories that have one', () => {
    const root = tree();
    try {
      fs.mkdirSync(path.join(root, 'local-only', '.git'), { recursive: true });
      fs.writeFileSync(path.join(root, 'local-only', '.git', 'config'), '[core]\n');
      expect(proj.repoOf(path.join(root, 'alpha', 'src'))).toEqual({ key: 'alpha_core', family: 'amadeus8' });
      expect(proj.repoOf(path.join(root, 'beta'))).toEqual({ key: 'beta', family: null });
      expect(proj.repoOf(path.join(root, 'local-only'))).toEqual({ key: 'local-only', family: null });
      expect(proj.reposUnder(root)).toEqual(['alpha_core', 'beta', 'local-only']);                       // unchanged: a worktree under the same name
      expect(proj.inventoryOf([root, path.join(root, 'nowhere')])).toEqual({ projects: ['alpha_core', 'beta', 'local-only'], families: { alpha_core: 'amadeus8' } });
    } finally { rmTmp(root); }
  });

  test('the scoper reads the family from every machine\'s inventory; an older inventory and an unknown project are their own family', () => {
    const inv = (origin, projects, families) => ({ type: 'inventory', origin, projects, ...(families ? { families } : {}) });
    const s = createScoper({ records: [inv('Office', ['am8_core', 'am8_testhub', 'tool'], { am8_core: 'amadeus8', am8_testhub: 'amadeus8' }), inv('Home', ['am8_core', 'qa_ui'], { qa_ui: 'amadeus8' })], workSource: 'Office' });
    expect(s.familyOf('am8_core')).toBe('amadeus8');
    expect(s.familyOf('QA_UI')).toBe('amadeus8');          // Home's inventory knows it; Office's does not
    expect(s.familyOf('tool')).toBe('tool');               // no family: its own
    expect(s.familyOf('never-seen')).toBe('never-seen');
    expect(s.familyOf('(none)')).toBe('(none)');
    expect(s.familyOf(null)).toBe('(none)');
    expect(s.hasFamilies).toBe(true);
    // a machine on the older server publishes none: nothing breaks, every project is its own family
    const old = createScoper({ records: [inv('Office', ['am8_core'])], workSource: 'Office' });
    expect([old.familyOf('am8_core'), old.hasFamilies, old.scopeOf('am8_core')]).toEqual(['am8_core', false, 'work']);
    // where two machines disagree the work source decides
    const two = createScoper({ records: [inv('Home', ['p'], { p: 'home-org' }), inv('Office', ['p'], { p: 'office-org' })], workSource: 'Office' });
    expect(two.familyOf('p')).toBe('office-org');
    // work/private still follows the project, not the family
    expect(s.scopeOf('qa_ui')).toBe('private');
    expect(s.scopeOf('am8_core')).toBe('work');
  });
});

test.describe('#679 the collector re-reads what it recorded with no project, once', () => {
  test('needsProjectRead: only a session recorded with no project and not yet stamped', () => {
    const prev = { hash: 'h', hv: col.HOW_REV, cv: col.CONTEXT_REV, ev: col.ENTRYPOINT_REV };
    expect(col.needsProjectRead({ prev, project: '(none)' })).toBe(true);
    expect(col.needsProjectRead({ prev: { ...prev, pv: col.PROJECT_REV }, project: '(none)' })).toBe(false); // stamped: read once
    expect(col.needsProjectRead({ prev, project: 'alpha' })).toBe(false);                                     // started in a repository: unchanged
    expect(col.needsProjectRead({ prev, project: undefined })).toBe(false);                                   // no record to say
    expect(col.needsProjectRead({ prev: { ...prev, hash: null }, project: '(none)' })).toBe(false);          // an empty session
    expect(col.needsProjectRead({ prev: undefined, project: '(none)' })).toBe(false);
  });

  const dirs = [];
  const mkd = (p) => { const d = mk(p); dirs.push(d); return d; };
  test.afterAll(() => { for (const d of dirs) rmTmp(d); });
  const summary = (units, project) => ({ start: '2026-03-10T08:00:00.000Z', end: '2026-03-10T09:00:00.000Z', cwd: null, branch: null, tok: { in: 1, out: 1, cr: 0, cw: 0, cw1h: 0 }, units, models: {}, sub: { n: 0, units: 0, byType: {} }, prompts: { human: 1, auto: 0 }, wakes: { n: 0, units: 0, auto: { n: 0, units: 0 } }, time: {}, compactions: 0, quality: {}, peakCtx: 0, byDay: { '2026-03-10': units }, project, facts: { firstClass: 'human', startsBugHunter: false, entrypoint: 'cli' } });

  function rig(o) {
    const dir = mkd('wt-679-svc-');
    fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify(o.state));
    const clock = Date.parse('2026-03-10T12:00:00Z');
    const asked = [];
    const script = { scan: o.scan, bh: () => ({ items: [] }), inventory: o.inventory || (() => ({ projects: [] })) };
    const worker = { call: async (op, req) => { if (op === 'scan') asked.push(Object.keys(req.known).sort()); return script[op](req); } };
    const store = createUsageStore({ dir: path.join(dir, 'ledger'), origin: 'Alpha', now: () => clock });
    const claudeDir = path.join(dir, 'claude'); fs.mkdirSync(claudeDir, { recursive: true });
    const svc = createUsageService({ store, worker, claudeDir, statePath: path.join(dir, 'state.json'), now: () => clock, agentSessions: createAgentSessionMap({ load: () => [], append: () => {}, now: () => clock }),
      getConfig: () => null, defaultRoots: () => ['r'], readConfig: () => null, getPeers: () => [], getJson: async () => ({ status: 404, json: null }), setTimer: () => ({}), clearTimer: () => {} });
    return { svc, store, asked, dir };
  }
  const entry = (extra = {}) => ({ sig: 's1', at: Date.parse('2026-03-10T11:00:00Z'), hash: 'h', cls: 'interactive', ev: col.ENTRYPOINT_REV, hv: col.HOW_REV, cv: col.CONTEXT_REV, ...extra });

  test('a recorded (none) is read again and takes the repository its calls named; a project already recorded is not read; the stamp ends it', async () => {
    const state = { v: 1, sessions: { lost: entry(), kept: entry(), stamped: entry({ pv: col.PROJECT_REV }) }, projectCache: {}, bh: {}, inventoryAt: Date.parse('2026-03-10T11:00:00Z'), inventoryHash: '', fv: col.FAMILY_REV };
    const scan = (req) => ({ sessions: ['lost', 'kept', 'stamped'].filter((x) => !req.known[x]).map((sid) => ({ sid, sig: 's1', summary: summary(100, sid === 'lost' ? 'alpha_core' : 'x') })), left: 0, projectCache: {} });
    const r = rig({ state, scan });
    // what the older build wrote: the store holds a record per session with its project
    r.store.append([{ type: 'session', key: 'Alpha|lost', sid: 'lost', project: '(none)', units: 1, byDay: {} }, { type: 'session', key: 'Alpha|kept', sid: 'kept', project: 'alpha_core', units: 1, byDay: {} }, { type: 'session', key: 'Alpha|stamped', sid: 'stamped', project: '(none)', units: 1, byDay: {} }]);
    expect(await r.svc.collectOnce()).toMatchObject({ scanned: 1 });
    expect(r.asked[0]).toEqual(['kept', 'stamped']);                        // only `lost` is due
    expect(r.store.get('Alpha|lost').project).toBe('alpha_core');
    expect(JSON.parse(fs.readFileSync(path.join(r.dir, 'state.json'), 'utf8')).sessions.lost).toMatchObject({ pv: col.PROJECT_REV });
    expect(await r.svc.collectOnce()).toMatchObject({ scanned: 0 });        // stamped: not read a second time
    expect(r.asked[1]).toEqual(['kept', 'lost', 'stamped']);
  });

  test('the inventory is asked for once more when this build first runs, and records the families; with none it records nothing new', async () => {
    const base = { v: 1, sessions: {}, projectCache: {}, bh: {}, inventoryAt: Date.parse('2026-03-10T11:00:00Z') };
    const inv = (families) => () => ({ projects: ['a', 'b'], ...(families ? { families } : {}) });
    const withFam = rig({ state: { ...base, inventoryHash: 'a|b' }, scan: () => ({ sessions: [], left: 0, projectCache: {} }), inventory: inv({ a: 'amadeus8' }) });
    await withFam.svc.collectOnce();
    expect(withFam.store.records('inventory')).toMatchObject([{ projects: ['a', 'b'], families: { a: 'amadeus8' } }]);
    // a machine with no organisation repository: the hash is the old one, so nothing is written
    const without = rig({ state: { ...base, inventoryHash: 'a|b' }, scan: () => ({ sessions: [], left: 0, projectCache: {} }), inventory: inv(null) });
    await without.svc.collectOnce();
    expect(without.store.records('inventory')).toEqual([]);
    // and the state remembers it asked: not again within the day
    expect(JSON.parse(fs.readFileSync(path.join(without.dir, 'state.json'), 'utf8')).fv).toBe(col.FAMILY_REV);
  });
});
