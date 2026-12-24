// @ts-check
// #512 - Mission Control's Start work: lib/mc-start.js (the request, the started session's
// name and launch command, the machine suggestion), lib/mc-binding.js (a session bound at
// birth, and what its children inherit), the binding in lib/mc-state.js, and how a bound
// session reaches lib/mc-subjects.js. Pure, from SYNTHETIC fixtures. The routes are pinned in
// mc-routes.spec.js.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, expect } = require('@playwright/test');
const S = require('../lib/mc-start');
const B = require('../lib/mc-binding');
const M = require('../lib/mc-subjects');
const { createMcState } = require('../lib/mc-state');
const { parseRef } = require('../lib/tracker-meta');
const pj = require('../lib/projects');

const NOW = 1_800_000_000_000;
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
let n = 0;
const uid = (tag) => `${tag}-0000-4000-8000-${String(++n).padStart(12, '0')}`;

const PROJECTS = pj.validateProjects([
  { id: 'widgets', name: 'Widgets', match: { repos: ['acme/widgets'], paths: ['C:\\dev\\widgets', 'D:\\widgets'] } },
  { id: 'billing', name: 'Billing', match: { adoProjects: ['Contoso'], paths: ['C:\\dev\\billing'] } },
  { id: 'nofolder', name: 'No Folder', match: { repos: ['acme/nofolder'] } },
]).projects;
const parse = (body) => S.parseStart(body, { projects: PROJECTS, parseRef });

/** A node as lib/mc-subjects.js sessionNodes makes it (only the fields read here). */
function node({ id = uid('s'), items = [], parentId = null, replaces = [], closed = false, createdAt = NOW - 10 * MIN, reportAt = null, cwd = 'C:\\tmp\\elsewhere', status = 'idle' } = {}) {
  return { id, server: 'alpha', serverUrl: null, name: `session ${id.slice(0, 6)}`, status, closed, closedAt: closed ? NOW - MIN : null,
    cwd, origin: null, items, headline: null, reportAt, wait: null, reason: null, waitingFor: null, parentId, replaces, createdAt, lastActivity: NOW };
}
const binding = (over = {}) => ({ project: 'widgets', subjects: [{ key: 'acme/widgets#42', ref: '#42' }], hunt: false, server: 'alpha', at: NOW - 5 * MIN, ...over });

test.describe('#512 Start work: the request', () => {
  test('a work item in a project: a bare #N takes the project repo; the folder is its first path', () => {
    const p = parse({ project: 'widgets', subjects: ['#42', 'acme/widgets#42', 'ado:7'], server: 'alpha' });
    expect(p.error).toBeUndefined();
    expect(p.value).toMatchObject({ hunt: false, server: 'alpha', cwd: 'C:\\dev\\widgets', name: null, brief: null,
      subjects: [{ key: 'acme/widgets#42', ref: '#42' }, { key: 'ado:7', ref: 'ado:7' }] });
    expect(p.value.project.id).toBe('widgets');
  });

  test('a hunt needs no work item; without hunt at least one is required, or a description (#650)', () => {
    expect(parse({ project: 'widgets', hunt: true, server: 'alpha' }).value).toMatchObject({ hunt: true, subjects: [] });
    expect(parse({ project: 'widgets', server: 'alpha' }).error).toContain('pick at least one work item, start a hunt, or describe the task');
    expect(parse({ project: 'widgets', subjects: [], hunt: false, server: 'alpha' }).error).toContain('pick at least one');
    expect(parse({ project: 'widgets', server: 'alpha', brief: '   ' }).error).toContain('describe the task');
    expect(parse({ project: 'widgets', server: 'alpha', brief: ' Make the export faster ' }).value)
      .toMatchObject({ hunt: false, subjects: [], brief: 'Make the export faster' });
  });

  // #763: a bridge may not read the project list, so the refusal itself has to name the ids (Dec 22: it knew none, and asked nothing).
  test('a refused project names the ids that exist: none given, a wrong one, many, and none configured', () => {
    const known = 'The ids are: widgets, billing, nofolder';
    expect(parse({ hunt: true, server: 'a' }).error).toBe(`project is required: a project id. ${known}`);
    expect(parse({ project: 'nope', hunt: true, server: 'a' }).error).toBe(`no project "nope": add it under Projects in Settings first. ${known}`);
    const refusal = (list) => S.parseStart({ project: 'nope' }, { projects: list, parseRef }).error;
    expect(refusal(Array.from({ length: 11 }, (_, i) => ({ id: `p${i}`, name: `Name ${i}` }))))
      .toBe('no project "nope": add it under Projects in Settings first. The ids are: p0, p1, p2, p3, p4, p5, p6, p7, and 3 more');
    expect(refusal([])).toBe('no project "nope": add it under Projects in Settings first. No project is configured');
  });

  test('refusals say why: unknown project, no folder, a ref nobody can qualify, a bad ref, no server, too long', () => {
    expect(parse({ project: 'nope', hunt: true, server: 'a' }).error).toContain('no project "nope"');
    expect(parse({ hunt: true, server: 'a' }).error).toContain('project is required');
    expect(parse({ project: 'nofolder', hunt: true, server: 'a' }).error).toContain('has no folder');
    expect(parse({ project: 'billing', subjects: ['#5'], server: 'a' }).error).toContain('names no repo');
    expect(parse({ project: 'billing', subjects: ['ado:5'], server: 'a' }).value.subjects).toEqual([{ key: 'ado:5', ref: 'ado:5' }]);
    expect(parse({ project: 'widgets', subjects: ['fix the thing'], server: 'a' }).error).toContain('not a work-item ref');
    expect(parse({ project: 'widgets', subjects: '#1', server: 'a' }).error).toContain('a list');
    expect(parse({ project: 'widgets', subjects: Array.from({ length: 11 }, (_, i) => `#${i + 1}`), server: 'a' }).error).toContain('at most 10');
    expect(parse({ project: 'widgets', hunt: true }).error).toContain('server is required');
    expect(parse({ project: 'widgets', hunt: 'yes', server: 'a' }).error).toContain('hunt must be');
    expect(parse({ project: 'widgets', hunt: true, server: 'a', name: 'x'.repeat(101) }).error).toContain('name must be');
    expect(parse({ project: 'widgets', hunt: true, server: 'a', paste: true, brief: 'x'.repeat(S.BRIEF_MAX) }).error).toBeUndefined();
    expect(parse({ project: 'widgets', hunt: true, server: 'a', paste: true, brief: 'x'.repeat(S.BRIEF_MAX + 1) }).error).toContain('brief must be');
    // A caller that does not paste (an older companion) keeps the old cap.
    expect(parse({ project: 'widgets', hunt: true, server: 'a', brief: 'x'.repeat(501) }).error).toContain('brief must be');
    expect(parse({ project: 'widgets', hunt: true, server: 'a', paste: 'yes' }).error).toContain('paste must be');
    expect(parse(null).error).toContain('project is required');
  });
});

test.describe('#512 Start work: the session it starts', () => {
  test('name: project, ref and the tracker title; a hunt says so; an explicit name wins', () => {
    const v = parse({ project: 'widgets', subjects: ['#42', '#43'], server: 'a' }).value;
    const plan = S.startPlan(v, { titles: { 'acme/widgets#42': 'Widget list loses its scroll' } });
    expect(plan.name).toBe('Widgets #42 +1 Widget list loses its scroll');
    expect(plan.autoCommand).toBe('claude --dangerously-skip-permissions "Fix acme/widgets#42, acme/widgets#43 (Widget list loses its scroll) in project Widgets."');
    expect(plan.goal).toBe('Fix acme/widgets#42, acme/widgets#43 (Widget list loses its scroll) in project Widgets.');
    const hunt = S.startPlan(parse({ project: 'widgets', hunt: true, server: 'a', brief: 'Start with the importer' }).value, { command: 'echo' });
    expect(hunt.name).toBe('Widgets hunt');
    expect(hunt.autoCommand).toBe('echo "Bug hunt in project Widgets. Start with the importer"');
    expect(hunt.firstPrompt).toBeNull();
    const named = S.startPlan(parse({ project: 'widgets', hunt: true, server: 'a', name: 'My run' }).value);
    expect(named.name).toBe('My run');
  });

  test('the words the server writes lose what a shell acts on inside double quotes (project name, tracker title)', () => {
    const projects = pj.validateProjects([{ id: 'evil', name: 'Ev$il`x"!%^&|<>\\', match: { repos: ['acme/evil'], paths: ['C:\\e'] } }]).projects;
    const v = S.parseStart({ project: 'evil', subjects: ['#1'], server: 'a', brief: 'Plain words; ok?' }, { projects, parseRef }).value;
    const plan = S.startPlan(v, { titles: { 'acme/evil#1': 'T $HOME `x` "q" !! %P% ^& a | b\nc' } });
    const inside = plan.autoCommand.slice(plan.autoCommand.indexOf('"') + 1, -1);
    expect(plan.autoCommand.endsWith('"')).toBe(true);
    expect(inside).not.toMatch(/[`$"\\!%^&|<>\r\n]/);
    expect(inside.endsWith('Plain words; ok?')).toBe(true);
    // Letters in any script survive; control characters do not.
    expect(S.safeText('Fix the שלום case; ok?', 100)).toBe('Fix the שלום case; ok?');
    expect(S.safeText('a\u0000b\u001bc', 100)).toBe('a b c');
    // A cut never leaves half a surrogate pair (U+20000 is a letter outside the BMP; an
    // emoji is a symbol, not a letter, so it is dropped before any cut).
    expect(S.safeText('ab\u{1F600}cd', 100)).toBe('ab cd');
    expect(S.safeText('ab\u{20000}cd', 3)).toBe('ab');
    expect(S.safeText('ab\u{20000}cd', 4)).toBe('ab\u{20000}');
  });

  test('without paste (an older caller) a brief that cannot ride in the command is REFUSED, never dropped from it', () => {
    const bad = parse({ project: 'widgets', hunt: true, server: 'a', brief: 'look at C:\\dev and $env:PATH, "quote" it\nnow' });
    expect(bad.error).toContain('cannot contain');
    for (const c of ['\\', '$', '"', 'a line break or control character']) expect(bad.error).toContain(c);
    const plan = S.startPlan(parse({ project: 'widgets', hunt: true, server: 'a', brief: `${'word '.repeat(99)}END` }).value);
    expect(plan.error).toMatch(/^the brief is \d+ characters too long for this start/);
    expect(plan.autoCommand).toBeUndefined();
    // Edge blanks and line breaks are trimmed from the kept brief, so they are no character to refuse.
    expect(parse({ project: 'widgets', hunt: true, server: 'a', brief: '  fix it\n' }).error).toBeUndefined();
  });

  test('#650 with paste a brief is never refused, changed or cut: one that does not fit the command whole is the firstPrompt', () => {
    // A character a shell acts on: the command is the agent alone, the prompt keeps every character.
    const raw = 'look at C:\\dev and $env:PATH, "quote" it\nnow';
    const bad = parse({ project: 'widgets', hunt: true, server: 'a', paste: true, brief: raw });
    expect(bad.error).toBeUndefined();
    const badPlan = S.startPlan(bad.value);
    expect(badPlan.autoCommand).toBe(S.DEFAULT_START_COMMAND);
    expect(badPlan.firstPrompt).toBe(`Bug hunt in project Widgets. ${raw}`);
    // Runs of blanks alone still ride in the command (one blank there).
    const blanks = S.startPlan(parse({ project: 'widgets', hunt: true, server: 'a', paste: true, brief: 'Keep  it   small' }).value);
    expect(blanks.autoCommand).toBe(`${S.DEFAULT_START_COMMAND} "Bug hunt in project Widgets. Keep it small"`);
    expect(blanks.firstPrompt).toBeNull();
    // Too long for the launch command beside the task: pasted whole.
    const long = `${'word '.repeat(99)}END`;
    const plan = S.startPlan(parse({ project: 'widgets', hunt: true, server: 'a', paste: true, brief: long }).value);
    expect(plan.autoCommand).toBe(S.DEFAULT_START_COMMAND);
    expect(plan.firstPrompt).toBe(`Bug hunt in project Widgets. ${long}`);
    // One that fits is delivered whole in the command, which stays within the create route's 500.
    const fits = S.startPlan(parse({ project: 'widgets', hunt: true, server: 'a', brief: `${'word '.repeat(60)}END` }).value);
    expect(fits.autoCommand.endsWith('END"')).toBe(true);
    expect(fits.autoCommand.length).toBeLessThanOrEqual(500);
    expect(fits.firstPrompt).toBeNull();
  });

  test('#650 a start from a description: the agent finds or opens its work item first; named and aimed by the words', () => {
    const v = parse({ project: 'widgets', server: 'a', brief: 'Make the export faster' }).value;
    const plan = S.startPlan(v, { command: 'echo' });
    expect(plan.name).toBe('Widgets Make the export faster');
    expect(plan.goal).toBe('Make the export faster');
    expect(plan.autoCommand).toBe(`echo "${S.describeTask('Widgets')} Make the export faster"`);
    expect(S.describeTask('Widgets')).toContain('or open one if none exists');
    expect(plan.firstPrompt).toBeNull();
    // A long description (say, dictated) is pasted, never cut: the instruction leads it.
    const words = `${'step '.repeat(200)}done`;
    const long = S.startPlan(parse({ project: 'widgets', server: 'a', paste: true, brief: words }).value, { command: 'echo' });
    expect(long.autoCommand).toBe('echo');
    expect(long.firstPrompt).toBe(`${S.describeTask('Widgets')} ${words}`);
    expect(long.name.length).toBeLessThanOrEqual(100);
  });

  test('config mc.startCommand: a plain command line, else the default', () => {
    expect(S.startCommand({ startCommand: 'claude --model opus' })).toBe('claude --model opus');
    expect(S.startCommand({ startCommand: 'claude; rm -rf /' })).toBe(S.DEFAULT_START_COMMAND);
    expect(S.startCommand({ startCommand: 'claude "x"' })).toBe(S.DEFAULT_START_COMMAND);
    expect(S.startCommand(null)).toBe(S.DEFAULT_START_COMMAND);
  });
});

test.describe('#512 Start work: which machine', () => {
  const servers = [
    { name: 'alpha', url: null, online: true, needsAuth: false, resources: { cpuPct: 40 } },
    { name: 'beta', url: 'https://beta.example.test', online: true, needsAuth: false, resources: { cpuPct: 10 } },
    { name: 'gamma', url: 'https://gamma.example.test', online: true, needsAuth: false },
    { name: 'delta', url: 'https://delta.example.test', online: false },
    { name: 'eps', url: 'https://eps.example.test', online: true, needsAuth: true },
  ];
  const rows = [
    { server: 'alpha', status: 'working' }, { server: 'alpha', status: 'idle' },
    { server: 'beta', status: 'idle' }, { server: 'beta', status: 'idle' }, { server: 'beta', status: 'waiting' },
    { server: 'gamma', status: 'working' },
  ];
  const free = { held: false };

  test('#532 the supervisor\'s dispatcher is not one of a machine\'s sessions: it adds to no count and shifts no ranking', () => {
    const only = [{ name: 'alpha', url: null, online: true, needsAuth: false }, { name: 'beta', url: 'https://beta.example.test', online: true, needsAuth: false }];
    const rs = [{ server: 'alpha', status: 'working', role: 'supervisor' }, { server: 'beta', status: 'working' }];
    const v = S.machinesView({ servers: only, rows: rs, holds: { alpha: free, beta: free } });
    expect(v.machines.map((m) => [m.name, m.sessions, m.working])).toEqual([['alpha', 0, 0], ['beta', 1, 1]]);
    expect(v.suggested).toBe('alpha'); // it would be beta, were the dispatcher counted as work on alpha
  });

  test('the fewest WORKING sessions wins, then the fewest sessions; every machine is listed with why it cannot take one', () => {
    const v = S.machinesView({ servers, rows, holds: { alpha: free, beta: free, gamma: free } });
    expect(v.suggested).toBe('beta');
    expect(v.machines.map((m) => [m.name, m.ok, m.sessions, m.working, m.load])).toEqual([
      ['alpha', true, 2, 1, 40], ['beta', true, 3, 0, 10], ['gamma', true, 1, 1, null], ['delta', false, 0, 0, null], ['eps', false, 0, 0, null]]);
    expect(v.machines.find((m) => m.name === 'delta').why).toBe('offline');
    expect(v.machines.find((m) => m.name === 'eps').why).toContain('not signed in');
    expect(v.machines[1].url).toBe('https://beta.example.test');
  });

  test('a held machine, or one whose hold could not be read, is never suggested', () => {
    const v = S.machinesView({ servers, rows, holds: { alpha: free, beta: { held: true, reason: 'update' } } });
    expect(v.machines.find((m) => m.name === 'beta')).toMatchObject({ ok: false, why: 'restart hold: update' });
    expect(v.machines.find((m) => m.name === 'gamma')).toMatchObject({ ok: false, why: 'its restart hold could not be read' });
    expect(v.suggested).toBe('alpha');
    expect(S.machinesView({ servers, rows, holds: {} }).suggested).toBe(null);
  });

  test('a tie on sessions goes to the lower CPU, then list order', () => {
    const two = [{ name: 'a', url: null, online: true, resources: { cpuPct: 50 } }, { name: 'b', url: 'u', online: true, resources: { cpuPct: 5 } }];
    expect(S.machinesView({ servers: two, rows: [], holds: { a: free, b: free } }).suggested).toBe('b');
    const same = [{ name: 'a', url: null, online: true }, { name: 'b', url: 'u', online: true }];
    expect(S.machinesView({ servers: same, rows: [], holds: { a: free, b: free } }).suggested).toBe('a');
  });
});

test.describe('#512 a session bound at birth', () => {
  test('its subjects stand in for a report until it reports its own; its project always comes from the binding', () => {
    const a = node();
    const b = node({ items: [{ key: 'acme/widgets#7', ref: '#7', state: 'in-progress' }], reportAt: NOW - MIN });
    const out = B.applyBindings([a, b], { [a.id]: binding(), [b.id]: binding() });
    expect(out[0]).toMatchObject({ boundProject: 'widgets', items: [{ key: 'acme/widgets#42', ref: '#42', bound: true, boundAt: a.createdAt, state: null }] });
    expect(out[1].boundProject).toBe('widgets');
    expect(out[1].items).toEqual(b.items); // its own report wins
    expect(a.items).toEqual([]); // the input is not changed
  });

  test('children inherit it through spawn.parentId (any depth), a successor through spawn.replaces; strangers do not', () => {
    const lead = node();
    const child = node({ parentId: lead.id });
    const grand = node({ parentId: child.id });
    const succ = node({ replaces: [lead.id] });
    const stranger = node();
    const loop1 = node({ id: 'loop-a', parentId: 'loop-b' });
    const loop2 = node({ id: 'loop-b', parentId: 'loop-a' });
    const used = new Set();
    const out = B.applyBindings([lead, child, grand, succ, stranger, loop1, loop2], { [lead.id]: binding({ hunt: true, subjects: [] }) }, used);
    expect([...used]).toEqual([lead.id]); // the store keeps the binding alive while it is in use
    expect(out.map((x) => x.boundProject || null)).toEqual(['widgets', 'widgets', 'widgets', 'widgets', null, null, null]);
    // A hunt has no subjects: nothing stands in for a report.
    expect(out.every((x) => x.items.length === 0)).toBe(true);
    // A child of a bound "fix" lead shows under its subject from birth too.
    const kid = B.applyBindings([lead, child], { [lead.id]: binding() })[1];
    expect(kid.items.map((i) => [i.key, i.bound])).toEqual([['acme/widgets#42', true]]);
  });

  test('a stored binding is validated; old ones are pruned, newest kept', () => {
    expect(B.bindingOf({ project: 'widgets', at: 1, subjects: [{ key: 'k' }, { key: 'k' }, { nope: 1 }] })).toEqual(
      { project: 'widgets', subjects: [{ key: 'k', ref: 'k' }], hunt: false, server: null, at: 1, seenAt: 1 });
    expect(B.bindingOf({ project: 'widgets' })).toBe(null);
    expect(B.bindingOf(['x'])).toBe(null);
    const kept = B.pruneBindings({ old: { at: NOW - 9 * DAY }, a: { at: NOW - 2 }, b: { at: NOW - 1 }, c: { at: NOW - 3 } }, NOW, { max: 2 });
    expect(Object.keys(kept)).toEqual(['b', 'a']);
    // Its age is from when it was last in use, not from the start: a long run keeps it.
    expect(Object.keys(B.pruneBindings({ run: { at: NOW - 20 * DAY, seenAt: NOW - DAY } }, NOW))).toEqual(['run']);
  });

  test('the subject lists a bound session before any report, marked bound, under the project it was started for', () => {
    const lead = node({ cwd: 'C:\\tmp\\nowhere' });
    const child = node({ parentId: lead.id });
    const nodes = B.applyBindings([lead, child], { [lead.id]: binding({ project: 'billing', subjects: [{ key: 'ado:9001', ref: 'ado:9001' }] }) });
    const view = M.buildView({ nodes, projects: PROJECTS, now: NOW });
    const s = view.subjects.find((x) => x.key === 'ado:9001');
    expect(s).toBeTruthy();
    expect(s.project).toBe('billing');
    expect(s.sessions.map((x) => [x.id, x.bound, x.lastReport.state])).toEqual([[lead.id, true, null], [child.id, true, null]]);
    expect(s.sessions[0].lastReport.at).toBe(lead.createdAt);
    expect(s.updatedAt).toBe(lead.createdAt);
    // Without the binding, the same sessions are on no subject at all (the test is not vacuous).
    expect(M.buildView({ nodes: [lead, child], projects: PROJECTS, now: NOW }).subjects).toEqual([]);
    // The project view counts the bound session toward its project, not Other.
    expect(pj.projectOfSession({ cwd: lead.cwd, bound: 'billing' }, PROJECTS)).toBe('billing');
    expect(pj.projectOfSession({ cwd: lead.cwd, bound: 'gone' }, PROJECTS)).toBe('other');
  });

  test('mc-state keeps bindings under their own key, across a restart, beside the stage history', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-mc-bind-'));
    const file = path.join(dir, 'mc-state.json');
    try {
      const st = createMcState({ file, now: () => NOW, saveDelayMs: 1 });
      expect(st.setBinding('s1', binding())).toBe(true);
      expect(st.setBinding('s2', { project: 'x' })).toBe(false);
      st.setStageHistory('acme/widgets#42', [{ stage: 'fixing', at: NOW, source: 'report', detail: '' }], { changed: true });
      st.flush();
      const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
      // Its own key, beside #505's stages, #506's to-dos and "later"s and #522's Done records, #882's held Tells and the action cards last shown, #523's line overrides and #603's attachments.
      expect(Object.keys(disk)).toEqual(['v', 'stages', 'todos', 'later', 'actionsDone', 'tells', 'actionsSeen', 'bindings', 'lineOverrides', 'attached']);
      const again = createMcState({ file, now: () => NOW });
      expect(again.bindings()).toEqual({ s1: { ...binding(), seenAt: binding().at } });
      expect(again.stageHistory('acme/widgets#42')).toHaveLength(1);
      // Nine days later the binding is gone - unless it was in use meanwhile.
      expect(createMcState({ file, now: () => NOW + 9 * DAY }).bindings()).toEqual({});
      let t = NOW + 7 * DAY;
      const live = createMcState({ file, now: () => t, saveDelayMs: 1 });
      live.touchBindings(new Set(['s1', 'not-there']));
      live.flush();
      t = NOW + 9 * DAY;
      expect(Object.keys(createMcState({ file, now: () => t }).bindings())).toEqual(['s1']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test.describe('#523 Start work asks for the line', () => {
  const LINES = [{ id: 'parent:ado:9', name: 'Gadget rollout', project: 'widgets', kind: 'parent' }];
  test('a line id the view knows, or a new line by name; a bad one is refused in words', () => {
    const p = (extra) => S.parseStart({ project: 'widgets', hunt: true, server: 'a', ...extra }, { projects: PROJECTS, parseRef, lines: LINES });
    expect(p({}).value.line).toBeNull();
    expect(p({ line: 'parent:ado:9' }).value.line).toEqual({ id: 'parent:ado:9', name: 'Gadget rollout' });
    expect(p({ lineName: 'Docket fixes' }).value.line).toEqual({ name: 'Docket fixes' });
    expect(p({ line: 'nope' }).error).toContain('line');
    expect(p({ line: 'parent:ado:9', lineName: 'x' }).error).toContain('line');
  });

  test('the binding keeps the line; a stored binding without one reads as before', () => {
    expect(B.bindingOf(binding({ line: { name: 'Docket fixes' } })).line).toEqual({ name: 'Docket fixes' });
    expect(B.bindingOf(binding({ line: { id: 'parent:ado:9', name: 'Gadget rollout' } })).line).toEqual({ id: 'parent:ado:9', name: 'Gadget rollout' });
    expect(B.bindingOf(binding())).not.toHaveProperty('line');
    expect(B.bindingOf(binding({ line: { name: `a${String.fromCodePoint(7)}` } }))).not.toHaveProperty('line');
    const lead = { id: 'lead-1', items: [], replaces: [], parentId: null, createdAt: NOW };
    const kid = { id: 'kid-1', items: [], replaces: [], parentId: 'lead-1', createdAt: NOW };
    const out = B.applyBindings([lead, kid], { 'lead-1': B.bindingOf(binding({ line: { name: 'Docket fixes' } })) });
    expect(out.map((x) => x.boundLine)).toEqual([{ name: 'Docket fixes' }, { name: 'Docket fixes' }]);
  });

  test('mc-state keeps Move-to-line overrides under their own key, across a restart; null clears one', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-mc-lines-'));
    const file = path.join(dir, 'mc-state.json');
    try {
      const st = createMcState({ file, now: () => NOW, saveDelayMs: 1 });
      expect(st.setLineOverride('ado:1', { id: 'video/health', name: 'Health' })).toBe(true);
      expect(st.setLineOverride('ado:2', { name: 'UI' })).toBe(true);
      expect(st.setLineOverride('ado:3', { name: '' })).toBe(false);
      st.flush();
      const again = createMcState({ file, now: () => NOW });
      expect(again.lineOverrides()).toEqual({ 'ado:1': { line: { id: 'video/health', name: 'Health' }, at: NOW }, 'ado:2': { line: { name: 'UI' }, at: NOW } });
      expect(again.setLineOverride('ado:1', null)).toBe(true);
      expect(Object.keys(again.lineOverrides())).toEqual(['ado:2']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test.describe('#593 Start work from a mission', () => {
  test('the request: mission is a session id or absent; anything else is refused', () => {
    const lead = uid('abcd0593');
    expect(parse({ project: 'widgets', subjects: ['#42'], server: 'a', mission: lead.toUpperCase() }).value.mission).toBe(lead.toLowerCase());
    expect(parse({ project: 'widgets', subjects: ['#42'], server: 'a' }).value.mission).toBe(null);
    for (const bad of ['lead', 42, {}, '../x']) {
      expect(parse({ project: 'widgets', subjects: ['#42'], server: 'a', mission: bad }).error).toContain('mission must be');
    }
  });

  test('the parent: the live lead; else the top live session (shallowest, then newest); none live is refused', () => {
    const lead = node({ id: uid('aaaaaaaa') });
    const child = node({ id: uid('bbbbbbbb'), parentId: lead.id });
    const grand = node({ id: uid('cccccccc'), parentId: child.id });
    expect(S.missionParent(lead.id, [lead, child, grand])).toMatchObject({ id: lead.id, server: 'alpha' });

    // The lead closed: its shallowest live session, the most recently active of two.
    const closedLead = { ...lead, closed: true };
    const older = { ...child, lastActivity: NOW - 10 * MIN };
    const newer = node({ id: uid('dddddddd'), parentId: lead.id });
    expect(S.missionParent(lead.id, [closedLead, older, newer, grand]).id).toBe(newer.id);
    // Only a grandchild lives: it is the top.
    expect(S.missionParent(lead.id, [closedLead, { ...child, closed: true }, grand]).id).toBe(grand.id);

    // A lead handed off resolves to its successor (lib/mc-tree.js).
    const successor = node({ id: uid('eeeeeeee'), replaces: [lead.id] });
    expect(S.missionParent(lead.id, [closedLead, successor]).id).toBe(successor.id);

    // Nothing live, or an id nobody lists: refused, never a loose start.
    expect(S.missionParent(lead.id, [closedLead, { ...child, closed: true }]).error).toContain('runs no session');
    expect(S.missionParent(uid('ffffffff'), [lead]).error).toContain('runs no session');
    // The supervisor's dispatcher is never a mission's parent.
    expect(S.missionParent(lead.id, [{ ...lead, role: 'supervisor' }]).error).toContain('runs no session');
  });
});
