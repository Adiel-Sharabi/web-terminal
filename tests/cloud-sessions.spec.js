// #975 - cloud sessions: lib/cloud-*.js and the /api/cloud routes. The numbers in the test names are the
// edge cases of the design. Nothing here runs the real CLI or reaches GitHub: the CLI is a fake (in process,
// or tests/fixtures/fake-cloud-cli.js), the remote is a local bare repo, and time is a fake clock.
const { test, expect, request: pwRequest } = require('@playwright/test');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');
const svc = require('../lib/cloud-sessions');
const cliLib = require('../lib/cloud-cli');
const cloneLib = require('../lib/cloud-clone');
const conv = require('../lib/cloud-transcript');
const scoped = require('../lib/scoped-tokens');
const disk = require('../lib/cloud-store');
const { claudeProjectDirName } = require('../lib/transcript');
const { startServer } = require('./supervisor-rig');

const FAKE = path.join(__dirname, 'fixtures', 'fake-cloud-cli.js');
const ESC = String.fromCharCode(27);
const CARET = String.fromCodePoint(0x276f);
const MIN = 60 * 1000;

const tmpDirs = [];
const tmp = (label) => {
  const d = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `wt-cloud-${label}-`)));
  tmpDirs.push(d);
  return d;
};
test.afterAll(() => {
  for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* a child may still hold it */ } }
});

// ---- fakes ------------------------------------------------------------------------------------

function fakeClock(start = Date.parse('2030-01-01T00:00:00Z')) {
  let t = start;
  let seq = 0;
  const all = new Map();
  const add = (fn, ms, every) => { seq += 1; all.set(seq, { fn, at: t + ms, every }); return seq; };
  return {
    now: () => t,
    timers: {
      setTimeout: (fn, ms) => add(fn, ms),
      setInterval: (fn, ms) => add(fn, ms, ms),
      clearTimeout: (id) => all.delete(id),
      clearInterval: (id) => all.delete(id),
    },
    advance(ms) {
      const end = t + ms;
      for (;;) {
        let next = null;
        for (const [id, x] of all) if (x.at <= end && (!next || x.at < next[1].at)) next = [id, x];
        if (!next) break;
        const [id, x] = next;
        t = x.at;
        if (x.every) x.at += x.every; else all.delete(id);
        x.fn();
      }
      t = end;
    },
  };
}
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

/** A pty the test drives by hand. */
function fakeTerm() {
  let onData = () => {};
  let onExit = () => {};
  return {
    writes: [],
    kills: 0,
    onData(f) { onData = f; },
    onExit(f) { onExit = f; },
    write(k) { this.writes.push(k); },
    kill() { this.kills += 1; },
    emit(s) { onData(s); },
    exit(code) { onExit({ exitCode: code }); },
  };
}

/** child_process.spawn for send and read: `handler(args, input)` -> { out, err, code } | 'hang'. A control child
 *  (#1003) is the one stdin is written to line by line: `control(message, call)` answers each line. */
function fakeSpawn(handler, control) {
  const calls = [];
  const spawn = (exe, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    const call = { exe, args, opts, child, input: null, killed: false, lines: [], ended: false };
    calls.push(call);
    child.kill = () => { call.killed = true; };
    child.stdin = {
      on() {},
      write(data) {
        const message = JSON.parse(data);
        call.lines.push(message);
        setImmediate(() => control(message, call));
      },
      end(input) {
        call.ended = true;
        if (call.lines.length) { setImmediate(() => child.emit('close', 0)); return; }
        call.input = input;
        setImmediate(async () => {
          const r = await handler(args, input, call);
          if (r === 'hang') return;
          if (r.out) child.stdout.emit('data', r.out);
          if (r.err) child.stderr.emit('data', r.err);
          child.emit('close', r.code || 0);
        });
      },
    };
    return child;
  };
  return { spawn, calls };
}

// ---- transcripts --------------------------------------------------------------------------------

const line = (type, content, { at = Date.parse('2030-01-01T00:00:00Z'), meta, ...message } = {}) => JSON.stringify({
  type, timestamp: new Date(at).toISOString(), ...(meta ? { isMeta: true } : {}), message: { role: type, content, ...message },
});
const said = (text, o) => line('user', text, o);
const reply = (text, stop = 'end_turn', o) => line('assistant', [{ type: 'text', text }], { stop_reason: stop, ...o });
const toolUse = () => line('assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }], { stop_reason: 'tool_use' });
const toolResult = () => line('user', [{ type: 'tool_result', tool_use_id: 't1', content: 'a b' }]);
const MARKER = said('This session is being continued from another machine. Application state may have changed.', { meta: true });
const FAKE_ANSWER = reply('No response requested.', 'stop_sequence', { model: '<synthetic>' });
const AFTER = [
  JSON.stringify({ type: 'system' }),
  said('<local-command-caveat>The command below was run directly in Claude Code</local-command-caveat>', { meta: true }),
  said('<command-name>/usage</command-name>\n<command-message>usage</command-message>'),
];
const teleported = (lines, unfinished = false) => [...lines, ...(unfinished ? [FAKE_ANSWER] : []), MARKER, ...AFTER].join('\n');

// ---- the service with everything faked ------------------------------------------------------------

const CONFIG = {
  enabled: true,
  environments: { Default: 'env_TESTdefault', Other: 'env_TESTother' },
  projects: [{ name: 'one', repo: 'acme/one', environment: 'Default' }, { name: 'two', repo: 'acme/two' }, { name: 'three', repo: 'acme/three' }],
};

const createdOutput = (sid, title = 'A title') => `Created cloud session: ${title}\r\nView: https://claude.ai/code/${sid}?from=cli&m=0\r\nResume with: claude --teleport ${sid}\r\n`;

/** A service on a temp dir. `conversation` is the lines the next read finds; `onSend`/`onRead` override. */
function rig(opts = {}) {
  const dir = opts.dir || tmp('svc');
  const clock = opts.clock || fakeClock();
  const state = { conversation: [], cost: 0, frozen: false, config: opts.config || CONFIG, terms: [], clones: [], logs: [], autoStart: true, onSend: null, onRead: null,
    remote: new Map(), onControl: null }; // #1003 - what claude.ai holds: session id -> { lifecycle, lastEventAt }
  /** One answer line of a control child. */
  const controlSays = (call, requestId, response, subtype = 'success') => {
    if (!call.killed) call.child.stdout.emit('data', `${JSON.stringify({ type: 'control_response', response: { subtype, request_id: requestId, response } })}\n`);
  };
  const claudeAi = (request) => {
    const held = state.remote.get(request.session_id) || { lifecycle: 'active' };
    if (request.subtype === 'update_cloud_session') {
      state.remote.set(request.session_id, { ...held, lifecycle: 'archived' });
      return { status: 'ok' };
    }
    return { status: 'ok', session: { id: request.session_id, lifecycle_status: held.lifecycle, last_event_at: held.lastEventAt ? new Date(held.lastEventAt).toISOString() : null } };
  };
  function control({ request_id: requestId, request }, call) {
    if (request.subtype === 'initialize') return controlSays(call, requestId, {});
    if (state.onControl) return state.onControl(request, { call, requestId, says: (r, subtype) => controlSays(call, requestId, r, subtype), usual: () => claudeAi(request) });
    return controlSays(call, requestId, claudeAi(request));
  }
  const projects = path.join(dir, 'projects');
  const sids = { n: 0 };
  const child = fakeSpawn((args, input, call) => {
    if (args.includes('--teleport')) {
      if (state.onRead) return state.onRead(args, call);
      const id = crypto.randomUUID();
      fs.mkdirSync(path.join(projects, 'p'), { recursive: true });
      fs.writeFileSync(path.join(projects, 'p', `${id}.jsonl`), teleported(state.conversation));
      return { out: `${JSON.stringify({ session_id: id, total_cost_usd: state.cost, num_turns: 0 })}\n` };
    }
    return state.onSend ? state.onSend(args, call) : { out: '{"ok":true}\n' };
  }, control);
  const ptySpawn = (exe, args, o) => {
    const term = Object.assign(fakeTerm(), { exe, args, opts: o });
    state.terms.push(term);
    if (state.autoStart) {
      sids.n += 1;
      setImmediate(() => { term.emit(createdOutput(`session_TEST${opts.sid || ''}${sids.n}`)); term.exit(0); });
    }
    return term;
  };
  const clones = {
    async ensure(root, repo) { state.clones.push(['ensure', repo]); return path.join(root, repo.replace('/', '__')); },
    async reader(root, repo) { state.clones.push(['reader', repo]); return path.join(root, `.read-${repo.replace('/', '__')}`); },
    async restore(root, repo) { state.clones.push(['restore', repo]); fs.mkdirSync(root, { recursive: true }); return path.join(root, repo.replace('/', '__')); },
  };
  const file = path.join(dir, 'cloud-sessions.json');
  const deps = {
    file, config: () => state.config, command: () => ['claude'], projectsRoots: () => [projects], clones,
    spawn: child.spawn, ptySpawn, now: clock.now, timers: clock.timers, isFrozen: () => state.frozen,
    log: (m) => state.logs.push(m), env: { PATH: 'x', CLAUDECODE: '1', WT_SECRET: '1' }, background: opts.background === true,
    ...(opts.deps || {}),
  };
  const service = svc.createCloudSessions(deps);
  let requests = 0;
  const rid = () => { requests += 1; return `req-${requests}-${Math.random().toString(36).slice(2, 8)}`; };
  const stored = (id) => JSON.parse(fs.readFileSync(file, 'utf8')).sessions.find((s) => s.id === id);
  const one = (id) => service.overview().body.sessions.find((s) => s.id === id);
  async function started(body = {}) {
    const r = service.start({ project: 'one', prompt: 'do the thing', requestId: rid(), ...body });
    expect(r.status, JSON.stringify(r.body)).toBe(202);
    await flush();
    return r.body.session.id;
  }
  /** A user's refresh, past the 15 s window. */
  async function refresh(id) {
    clock.advance(16 * 1000);
    return (await service.transcript(id, true)).body;
  }
  const reads = () => child.calls.filter((c) => c.args.includes('--teleport'));
  const sends = () => child.calls.filter((c) => c.args.includes('--cloud'));
  const controls = () => child.calls.filter((c) => c.args.includes('--input-format'));
  /** A sweep, past the gap, and what it set going. */
  async function swept() {
    clock.advance(svc.SWEEP_MIN_GAP_MS);
    await service.sweep();
    await flush();
  }
  const sidOf = (id) => stored(id).sessionId;
  /** claude.ai now holds [id] so. */
  const holds = (id, lifecycle, more = {}) => state.remote.set(sidOf(id), { lifecycle, ...more });
  const listed = () => service.overview().body.sessions.map((s) => s.id);
  const archived = () => service.overview().body.archived.map((s) => s.id);
  return { dir, clock, state, service, child, file, projects, rid, stored, one, started, refresh, reads, sends, deps, controls, swept, sidOf, holds, listed, archived };
}

// ---- 1 ----------------------------------------------------------------------------------------

test.describe('#975 edge 1: state comes from the last real line', () => {
  const ended = (lines, unfinished) => conv.readConversation(teleported(lines, unfinished));

  test('end_turn is finished; a tool call, a tool result or a prompt is running; nothing yet is an empty list', () => {
    expect(ended([said('hi'), reply('done')]).ended).toBe(true);
    expect(ended([said('hi'), toolUse()], true).ended).toBe(false);
    expect(ended([said('hi'), toolUse(), toolResult()], true).ended).toBe(false);
    expect(ended([said('hi'), reply('done'), said('more')], true).ended).toBe(false);
    expect(ended([])).toEqual({ messages: [], ended: false, waiting: null, young: false });
  });

  test('the fake answer never finishes a turn, and nothing the teleport added is shown', () => {
    const r = ended([said('hi'), toolUse(), toolResult()], true);
    expect(r.ended).toBe(false);
    expect(r.messages.map((m) => m.text)).toEqual(['hi', '']);
    expect(r.messages[1].toolUses[0].result).toBe('a b');
    // Even a synthetic line that claims end_turn, with no marker to cut at.
    expect(conv.readConversation([said('hi'), reply('No response requested.', 'end_turn', { model: '<synthetic>' })].join('\n')).ended).toBe(false);
    // A CLI that stops writing the marker: our own /usage lines still do not read as the last turn.
    expect(conv.readConversation([said('hi'), reply('done'), ...AFTER].join('\n')).ended).toBe(true);
  });

  test('a turn also ends on an interrupt, an API error or another closing stop reason', () => {
    const interrupted = (t) => line('user', [{ type: 'text', text: t }]);
    const apiError = JSON.stringify({ ...JSON.parse(reply('API Error: 500', null)), isApiErrorMessage: true });
    for (const [name, lines] of [
      ['interrupt', [said('hi'), reply('so far', null), interrupted('[Request interrupted by user]')]],
      ['interrupted tool', [said('hi'), toolUse(), toolResult(), interrupted('[Request interrupted by user for tool use]')]],
      ['api error line', [said('hi'), apiError]],
      ['synthetic line', [said('hi'), reply('Prompt is too long', 'stop_sequence', { model: '<synthetic>' })]],
      ['max_tokens', [said('hi'), reply('cut', 'max_tokens')]],
      ['refusal', [said('hi'), reply('no', 'refusal')]],
      ['stop_sequence', [said('hi'), reply('x', 'stop_sequence')]],
    ]) {
      expect(ended(lines).ended, name).toBe(true);
      expect(conv.readConversation(lines.join('\n')).ended, `${name}, no marker`).toBe(true);
    }
    for (const stop of ['tool_use', 'pause_turn', null]) expect(ended([said('hi'), reply('…', stop)], true).ended, String(stop)).toBe(false);
  });

  test('the fake answer ends nothing when the marker line is missing', () => {
    expect(conv.readConversation([said('hi'), toolUse(), toolResult(), FAKE_ANSWER].join('\n')).ended).toBe(false);
    expect(conv.readConversation([said('hi'), FAKE_ANSWER, ...AFTER].join('\n')).ended).toBe(false);
  });

  test('the messages are the transcript route shape', () => {
    const [u, a] = ended([said('hi'), reply('done')]).messages;
    expect(Object.keys(u).sort()).toEqual(['role', 'text', 'toolUses', 'ts', 'typedText', 'userKind']);
    expect(Object.keys(a).sort()).toEqual(['ctxTokens', 'role', 'text', 'toolUses', 'ts']);
  });

  test('a session just created reads as an empty running conversation, not an error', async () => {
    const r = rig();
    const id = await r.started();
    expect(r.one(id)).toMatchObject({ state: 'unknown', stateReason: 'not read yet', readAt: null });
    const t = await r.refresh(id);
    expect(t.messages).toEqual([]);
    expect(t.session).toMatchObject({ state: 'running', stateReason: null });
  });

  test('a failed read keeps the messages, and so does a read that comes back empty', async () => {
    const r = rig();
    const id = await r.started();
    r.state.conversation = [said('hi'), reply('the answer')];
    expect((await r.refresh(id)).session).toMatchObject({ state: 'finished', lastText: 'the answer' });
    r.state.onRead = () => ({ err: 'Error: not logged in. See D:\\private-folder\\x.json', code: 1 });
    let t = await r.refresh(id);
    expect(t.messages).toHaveLength(2);
    expect(t.session.state).toBe('unknown');
    expect(t.session.stateReason).toContain('not logged in');
    expect(t.session.stateReason).not.toContain('private-folder');
    r.state.onRead = null;
    r.state.conversation = [];
    t = await r.refresh(id);
    expect(t.messages).toHaveLength(2);
    expect(t.session.stateReason).toBe('the read returned no conversation');
  });

  test('without refresh nothing is read; with it, a read under 15 s old is answered from the store', async () => {
    const r = rig();
    const id = await r.started();
    await r.service.transcript(id, false);
    expect(r.reads()).toHaveLength(0);
    const [a, b] = await Promise.all([r.service.transcript(id, true), r.service.transcript(id, true)]);
    expect([a.status, b.status, r.reads().length]).toEqual([200, 200, 1]); // the second joined the first
    await r.service.transcript(id, true);
    expect(r.reads()).toHaveLength(1);
    r.clock.advance(15 * 1000);
    await r.service.transcript(id, true);
    expect(r.reads()).toHaveLength(2);
  });
});

// ---- #985: what is saved is shown, and never shrinks ----

test.describe('#985: a conversation is merged, never replaced', () => {
  const T0 = Date.parse('2030-01-01T08:00:00Z');
  const q = (i) => said(`q${i}`, { at: T0 + i * MIN });
  const a = (i, stop) => reply(`a${i}`, stop, { at: T0 + i * MIN + 1000, id: `msg_${i}` });
  const talk = (from, to) => Array.from({ length: to - from }, (_, i) => [q(from + i), a(from + i)]).flat();
  const summary = (at) => JSON.stringify({
    type: 'user', timestamp: new Date(at).toISOString(), isCompactSummary: true, message: { role: 'user', content: 'This session is being continued from a previous conversation' },
  });
  const texts = (t) => t.messages.map((m) => m.text);

  test('the cloud session compacted: the earlier part stays, the new part is added, nothing twice', async () => {
    const r = rig();
    const id = await r.started();
    r.state.conversation = talk(0, 52);
    expect((await r.refresh(id)).messages).toHaveLength(104);
    // What a read returns after a compaction: the last turn, the summary, and what came after.
    r.state.conversation = [a(51), summary(T0 + 52 * MIN), q(53), a(53)];
    const t = await r.refresh(id);
    expect(t.messages).toHaveLength(107);
    expect(texts(t).slice(0, 104)).toEqual(Array.from({ length: 52 }, (_, i) => [`q${i}`, `a${i}`]).flat());
    expect([t.messages[104].compactSummary, texts(t).slice(105)]).toEqual([true, ['q53', 'a53']]);
    expect(t.messages.some((m) => m.gap)).toBe(false);
    expect((await r.refresh(id)).messages).toHaveLength(107);
    expect(r.stored(id)).toMatchObject({ count: 107, lastText: 'a53' });
  });

  test('two reads with nothing in common: both are kept, and the place says something may be missing', async () => {
    const r = rig();
    const id = await r.started();
    r.state.conversation = talk(0, 3);
    await r.refresh(id);
    r.state.conversation = [summary(T0 + 20 * MIN), ...talk(21, 23)];
    let t = await r.refresh(id);
    expect(t.messages).toHaveLength(6 + 1 + 5);
    expect(t.messages[6]).toMatchObject({ gap: true, userKind: 'system', text: conv.GAP_TEXT });
    t = await r.refresh(id);
    expect(t.messages.filter((m) => m.gap)).toHaveLength(1); // said once
  });

  test('saved messages that cannot be opened for a moment are never written over', async () => {
    const r = rig();
    const id = await r.started();
    r.state.conversation = talk(0, 10);
    await r.refresh(id);
    r.state.conversation = [a(9), summary(T0 + 10 * MIN)];
    const real = fs.readFileSync;
    fs.readFileSync = (p, ...rest) => {
      if (String(p).endsWith(`${id}.json`)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return real(p, ...rest);
    };
    let t;
    try { t = await r.refresh(id); } finally { fs.readFileSync = real; }
    expect(t.session.readError).toContain('could not be opened');
    expect((await r.refresh(id)).messages).toHaveLength(21);
  });

  test('without the marker line the fake answer still never enters the conversation, however often it is read', () => {
    const read = (at) => conv.readConversation([q(1), toolUse(), reply('No response requested.', 'stop_sequence', { model: '<synthetic>', at }), ...AFTER].join('\n')).messages;
    const twice = conv.mergeConversation(read(T0 + MIN), read(T0 + 2 * MIN));
    expect(twice.map((m) => m.text)).toEqual(['q1', '']);
  });

  test('a tool call gets the output a later read brings, and keeps it when a still later one has none', () => {
    const turn = (result) => ({ role: 'assistant', text: '', ts: 't1', messageId: 'm', toolUses: [{ id: 'u1', name: 'Bash', ...(result ? { result } : {}) }] });
    expect(conv.mergeConversation([turn()], [turn('out')])).toEqual([turn('out')]);
    expect(conv.mergeConversation([turn('out')], [turn()])).toEqual([turn('out')]);
  });

  test('turns with the same time are told apart, and an older one only the new read has goes in its place', () => {
    const u = (text, ts) => ({ role: 'user', text, ts, toolUses: [] });
    const list = [u('x', 't1'), u('y', 't1'), u('y', 't1')];
    expect(conv.mergeConversation(list, list)).toEqual(list);
    expect(conv.mergeConversation(list, list.slice(1))).toEqual(list);
    expect(conv.mergeConversation([u('b', 't2'), u('c', 't3')], [u('a', 't1'), u('c', 't3'), u('d', 't4')]).map((t) => t.text)).toEqual(['a', 'b', 'c', 'd']);
  });

  test('a long conversation is kept whole, each output with its call, and sent once', async () => {
    const r = rig();
    const id = await r.started();
    const tool = (i) => [
      line('assistant', [{ type: 'tool_use', id: `u${i}`, name: 'Bash', input: { command: 'ls' } }], { stop_reason: 'tool_use', at: T0 + i * 1000 }),
      line('user', [{ type: 'tool_result', tool_use_id: `u${i}`, content: `out ${i}` }], { at: T0 + i * 1000 + 500 }),
    ];
    r.state.conversation = Array.from({ length: 1500 }, (_, i) => tool(i)).flat();
    const t = await r.refresh(id);
    expect(t.messages).toHaveLength(1500);
    expect(t.messages.every((m, i) => m.toolUses[0].result === `out ${i}`)).toBe(true);
    const same = (await r.service.transcript(id, false, t.revision)).body;
    expect([same.unchanged, same.messages, same.revision]).toEqual([true, [], t.revision]);
    expect((await r.service.transcript(id, false, 'older')).body).toMatchObject({ unchanged: false, revision: t.revision });
  });
});

test.describe('#985: a slow read holds nobody up', () => {
  async function slow() {
    const r = rig();
    const id = await r.started();
    r.state.conversation = [said('hi'), reply('the answer')];
    await r.refresh(id);
    const quick = r.state.onRead;
    r.state.onRead = () => 'hang';
    r.clock.advance(MIN);
    return { r, id, quick };
  }

  test('the saved messages come after 20 s at most, and `reading` says more is coming', async () => {
    const { r, id } = await slow();
    let body = null;
    const asked = r.service.transcript(id, true).then((x) => { body = x.body; });
    await flush();
    expect(body).toBe(null);
    expect(r.one(id).reading).toBe(true);
    r.clock.advance(svc.READ_WAIT_MS);
    await asked;
    expect(body.messages.map((m) => m.text)).toEqual(['hi', 'the answer']);
    expect(body.session).toMatchObject({ reading: true, state: 'finished' });
    expect((await r.service.transcript(id, false)).body.session.reading).toBe(true);
    expect(r.reads()).toHaveLength(2); // the same read goes on
    expect(r.reads()[1].opts.env.GIT_ALLOW_PROTOCOL).toBe('none');
    r.service.shutdown();
  });

  test('a read that never finishes is stopped: the messages and the time they were read stay, with the reason', async () => {
    const { r, id, quick } = await slow();
    const readAt = r.one(id).readAt;
    const asked = r.service.transcript(id, true);
    await flush();
    r.clock.advance(cliLib.TIMINGS.readMs);
    await asked;
    await flush();
    const t = (await r.service.transcript(id, false)).body;
    expect(t.messages).toHaveLength(2);
    expect(t.session).toMatchObject({ reading: false, readAt, stateReason: 'the read did not finish in time' });
    r.state.onRead = quick;
    expect((await r.refresh(id)).session).toMatchObject({ reading: false, stateReason: null, state: 'finished' });
  });

  test('a message still goes out while one read hangs and another waits', async () => {
    const { r, id } = await slow();
    const other = await r.started({ project: 'two' });
    const asked = [r.service.transcript(id, true), r.service.transcript(other, true)];
    await flush();
    expect(r.reads()).toHaveLength(2); // one before, one hanging; the other session's waits
    expect((await r.service.send(id, { text: 'more', requestId: r.rid() })).status).toBe(200);
    r.service.shutdown();
    r.clock.advance(svc.READ_WAIT_MS);
    await Promise.all(asked);
  });
});

// ---- 2 ----------------------------------------------------------------------------------------

test.describe('#975 edge 2: after a message, running until the read shows it and an end after it', () => {
  async function sent() {
    const r = rig();
    const id = await r.started();
    // The same words were said before: that turn must not count.
    r.state.conversation = [said('continue please', { at: r.clock.now() - 60 * MIN }), reply('old answer')];
    await r.refresh(id);
    expect(r.one(id).state).toBe('finished');
    const res = await r.service.send(id, { text: 'continue please', requestId: r.rid() });
    expect(res.status).toBe(200);
    expect(res.body.session.state).toBe('running');
    return { r, id };
  }

  test('a read that does not have it yet stays running; one that has it and an end is finished', async () => {
    const { r, id } = await sent();
    expect((await r.refresh(id)).session.state).toBe('running');
    r.state.conversation.push(said('continue please', { at: r.clock.now() }));
    expect((await r.refresh(id)).session.state).toBe('running');
    r.state.conversation.push(reply('new answer'));
    expect((await r.refresh(id)).session).toMatchObject({ state: 'finished', lastText: 'new answer' });
  });

  test('after 10 minutes without seeing it, the transcript is trusted', async () => {
    const { r, id } = await sent();
    r.clock.advance(8 * MIN);
    expect((await r.refresh(id)).session.state).toBe('running');
    r.clock.advance(3 * MIN);
    expect((await r.refresh(id)).session.state).toBe('finished');
  });
});

// ---- 3 ----------------------------------------------------------------------------------------

const cha = (from, text) => {
  let at = from;
  return text.split(' ').map((w) => { const s = `${ESC}[${at}G${w}`; at += w.length + 1; return s; }).join('');
};
const trustScreen = (dir) => `\r\n${cha(2, 'Trust this folder?')}\r\n\r\n${ESC}[2G${dir}\r\n\r\n${ESC}[2G${CARET}${cha(4, 'No, exit')}\r\n${cha(4, 'Yes, I trust this folder')}\r\n\r\n${cha(2, 'enter to confirm')}\r\n`;
const trustRedraw = `${ESC}[1C${ESC}[4A ${cha(4, 'No, exit')}\r${ESC}[1C${ESC}[1B${CARET}${cha(4, 'Yes, I trust this folder')}\r\n\n\n`;
const uploadScreen = `\r\n${cha(2, 'Upload this repository to Anthropic?')}\r\n\r\n${ESC}[2G${CARET}${cha(4, "No, don't start the session")}\r\n${cha(4, "Yes, upload it and don't ask again")}\r\n\r\n${cha(2, 'enter to confirm')}\r\n`;

function driver() {
  const clock = fakeClock();
  const term = fakeTerm();
  let spawns = 0;
  const cli = cliLib.createCloudCli({ ptySpawn: () => { spawns += 1; return term; }, timers: clock.timers });
  const dir = path.join(os.tmpdir(), 'clones', 'acme__one');
  const result = cli.start({ argv: ['claude', '--cloud=x'], cwd: dir, dirs: [dir], env: {} });
  return { clock, term, result, dir, spawns: () => spawns };
}

test.describe('#975 edge 3: a start with no session id', () => {
  test('success: the id and title, and a CLI that does not exit is stopped', async () => {
    const d = driver();
    d.term.emit('Created cloud session: T\r\nView: https://claude.ai/code/session_TESTAb');
    d.clock.advance(MIN / 30); // half an id is not an id
    d.term.emit('Cd?from=cli\r\n');
    d.clock.advance(3000);
    await expect(d.result).resolves.toEqual({ ok: true, sessionId: 'session_TESTAbCd', title: 'T' });
    expect(d.term.kills).toBe(1);
  });

  test('the trust screen: one Down, then Enter only once the highlight is seen on Yes', async () => {
    const d = driver();
    d.term.emit(trustScreen(d.dir));
    d.clock.advance(599);
    expect(d.term.writes).toEqual([]);
    d.clock.advance(1);
    expect(d.term.writes).toEqual([`${ESC}[B`]);
    d.clock.advance(5000); // no redraw: no second key
    expect(d.term.writes).toEqual([`${ESC}[B`]);
    d.term.emit(trustRedraw);
    d.clock.advance(600);
    expect(d.term.writes).toEqual([`${ESC}[B`, '\r']);
    d.clock.advance(15000);
    await expect(d.result).resolves.toEqual({ ok: false, reason: `the CLI went quiet; ${cliLib.MAYBE_CREATED}` });
    expect([d.term.kills, d.spawns()]).toEqual([1, 1]); // its own pty, once, never retried
  });

  test('a trust screen that names another folder is left alone, and nothing was created', async () => {
    const d = driver();
    d.term.emit(trustScreen(`${d.dir}-other`));
    d.clock.advance(15000);
    const r = await d.result;
    expect(d.term.writes).toEqual([]);
    expect(r.reason).toContain('does not answer');
    expect(r.reason).not.toContain('claude.ai');
  });

  test('the upload question is never accepted: the pty is killed at once', async () => {
    const d = driver();
    d.term.emit(uploadScreen);
    await expect(d.result).resolves.toEqual({ ok: false, reason: cliLib.UPLOAD_REFUSED });
    expect([d.term.writes, d.term.kills]).toEqual([[], 1]);
  });

  test('external imports are refused: Enter only while the highlight is on the refusing row', async () => {
    const d = driver();
    d.term.emit(`\r\n${cha(2, 'Allow external CLAUDE.md file imports?')}\r\n\r\n${ESC}[3G${CARET}${cha(5, 'No, disable external imports')}\r\n${cha(5, 'Yes, allow external imports')}\r\n\r\n${cha(2, 'enter to confirm · esc to disable')}\r\n`);
    d.clock.advance(600);
    expect(d.term.writes).toEqual(['\r']);
    d.term.emit(`\r\n${createdOutput('session_TEST9')}`);
    d.term.exit(0);
    await expect(d.result).resolves.toMatchObject({ ok: true, sessionId: 'session_TEST9' });
  });

  test('timeout and an exit without an answer may have created one; an error message is the CLI\'s own', async () => {
    let d = driver();
    for (let i = 0; i < 4; i++) { d.clock.advance(12000); d.term.emit('.'); }
    expect((await d.result).reason).toBe(`the CLI did not finish in time; ${cliLib.MAYBE_CREATED}`);
    d = driver();
    d.term.exit(0);
    expect((await d.result).reason).toContain(cliLib.MAYBE_CREATED);
    d = driver();
    d.term.emit(`${ESC}[31mError: not logged in to claude.ai/code${ESC}[0m\r\n`);
    d.term.exit(1);
    expect((await d.result).reason).toBe('Error: not logged in to claude.ai/code');
    expect(d.term.kills).toBe(0); // it had already gone
    d = driver();
    d.term.emit('Created cloud session: T\r\n');
    d.clock.advance(15000);
    expect((await d.result).reason).toContain(`no session id; ${cliLib.MAYBE_CREATED}`);
  });

  test('a failed start is kept as failed and never retried', async () => {
    const r = rig();
    r.state.autoStart = false;
    const id = await r.started();
    r.clock.advance(15000);
    await flush();
    expect(r.one(id)).toMatchObject({ id, state: 'failed', url: null });
    expect(r.one(id).stateReason).toContain(cliLib.MAYBE_CREATED);
    expect(r.one(id).prompt).toBe('do the thing'); // so it can be sent again
    r.clock.advance(60 * MIN);
    await flush();
    expect(r.state.terms).toHaveLength(1);
  });
});

// ---- 4 and 5 ------------------------------------------------------------------------------------

test('#975 edge 4: a start cut by a restart is failed, and may have been created', async () => {
  const first = rig();
  first.state.autoStart = false;
  const id = await first.started();
  first.service.shutdown();
  await flush();
  expect(first.state.terms[0].kills).toBe(1);
  expect(first.stored(id).status).toBe('starting'); // a stopping server writes nothing
  const second = rig({ dir: first.dir });
  expect(second.stored(id).status).toBe('failed');
  expect(second.one(id).prompt).toBe('do the thing');
  expect(second.one(id).stateReason).toContain(cliLib.MAYBE_CREATED);
  expect(second.state.terms).toHaveLength(0);
});

test.describe('#975 edge 5: a send that times out may have gone, and is never sent again', () => {
  test('timeout: maybeSent, the child killed, the same requestId answers the same', async () => {
    const r = rig();
    const id = await r.started();
    r.state.onSend = () => 'hang';
    const requestId = r.rid();
    const first = r.service.send(id, { text: 'hello', requestId });
    const twin = r.service.send(id, { text: 'hello', requestId });
    await flush();
    r.clock.advance(30 * 1000);
    for (const res of [await first, await twin, await r.service.send(id, { text: 'hello', requestId })]) {
      expect(res).toEqual({ status: 502, body: { error: 'the CLI did not answer in time', maybeSent: true } });
    }
    expect(r.sends()).toHaveLength(1);
    expect(r.sends()[0].killed).toBe(true);
    // ...also after a restart.
    const after = rig({ dir: r.dir });
    expect((await after.service.send(id, { text: 'hello', requestId })).body.maybeSent).toBe(true);
    expect(after.sends()).toHaveLength(0);
  });

  test('a restart while sending answers maybeSent', async () => {
    const r = rig();
    const id = await r.started();
    r.state.onSend = () => 'hang';
    const requestId = r.rid();
    r.service.send(id, { text: 'hello', requestId }).catch(() => {});
    await flush();
    const after = rig({ dir: r.dir });
    const res = await after.service.send(id, { text: 'hello', requestId });
    expect([res.status, res.body.maybeSent, after.sends().length]).toEqual([502, true, 0]);
  });

  test('the text goes on stdin; a refusal was not sent; anything unreadable may have been', async () => {
    const r = rig();
    const id = await r.started();
    await r.service.send(id, { text: '  -x "q" %PATH% & \\ \n שלום  ', requestId: r.rid() });
    expect(r.sends()[0].args).toEqual(['-p', '--cloud', 'session_TEST1', '--output-format', 'json']);
    expect(r.sends()[0].input).toBe('-x "q" %PATH% & \\ \n שלום');
    expect(path.basename(r.sends()[0].opts.cwd)).toBe('.send'); // never in a clone
    r.state.onSend = () => ({ out: '{"ok":false,"error":"Session is archived"}\n', code: 1 });
    expect((await r.service.send(id, { text: 'a', requestId: r.rid() })).body).toEqual({ error: 'Session is archived', maybeSent: false });
    r.state.onSend = () => ({ err: 'boom', code: 1 });
    expect((await r.service.send(id, { text: 'a', requestId: r.rid() })).body).toEqual({ error: 'boom', maybeSent: true });
  });
});

// ---- 6 ----------------------------------------------------------------------------------------

const NASTY = '-p "quoted" a\'b\nsecond line\r\n%PATH% & | < > ^ ! \\ \\\\ \\" trailing\\ $(x) `y` שלום "';

test.describe('#975 edge 6: the prompt', () => {
  test('refused, never cut: empty, too long, NUL, not text, or only a session id or address', async () => {
    const r = rig();
    const bad = [undefined, 5, '', '   \n ', `a${String.fromCharCode(0)}b`, 'x'.repeat(8001),
      'session_TESTmadeUp01', ' cse_TESTmadeUp ', 'https://claude.ai/code/session_TESTmadeUp?from=cli&m=0', 'claude.ai/code'];
    for (const prompt of bad) {
      const res = r.service.start({ project: 'one', prompt, requestId: r.rid() });
      expect(res.status, JSON.stringify(String(prompt).slice(0, 60))).toBe(400);
    }
    for (const requestId of [undefined, '', 'a b', 'x'.repeat(129)]) {
      expect(r.service.start({ project: 'one', prompt: 'p', requestId }).status).toBe(400);
    }
    expect(r.service.start({ project: 'nope', prompt: 'p', requestId: r.rid() }).status).toBe(404);
    expect(r.service.start({ prompt: 'p', requestId: r.rid() }).status).toBe(400);
    expect(r.service.start({ project: 'one', environment: 'nope', prompt: 'p', requestId: r.rid() }).status).toBe(404);
    expect(r.service.start({ project: 'one', environment: 'constructor', prompt: 'p', requestId: r.rid() }).status).toBe(404);
    expect(r.state.terms).toHaveLength(0);
    expect(r.service.start({ project: 'one', prompt: `${'x'.repeat(8000)}\n\n`, requestId: r.rid() }).status).toBe(202);
    await flush();
  });

  test('the whole prompt is on the wire for a failed start only, and dropped once it is created', async () => {
    const r = rig();
    r.state.autoStart = false;
    const long = `${'word '.repeat(300)}\nlast line`;
    const id = await r.started({ prompt: long });
    expect(r.one(id)).not.toHaveProperty('prompt');
    expect(r.stored(id).prompt).toBe(long); // kept while starting, for a restart
    r.state.terms[0].exit(1);
    await flush();
    expect(r.one(id)).toMatchObject({ state: 'failed', prompt: long });
    r.state.autoStart = true;
    const done = await r.started({ prompt: long });
    expect(r.one(done)).not.toHaveProperty('prompt');
    expect(r.stored(done)).not.toHaveProperty('prompt');
  });

  test('the same requestId starts nothing again; two starting at once is the limit', async () => {
    const r = rig();
    r.state.autoStart = false;
    const requestId = r.rid();
    const a = r.service.start({ project: 'one', prompt: 'p', requestId });
    const again = r.service.start({ project: 'two', prompt: 'other', requestId });
    expect([a.status, again.status, again.body.session.id]).toEqual([202, 200, a.body.session.id]);
    expect(r.service.start({ project: 'two', prompt: 'p', requestId: r.rid() }).status).toBe(202);
    expect(r.service.start({ project: 'three', prompt: 'p', requestId: r.rid() }).status).toBe(429);
    await flush();
    expect(r.state.terms).toHaveLength(2);
    r.service.shutdown();
  });

  for (const [drawing, trust] of [['column moves', '1'], ['spaces, #993', 'spaced']]) {
    test(`a real pty: the prompt reaches the CLI unchanged, and the trust screen (${drawing}) is answered`, async () => {
      const dir = tmp('pty');
      const cwd = path.join(dir, 'acme__one');
      fs.mkdirSync(cwd);
      const settings = path.join(dir, 'settings.json');
      fs.writeFileSync(settings, '{}');
      const cli = cliLib.createCloudCli({ timings: { answerGapMs: 300, startMs: 20000, silenceMs: 10000 } });
      const argv = [process.execPath, FAKE, ...cliLib.startArgs(NASTY, 'sonnet', settings)];
      const result = await cli.start({ argv, cwd, dirs: [cwd], env: { ...process.env, FAKE_CLOUD_DIR: dir, FAKE_CLOUD_TRUST: trust } });
      expect(result).toEqual({ ok: true, sessionId: 'session_TESTfakeCloudSession', title: 'Fake title' });
      const got = JSON.parse(fs.readFileSync(path.join(dir, 'start-argv.json'), 'utf8'));
      expect(got).toEqual([`--cloud=${NASTY}`, '--model', 'sonnet', '--settings', settings]);
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'start-keys.json'), 'utf8'))).toEqual([`${ESC}[B`, '\r']);
      expect(cli.running()).toBe(0);
    });
  }

  test('the model, the environment file and a scrubbed env reach the start', async () => {
    const r = rig();
    r.state.autoStart = false;
    await r.started({ environment: 'Other' });
    const term = r.state.terms[0];
    const file = term.args[term.args.indexOf('--settings') + 1];
    expect(term.args.slice(0, 3)).toEqual(['--cloud=do the thing', '--model', 'sonnet']);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ remote: { defaultEnvironmentId: 'env_TESTother' } });
    expect(term.opts).toMatchObject({ useConptyDll: true });
    expect([term.opts.env.CLAUDECODE, term.opts.env.WT_SECRET, term.opts.env.PATH]).toEqual([undefined, undefined, 'x']);
    term.emit(createdOutput('session_TEST5'));
    term.exit(0);
    await flush();
    expect(fs.existsSync(file)).toBe(false);
  });
});

// ---- 7 and 8: real git ----------------------------------------------------------------------------

function git(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', ...args], { cwd, encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** A bare `<base>/acme/one.git` with one commit on `main`, and a clone root. */
function remote() {
  const base = tmp('git');
  const bare = path.join(base, 'acme', 'one.git');
  fs.mkdirSync(bare, { recursive: true });
  git(bare, 'init', '--bare', '-b', 'main');
  const work = path.join(base, 'work');
  git(base, 'clone', bare, work);
  fs.writeFileSync(path.join(work, 'README.md'), 'one\n');
  git(work, 'add', '.');
  git(work, 'commit', '-m', 'first');
  git(work, 'push', 'origin', 'HEAD:main');
  const remoteUrl = (repo) => path.join(base, `${repo}.git`);
  return { base, bare, work, root: path.join(base, 'clones'), remoteUrl, clones: cloneLib.createCloneManager({ remoteUrl }) };
}

test.describe('#975 edge 7: nothing a cloud branch wrote runs here', () => {
  test.describe.configure({ timeout: 90000 }); // real git: seconds each, more on a loaded machine
  test('a read keeps the branch\'s hooks and MCP servers off', () => {
    const args = cliLib.readArgs('session_TEST');
    expect(args).toContain('--strict-mcp-config');
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('');
    expect(args.slice(0, 4)).toEqual(['-p', '/cost', '--teleport', 'session_TEST']);
  });

  test('before a start the clone is back on origin/<default>, with nothing left of a cloud branch', async () => {
    const g = remote();
    const dir = await g.clones.restore(g.root, 'acme/one');
    // What a teleport leaves: a branch with project settings, a changed file and an untracked one.
    git(dir, 'checkout', '-b', 'claude/cloud');
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{"hooks":{}}');
    git(dir, 'add', '.');
    git(dir, 'commit', '-m', 'cloud');
    fs.writeFileSync(path.join(dir, 'README.md'), 'changed\n');
    fs.writeFileSync(path.join(dir, 'untracked.txt'), 'x');
    // ...and the remote has moved on.
    fs.writeFileSync(path.join(g.work, 'second.txt'), '2\n');
    git(g.work, 'add', '.');
    git(g.work, 'commit', '-m', 'second');
    git(g.work, 'push', 'origin', 'HEAD:main');

    await g.clones.restore(g.root, 'acme/one');
    expect(git(dir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(git(g.work, 'rev-parse', 'HEAD'));
    expect(fs.existsSync(path.join(dir, '.claude'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'untracked.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8').trim()).toBe('one');
  });

  test('git runs no hook, never prompts and never through a shell; so for the CLI\'s own git', async () => {
    const root = path.join(tmp('hooks'), 'clones');
    const seen = [];
    const clones = cloneLib.createCloneManager({
      execFile: (file, args, opts, done) => { seen.push({ file, args, opts }); setImmediate(done, new Error('no'), '', 'no'); return {}; },
    });
    await expect(clones.ensure(root, 'acme/one')).rejects.toThrow('no');
    const hooks = cloneLib.hooksDirOf(root);
    expect(seen[0].file).toBe('git');
    expect(seen[0].args).toContain(`core.hooksPath=${hooks}`);
    expect(seen[0].args).toContain('https://github.com/acme/one.git');
    expect(seen[0].opts).toMatchObject({ windowsHide: true });
    expect(seen[0].opts.shell).toBeUndefined();
    expect(seen[0].opts.env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(fs.readdirSync(hooks)).toEqual([]);
    const env = cloneLib.childEnv({ GIT_DIR: 'x', CLAUDECODE: '1' }, root);
    expect([env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_VALUE_0, env.GIT_CONFIG_COUNT]).toEqual(['core.hooksPath', hooks, '1']);
    expect([env.GIT_DIR, env.CLAUDECODE]).toEqual([undefined, undefined]);
  });

  test('#985: a read runs in a repo of ours that may not reach its origin, and holds no file of any branch', async () => {
    const g = remote();
    const dir = await g.clones.reader(g.root, 'acme/one');
    expect(dir).toBe(path.join(g.root, '.read-acme__one'));
    expect(fs.readdirSync(dir)).toEqual(['.git']);
    expect(git(dir, 'remote', 'get-url', 'origin')).toBe(git(await g.clones.ensure(g.root, 'acme/one'), 'remote', 'get-url', 'origin'));
    const fetched = spawnSync('git', ['fetch', 'origin'], { cwd: dir, encoding: 'utf8', windowsHide: true });
    expect([fetched.status === 0, fetched.stderr]).toEqual([false, expect.stringContaining('not allowed')]);
    expect(await g.clones.reader(g.root, 'acme/one')).toBe(dir); // made once
    git(dir, 'config', '--local', 'protocol.allow', 'always');
    await expect(g.clones.reader(g.root, 'acme/one')).rejects.toThrow('may reach its origin');
  });

  test('a start restores first and only then starts the CLI', async () => {
    const r = rig();
    r.state.autoStart = false;
    await r.started();
    expect(r.state.clones).toEqual([['restore', 'acme/one']]);
    r.service.shutdown();
  });
});

test.describe('#975 edge 8: reset and clean only in our own clone', () => {
  test.describe.configure({ timeout: 90000 }); // real git: seconds each, more on a loaded machine
  /** [spoil] the clone; restore must refuse and leave `keep.txt` (untracked, so a clean would take it). */
  async function refused(spoil, why) {
    const g = remote();
    const dir = await g.clones.restore(g.root, 'acme/one');
    const keep = spoil(dir, g) || path.join(dir, 'keep.txt');
    fs.writeFileSync(keep, 'keep');
    await expect(g.clones.restore(g.root, 'acme/one')).rejects.toThrow(why);
    expect(fs.readFileSync(keep, 'utf8')).toBe('keep');
  }

  test('a clone is named for its repo, marked, and made under a temporary name', async () => {
    const g = remote();
    const dir = await g.clones.ensure(g.root, 'acme/one');
    expect(dir).toBe(path.join(g.root, 'acme__one'));
    expect(git(dir, 'config', '--local', 'wt.cloudclone')).toBe('true');
    expect(fs.readdirSync(g.root).sort()).toEqual(['.no-hooks', 'acme__one']);
    await expect(g.clones.ensure(g.root, 'acme/missing')).rejects.toThrow();
    expect(fs.readdirSync(g.root).sort()).toEqual(['.no-hooks', 'acme__one']); // a cut clone is never left as one
  });

  test('no marker: refused', async () => {
    await refused((dir) => { git(dir, 'config', '--local', '--unset', 'wt.cloudclone'); }, 'marker');
  });

  test('another origin: refused', async () => {
    await refused((dir) => { git(dir, 'config', '--local', 'remote.origin.url', 'https://example.invalid/x/y.git'); }, 'origin');
  });

  test('a junction or symlink, even to a good clone: refused', async () => {
    await refused((dir, g) => {
      const elsewhere = path.join(g.base, 'elsewhere');
      fs.renameSync(dir, elsewhere);
      fs.symlinkSync(elsewhere, dir, 'junction');
      return path.join(elsewhere, 'keep.txt');
    }, 'not a plain folder');
  });

  test('a folder that is not a clone: refused', async () => {
    await refused((dir) => { fs.renameSync(path.join(dir, '.git'), path.join(dir, 'was-git')); }, 'not a git clone');
  });

  test('a core.worktree pointing elsewhere does not move where reset and clean work', async () => {
    const g = remote();
    const dir = await g.clones.restore(g.root, 'acme/one');
    const other = path.join(g.base, 'other');
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(other, 'keep.txt'), 'keep');
    git(dir, 'config', '--local', 'core.worktree', other);
    await g.clones.restore(g.root, 'acme/one');
    expect(fs.readFileSync(path.join(other, 'keep.txt'), 'utf8')).toBe('keep');
  });

  test('the locks a killed git left are removed, inside this clone\'s own .git only', async () => {
    const g = remote();
    const dir = await g.clones.restore(g.root, 'acme/one');
    const outside = path.join(g.base, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'theirs.lock'), 'x');
    fs.symlinkSync(outside, path.join(dir, '.git', 'linked'), 'junction');
    const locks = ['index.lock', 'shallow.lock', 'HEAD.lock', 'refs/heads/main.lock', 'refs/remotes/origin/main.lock'].map((n) => path.join(dir, '.git', n));
    for (const lock of locks) { fs.mkdirSync(path.dirname(lock), { recursive: true }); fs.writeFileSync(lock, ''); }
    fs.writeFileSync(path.join(g.work, 'second.txt'), '2\n');
    git(g.work, 'add', '.');
    git(g.work, 'commit', '-m', 'second');
    git(g.work, 'push', 'origin', 'HEAD:main');
    await g.clones.restore(g.root, 'acme/one');
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(git(g.work, 'rev-parse', 'HEAD'));
    expect(locks.filter((l) => fs.existsSync(l))).toEqual([]);
    expect(fs.existsSync(path.join(outside, 'theirs.lock'))).toBe(true);
    // A clone that fails the check keeps everything, its locks too.
    git(dir, 'config', '--local', '--unset', 'wt.cloudclone');
    fs.writeFileSync(locks[0], '');
    await expect(g.clones.restore(g.root, 'acme/one')).rejects.toThrow('marker');
    expect(fs.existsSync(locks[0])).toBe(true);
  });

  test('a start whose clone is refused fails with the reason, and no CLI runs', async () => {
    const r = rig({ deps: { clones: { restore: async () => { throw new cloneLib.CloneRefusal('the local clone of acme/one has another origin; nothing in it was touched'); } } } });
    const id = await r.started();
    expect(r.one(id)).toMatchObject({ state: 'failed' });
    expect(r.one(id).stateReason).toContain('another origin');
    expect(r.state.terms).toHaveLength(0);
  });
});

// ---- 9 ----------------------------------------------------------------------------------------

test('#975 edge 9: one job per clone, two at once in all, a user before the background', async () => {
  const q = svc.createQueue(2);
  const order = [];
  const gates = {};
  const job = (name) => () => new Promise((resolve) => { order.push(name); gates[name] = resolve; });
  q.add('a', 1, job('a1'));
  q.add('a', 1, job('a2'));
  q.add('b', 1, job('b1'));
  q.add('c', 0, job('background'));
  q.add('d', 1, job('user'));
  const late = q.add('e', 0, job('promoted'));
  await flush();
  expect(order).toEqual(['a1', 'b1']);
  late.promote(2);
  gates.b1();
  await flush();
  expect(order).toEqual(['a1', 'b1', 'promoted']);
  gates.promoted();
  await flush();
  expect(order.at(-1)).toBe('user'); // a2 still waits for its clone, the background for everyone
  gates.a1();
  await flush();
  expect(order.at(-1)).toBe('a2');
  gates.user();
  await flush();
  expect(order.at(-1)).toBe('background');
});

// ---- 10 and 11 ----------------------------------------------------------------------------------

test.describe('#975 edge 10: the transcript a read wrote is deleted, and only that one', () => {
  async function readWith(handler) {
    const dir = tmp('read');
    const root = path.join(dir, 'projects');
    fs.mkdirSync(path.join(root, 'p'), { recursive: true });
    const other = path.join(root, 'p', `${crypto.randomUUID()}.jsonl`);
    fs.writeFileSync(other, said('somebody else'));
    const made = {};
    const child = fakeSpawn(() => handler({ dir, root, made, other }));
    const cli = cliLib.createCloudCli({ spawn: child.spawn, projectsRoots: () => [root] });
    const result = await cli.read({ command: ['claude'], sessionId: 'session_TEST', cwd: dir, env: {} });
    return { result, made, other, args: child.calls[0].args };
  }
  const wrote = (root, made, id, body) => {
    made.file = path.join(root, 'p', `${id}.jsonl`);
    fs.writeFileSync(made.file, body);
    return { out: `Warning: could not check out the branch\n${JSON.stringify({ session_id: id, total_cost_usd: 0, num_turns: 0 })}\n` };
  };

  test('deleted after parsing', async () => {
    const r = await readWith(({ root, made }) => wrote(root, made, crypto.randomUUID(), teleported([said('hi'), reply('yo')])));
    expect([r.result.ok, r.result.ended, r.result.messages.length]).toEqual([true, true, 2]);
    expect(fs.existsSync(r.made.file)).toBe(false);
    expect(fs.existsSync(r.other)).toBe(true);
  });

  test('also when the CLI answers with an error', async () => {
    const r = await readWith(({ root, made }) => {
      const id = crypto.randomUUID();
      wrote(root, made, id, said('hi'));
      return { out: JSON.stringify({ session_id: id, is_error: true, result: 'no such session' }) };
    });
    expect(r.result).toMatchObject({ ok: false, error: 'no such session' });
    expect(fs.existsSync(r.made.file)).toBe(false);
  });

  test('an id that is not a uuid names no file', async () => {
    const r = await readWith(({ root, dir }) => {
      fs.writeFileSync(path.join(dir, 'outside.jsonl'), said('keep'));
      fs.writeFileSync(path.join(root, 'p', 'notes.jsonl'), said('keep'));
      return { out: JSON.stringify({ session_id: '../../outside' }) };
    });
    expect(r.result.ok).toBe(false);
    const root = path.dirname(r.other);
    expect(fs.existsSync(path.join(root, 'notes.jsonl'))).toBe(true);
    const id = await readWith(({ root: rt, made }) => wrote(rt, made, 'notes', said('keep')));
    expect(id.result.ok).toBe(false);
    expect(fs.existsSync(id.made.file)).toBe(true);
  });

  test('a project folder that leads outside the projects root is not followed', async () => {
    const id = crypto.randomUUID();
    const r = await readWith(({ dir, root, made }) => {
      const outside = path.join(dir, 'outside');
      fs.mkdirSync(outside);
      made.file = path.join(outside, `${id}.jsonl`);
      fs.writeFileSync(made.file, said('not ours'));
      fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
      return { out: JSON.stringify({ session_id: id }) };
    });
    expect(r.result.ok).toBe(false);
    expect(fs.existsSync(r.made.file)).toBe(true);
  });
});

test.describe('#975 edge 10: a read that is cut leaves no transcript', () => {
  function cut({ linked = false } = {}) {
    const dir = tmp('cut');
    const root = path.join(dir, 'projects');
    const cwd = path.join(dir, 'clones', 'acme__one');
    fs.mkdirSync(cwd, { recursive: true });
    const own = path.join(root, claudeProjectDirName(cwd));
    const other = path.join(root, 'someone-elses-project');
    fs.mkdirSync(other, { recursive: true });
    if (linked) { fs.mkdirSync(path.join(dir, 'elsewhere')); fs.symlinkSync(path.join(dir, 'elsewhere'), own, 'junction'); } else fs.mkdirSync(own);
    const at = (folder, name) => path.join(folder, name);
    const old = at(own, `${crypto.randomUUID()}.jsonl`);
    fs.writeFileSync(old, 'x');
    const made = [at(own, `${crypto.randomUUID()}.jsonl`), at(own, 'notes.jsonl'), at(other, `${crypto.randomUUID()}.jsonl`)];
    const child = fakeSpawn(() => { for (const file of made) fs.writeFileSync(file, 'x'); return 'hang'; });
    const clock = fakeClock();
    const cli = cliLib.createCloudCli({ spawn: child.spawn, timers: clock.timers, projectsRoots: () => [root] });
    const result = cli.read({ command: ['claude'], sessionId: 'session_TEST', cwd, env: {} });
    return { cli, clock, result, old, made };
  }
  const left = (r) => [r.old, ...r.made].map((file) => fs.existsSync(file));

  test('by the timeout: what is new in this clone\'s own folder, and nothing else', async () => {
    const r = cut();
    await flush();
    r.clock.advance(cliLib.TIMINGS.readMs - 1);
    expect(left(r)).toEqual([true, true, true, true]);
    r.clock.advance(1);
    await expect(r.result).resolves.toMatchObject({ ok: false });
    expect(left(r)).toEqual([true, false, true, true]);
  });

  test('by a stopping server: gone before shutdown returns', async () => {
    const r = cut();
    await flush();
    r.cli.shutdown();
    expect(left(r)).toEqual([true, false, true, true]);
    await r.result;
  });

  test('a project folder that is a link is not opened', async () => {
    const r = cut({ linked: true });
    await flush();
    r.cli.shutdown();
    expect(left(r)).toEqual([true, true, true, true]);
    await r.result;
  });
});

test('#975 edge 11: the app\'s timer read (refresh=auto) stops costing once a read costs tokens', async () => {
  const r = rig();
  const id = await r.started();
  r.state.conversation = [said('hi'), toolUse()];
  const auto = async () => { r.clock.advance(16 * 1000); return (await r.service.transcript(id, 'auto')).body; };
  await auto();
  expect(r.reads()).toHaveLength(1);
  r.state.cost = 0.01;
  await auto();
  expect(r.reads()).toHaveLength(2);
  expect((await auto()).messages).toHaveLength(2); // answered from the store
  expect(r.reads()).toHaveLength(2);
  await r.refresh(id); // the person's own press
  expect(r.reads()).toHaveLength(3);
});

test('#975 edge 11: a read that cost something is kept, and background reads stop', async () => {
  const r = rig({ background: true });
  const id = await r.started();
  r.state.cost = 0.01;
  r.state.conversation = [said('hi'), toolUse()];
  const t = await r.refresh(id);
  expect(t.messages).toHaveLength(2);
  expect(t.session.state).toBe('running');
  expect(t.session.stateReason).toContain('background reads are stopped');
  for (let i = 0; i < 30; i++) { r.clock.advance(MIN); await flush(); }
  expect(r.reads()).toHaveLength(1);
  await r.refresh(id);
  expect(r.reads()).toHaveLength(2); // a person may still read
  expect(r.state.logs.filter((m) => m.includes('cost tokens'))).toHaveLength(1);
});

// ---- 12 ----------------------------------------------------------------------------------------

test.describe('#975 edge 12: background reads', () => {
  async function minutes(r, n) {
    const at = [];
    let seen = r.reads().length;
    for (let i = 1; i <= n; i++) {
      r.clock.advance(MIN);
      await flush();
      if (r.reads().length > seen) { seen = r.reads().length; at.push(i); }
    }
    return at;
  }

  test('every 5 min, every 30 after 3 unchanged reads, none after 24 h; a message starts again', async () => {
    const r = rig({ background: true });
    r.state.conversation = [said('hi'), toolUse()];
    const id = await r.started();
    expect(await minutes(r, 90)).toEqual([1, 3, 8, 13, 18, 48, 78]);
    const later = await minutes(r, 24 * 60);
    expect(later.length).toBeGreaterThan(40);
    expect(await minutes(r, 120)).toEqual([]);
    await r.service.send(id, { text: 'wake up', requestId: r.rid() });
    expect(await minutes(r, 10)).toEqual([1, 3, 8]);
    r.service.shutdown();
    expect(await minutes(r, 120)).toEqual([]);
  });

  test('none for finished or failed; a read that failed is tried again', async () => {
    const r = rig({ background: true });
    r.state.conversation = [said('hi'), reply('done')];
    const id = await r.started();
    expect(await minutes(r, 60)).toEqual([1]);
    expect(r.one(id).state).toBe('finished');

    r.state.autoStart = false;
    await r.started();
    r.clock.advance(MIN); // the start gives up; a whole minute keeps the ticker's phase
    await flush();
    expect(await minutes(r, 60)).toEqual([]);

    r.state.autoStart = true;
    r.state.onRead = () => ({ err: 'offline', code: 1 });
    await r.started({ project: 'two' });
    expect(await minutes(r, 12)).toEqual([1, 3, 8]);

    // One that HAS been read and then failed (a passing fault) comes back by itself.
    const f = rig({ background: true });
    f.state.conversation = [said('hi')];
    const fid = await f.started();
    expect(await minutes(f, 6)).toEqual([1, 3]);
    expect(f.one(fid).state).toBe('running');
    const good = f.state.onRead;
    f.state.onRead = () => ({ err: 'offline', code: 1 });
    await minutes(f, 5);
    expect(f.one(fid).state).toBe('unknown');
    f.state.onRead = good;
    f.state.conversation = [said('hi'), reply('done')];
    await minutes(f, 5);
    expect(f.one(fid).state).toBe('finished');
  });

  test('off by default for a test: no timer', async () => {
    const r = rig();
    await r.started();
    expect(await minutes(r, 30)).toEqual([]);
  });
});

// ---- 13, 14, 15 ---------------------------------------------------------------------------------

test('#975 edge 13: a usage freeze refuses start and send; reads go on', async () => {
  const r = rig();
  const id = await r.started();
  r.state.frozen = true;
  const start = r.service.start({ project: 'one', prompt: 'p', requestId: r.rid() });
  const send = await r.service.send(id, { text: 'x', requestId: r.rid() });
  for (const res of [start, send]) expect([res.status, res.body.reason]).toEqual([409, 'usage-freeze']);
  expect([r.state.terms.length, r.sends().length]).toEqual([1, 0]);
  await r.refresh(id);
  expect(r.reads()).toHaveLength(1);
});

test.describe('#975 edge 14: the store', () => {
  test('absent is empty; unreadable refuses everything and leaves the file alone', async () => {
    const dir = tmp('store');
    const file = path.join(dir, 'cloud-sessions.json');
    fs.writeFileSync(file, '{ this is not json');
    const r = rig({ dir });
    for (const res of [r.service.overview(), r.service.start({ project: 'one', prompt: 'p', requestId: r.rid() }),
      r.service.remove('local-0000000000000000'), await r.service.send('local-0000000000000000', {})]) {
      expect(res.status).toBe(503);
    }
    expect(fs.readFileSync(file, 'utf8')).toBe('{ this is not json');
    expect(r.state.terms).toHaveLength(0);
    fs.unlinkSync(file); // fixed by a person: no restart needed
    expect(r.service.overview().body.sessions).toEqual([]);
  });

  test('#1003 edge 2: a full list removes no created session, finished or not; only a start that failed makes room', async () => {
    const dir = tmp('cap');
    const rec = (i, extra) => ({ id: `local-${String(i).padStart(16, '0')}`, requestId: `r${i}`, project: 'one', repo: 'acme/one', title: 't', createdAt: i, status: 'created', sessionId: `session_TEST${i}`, readAt: 1, ended: true, sends: [], unchanged: 0, lastChangeAt: 0, bgFrom: 0, lastAttemptAt: null, ...extra });
    const failed = { status: 'failed', sessionId: null };
    const sessions = Array.from({ length: 100 }, (_, i) => rec(i + 1, i === 5 || i === 9 ? failed : i === 20 ? { ended: false, readAt: null } : {}));
    fs.writeFileSync(path.join(dir, 'cloud-sessions.json'), JSON.stringify({ version: 1, sessions }));
    const r = rig({ dir });
    const ids = () => r.listed();
    await r.started(); // takes the oldest failed one
    await r.started({ project: 'two' });
    expect(ids()).toHaveLength(100);
    expect(ids()).not.toContain(sessions[5].id);
    expect(ids()).not.toContain(sessions[9].id);
    const full = r.service.start({ project: 'three', prompt: 'more', requestId: r.rid() });
    expect([full.status, full.body.error]).toEqual([429, expect.stringContaining('the list is full')]);
    expect(ids()).toHaveLength(100);
    for (const i of [0, 1, 20, 99]) expect(ids()).toContain(sessions[i].id);
    r.service.shutdown();
  });

  test('#1003 edge 2: hidden sessions take no room and are never taken', async () => {
    const dir = tmp('cap-hidden');
    const rec = (i, extra) => ({ id: `local-${String(i).padStart(16, '0')}`, requestId: `r${i}`, project: 'one', repo: 'acme/one', title: 't', createdAt: i, status: 'created', sessionId: `session_TEST${i}`, readAt: 1, ended: true, sends: [], ...extra });
    const sessions = Array.from({ length: 140 }, (_, i) => rec(i + 1, i < 40 || i === 139 ? { archived: true, archivedCheckedAt: 5 } : {}));
    fs.writeFileSync(path.join(dir, 'cloud-sessions.json'), JSON.stringify({ version: 1, sessions }));
    const r = rig({ dir });
    r.state.autoStart = false;
    await r.started(); // 99 shown: there is room
    expect([r.listed().length, r.archived().length]).toEqual([100, 41]);
    expect(r.service.start({ project: 'two', prompt: 'more', requestId: r.rid() }).status).toBe(429);
    expect(r.archived()).toHaveLength(41);
    r.service.shutdown();
  });

  test('every turn is kept, written whole; delete forgets it here only', async () => {
    const r = rig();
    const id = await r.started();
    r.state.conversation = Array.from({ length: 150 }, (_, i) => [said(`q${i}`), reply(`a${i}`)]).flat();
    const t = await r.refresh(id);
    expect([t.messages.length, t.messages.at(-1).text, t.cursor, t.hasMore, t.taskList, t.agent]).toEqual([300, 'a149', null, false, null, 'claude']);
    expect(fs.readdirSync(r.dir).filter((f) => f.includes('.tmp'))).toEqual([]);
    const before = r.child.calls.length;
    expect(r.service.remove(id)).toEqual({ status: 200, body: { ok: true } });
    expect(r.service.remove(id).status).toBe(404);
    expect(r.child.calls.length).toBe(before); // nothing is asked of the CLI
  });

  test('one that is starting cannot be deleted or messaged', async () => {
    const r = rig();
    r.state.autoStart = false;
    const id = await r.started();
    expect(r.service.remove(id).status).toBe(409);
    expect((await r.service.send(id, { text: 'x', requestId: r.rid() })).status).toBe(409);
    r.service.shutdown();
  });
});

test.describe('#975 edge 14: messages in their own files', () => {
  const fileOf = (r, id) => path.join(r.dir, 'cloud-sessions', `${id}.json`);
  async function readOne() {
    const r = rig();
    const id = await r.started();
    r.state.conversation = [said('hi'), reply('the answer')];
    await r.refresh(id);
    return { r, id };
  }

  test('the list file holds no messages, and the folder is named like it', async () => {
    const { r, id } = await readOne();
    expect(r.stored(id)).not.toHaveProperty('messages');
    expect(r.stored(id)).toMatchObject({ count: 2, lastText: 'the answer' });
    expect(JSON.parse(fs.readFileSync(fileOf(r, id), 'utf8')).messages.map((m) => m.text)).toEqual(['hi', 'the answer']);
    expect(disk.messagesDirOf(path.join('a', 'cloud-sessions.test.json'))).toBe(path.join('a', 'cloud-sessions.test'));
  });

  test('a message file is written only when its messages changed', async () => {
    const { r, id } = await readOne();
    const old = new Date('2001-01-01T00:00:00Z');
    const touched = () => fs.statSync(fileOf(r, id)).mtimeMs !== old.getTime();
    fs.utimesSync(fileOf(r, id), old, old);
    // The same conversation, read again (the fake's timestamps are fixed).
    await r.refresh(id);
    expect(touched()).toBe(false);
    r.state.conversation.push(said('more'));
    await r.refresh(id);
    expect(touched()).toBe(true);
  });

  test('the list file is not written when nothing in it changed', async () => {
    const file = path.join(tmp('same'), 'cloud-sessions.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: [{ id: 'local-0000000000000001', title: 't' }] }));
    const store = disk.createStore(file, () => {});
    const list = store.all();
    const before = fs.readFileSync(file, 'utf8');
    expect(store.save()).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    list[0].title = 'u';
    store.save();
    expect(fs.readFileSync(file, 'utf8')).toContain('"u"');
  });

  test('a lost or broken message file is no messages, the list still answers, and the next read brings them back', async () => {
    const { r, id } = await readOne();
    for (const spoil of [() => fs.unlinkSync(fileOf(r, id)), () => fs.writeFileSync(fileOf(r, id), '{ broken')]) {
      spoil();
      expect((await r.service.transcript(id, false)).body.messages).toEqual([]);
      expect(r.one(id)).toMatchObject({ state: 'finished', lastText: 'the answer' });
      // No 16 s wait: a read that ran a moment ago does not stand for a file that is gone.
      expect((await r.service.transcript(id, true)).body.messages).toHaveLength(2);
    }
  });

  test('gone with its session; what no session owns is swept at load', async () => {
    const { r, id } = await readOne();
    const orphan = fileOf(r, 'local-ffffffffffffffff');
    const half = `${fileOf(r, id)}.tmp.123.abc`;
    const notOurs = path.join(r.dir, 'cloud-sessions', 'notes.json');
    for (const file of [orphan, half, notOurs]) fs.writeFileSync(file, 'x');
    const again = rig({ dir: r.dir });
    expect([orphan, half, notOurs, fileOf(r, id)].map((file) => fs.existsSync(file))).toEqual([false, false, true, true]);
    expect(again.service.remove(id).status).toBe(200);
    expect(fs.existsSync(fileOf(r, id))).toBe(false);
  });

  test('an evicted session takes its file along, and a save that fails puts it back', async () => {
    const dir = tmp('evict');
    const file = path.join(dir, 'cloud-sessions.json');
    const sessions = Array.from({ length: 100 }, (_, i) => ({ id: `local-${String(i).padStart(16, '0')}`, requestId: `r${i}`, project: 'one', repo: 'acme/one', title: 't', createdAt: i + 1, status: 'failed', sessionId: null, sends: [] }));
    fs.writeFileSync(file, JSON.stringify({ version: 1, sessions }));
    fs.mkdirSync(path.join(dir, 'cloud-sessions'));
    const victim = path.join(dir, 'cloud-sessions', `${sessions[0].id}.json`);
    fs.writeFileSync(victim, '{"messages":[]}');
    const r = rig({ dir });
    r.state.autoStart = false;
    const ids = () => r.service.overview().body.sessions.map((x) => x.id);
    expect(ids()).toHaveLength(100);
    fs.unlinkSync(file);
    fs.mkdirSync(file); // now no save can land
    expect(r.service.start({ project: 'one', prompt: 'p', requestId: r.rid() }).status).toBe(503);
    expect(ids()).toHaveLength(100);
    expect(ids()).toContain(sessions[0].id);
    expect(fs.existsSync(victim)).toBe(true);
    fs.rmdirSync(file);
    await r.started();
    expect(ids()).not.toContain(sessions[0].id);
    expect(fs.existsSync(victim)).toBe(false);
    r.service.shutdown();
  });

  test('what a cut run left in the clone root is swept, by exact name and never through a link', () => {
    const dir = tmp('sweep');
    const root = path.join(dir, 'cloud-clones');
    const elsewhere = path.join(dir, 'elsewhere');
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, 'keep.txt'), 'x');
    const folder = (name) => { fs.mkdirSync(path.join(root, name), { recursive: true }); fs.writeFileSync(path.join(root, name, 'f'), 'x'); };
    ['acme__one', 'acme__one.tmp-0a1b2c3d', 'acme__one.tmp-notes', 'other.tmp-0a1b2c3d'].forEach(folder);
    fs.writeFileSync(path.join(root, '.settings-local-0123456789abcdef.json'), '{}');
    fs.writeFileSync(path.join(root, '.settings-mine.json'), '{}');
    fs.symlinkSync(elsewhere, path.join(root, 'acme__two.tmp-deadbeef'), 'junction');
    rig({ dir });
    expect(fs.readdirSync(root).sort()).toEqual(['.settings-mine.json', 'acme__one', 'acme__one.tmp-notes', 'acme__two.tmp-deadbeef', 'other.tmp-0a1b2c3d']);
    expect(fs.existsSync(path.join(elsewhere, 'keep.txt'))).toBe(true);
  });
});

test.describe('#975 edge 15: the CLI is missing or says no', () => {
  test('its words are stripped of escapes, controls, paths and ids, and capped', () => {
    const msg = cliLib.cliMessage(`${ESC}[31mFailed${ESC}[0m\r\n\u0007at C:\\Program Files\\x\\y.js and /srv/private-folder/z for env_TESTdefault - see https://claude.ai/code ${'z'.repeat(400)}`);
    expect(msg).toContain('Failed at <path>');
    expect(msg).toContain('https://claude.ai/code');
    expect(msg).not.toMatch(/private-folder|Program|env_TEST|\u001b|\u0007/);
    expect(msg.length).toBe(200);
  });

  test('no CLI: the start fails and says so, a send was not sent, a read says why', async () => {
    let command = ['claude'];
    const r = rig({ deps: { command: () => command } });
    const id = await r.started();
    command = null;
    const failed = await r.started();
    expect(r.one(failed).stateReason).toBe('the claude CLI was not found on this server');
    expect((await r.service.send(id, { text: 'x', requestId: r.rid() })).body).toEqual({ error: 'the claude CLI was not found on this server', maybeSent: false });
    expect((await r.refresh(id)).session.stateReason).toBe('the claude CLI was not found on this server');
  });
});

test('#975 config: on only when enabled and valid; the invalid field is named once', () => {
  expect(svc.readCloudConfig(CONFIG)).toMatchObject({ enabled: true, model: 'sonnet' });
  expect(svc.readCloudConfig(undefined)).toEqual({ enabled: false, invalid: null });
  expect(svc.readCloudConfig({ ...CONFIG, enabled: 'true' })).toEqual({ enabled: false, invalid: null });
  const bad = [
    [{ model: 'so net' }, 'cloud.model'],
    [{ model: '--print' }, 'cloud.model'], // #533: the shared model-name check - never a flag
    [{ environments: { Default: 'abc' } }, 'cloud.environments["Default"]'],
    [{ projects: undefined }, 'cloud.projects'],
    [{ projects: [{ name: 'a', repo: '../x' }] }, 'cloud.projects[0].repo'],
    [{ projects: [{ name: 'a', repo: 'o/..' }] }, 'cloud.projects[0].repo'],
    [{ projects: [{ name: 'a', repo: 'o/r/s' }] }, 'cloud.projects[0].repo'],
    [{ projects: [{ name: 'a', repo: 'o/r', environment: 'nope' }] }, 'cloud.projects[0].environment'],
    [{ projects: [{ name: 'a', repo: 'o/r' }, { name: 'a', repo: 'o/s' }] }, 'cloud.projects[1].name'],
    [{ cloneRoot: 'relative' }, 'cloud.cloneRoot'],
    [{ claudeHome: 'relative' }, 'cloud.claudeHome'],
    [{ peers: 'Home' }, 'cloud.peers'],
    [{ peers: ['Home', 'Home'] }, 'cloud.peers'],
  ];
  for (const [patch, field] of bad) expect(svc.readCloudConfig({ ...CONFIG, ...patch }), field).toEqual({ enabled: false, invalid: field });
  const r = rig({ config: { ...CONFIG, model: 'so net' } });
  expect([r.service.overview().status, r.service.overview().status]).toEqual([404, 404]);
  expect(r.state.logs).toEqual(['[cloud] cloud sessions are off: config.json cloud.model is not valid']);
});

// ---- 16 and the routes ----------------------------------------------------------------------------

test.describe('#975 edge 16: the routes', () => {
  test.describe.configure({ timeout: 90000 }); // real git: seconds each, more on a loaded machine
  let server, ctx, anon, dir, g;
  const freeze = () => path.join(dir, 'freeze.json');
  const cloud = (enabled) => ({ enabled, environments: { Default: 'env_TESTsecret' }, projects: [{ name: 'one', repo: 'acme/one', environment: 'Default' }] });
  const gateway = {};
  const gatewayToken = scoped.mint(gateway, 'gateway', ['read']);

  test.beforeAll(async () => {
    g = remote();
    dir = tmp('server');
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ cloud: cloud(false) }));
    fs.writeFileSync(path.join(dir, 'scoped-tokens.json'), JSON.stringify(gateway));
    const port = await new Promise((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    });
    server = await startServer(dir, port, 'cloud', {
      WT_CLOUD_COMMAND: JSON.stringify([process.execPath, FAKE]), FAKE_CLOUD_DIR: dir,
      WT_CLOUD_PROJECTS_DIR: path.join(dir, 'projects'), WT_CLOUD_REMOTE_BASE: g.base,
      WT_USAGE_FREEZE_FILE: freeze(), WT_USAGE_FREEZE_STATE_FILE: path.join(dir, 'freeze-state.json'),
    });
    anon = await pwRequest.newContext({ baseURL: server.base });
    const login = await anon.post('/login', { form: { user: 'testuser', password: 'testpass:colon' }, maxRedirects: 0 });
    ctx = await pwRequest.newContext({ baseURL: server.base, extraHTTPHeaders: { Cookie: login.headers()['set-cookie'].split(';')[0] } });
    anon = await pwRequest.newContext({ baseURL: server.base });
  });
  test.afterAll(async () => {
    if (ctx) await ctx.dispose();
    if (anon) await anon.dispose();
    if (server) await server.stop();
  });

  const ID = 'local-0000000000000000';
  const ROUTES = [['get', '/api/cloud'], ['post', '/api/cloud/sessions'], ['post', `/api/cloud/sessions/${ID}/message`],
    ['get', `/api/cloud/sessions/${ID}/transcript`], ['patch', `/api/cloud/sessions/${ID}`], ['delete', `/api/cloud/sessions/${ID}`],
    ['post', `/api/cloud/sessions/${ID}/archive`], ['get', '/api/cloud?archived=1'], ['get', '/api/cloud?refresh=1']];

  test('not enabled: 404 everywhere and no capability', async () => {
    for (const [method, url] of ROUTES) {
      const r = await ctx[method](url, { data: method === 'post' || method === 'patch' ? {} : undefined });
      expect(r.status(), `${method} ${url}`).toBe(404);
      expect((await r.json()).error).toContain('not enabled');
    }
    const caps = (await (await ctx.get('/api/version')).json()).capabilities;
    expect(caps).not.toContain('cloud-sessions');
    expect(caps).not.toContain('cloud-archive');
  });

  test('a save through PUT /api/config keeps the cloud block, and GET serves no environment id', async () => {
    const file = path.join(dir, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), cloud: cloud(true) }));
    expect((await ctx.put('/api/config', { data: { serverName: 'x', cloud: { enabled: false } } })).status()).toBe(200);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).cloud).toEqual(cloud(true));
    const body = await (await ctx.get('/api/config')).text();
    expect(body).not.toContain('env_TESTsecret');
    expect(JSON.parse(body).cloud.environments).toEqual({ Default: '***' });
    expect((await (await ctx.get('/api/version')).json()).capabilities).toEqual(expect.arrayContaining(['cloud-sessions', 'cloud-archive']));
  });

  test('every route needs auth, and a scoped token is refused', async () => {
    const limited = await pwRequest.newContext({ baseURL: server.base, extraHTTPHeaders: { Authorization: `Bearer ${gatewayToken}` } });
    for (const [method, url] of ROUTES) {
      const data = method === 'post' || method === 'patch' ? {} : undefined;
      expect((await anon[method](url, { data })).status(), `${method} ${url}`).toBe(401);
      expect((await limited[method](url, { data })).status(), `${method} ${url}`).toBe(403);
    }
    await limited.dispose();
  });

  test('end to end: start, read, message, delete', async () => {
    const bodies = [];
    const json = async (r, status) => {
      const text = await r.text();
      bodies.push(text);
      expect(r.status(), text).toBe(status);
      return JSON.parse(text);
    };
    const first = { project: 'one', prompt: 'first prompt', requestId: 'start-1' };
    const { session } = await json(await ctx.post('/api/cloud/sessions', { data: first }), 202);
    expect(session).toMatchObject({ state: 'starting', project: 'one', environment: 'Default', url: null, title: 'first prompt' });
    expect(session.id).toMatch(/^local-[0-9a-f]{16}$/);
    expect(Object.keys(session).sort()).toEqual(['archived', 'createdAt', 'environment', 'favorite', 'favoriteAt', 'favoriteRank', 'id', 'lastChangeAt', 'lastText', 'project', 'readAt', 'readError', 'reading', 'state', 'stateReason', 'title', 'titleAt', 'url', 'waiting']);
    expect((await json(await ctx.post('/api/cloud/sessions', { data: first }), 200)).session.id).toBe(session.id);

    await expect.poll(async () => (await (await ctx.get('/api/cloud')).json()).sessions[0].state, { timeout: 30000 }).toBe('unknown');
    const list = await json(await ctx.get('/api/cloud'), 200);
    expect(list.projects).toEqual([{ name: 'one', environment: 'Default' }]);
    expect(list.environments).toEqual(['Default']);
    expect(list.sessions[0]).toMatchObject({ id: session.id, title: 'Fake title', url: 'https://claude.ai/code/session_TESTfakeCloudSession' });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'start-settings.json'), 'utf8'))).toEqual({ remote: { defaultEnvironmentId: 'env_TESTsecret' } });

    const url = `/api/cloud/sessions/${session.id}`;
    const read = await json(await ctx.get(`${url}/transcript?refresh=1`), 200);
    expect(read).toMatchObject({ agent: 'claude', cursor: null, hasMore: false, taskList: null });
    expect(read.messages.map((m) => m.text)).toEqual(['first prompt', 'first answer']);
    expect(read.session.state).toBe('finished');
    expect(fs.existsSync(JSON.parse(fs.readFileSync(path.join(dir, 'read-file.json'), 'utf8')))).toBe(false);

    const sent = await json(await ctx.post(`${url}/message`, { data: { text: 'and then?', requestId: 'm-1' } }), 200);
    expect(sent).toMatchObject({ ok: true, session: { state: 'running' } });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'send-text.json'), 'utf8'))).toBe('and then?');
    const auto = await json(await ctx.get(`${url}/transcript?refresh=auto`), 200);
    expect(auto.messages.map((m) => m.text)).toContain('second answer');

    fs.writeFileSync(freeze(), JSON.stringify({ since: new Date().toISOString(), reason: 'test' }));
    expect((await json(await ctx.post(`${url}/message`, { data: { text: 'x', requestId: 'm-2' } }), 409)).reason).toBe('usage-freeze');
    expect((await json(await ctx.post('/api/cloud/sessions', { data: { ...first, requestId: 'start-2' } }), 409)).reason).toBe('usage-freeze');
    fs.unlinkSync(freeze());

    const starred = (await json(await ctx.patch(url, { data: { favorite: true, title: ' My name ' } }), 200)).session;
    expect(starred).toMatchObject({ id: session.id, favorite: true, title: 'My name' });
    expect((await json(await ctx.get('/api/cloud'), 200)).sessions[0]).toMatchObject({ favorite: true, favoriteRank: starred.favoriteRank, title: 'My name' });
    expect((await json(await ctx.get('/api/cloud?sync=1'), 200)).sessions[0]).toMatchObject({ title: 'Fake title', name: { text: 'My name' }, star: { rank: starred.favoriteRank } });
    await json(await ctx.patch(url, { data: { title: '' } }), 400);

    // #1003 - archive (the fake CLI takes control requests only): hidden, still readable, no more messages.
    expect(await json(await ctx.post(`${url}/archive`), 200)).toMatchObject({ ok: true, session: { id: session.id, archived: true } });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'control-argv.json'), 'utf8'))).toEqual(cliLib.controlArgs());
    const after = await json(await ctx.get('/api/cloud?refresh=1'), 200);
    expect(after.sessions).toEqual([]);
    expect(after.archived).toEqual([{ id: session.id, url: 'https://claude.ai/code/session_TESTfakeCloudSession', at: expect.any(Number) }]);
    expect((await json(await ctx.get('/api/cloud?archived=1'), 200)).sessions).toMatchObject([{ id: session.id, archived: true }]);
    expect((await json(await ctx.get(`${url}/transcript`), 200)).session.archived).toBe(true);
    expect((await json(await ctx.post(`${url}/message`, { data: { text: 'x', requestId: 'm-3' } }), 409)).reason).toBe('archived');

    await json(await ctx.delete(url), 200);
    expect((await json(await ctx.get('/api/cloud'), 200))).toMatchObject({ sessions: [], archived: [] });
    for (const text of bodies) expect(text).not.toContain('env_TESTsecret');
    // Never a row of the session lists.
    expect(await (await ctx.get('/api/cluster/sessions')).text()).not.toContain('local-');
  });
});

// ---- #988: the same sessions on a second server -------------------------------------------------

/** Two services that name each other as peers, on one clock. `link.A`/`link.B` is how that side answers:
 *  'up', 'down', or a function (path, answer) => body. */
function pair(opts = {}) {
  const clock = fakeClock();
  const link = { A: 'up', B: 'up', asked: [] };
  const sides = {};
  const ask = (from) => async (name, p) => {
    link.asked.push(`${from} ${p}`);
    if (link[name] === 'down') throw new Error('Timeout');
    const { service } = sides[name];
    const m = /^\/api\/cloud\/sessions\/([^/]+)\/transcript$/.exec(p);
    const r = m ? await service.transcript(m[1], false) : p === '/api/cloud?sync=1' ? service.shared() : { status: 404 };
    if (typeof link[name] === 'function') return link[name](p, r.body && JSON.parse(JSON.stringify(r.body)));
    if (r.status !== 200) throw new Error(`it answered ${r.status}`);
    return JSON.parse(JSON.stringify(r.body));
  };
  for (const [me, other] of [['A', 'B'], ['B', 'A']]) {
    const skew = (opts.skew || {})[me] || 0; // #992 - how far this side's clock is from the other's
    sides[me] = rig({ clock: skew ? { ...clock, now: () => clock.now() + skew } : clock, sid: opts.sameCloudSession ? '' : me, background: opts.background, config: { ...CONFIG, peers: [other], ...(opts.config || {}) }, deps: { fetchPeer: ask(me) } });
  }
  const { A, B } = sides;
  const talk = (lines) => { A.state.conversation = lines; B.state.conversation = lines; };
  const fetched = () => link.asked.filter((x) => x.endsWith('/transcript')).length;
  const texts = async (side, id) => (await side.service.transcript(id, false)).body.messages.map((m) => m.text);
  const ids = (side) => side.service.overview().body.sessions.map((s) => s.id);
  return { clock, link, A, B, talk, fetched, texts, ids, both: async () => { await A.service.sync(); await B.service.sync(); } };
}
const T = (min) => Date.parse('2030-01-01T00:00:00Z') + min * MIN;

test.describe('#988: a second server holds the same cloud sessions', () => {
  test('started on either one: listed under the same id and readable on the other, also while the first is down', async () => {
    const p = pair();
    p.talk([said('hi', { at: T(0) }), reply('done', 'end_turn', { at: T(1) })]);
    for (const [me, other, name] of [[p.A, p.B, 'A'], [p.B, p.A, 'B']]) {
      const id = await me.started({ prompt: `from ${name}` });
      await me.refresh(id);
      await other.service.sync();
      expect(other.one(id)).toEqual({ ...me.one(id), copy: true });
      p.link[name] = 'down';
      expect(await p.texts(other, id)).toEqual(['hi', 'done']);
      // It reads the cloud itself, and answers for it.
      p.talk([said('hi', { at: T(0) }), reply('done', 'end_turn', { at: T(1) }), said('more', { at: T(2) }), reply(`more from ${name}`, 'end_turn', { at: T(3) })]);
      expect((await other.refresh(id)).messages.map((m) => m.text)).toEqual(['hi', 'done', 'more', `more from ${name}`]);
      expect((await other.service.send(id, { text: 'go on', requestId: other.rid() })).status).toBe(200);
      expect(other.sends()).toHaveLength(1);
      p.link[name] = 'up';
      await me.service.sync();
      expect(await p.texts(me, id)).toEqual(['hi', 'done', 'more', `more from ${name}`]);
      expect(me.one(id).state, 'a message sent through the other one').toBe('running');
      expect(me.one(id).copy).toBeUndefined();
      p.talk([said('hi', { at: T(0) }), reply('done', 'end_turn', { at: T(1) })]);
    }
    expect(p.ids(p.A).sort()).toEqual(p.ids(p.B).sort());
  });

  test('nothing private crosses: no prompt, no repository, no environment id', async () => {
    const p = pair();
    await p.A.started({ prompt: 'the first line\nthe secret line' });
    const text = JSON.stringify(p.A.service.shared().body);
    for (const no of ['secret line', 'acme/one', 'env_TEST']) expect(text).not.toContain(no);
  });

  test('one that is starting, or was never created, is not copied', async () => {
    const p = pair();
    p.A.state.autoStart = false;
    await p.A.started();
    expect(p.A.service.shared().body.sessions).toEqual([]);
  });

  test('what is held already is not fetched again, and two servers never rewrite each other for ever', async () => {
    const p = pair();
    const id = await p.A.started();
    p.A.state.conversation = [said('hi', { at: T(0) }), reply('a', 'end_turn', { at: T(1) })];
    await p.A.refresh(id);
    await p.B.service.sync();
    // Each side now has turns the other has not, read at the same moment.
    p.A.state.conversation = [said('only A', { at: T(5) }), reply('x', 'end_turn', { at: T(6) })];
    p.B.state.conversation = [said('only B', { at: T(7) }), reply('y', 'end_turn', { at: T(8) })];
    p.clock.advance(MIN);
    await Promise.all([p.A.service.transcript(id, true), p.B.service.transcript(id, true)]);
    for (let i = 0; i < 5; i++) { await Promise.all([p.A.service.sync(), p.B.service.sync()]); p.clock.advance(MIN); }
    const settled = p.fetched();
    const files = [p.A, p.B].map((s) => fs.readFileSync(path.join(s.dir, 'cloud-sessions', `${id}.json`), 'utf8'));
    for (const f of files) for (const t of ['only A', 'only B', '"hi"']) expect(f).toContain(t);
    for (let i = 0; i < 10; i++) { await Promise.all([p.A.service.sync(), p.B.service.sync()]); p.clock.advance(MIN); }
    expect(p.fetched()).toBe(settled);
    expect([p.A, p.B].map((s) => fs.readFileSync(path.join(s.dir, 'cloud-sessions', `${id}.json`), 'utf8'))).toEqual(files);
  });

  test('a shorter, older or empty copy changes nothing here', async () => {
    const p = pair();
    p.talk([said('hi', { at: T(0) }), reply('one', 'end_turn', { at: T(1) }), said('two', { at: T(2) }), reply('three', 'end_turn', { at: T(3) })]);
    const id = await p.A.started();
    await p.A.refresh(id);
    const all = ['hi', 'one', 'two', 'three'];
    const before = p.A.one(id);
    let n = 0;
    for (const cut of [(m) => m.slice(0, 1), (m) => m.slice(2), () => []]) {
      await p.B.service.sync();
      // B's own copy is fine: what arrives is cut on the way, under a revision never seen.
      p.link.B = (url, body) => {
        if (url.endsWith('/transcript')) return { ...body, messages: cut(body.messages) };
        n += 1;
        return { ...body, sessions: body.sessions.map((s) => ({ ...s, revision: String(n).padStart(16, '0') })) };
      };
      await p.A.service.sync();
      expect(await p.texts(p.A, id)).toEqual(all);
      expect(p.A.one(id)).toEqual(before);
    }
    expect(p.fetched()).toBeGreaterThan(3);
    // A copy that stays different (a peer that copies nothing from here) is fetched once, not every minute.
    const one = (await p.B.service.transcript(id, false)).body.messages.slice(0, 1);
    p.link.B = (url, body) => (url.endsWith('/transcript') ? { ...body, messages: one }
      : { ...body, sessions: body.sessions.map((s) => ({ ...s, revision: disk.revisionOf(one) })) });
    const asked = p.fetched();
    for (let i = 0; i < 5; i++) await p.A.service.sync();
    expect(p.fetched()).toBe(asked + 1);
  });

  test('a copy read later wins; a tool output only one side has is kept', () => {
    const turn = (text, ts, uses = []) => ({ role: 'assistant', text, ts, toolUses: uses });
    const ours = [turn('a', '1'), turn('b', '2', [{ id: 't', name: 'Bash', result: 'out' }])];
    const theirs = [turn('a', '1'), turn('b', '2', [{ id: 't', name: 'Bash' }]), turn('c', '3')];
    expect(conv.mergeCopies(ours, theirs, true)).toEqual([...ours, turn('c', '3')]);
    expect(conv.mergeCopies(ours, theirs, false)).toEqual([...ours, turn('c', '3')]);
    expect(conv.mergeCopies(theirs, ours, false)).toEqual([...ours, turn('c', '3')]); // the output is news
    expect(conv.mergeCopies(ours, ours.slice(0, 1), false)).toBe(ours);
    expect(conv.mergeCopies(ours, [], true)).toBe(ours);
  });

  test('a peer that is down, refuses, answers rubbish or is an older version: nothing is lost, said once', async () => {
    const p = pair();
    p.talk([said('hi'), reply('done')]);
    const id = await p.A.started();
    await p.A.refresh(id);
    await p.B.service.sync();
    const file = fs.readFileSync(p.B.file, 'utf8');
    const refuse = () => { throw new Error('it answered 401'); };
    for (const how of ['down', refuse, () => null, () => ({ sync: 1 }), () => ({ projects: [], environments: [], sessions: [] }), () => ({ sync: 1, sessions: [], removed: [] })]) {
      p.link.A = how;
      p.B.state.logs.length = 0;
      for (let i = 0; i < 3; i++) await p.B.service.sync();
      expect(fs.readFileSync(p.B.file, 'utf8')).toBe(file);
      expect(p.ids(p.B)).toEqual([id]);
      expect(p.B.state.logs.length).toBeLessThanOrEqual(1);
    }
    p.link.A = 'up';
    p.B.state.logs.length = 0;
    await p.B.service.sync();
    expect(p.B.state.logs).toEqual([]);
  });

  test('both down: each goes on with its own', async () => {
    const p = pair();
    const a = await p.A.started();
    const b = await p.B.started();
    p.link.A = 'down'; p.link.B = 'down';
    await p.both();
    expect([p.ids(p.A), p.ids(p.B)]).toEqual([[a], [b]]);
  });

  test('a slow peer is asked once at a time', async () => {
    const p = pair();
    let open;
    p.link.A = (url, body) => new Promise((r) => { open = () => r(body); });
    const first = p.B.service.sync();
    await flush();
    const second = p.B.service.sync();
    await flush();
    expect(p.link.asked).toHaveLength(1);
    open();
    await Promise.all([first, second]);
  });

  test('removed on one while the other is down: gone on both, and never back', async () => {
    const p = pair();
    p.talk([said('hi'), reply('done')]);
    const id = await p.A.started();
    await p.A.refresh(id);
    await p.B.service.sync();
    p.link.A = 'down';
    expect(p.B.service.remove(id).status).toBe(200);
    await p.B.service.sync();
    p.link.A = 'up';
    // B meets A's list, which still has it, before A has heard.
    await p.B.service.sync();
    expect(p.ids(p.B)).toEqual([]);
    expect(p.B.service.overview().body.removed).toEqual([id]);
    await p.A.service.sync();
    expect(p.ids(p.A)).toEqual([]);
    expect(fs.existsSync(path.join(p.A.dir, 'cloud-sessions', `${id}.json`))).toBe(false);
    // Also after both start again.
    const again = rig({ dir: p.B.dir, clock: p.clock, deps: { fetchPeer: async () => JSON.parse(JSON.stringify({ ...p.A.service.shared().body, removed: [], sessions: [{ id, sessionId: 'session_TESTA1', project: 'one', createdAt: 1 }] })) }, config: { ...CONFIG, peers: ['A'] } });
    await again.service.sync();
    expect(p.ids(again)).toEqual([]);
  });

  test('removed here while its messages are on the way: it stays removed', async () => {
    const p = pair();
    p.talk([said('hi'), reply('done')]);
    const id = await p.A.started();
    await p.B.service.sync();
    await p.A.refresh(id);
    p.link.A = (url, body) => { if (url.endsWith('/transcript')) p.B.service.remove(id); return body; };
    await p.B.service.sync();
    expect(p.ids(p.B)).toEqual([]);
    expect(fs.existsSync(path.join(p.B.dir, 'cloud-sessions', `${id}.json`))).toBe(false);
  });

  test('one cloud session known to both under different ids: one row each, merged, removed together', async () => {
    const p = pair({ sameCloudSession: true });
    const a = await p.A.started();
    const b = await p.B.started();
    p.A.state.conversation = [said('hi', { at: T(0) }), reply('one', 'end_turn', { at: T(1) })];
    await p.A.refresh(a);
    await p.both();
    expect([p.ids(p.A), p.ids(p.B)]).toEqual([[a], [b]]);
    expect(await p.texts(p.B, b)).toEqual(['hi', 'one']);
    p.A.service.remove(a);
    await p.both();
    expect([p.ids(p.A), p.ids(p.B)]).toEqual([[], []]);
  });

  test('a repeat through the other server is answered, never sent or started again', async () => {
    const p = pair();
    const start = { project: 'one', prompt: 'x', requestId: 'start-1' };
    p.A.service.start(start);
    await flush();
    const [id] = p.ids(p.A);
    await p.A.service.send(id, { text: 'yes', requestId: 'm-ok' });
    p.A.state.onSend = () => ({ out: 'garbage' });
    expect((await p.A.service.send(id, { text: 'maybe', requestId: 'm-maybe' })).body.maybeSent).toBe(true);
    p.A.state.onSend = () => 'hang';
    p.A.service.send(id, { text: 'going', requestId: 'm-going' });
    await flush();
    await p.B.service.sync();
    expect((await p.B.service.send(id, { text: 'yes', requestId: 'm-ok' })).status).toBe(200);
    for (const requestId of ['m-maybe', 'm-going']) {
      const r = await p.B.service.send(id, { text: 'again', requestId });
      expect([r.status, r.body.maybeSent], requestId).toEqual([502, true]);
    }
    expect(p.B.service.start(start)).toMatchObject({ status: 200, body: { session: { id } } });
    expect([p.B.sends().length, p.B.state.terms.length]).toEqual([0, 0]);
  });

  test('more messages and removals than are kept: the latest stay on both, and nothing rotates', async () => {
    const p = pair();
    const id = await p.A.started();
    for (let i = 1; i <= 20; i++) { p.clock.advance(1000); await p.A.service.send(id, { text: `t${i}`, requestId: `m${i}` }); }
    await p.both();
    p.clock.advance(1000);
    await p.A.service.send(id, { text: 't21', requestId: 'm21' });
    const kept = (s) => s.stored(id).sends.map((x) => x.requestId);
    const files = () => [p.A, p.B].map((s) => fs.readFileSync(s.file, 'utf8'));
    for (let i = 0; i < 3; i++) await Promise.all([p.A.service.sync(), p.B.service.sync()]);
    const settled = files();
    for (let i = 0; i < 5; i++) await Promise.all([p.A.service.sync(), p.B.service.sync()]);
    expect(files()).toEqual(settled);
    const want = Array.from({ length: 20 }, (_, i) => `m${i + 2}`);
    expect([kept(p.A), kept(p.B)]).toEqual([want, want]);

    const store = disk.createStore(path.join(tmp('marks'), 'c.json'), () => {});
    store.all();
    for (let i = 1; i <= 301; i++) store.mark({ id: `local-${String(i).padStart(16, '0')}`, at: i });
    store.mark({ id: `local-${'1'.padStart(16, '0')}`, at: 1 }); // the peer still has the oldest
    expect(store.isRemoved({ id: `local-${'301'.padStart(16, '0')}` })).toBe(true);
    expect(store.isRemoved({ id: `local-${'1'.padStart(16, '0')}` })).toBe(false);
  });

  test('a message sent through the copy after a quiet day: the one that started it reads again', async () => {
    const p = pair();
    p.talk([said('hi', { at: T(0) }), reply('done', 'end_turn', { at: T(1) })]);
    const id = await p.A.started();
    await p.A.refresh(id);
    p.clock.advance(25 * 60 * MIN);
    await p.both();
    await p.B.service.send(id, { text: 'one more thing', requestId: 'late' });
    await p.A.service.sync();
    const before = p.A.reads().length;
    p.clock.advance(6 * MIN);
    await Promise.all(p.A.service.tick());
    expect(p.A.reads().length).toBe(before + 1);
  });

  test('a peer whose clock runs ahead never undoes a newer read', async () => {
    const p = pair();
    p.talk([said('hi', { at: T(0) }), reply('done', 'end_turn', { at: T(1) })]);
    const id = await p.A.started();
    await p.A.refresh(id);
    const before = p.A.one(id);
    p.link.B = (url, body) => (body.sessions ? { ...body, sessions: body.sessions.map((s) => ({ ...s, readAt: p.clock.now() + 5 * MIN, ended: false })) } : body);
    await p.B.service.sync();
    for (let i = 0; i < 3; i++) { await p.A.service.sync(); p.clock.advance(MIN); }
    expect(p.A.one(id)).toEqual(before);
  });

  test('three servers: a copy that came by way of a third is still the first one\'s to read', async () => {
    const clock = fakeClock();
    const s = { id: 'local-00000000000000aa', sessionId: 'session_X1', project: 'one', title: 'ok', createdAt: 5, revision: disk.revisionOf([]) };
    let aAnswers = false;
    const b = rig({ clock, config: { ...CONFIG, peers: ['C', 'A'] }, deps: { fetchPeer: async (name) => {
      if (name === 'A' && !aAnswers) throw new Error('Timeout');
      return { sync: 1, removed: [], sessions: [{ ...s, from: name === 'C' ? 'A' : null, lastChangeAt: clock.now() }] };
    } } });
    await b.service.sync();
    aAnswers = true;
    await b.service.sync();
    clock.advance(6 * MIN);
    expect(b.one(s.id).copy).toBe(true);
    expect(b.service.tick()).toEqual([]);
  });

  test('one background reader: the copy waits, takes over after 10 silent minutes, and steps back', async () => {
    const p = pair({ background: true });
    p.talk([said('hi', { at: T(0) }), toolUse()]);
    const minutes = async (n) => { for (let i = 0; i < n; i++) { p.clock.advance(MIN); await flush(); await flush(); } };
    const count = () => [p.A.reads().length, p.B.reads().length];
    await p.A.started();
    await minutes(12);
    expect(count()[0]).toBeGreaterThan(0);
    expect(count()[1]).toBe(0);
    p.link.A = 'down';
    await minutes(8);
    expect(count()[1], 'not yet').toBe(0);
    // One answer in between starts the ten minutes again: a peer that comes and goes does not flap.
    p.link.A = 'up'; await minutes(1); p.link.A = 'down';
    await minutes(8);
    expect(count()[1], 'still not').toBe(0);
    await minutes(12);
    const taken = count()[1];
    expect(taken).toBeGreaterThan(0);
    p.link.A = 'up';
    await minutes(3);
    const back = count()[1];
    await minutes(40);
    expect(count()[1]).toBe(back);
    p.A.service.shutdown(); p.B.service.shutdown();
  });

  test('the first one answers but cannot read it (another account): the copy is read here, and both have it', async () => {
    const p = pair({ background: true });
    const minutes = async (n) => { for (let i = 0; i < n; i++) { p.clock.advance(MIN); await flush(); await flush(); } };
    p.talk([said('hi', { at: T(0) }), toolUse()]);
    p.A.state.onRead = () => ({ err: 'not your session', code: 1 });
    const id = await p.A.started();
    await minutes(14);
    expect(p.B.reads().length).toBeGreaterThan(0);
    expect(await p.texts(p.A, id)).toEqual(['hi', '']);
    p.A.service.shutdown(); p.B.service.shutdown();
  });

  test('a server that lost its list gets it back, and reads it again itself', async () => {
    const p = pair();
    p.talk([said('hi'), toolUse()]);
    const id = await p.A.started();
    await p.A.refresh(id);
    await p.B.service.sync();
    const fresh = rig({ clock: p.clock, config: { ...CONFIG, peers: ['B'] }, deps: { fetchPeer: async (n, url) => JSON.parse(JSON.stringify((url.includes('sync') ? p.B.service.shared() : await p.B.service.transcript(id, false)).body)) } });
    await fresh.service.sync();
    expect(await p.texts(fresh, id)).toEqual(['hi', '']);
    fresh.state.conversation = [said('hi'), toolUse()];
    fresh.clock.advance(6 * MIN);
    await Promise.all(fresh.service.tick());
    expect(fresh.reads()).toHaveLength(1);
  });

  test('a session of a project not set up here is listed and shown, and a read says why it cannot', async () => {
    const p = pair();
    p.talk([said('hi'), reply('done')]);
    p.B.state.config = { ...CONFIG, projects: [CONFIG.projects[1]], peers: ['A'] };
    const id = await p.A.started();
    await p.A.refresh(id);
    await p.B.service.sync();
    const r = await p.B.refresh(id);
    expect(r.messages.map((m) => m.text)).toEqual(['hi', 'done']);
    expect(r.session.readError).toContain('not set up on this server');
    expect(p.B.reads()).toHaveLength(0);
  });

  test('a peer\'s answer is checked field by field', async () => {
    const p = pair();
    const good = { id: 'local-00000000000000aa', sessionId: 'session_X1', project: 'one', title: 'ok', createdAt: 5, revision: 'a'.repeat(16) };
    p.link.A = (url) => (url.endsWith('/transcript') ? { messages: [{ role: 'user', text: 'x' }, null] } : { sync: 1,
      removed: [{ id: '../x' }, null, 5],
      sessions: [good, { ...good, id: '../../config' }, { ...good, id: 'local-00000000000000ab', sessionId: '--help' }, null, { ...good, id: 'local-00000000000000ac', sessionId: 'session_X2', createdAt: 'x' }] });
    await p.B.service.sync();
    expect(p.B.service.overview().body.sessions).toMatchObject([{ id: good.id, title: 'ok', state: 'unknown' }]);
    expect(p.B.state.logs.join()).toContain('not usable');
    expect((await p.B.service.transcript(good.id, false)).body.messages).toEqual([]);
  });

  test('a full list takes no copy, and drops none of its own for one', async () => {
    const p = pair();
    const id = await p.A.started();
    const own = Array.from({ length: svc.MAX_SESSIONS }, (_, i) => ({ id: `local-${String(i).padStart(16, '0')}`, status: 'failed', createdAt: i, sends: [], project: 'one', title: 't' }));
    const file = path.join(tmp('full'), 'cloud-sessions.json');
    fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: own }));
    const full = rig({ dir: path.dirname(file), clock: p.clock, config: { ...CONFIG, peers: ['A'] }, deps: { fetchPeer: async () => JSON.parse(JSON.stringify(p.A.service.shared().body)) } });
    await full.service.sync();
    expect(p.ids(full)).toHaveLength(svc.MAX_SESSIONS);
    expect(p.ids(full)).not.toContain(id);
    expect(full.state.logs.join()).toContain('full');
    // And a copy that could not be read is never dropped for a new one: it may be running where it was started.
    const copies = own.map((r, i) => ({ ...r, status: 'created', sessionId: `session_C${i}`, from: 'A', readError: 'x' }));
    fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: copies }));
    const busy = rig({ dir: path.dirname(file), clock: p.clock });
    expect(busy.service.start({ project: 'one', prompt: 'x', requestId: 'r' }).status).toBe(429);
  });
});

test.describe('#988: the cloud calls on a login of their own', () => {
  test('every call runs on cloud.claudeHome, and the transcript is looked for there', async () => {
    const home = tmp('home');
    fs.writeFileSync(path.join(home, '.credentials.json'), '{}');
    const r = rig({ config: { ...CONFIG, claudeHome: home } });
    r.state.onRead = () => {
      const id = crypto.randomUUID();
      fs.mkdirSync(path.join(home, 'projects', 'p'), { recursive: true });
      fs.writeFileSync(path.join(home, 'projects', 'p', `${id}.jsonl`), teleported([said('hi'), reply('done')]));
      return { out: `${JSON.stringify({ session_id: id, total_cost_usd: 0, num_turns: 0 })}\n` };
    };
    const id = await r.started();
    expect((await r.refresh(id)).messages.map((m) => m.text)).toEqual(['hi', 'done']);
    await r.service.send(id, { text: 'x', requestId: r.rid() });
    for (const env of [r.state.terms[0].opts.env, r.reads()[0].opts.env, r.sends()[0].opts.env]) expect(env.CLAUDE_CONFIG_DIR).toBe(home);
    expect(fs.readdirSync(path.join(home, 'projects', 'p'))).toEqual([]);
  });

  test('without it, no folder is named: the machine\'s own login', async () => {
    const r = rig();
    await r.started();
    expect(r.state.terms[0].opts.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  test('a folder with no login: nothing is run, and every answer says why', async () => {
    test.skip(process.platform === 'darwin', 'the login is in the keychain there');
    const r = rig();
    const id = await r.started();
    r.state.config = { ...CONFIG, claudeHome: tmp('empty') };
    expect((await r.refresh(id)).session.readError).toContain('holds no login');
    expect((await r.service.send(id, { text: 'x', requestId: r.rid() })).body).toMatchObject({ maybeSent: false, error: expect.stringContaining('holds no login') });
    const failed = await r.started();
    expect(r.one(failed)).toMatchObject({ state: 'failed', stateReason: expect.stringContaining('holds no login') });
    expect([r.reads().length, r.sends().length, r.state.terms.length]).toEqual([0, 0, 1]);
  });

  test('a PATHEXT without .EXE is completed, or the CLI finds no git and does not know the repository', () => {
    test.skip(process.platform !== 'win32', 'Windows only');
    expect(cloneLib.childEnv({ PATHEXT: '.CPL' }, 'C:\\x').PATHEXT).toBe('.COM;.EXE;.BAT;.CMD;.CPL');
    expect(cloneLib.childEnv({ PathExt: '.COM;.EXE' }, 'C:\\x')).toMatchObject({ PathExt: '.COM;.EXE' });
    expect(cloneLib.childEnv({}, 'C:\\x').PATHEXT).toContain('.EXE');
  });
});

test('#988 two real servers: what one started, the other lists and reads after the first is stopped', async () => {
  test.setTimeout(120000);
  const g = remote();
  const ports = await Promise.all([0, 1].map(() => new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const port = s.address().port; setTimeout(() => s.close(() => resolve(port)), 50); });
  })));
  const names = ['One', 'Two'];
  const token = names.map(() => crypto.randomBytes(32).toString('hex'));
  const servers = await Promise.all(names.map((name, i) => {
    const dir = tmp(`peer-${name}`);
    const other = 1 - i;
    const url = `http://127.0.0.1:${ports[other]}`;
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ serverName: name, publicUrl: `http://127.0.0.1:${ports[i]}`,
      cluster: [{ name: names[other], url }],
      cloud: { enabled: true, projects: [{ name: 'one', repo: 'acme/one' }], peers: [names[other]] } }));
    fs.writeFileSync(path.join(dir, 'api-tokens.json'), JSON.stringify({ [token[i]]: { name: 'peer', created: Date.now(), expires: Date.now() + 1e9 } }));
    fs.writeFileSync(path.join(dir, 'cluster-tokens.json'), JSON.stringify({ [url]: { token: token[other], name: names[other], authenticated: Date.now() } }));
    return startServer(dir, ports[i], `peer${i}`, {
      WT_CLOUD_COMMAND: JSON.stringify([process.execPath, FAKE]), FAKE_CLOUD_DIR: dir, WT_CLOUD_SYNC_MS: '300',
      WT_CLOUD_PROJECTS_DIR: path.join(dir, 'projects'), WT_CLOUD_REMOTE_BASE: g.base,
      WT_USAGE_FREEZE_FILE: path.join(dir, 'freeze.json'), WT_USAGE_FREEZE_STATE_FILE: path.join(dir, 'freeze-state.json'),
    });
  }));
  const [one, two] = await Promise.all(servers.map((s, i) => pwRequest.newContext({ baseURL: s.base, extraHTTPHeaders: { Authorization: `Bearer ${token[i]}` } })));
  try {
    const { session } = await (await one.post('/api/cloud/sessions', { data: { project: 'one', prompt: 'first prompt', requestId: 's-1' } })).json();
    const list = async () => (await (await two.get('/api/cloud')).json()).sessions.map((s) => [s.id, s.copy, s.title]);
    await expect.poll(list, { timeout: 30000 }).toEqual([[session.id, true, 'Fake title']]);
    await one.get(`/api/cloud/sessions/${session.id}/transcript?refresh=1`);
    const saved = async () => (await (await two.get(`/api/cloud/sessions/${session.id}/transcript`)).json()).messages.map((m) => m.text);
    await expect.poll(saved, { timeout: 10000 }).toEqual(['first prompt', 'first answer']);
    await servers[0].stop();
    expect(await saved()).toEqual(['first prompt', 'first answer']);
    expect((await two.post(`/api/cloud/sessions/${session.id}/message`, { data: { text: 'and then?', requestId: 'm-1' } })).status()).toBe(200);
    const read = await (await two.get(`/api/cloud/sessions/${session.id}/transcript?refresh=1`)).json();
    expect(read.messages.map((m) => m.text)).toContain('second answer');
  } finally {
    await Promise.all([one.dispose(), two.dispose(), ...servers.map((s) => s.stop())]);
  }
});

// ---- #991: a session that waits for the user ------------------------------------------------------

test.describe('#991: a cloud session that waits for the user', () => {
  const STAND_IN = '[Tool call result not in this copy: it was not sent]';
  const call = (id, name, input = {}, { mid = 'm1', at = T(0) } = {}) => line('assistant', [{ type: 'tool_use', id, name, input }], { at, id: mid, stop_reason: 'tool_use' });
  const result = (id, content = 'ok') => line('user', [{ type: 'tool_result', tool_use_id: id, content }]);
  const standIn = (id) => result(id, STAND_IN);
  const queued = (prompt) => JSON.stringify({ type: 'attachment', timestamp: new Date(T(0)).toISOString(), attachment: { type: 'queued_command', commandMode: 'prompt', prompt } });
  const QUESTIONS = [{ question: 'Which fruit?', header: 'Fruit', multiSelect: false, options: [{ label: 'Apple', description: 'red' }, { label: 'Pear', description: 'green' }] }];
  const ask = (o, id = 'q1') => call(id, 'AskUserQuestion', { questions: QUESTIONS }, o);
  const asking = [said('pick', { at: T(0) }), ask(), standIn('q1')];
  const QUESTION = { kind: 'question', id: 'q1', questions: QUESTIONS };
  const waitingOf = (lines, now = T(10)) => conv.readConversation(teleported(lines, true), now).waiting;

  /** A rig whose alerts land in `told`; `fail` makes the next ones not go out. */
  function alerting(opts = {}) {
    const told = opts.told || [];
    const mode = { fail: false, gate: null };
    const alert = async (a) => {
      told.push(a);
      const failed = mode.fail || (mode.failOver && a.over);
      if (mode.gate) await mode.gate;
      return { ok: !failed };
    };
    const r = rig({ ...opts, deps: { alert, ...(opts.deps || {}) } });
    const read = async (id, lines) => { r.state.conversation = lines; const body = await r.refresh(id); await flush(); return body; };
    return { ...r, told, mode, read };
  }
  const brief = (told) => told.map((a) => [a.key.split('|').pop(), a.over, a.message]);

  test('the stand-in is never a result, and a queued message answers nothing', () => {
    const got = conv.readConversation(teleported([...asking, queued('Pear')], true), T(10));
    expect(got.messages.find((t) => t.toolUses.length).toolUses[0]).not.toHaveProperty('result');
    expect(got.waiting).toEqual(QUESTION);
    expect(got.ended).toBe(false);
    expect(waitingOf([...asking, JSON.stringify({ type: 'system' })])).toEqual(QUESTION);
  });

  test('a stand-in saved before is dropped when the file is read', () => {
    const dir = tmp('standin');
    const msgs = disk.createMessageStore(path.join(dir, 'cloud-sessions.json'), () => {});
    const id = 'local-00000000000000aa';
    const turn = { role: 'assistant', text: '', ts: null, toolUses: [{ id: 'q1', name: 'AskUserQuestion', result: STAND_IN }, { id: 'r1', name: 'Bash', result: 'real' }] };
    msgs.write(id, [turn]);
    expect(msgs.read(id)[0].toolUses).toEqual([{ id: 'q1', name: 'AskUserQuestion' }, { id: 'r1', name: 'Bash', result: 'real' }]);
  });

  test('an older peer\'s stand-in is dropped, and its revision is fetched once', async () => {
    const p = pair();
    const id = await p.A.started();
    p.A.state.conversation = asking;
    await p.A.refresh(id);
    const old = [{ role: 'assistant', text: '', ts: new Date(T(0)).toISOString(), toolUses: [{ id: 'q1', name: 'AskUserQuestion', result: STAND_IN }] }];
    p.link.A = (pathname, body) => {
      if (pathname.endsWith('/transcript')) return { ...body, messages: old };
      for (const s of body.sessions) { s.revision = disk.revisionOf(old); delete s.waiting; }
      return body;
    };
    await p.B.service.sync();
    await p.B.service.sync();
    expect((await p.B.service.transcript(id, false)).body.messages[0].toolUses).toEqual([{ id: 'q1', name: 'AskUserQuestion' }]);
    expect(p.fetched()).toBe(1);
  });

  test('an older peer\'s newer copy never puts its stand-in over an output we hold', async () => {
    const p = pair();
    const id = await p.A.started();
    p.A.state.conversation = [said('pick', { at: T(0) }), ask(), result('q1', 'Apple')];
    await p.A.refresh(id);
    await p.B.service.sync();
    const mine = (await p.B.service.transcript(id, false)).body.messages;
    const theirs = mine.map((t) => ({ ...t, toolUses: t.toolUses.map((u) => ({ ...u, result: STAND_IN })) }));
    p.clock.advance(MIN);
    await p.A.refresh(id);
    p.link.A = (pathname, body) => {
      if (pathname.endsWith('/transcript')) return { ...body, messages: theirs };
      for (const x of body.sessions) x.revision = disk.revisionOf(theirs);
      return body;
    };
    await p.B.service.sync();
    expect((await p.B.service.transcript(id, false)).body.messages.find((t) => t.toolUses.length).toolUses[0].result).toBe('Apple');
  });

  test('every call of the last message counts; a sibling\'s result closes only its own', () => {
    const two = [ask(), call('a1', 'mcp__x__send', {}), result('a1')];
    expect(waitingOf(two)).toEqual(QUESTION);
    expect(waitingOf([call('a1', 'mcp__x__send'), ask(), standIn('a1'), standIn('q1')])).toEqual(QUESTION);
    expect(waitingOf([call('a1', 'mcp__x__send'), call('b1', 'Read'), result('b1')])).toEqual({ kind: 'approval', id: 'a1', tool: 'mcp__x__send' });
  });

  test('a call is closed by its result, a later message, a prompt or an interrupt, not by the fake answer', () => {
    const open = [ask(), standIn('q1')];
    expect(waitingOf([...open, result('q1', 'Apple')])).toBeNull();
    expect(waitingOf([...open, line('assistant', [{ type: 'text', text: 'on we go' }], { id: 'm2', stop_reason: 'end_turn' })])).toBeNull();
    expect(waitingOf([...open, said('never mind')])).toBeNull();
    expect(waitingOf([...open, said('[Request interrupted by user for tool use]')])).toBeNull();
    expect(waitingOf([...open, said('<system-reminder>a note</system-reminder>', { meta: true })])).toEqual(QUESTION);
    // The fake answer that is not the last turn line, so nothing cut it.
    expect(waitingOf([...open, FAKE_ANSWER, said('a note', { meta: true })])).toEqual(QUESTION);
  });

  test('the question comes from the call itself, capped; a broken one is no card', () => {
    const long = 'x'.repeat(3000);
    const many = Array.from({ length: 6 }, (_, i) => ({ question: `${i}${long}`, header: long, multiSelect: true,
      options: Array.from({ length: 10 }, () => ({ label: long, description: long })) }));
    const got = waitingOf([call('q1', 'AskUserQuestion', { questions: many })]);
    expect(got.questions).toHaveLength(4);
    const [q] = got.questions;
    expect([q.question.length, q.header.length, q.options.length, q.options[0].label.length, q.options[0].description.length, q.multiSelect])
      .toEqual([500, 100, 8, 200, 500, true]);
    for (const input of [{}, { questions: 'no' }, { questions: [] }, { questions: [null] }, { questions: [{ question: 'q', options: [null] }] },
      { questions: [{ question: 5, options: [] }] }]) {
      expect(waitingOf([call('q1', 'AskUserQuestion', input)]), JSON.stringify(input)).toBeNull();
    }
  });

  test('a possible approval: only a connector call, from 3 minutes on, and a question comes first', () => {
    const mcp = [call('a1', 'mcp__mail__send', {}, { at: T(0) }), standIn('a1')];
    const approval = { kind: 'approval', id: 'a1', tool: 'mcp__mail__send' };
    expect(conv.readConversation(teleported(mcp), T(3) - 1)).toMatchObject({ waiting: null, young: true });
    expect(conv.readConversation(teleported(mcp), T(3))).toMatchObject({ waiting: approval, young: false });
    for (const name of ['Bash', 'Agent', 'Read']) {
      expect(conv.readConversation(teleported([call('b1', name)]), T(60)), name).toMatchObject({ waiting: null, young: false });
      expect(conv.readConversation(teleported([call('b1', name)]), T(1)), `young ${name}`).toMatchObject({ waiting: null, young: false });
    }
    expect(waitingOf([call('a1', 'mcp__mail__send'), ask(), standIn('q1')])).toEqual(QUESTION);
  });

  test('state waiting beats a sent message and a failed read, and a good read with nothing open clears it', async () => {
    const r = alerting();
    const id = await r.started();
    const body = await r.read(id, asking);
    expect(body.session).toMatchObject({ state: 'waiting', stateReason: null, waiting: QUESTION });
    await r.service.send(id, { text: 'Pear', requestId: r.rid() });
    expect(r.one(id), 'a message does not answer it').toMatchObject({ state: 'waiting', waiting: QUESTION });
    r.state.onRead = () => ({ err: 'offline', code: 1 });
    await r.refresh(id);
    expect(r.one(id)).toMatchObject({ state: 'waiting', waiting: QUESTION, readError: 'offline' });
    r.state.onRead = null;
    await r.read(id, [...asking.slice(0, 2), result('q1', 'Apple'), reply('noted', 'end_turn', { id: 'm2' })]);
    expect(r.one(id).waiting).toBeNull();
    expect(r.one(id).state).not.toBe('waiting');
  });

  test('an approval says it only may be waiting', async () => {
    const r = alerting();
    const id = await r.started();
    const body = await r.read(id, [said('send it'), call('a1', 'mcp__mail__send', {}, { at: T(-10) })]);
    expect(body.session).toMatchObject({ state: 'waiting', stateReason: 'may be waiting for your approval: mcp__mail__send',
      waiting: { kind: 'approval', id: 'a1', tool: 'mcp__mail__send' } });
    expect(brief(r.told)).toEqual([['a1', false, 'may be waiting for your approval: mcp__mail__send']]);
  });

  test('a waiting session is never taken to make room', async () => {
    const dir = tmp('full');
    const first = alerting({ dir });
    const id = await first.started();
    await first.read(id, asking);
    first.state.onRead = () => ({ err: 'offline', code: 1 });
    await first.refresh(id);
    first.service.shutdown();
    const data = JSON.parse(fs.readFileSync(first.file, 'utf8'));
    const kept = data.sessions[0];
    for (let i = 1; i < svc.MAX_SESSIONS; i++) {
      data.sessions.push({ ...kept, id: `local-${String(i).padStart(16, '0')}`, requestId: `r${i}`, sessionId: `session_X${i}`, createdAt: kept.createdAt + i, waiting: null, alert: null, readError: null, ended: true });
    }
    fs.writeFileSync(first.file, JSON.stringify(data));
    const r = alerting({ dir, clock: first.clock });
    expect(r.service.start({ project: 'two', prompt: 'more', requestId: r.rid() }).status).toBe(429);
    expect(r.one(id)).toMatchObject({ state: 'waiting' });
  });

  test('background reads go on while it waits, slower when nothing moves, for 7 days', async () => {
    const r = alerting({ background: true });
    r.state.conversation = asking;
    await r.started();
    const at = [];
    const run = async (n) => {
      for (let i = 1; i <= n; i++) { const seen = r.reads().length; r.clock.advance(MIN); await flush(); if (r.reads().length > seen) at.push(i); }
    };
    await run(60);
    expect(at).toEqual([1, 3, 8, 13, 18, 48]);
    await run(24 * 60);
    at.length = 0;
    await run(120); // a day of silence is normal for a wait
    expect(at).toHaveLength(4);
    expect(at.slice(1).map((m, i) => m - at[i])).toEqual([30, 30, 30]);
    await run(6 * 24 * 60);
    at.length = 0;
    await run(120);
    expect(at).toEqual([]);
  });

  test('a young connector call does not slow the next read', async () => {
    const r = alerting({ background: true });
    r.state.conversation = [said('hi')];
    const id = await r.started();
    const at = [];
    const run = async (n) => {
      for (let i = 1; i <= n; i++) { const seen = r.reads().length; r.clock.advance(MIN); await flush(); if (r.reads().length > seen) at.push(i); }
    };
    await run(18);
    expect(at).toEqual([1, 3, 8, 13, 18]);
    // Dated ahead, as by a cloud clock: young at every one of these reads, and nothing else moves.
    r.state.conversation = [said('hi'), call('a1', 'mcp__mail__send', {}, { at: r.clock.now() + 24 * 60 * MIN })];
    at.length = 0;
    await run(60);
    expect(at).toEqual([30, 35, 40, 45, 50, 55, 60]);
    expect(r.one(id).state).toBe('running');
  });

  test('a new session and a sent message are read after 1 and 3 minutes; an empty early read slows nothing', async () => {
    const r = alerting({ background: true });
    const id = await r.started();
    const at = [];
    const run = async (n) => {
      for (let i = 1; i <= n; i++) { const seen = r.reads().length; r.clock.advance(MIN); await flush(); if (r.reads().length > seen) at.push(i); }
    };
    await run(28); // nothing in it yet; had the two early reads counted, the third would have been the last for 30 min
    expect(at).toEqual([1, 3, 8, 13, 18]);
    await r.service.send(id, { text: 'hello', requestId: r.rid() });
    at.length = 0;
    await run(8);
    expect(at).toEqual([1, 3, 8]);
    // A failed early read finds nothing either.
    r.state.onRead = () => ({ err: 'offline', code: 1 });
    await r.service.send(id, { text: 'still there?', requestId: r.rid() });
    at.length = 0;
    await run(18);
    expect(at).toEqual([1, 3, 8, 13, 18]);
  });

  test('a message sent through the copy is read soon by the one that started it', async () => {
    const p = pair({ background: true });
    p.talk([said('hi', { at: T(0) }), reply('done', 'end_turn', { at: T(1) })]);
    const id = await p.A.started();
    const run = async (n) => {
      const at = [];
      for (let i = 1; i <= n; i++) { const seen = p.A.reads().length; p.clock.advance(MIN); await flush(); if (p.A.reads().length > seen) at.push(i); }
      return at;
    };
    expect(await run(20)).toEqual([1]); // finished: not read again
    await p.B.service.sync();
    expect((await p.B.service.send(id, { text: 'go on', requestId: p.B.rid() })).status).toBe(200);
    await p.A.service.sync();
    expect(await run(4)).toEqual([1, 3]);
    p.A.service.shutdown();
    p.B.service.shutdown();
  });

  test('one alert for a call, however often it is read, also after a restart; taken back once answered', async () => {
    const dir = tmp('alert');
    const r = alerting({ dir });
    const id = await r.started();
    await r.read(id, asking);
    await r.read(id, asking);
    const [first] = r.told;
    expect(first).toMatchObject({ key: 'cloud|session_TEST1|q1', title: 'A title', message: 'waits for your answer', url: 'https://claude.ai/code/session_TEST1', over: false });
    expect(r.told).toHaveLength(1);
    r.service.shutdown();
    const again = alerting({ dir, clock: r.clock, told: r.told });
    await again.read(id, asking);
    expect(r.told).toHaveLength(1);
    const answered = [...asking, result('q1', 'Apple')];
    await again.read(id, answered);
    await again.read(id, answered);
    expect(brief(r.told)).toEqual([['q1', false, 'waits for your answer'], ['q1', true, 'no longer waiting']]);
    expect(r.told[1].key).toBe(first.key);
    // The same call seen open again is not told twice.
    await again.read(id, asking);
    expect(r.told).toHaveLength(2);
  });

  test('an alert that did not go out is tried at the next read, and nothing is taken back for it', async () => {
    const r = alerting();
    const id = await r.started();
    r.mode.fail = true;
    await r.read(id, asking);
    await r.read(id, asking);
    expect(r.told).toHaveLength(2);
    await r.read(id, [...asking, result('q1', 'Apple')]);
    expect(r.told).toHaveLength(2);
  });

  test('a wait that ends while its alert is still going out is taken back after it, not before', async () => {
    const r = alerting();
    const id = await r.started();
    let open;
    r.mode.gate = new Promise((resolve) => { open = resolve; });
    await r.read(id, asking);
    await r.read(id, asking);
    expect(r.told, 'read again while it is going out').toHaveLength(1);
    await r.read(id, [...asking, result('q1', 'Apple')]);
    expect(r.told).toHaveLength(1);
    r.mode.gate = null;
    open();
    await flush();
    expect(brief(r.told).map((a) => a[1])).toEqual([false, true]);
  });

  test('a wait that ends while its alert is failing takes nothing back', async () => {
    const r = alerting();
    const id = await r.started();
    let open;
    r.mode.gate = new Promise((resolve) => { open = resolve; });
    r.mode.fail = true;
    await r.read(id, asking);
    await r.read(id, [...asking, result('q1', 'Apple')]);
    r.mode.gate = null;
    open();
    await flush();
    expect(brief(r.told).map((a) => a[1])).toEqual([false]);
  });

  test('cut by a restart while it was told: told again (the gate drops a repeat)', async () => {
    const dir = tmp('cut');
    const r = alerting({ dir });
    const id = await r.started();
    r.mode.gate = new Promise(() => {});
    await r.read(id, asking);
    r.service.shutdown();
    const again = alerting({ dir, clock: r.clock, told: r.told });
    await again.read(id, asking);
    expect(r.told).toHaveLength(2);
    expect(r.told[1].key).toBe(r.told[0].key);
  });

  test('cut by a restart while it was told, and answered meanwhile: it is still taken back', async () => {
    const dir = tmp('cutover');
    const r = alerting({ dir });
    const id = await r.started();
    r.mode.gate = new Promise(() => {});
    await r.read(id, asking);
    r.service.shutdown();
    const again = alerting({ dir, clock: r.clock, told: r.told });
    await again.read(id, [...asking, result('q1', 'Apple')]);
    expect(brief(r.told).map((a) => a[1])).toEqual([false, true]);
  });

  test('cut by a restart, and telling it again fails: the take-back is still owed', async () => {
    const dir = tmp('cutfail');
    const r = alerting({ dir });
    const id = await r.started();
    r.mode.gate = new Promise(() => {});
    await r.read(id, asking);
    r.service.shutdown();
    const again = alerting({ dir, clock: r.clock, told: r.told });
    again.mode.fail = true;
    await again.read(id, asking);
    again.mode.fail = false;
    await again.read(id, [...asking, result('q1', 'Apple')]);
    expect(brief(r.told).map((a) => a[1])).toEqual([false, false, true]);
  });

  test('a take-back that did not go out is kept and tried again, also after a restart and by the timer', async () => {
    const dir = tmp('over');
    const r = alerting({ dir });
    const id = await r.started();
    await r.read(id, asking);
    r.mode.failOver = true;
    const answered = [...asking, result('q1', 'Apple'), reply('noted', 'end_turn', { id: 'm2' })];
    await r.read(id, answered);
    await r.read(id, answered);
    expect(brief(r.told).map((a) => a[1])).toEqual([false, true, true]);
    r.service.shutdown();
    const again = alerting({ dir, clock: r.clock, told: r.told });
    r.clock.advance(svc.BG_EVERY_MS);
    await Promise.all(again.service.tick()); // the session is finished: nothing reads it
    await flush();
    expect(r.told).toHaveLength(4);
    expect(r.told[3]).toMatchObject({ key: r.told[0].key, over: true });
    r.clock.advance(svc.BG_EVERY_MS);
    again.service.tick();
    await flush();
    expect(r.told, 'ok: not sent again').toHaveLength(4);
    expect(again.stored(id)).not.toHaveProperty('overs');
  });

  test('reads failing for a day: not claimed to wait, taken back, and back again without a second alert', async () => {
    const r = alerting();
    const id = await r.started();
    await r.read(id, asking);
    r.state.onRead = () => ({ err: 'offline', code: 1 });
    r.clock.advance(svc.BG_STOP_MS - 60 * MIN);
    await r.refresh(id);
    await flush();
    expect(r.one(id)).toMatchObject({ state: 'waiting' });
    r.clock.advance(60 * MIN);
    await r.refresh(id);
    await flush();
    expect(r.one(id)).toMatchObject({ state: 'unknown', waiting: null, readError: 'offline' });
    expect(brief(r.told).map((a) => a[1])).toEqual([false, true]);
    r.state.onRead = null;
    await r.read(id, asking);
    expect(r.one(id)).toMatchObject({ state: 'waiting', waiting: QUESTION });
    expect(r.told).toHaveLength(2);
  });

  test('a newer copy from an older peer that calls it ended ends the wait', async () => {
    const p = pair();
    const id = await p.A.started();
    p.A.state.conversation = asking;
    await p.A.refresh(id);
    await p.B.service.sync();
    expect(p.B.one(id)).toMatchObject({ state: 'waiting' });
    p.clock.advance(MIN);
    await p.A.refresh(id);
    p.link.A = (pathname, body) => {
      if (!pathname.endsWith('/transcript')) for (const x of body.sessions) { delete x.waiting; x.ended = true; }
      return body;
    };
    await p.B.service.sync();
    expect(p.B.one(id)).toMatchObject({ state: 'finished', waiting: null });
  });

  test('a cap never leaves half a surrogate pair', () => {
    const face = String.fromCodePoint(0x1f600);
    const label = `${'x'.repeat(198)}${face}tail`;
    const got = conv.readWaiting({ kind: 'question', id: 'q1', questions: [{ question: 'q', options: [{ label }] }] });
    expect(got.questions[0].options[0].label).toBe(`${'x'.repeat(198)}${String.fromCodePoint(0x2026)}`);
  });

  test('a removed session takes its alert back', async () => {
    const r = alerting();
    const id = await r.started();
    await r.read(id, asking);
    r.service.remove(id);
    await flush();
    expect(brief(r.told).map((a) => a[1])).toEqual([false, true]);
  });

  test('a copy shows the wait and tells it under the same key; an answer and a removal reach it', async () => {
    const clock = fakeClock();
    const told = { A: [], B: [] };
    const sides = {};
    const fetch = (name) => async (_peer, p) => {
      const m = /sessions\/([^/]+)\/transcript$/.exec(p);
      const r = m ? await sides[name].service.transcript(m[1], false) : sides[name].service.shared();
      return JSON.parse(JSON.stringify(sides.tamper && !m && name === 'A' ? sides.tamper(r.body) : r.body));
    };
    for (const [me, other] of [['A', 'B'], ['B', 'A']]) {
      sides[me] = alerting({ clock, told: told[me], config: { ...CONFIG, peers: [other] }, deps: { fetchPeer: fetch(other) } });
    }
    const { A, B } = sides;
    const sync = async () => { await B.service.sync(); await flush(); };
    const id = await A.started();
    await A.read(id, asking);
    await sync();
    expect(B.one(id)).toMatchObject({ state: 'waiting', waiting: QUESTION, copy: true });
    expect(told.B.map((a) => a.key)).toEqual(told.A.map((a) => a.key));
    expect(told.B).toHaveLength(1);

    // An older peer says nothing of it, and a broken word is no word: ours stays.
    for (const broken of [undefined, 'yes', { kind: 'question', id: 'q1', questions: [{}] }, { kind: 'approval', id: 'a', tool: 'Bash' }]) {
      clock.advance(MIN);
      await A.read(id, asking);
      sides.tamper = (body) => ({ ...body, sessions: body.sessions.map((s) => { const c = { ...s }; if (broken === undefined) delete c.waiting; else c.waiting = broken; return c; }) });
      await sync();
      expect(B.one(id).waiting, JSON.stringify(broken)).toEqual(QUESTION);
    }
    // "None" without a newer read is not taken.
    sides.tamper = (body) => ({ ...body, sessions: body.sessions.map((s) => ({ ...s, waiting: null, readAt: 1 })) });
    await sync();
    expect(B.one(id).waiting).toEqual(QUESTION);
    sides.tamper = null;

    await A.read(id, [...asking, result('q1', 'Apple')]);
    await sync();
    expect(B.one(id).waiting).toBeNull();
    expect(brief(told.B).map((a) => a[1])).toEqual([false, true]);

    await A.read(id, [...asking, result('q1', 'Apple'), ask({ mid: 'm3' }, 'q2'), standIn('q2')]);
    await sync();
    A.service.remove(id);
    await sync();
    expect(B.service.overview().body.sessions).toEqual([]);
    expect(brief(told.B).slice(2).map((a) => [a[0], a[1]])).toEqual([['q2', false], ['q2', true]]);
  });
});

test('#991 a server with nowhere to send the alert says no-topic once', async () => {
  test.setTimeout(90000);
  const g = remote();
  const dir = tmp('notopic');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    ntfy: { topic: 'made-up-topic', server: 'http://relay.invalid' }, cloud: { enabled: true, projects: [{ name: 'one', repo: 'acme/one' }] },
  }));
  const port = await new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
  const server = await startServer(dir, port, 'notopic', {
    WT_CLOUD_COMMAND: JSON.stringify([process.execPath, FAKE]), FAKE_CLOUD_DIR: dir, WT_NTFY_TEST: '1',
    WT_CLOUD_PROJECTS_DIR: path.join(dir, 'projects'), WT_CLOUD_REMOTE_BASE: g.base,
    WT_USAGE_FREEZE_FILE: path.join(dir, 'freeze.json'), WT_USAGE_FREEZE_STATE_FILE: path.join(dir, 'freeze-state.json'),
  });
  const anon = await pwRequest.newContext({ baseURL: server.base });
  let auth = null;
  try {
    const login = await anon.post('/login', { form: { user: 'testuser', password: 'testpass:colon' }, maxRedirects: 0 });
    auth = await pwRequest.newContext({ baseURL: server.base, extraHTTPHeaders: { Cookie: login.headers()['set-cookie'].split(';')[0] } });
    fs.writeFileSync(path.join(dir, 'ask.flag'), '');
    const { session } = await (await auth.post('/api/cloud/sessions', { data: { project: 'one', prompt: 'first prompt', requestId: 's-1' } })).json();
    await expect.poll(async () => (await (await auth.get('/api/cloud')).json()).sessions[0].url, { timeout: 30000 }).not.toBeNull();
    const url = `/api/cloud/sessions/${session.id}/transcript?refresh=1`;
    const said = () => server.log().split('alert not sent: no-topic').length - 1;
    expect((await (await auth.get(url)).json()).session).toMatchObject({ state: 'waiting' });
    await expect.poll(said, { timeout: 10000 }).toBe(1);
    await new Promise((r) => setTimeout(r, svc.REFRESH_FRESH_MS + 1000));
    await auth.get(url); // told again, and refused again
    expect(said()).toBe(1);
  } finally {
    if (auth) await auth.dispose();
    await anon.dispose();
    await server.stop();
  }
});

for (const [quiet, block] of [[false, 'alerts'], [true, 'alerts'], [false, 'main block at our gate']]) {
  test(`#991 a real server tells a waiting session through the owner-alert gate, and takes it back (${quiet ? 'quiet hours' : 'by day'}, ${block})`, async () => {
    test.setTimeout(90000);
    const g = remote();
    const dir = tmp('waitsrv');
    const port = await new Promise((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    });
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      ...(block === 'alerts' ? { claudeAccountAutoSwitch: { ntfy: { topic: 'made-up-topic' } } }
        : { ntfy: { topic: 'made-up-topic', server: `http://127.0.0.1:${port}/ntfy-gate` } }),
      cloud: { enabled: true, projects: [{ name: 'one', repo: 'acme/one' }] },
    }));
    const server = await startServer(dir, port, 'waiting', {
      WT_CLOUD_COMMAND: JSON.stringify([process.execPath, FAKE]), FAKE_CLOUD_DIR: dir, WT_NTFY_TEST: '1', WT_QUIET_FORCE: quiet ? '1' : '0',
      WT_CLOUD_PROJECTS_DIR: path.join(dir, 'projects'), WT_CLOUD_REMOTE_BASE: g.base,
      WT_USAGE_FREEZE_FILE: path.join(dir, 'freeze.json'), WT_USAGE_FREEZE_STATE_FILE: path.join(dir, 'freeze-state.json'),
    });
    const anon = await pwRequest.newContext({ baseURL: server.base });
    let auth = null;
    try {
      const login = await anon.post('/login', { form: { user: 'testuser', password: 'testpass:colon' }, maxRedirects: 0 });
      auth = await pwRequest.newContext({ baseURL: server.base, extraHTTPHeaders: { Cookie: login.headers()['set-cookie'].split(';')[0] } });
      fs.writeFileSync(path.join(dir, 'ask.flag'), '');
      const { session } = await (await auth.post('/api/cloud/sessions', { data: { project: 'one', prompt: 'first prompt', requestId: 's-1' } })).json();
      const one = async () => (await (await auth.get('/api/cloud')).json()).sessions[0];
      await expect.poll(async () => (await one()).url, { timeout: 30000 }).not.toBeNull();
      const url = `/api/cloud/sessions/${session.id}/transcript?refresh=1`;
      const read = await (await auth.get(url)).json();
      expect(read.session).toMatchObject({ state: 'waiting', waiting: { kind: 'question', id: 'toolu_fake1' } });
      const gate = async () => (await (await auth.get('/api/owner-alerts')).json());
      const recent = async () => (await gate()).recent.map((a) => [a.title, a.state]);
      await expect.poll(recent, { timeout: 10000 }).toEqual([['Fake title', quiet ? 'held' : 'sent']]);
      expect((await gate()).held.map((h) => h.title)).toEqual(quiet ? ['Fake title'] : []);
      fs.writeFileSync(path.join(dir, 'answered.flag'), '');
      await new Promise((r) => setTimeout(r, svc.REFRESH_FRESH_MS + 1000));
      expect((await (await auth.get(url)).json()).session.waiting).toBeNull();
      await expect.poll(recent, { timeout: 10000 }).toEqual([['Cloud session', quiet ? 'dropped' : 'sent'], ['Fake title', quiet ? 'held' : 'sent']]);
      expect((await gate()).held).toEqual([]);
    } finally {
      if (auth) await auth.dispose();
      await anon.dispose();
      await server.stop();
    }
  });
}

// ---- #992: star and rename ----------------------------------------------------------------------

test.describe('#992: a star and a name on a cloud session', () => {
  const patch = (side, id, body) => {
    const r = side.service.update(id, body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body.session;
  };
  const marksOf = (side, id) => {
    const { title, titleAt, favorite, favoriteRank, favoriteAt } = side.one(id);
    return { title, titleAt, favorite, favoriteRank, favoriteAt };
  };
  const raw = (side) => fs.readFileSync(side.file, 'utf8');
  /** A session both sides hold. */
  async function shared(opts = {}) {
    const p = pair(opts);
    p.talk([said('hi', { at: T(0) }), reply('done', 'end_turn', { at: T(1) })]);
    const id = await p.A.started();
    await p.A.refresh(id);
    await p.both();
    return { ...p, id };
  }
  const agree = (p) => expect(marksOf(p.B, p.id)).toEqual(marksOf(p.A, p.id));

  test('a new session is not starred; a star ranks above the others, a drag sends its rank', async () => {
    const r = rig();
    const one = await r.started();
    const two = await r.started({ project: 'two' });
    expect(r.one(one)).toMatchObject({ favorite: false, favoriteRank: null, favoriteAt: null, titleAt: null });
    const first = patch(r, one, { favorite: true });
    expect(first).toMatchObject({ favorite: true, favoriteRank: -r.clock.now(), favoriteAt: r.clock.now() });
    // In the same millisecond the newer one still lands above.
    expect(patch(r, two, { favorite: true }).favoriteRank).toBe(first.favoriteRank - 1);
    expect(patch(r, one, { favorite: true, rank: 7.9 }).favoriteRank).toBe(7);
    expect(patch(r, one, { favorite: false })).toMatchObject({ favorite: false, favoriteRank: null });
    expect(r.stored(one).star).toEqual({ rank: null, at: r.clock.now() + 2 }); // kept, or an old star returns
  });

  test('a name replaces the title on the view and in an alert; the original is kept', async () => {
    const r = rig();
    const id = await r.started();
    const original = r.one(id).title;
    expect(patch(r, id, { title: '  mine  ' })).toMatchObject({ title: 'mine', titleAt: r.clock.now() });
    expect(r.stored(id).title).toBe(original);
    expect(svc.waitingAlert(r.stored(id), { id: 't1', kind: 'question' }).title).toBe('mine');
  });

  test('skew: a star from a clock 5 min ahead can still be taken off on the other server', async () => {
    const p = await shared({ skew: { A: 5 * MIN } });
    patch(p.A, p.id, { favorite: true });
    await p.B.service.sync();
    patch(p.B, p.id, { favorite: false });
    await p.both();
    expect(p.A.one(p.id).favorite).toBe(false);
    agree(p);
  });

  test('`after` makes an unstar through the slower server win over a star it has not copied', async () => {
    const p = await shared({ skew: { B: 5 * MIN } });
    const seen = patch(p.B, p.id, { favorite: true });
    patch(p.A, p.id, { favorite: false, after: seen.favoriteAt });
    await p.both();
    expect(p.B.one(p.id).favorite).toBe(false);
    agree(p);
  });

  test('a change the app never saw, with skewed clocks: both servers still agree', async () => {
    const p = await shared({ skew: { B: 5 * MIN } });
    patch(p.B, p.id, { favorite: true, title: 'from B' });
    patch(p.A, p.id, { favorite: false, title: 'from A' });
    await p.both();
    await p.both();
    agree(p);
  });

  test('apart: a star on one and a name on the other both survive; in the same field the later wins, also after a restart', async () => {
    const p = await shared();
    p.link.A = 'down';
    p.link.B = 'down';
    patch(p.A, p.id, { favorite: true });
    patch(p.B, p.id, { title: 'named on B' });
    await p.both();
    p.link.A = 'up';
    p.link.B = 'up';
    await p.both();
    expect(p.A.one(p.id)).toMatchObject({ favorite: true, title: 'named on B' });
    agree(p);

    patch(p.A, p.id, { title: 'older' });
    p.clock.advance(1000);
    patch(p.B, p.id, { title: 'newer' });
    const again = (me, other) => rig({ dir: p[me].dir, clock: p.clock, config: { ...CONFIG, peers: [other] }, deps: { fetchPeer: async (name, url) => {
      const m = /^\/api\/cloud\/sessions\/([^/]+)\/transcript$/.exec(url);
      return JSON.parse(JSON.stringify((m ? await p[other].service.transcript(m[1], false) : p[other].service.shared()).body));
    } } });
    const restarted = again('A', 'B');
    await restarted.service.sync();
    expect(restarted.one(p.id)).toMatchObject({ favorite: true, title: 'newer' });
  });

  test('an older peer that sends neither field takes nothing away, and gets both once it is updated', async () => {
    const p = await shared();
    const strip = (url, body) => { for (const s of body.sessions || []) { delete s.star; delete s.name; } return body; };
    patch(p.A, p.id, { favorite: true, title: 'kept' });
    p.link.A = strip;
    p.link.B = strip;
    for (let i = 0; i < 3; i++) { await p.both(); p.clock.advance(MIN); }
    expect(p.A.one(p.id)).toMatchObject({ favorite: true, title: 'kept' });
    expect(p.B.one(p.id).favorite).toBe(false);
    p.link.A = 'up';
    await p.B.service.sync();
    agree(p);
  });

  test('removed on one while the link is down, starred on the other: the removal wins', async () => {
    const p = await shared();
    p.link.A = 'down';
    p.link.B = 'down';
    expect(p.A.service.remove(p.id).status).toBe(200);
    p.clock.advance(MIN);
    patch(p.B, p.id, { favorite: true });
    p.link.A = 'up';
    p.link.B = 'up';
    await p.both();
    await p.both();
    expect([p.ids(p.A), p.ids(p.B)]).toEqual([[], []]);
    expect(p.B.service.update(p.id, { favorite: true }).status).toBe(404);
  });

  test('a name given while it is starting stays when the start finishes', async () => {
    const r = rig();
    r.state.autoStart = false;
    const id = await r.started();
    expect(patch(r, id, { title: 'early' }).state).toBe('starting');
    await expect.poll(() => r.state.terms.length).toBe(1);
    r.state.terms[0].emit(createdOutput('session_TESTlate', 'From the CLI'));
    r.state.terms[0].exit(0);
    await expect.poll(() => r.one(id).state).not.toBe('starting');
    expect(r.stored(id).title).toBe('From the CLI');
    expect(r.one(id).title).toBe('early');
  });

  test('a name that will not do is refused, never cut, and nothing is written', async () => {
    const r = rig();
    const id = await r.started();
    patch(r, id, { title: 'x'.repeat(100) });
    const before = raw(r);
    for (const title of ['', '   ', 5, null, ['a'], 'x'.repeat(101), 'a\nb', `a${String.fromCodePoint(7)}b`, `a${String.fromCodePoint(0x9b)}b`]) {
      expect(r.service.update(id, { title, favorite: true }).status, JSON.stringify(title)).toBe(400);
    }
    expect(raw(r)).toBe(before);
    expect(r.one(id)).toMatchObject({ title: 'x'.repeat(100), favorite: false });
  });

  test('a bad name or star from a peer is ignored', async () => {
    const p = await shared();
    patch(p.A, p.id, { favorite: true, title: 'good' });
    await p.B.service.sync();
    const want = marksOf(p.B, p.id);
    for (const bad of [{ name: { text: 'x'.repeat(101), at: T(999) } }, { name: { text: ' padded ', at: T(999) } }, { name: { text: 'a\nb', at: T(999) } },
      { name: { text: 'no time' } }, { star: { rank: 'first', at: T(999) } }, { star: { at: T(999) } }, { star: { rank: null, at: -1 } }, { star: 'x', name: 3 }]) {
      p.link.A = (url, body) => { for (const s of body.sessions || []) Object.assign(s, bad); return body; };
      await p.B.service.sync();
      expect(marksOf(p.B, p.id), JSON.stringify(bad)).toEqual(want);
    }
  });

  test('a body that cannot be taken is 400; an unknown session is 404; nothing changes', async () => {
    const r = rig();
    const id = await r.started();
    const before = raw(r);
    for (const body of [undefined, null, {}, [], { after: 5 }, { name: 'x' }, { favorite: 'yes' }, { favorite: 1 }, { favorite: true, rank: '1' },
      { favorite: true, rank: Infinity }, { favorite: true, rank: null }, { rank: 1 }, { favorite: false, rank: 1 },
      { favorite: true, after: 'now' }, { favorite: true, after: -1 }, { favorite: true, after: NaN }, { favorite: true, after: 1e300 }, { title: 'x', after: 8.64e15 + 2 }]) {
      expect(r.service.update(id, body).status, JSON.stringify(body)).toBe(400);
    }
    expect(r.service.update('local-0000000000000000', { favorite: true }).status).toBe(404);
    expect(r.service.update('../x', { favorite: true }).status).toBe(404);
    expect(raw(r)).toBe(before);
    expect(patch(r, id, { favorite: true, after: null }).favorite).toBe(true);
  });

  test('a time no clock can reach says nothing, from a peer too: it would freeze the mark', () => {
    const marks = require('../lib/cloud-marks');
    expect(marks.readStar({ rank: 1, at: 1e300 })).toBeNull();
    expect(marks.readName({ text: 'x', at: 1e300 })).toBeNull();
    expect(marks.readStar({ rank: 1, at: 8.64e15 })).toEqual({ rank: 1, at: 8.64e15 });
  });

  test('a save that fails leaves the old values, and says so', async () => {
    const r = rig();
    const id = await r.started();
    const was = patch(r, id, { favorite: true, title: 'first' });
    fs.rmSync(r.file);
    fs.mkdirSync(r.file); // nothing can be written over a folder
    expect(r.service.update(id, { favorite: false, title: 'second' }).status).toBe(503);
    expect(r.one(id)).toEqual(was);
  });

  test('a session whose messages cannot be fetched still gets its star and name', async () => {
    const p = pair();
    p.talk([said('hi'), reply('done')]);
    const id = await p.A.started();
    await p.A.refresh(id);
    patch(p.A, id, { favorite: true, title: 'arrives' });
    p.link.A = (url, body) => { if (url.endsWith('/transcript')) throw new Error('Timeout'); return body; };
    await p.B.service.sync();
    expect(p.B.one(id)).toMatchObject({ favorite: true, title: 'arrives' });
    expect(await p.texts(p.B, id)).toEqual([]);
  });

  test('one cloud session under different ids: the marks are merged', async () => {
    const p = pair({ sameCloudSession: true });
    const a = await p.A.started();
    const b = await p.B.started();
    patch(p.A, a, { favorite: true });
    patch(p.B, b, { title: 'one name' });
    await p.both();
    await p.both();
    expect(marksOf(p.A, a)).toEqual(marksOf(p.B, b));
    expect(p.A.one(a)).toMatchObject({ favorite: true, title: 'one name' });
  });

  test('after they agree nothing is rewritten, also when two changes have the very same time', async () => {
    const p = await shared();
    p.link.A = 'down';
    p.link.B = 'down';
    patch(p.A, p.id, { favorite: true, rank: 5, title: 'bbb' });
    patch(p.B, p.id, { favorite: true, rank: 3, title: 'aaa' });
    expect(p.A.one(p.id).favoriteAt).toBe(p.B.one(p.id).favoriteAt);
    p.link.A = 'up';
    p.link.B = 'up';
    await p.both();
    await p.both();
    agree(p);
    expect(p.A.one(p.id)).toMatchObject({ favoriteRank: 3, title: 'bbb' });
    const files = [raw(p.A), raw(p.B)];
    for (let i = 0; i < 5; i++) { p.clock.advance(MIN); await p.both(); }
    expect([raw(p.A), raw(p.B)]).toEqual(files);
    // And a star beats an unstar of the same time, whichever side holds it.
    patch(p.A, p.id, { favorite: false });
    patch(p.B, p.id, { favorite: true, rank: 3 });
    await p.both();
    await p.both();
    expect(p.A.one(p.id)).toMatchObject({ favorite: true, favoriteRank: 3 });
    agree(p);
  });

  test('starring or renaming a quiet session starts no background read, here or on the copy', async () => {
    const p = await shared();
    // Still running by its last read: only the 24 quiet hours keep the background reads away.
    p.talk([said('hi', { at: T(0) })]);
    const other = await p.A.started({ project: 'two' });
    await p.A.refresh(other);
    await p.both();
    p.link.A = 'down'; // so the copy would read it itself
    p.clock.advance(25 * 60 * MIN);
    const reads = () => p.A.reads().length + p.B.reads().length;
    const held = reads();
    expect([p.A.one(other).state, p.A.service.tick(), p.B.service.tick()]).toEqual(['running', [], []]);
    const changed = p.A.stored(other).lastChangeAt;
    patch(p.A, other, { favorite: true, title: 'quiet' });
    expect(p.A.stored(other).lastChangeAt).toBe(changed);
    expect(p.A.service.tick()).toEqual([]);
    p.link.A = 'up';
    await p.B.service.sync();
    expect(p.B.one(other)).toMatchObject({ favorite: true, title: 'quiet' });
    p.link.A = 'down';
    p.clock.advance(11 * MIN);
    expect(p.B.service.tick()).toEqual([]);
    expect(reads()).toBe(held);
  });

  test('a full list never loses a starred session; with nothing else to drop, the start is refused', async () => {
    // #1003 - only failed starts are ever dropped, so the starred ones here are failed starts.
    const dir = tmp('starred');
    const first = rig({ dir });
    first.state.conversation = [said('hi'), reply('done')];
    const id = await first.started();
    await first.refresh(id);
    first.service.shutdown();
    const data = JSON.parse(raw(first));
    const kept = data.sessions[0];
    for (let i = 1; i < svc.MAX_SESSIONS; i++) {
      data.sessions.push({ ...kept, id: `local-${String(i).padStart(16, '0')}`, requestId: `r${i}`, sessionId: null, status: 'failed', createdAt: kept.createdAt + i });
    }
    for (const s of data.sessions) s.star = { rank: -1, at: 1 };
    data.sessions[50].star = { rank: null, at: 2 }; // unstarred counts as not starred
    fs.writeFileSync(first.file, JSON.stringify(data));
    const r = rig({ dir, clock: first.clock });
    await r.started({ project: 'two' });
    expect(r.one(data.sessions[50].id)).toBeUndefined();
    expect(r.one(id)).toMatchObject({ favorite: true });
    r.state.conversation = [said('hi')];
    const newest = r.service.overview().body.sessions.find((s) => s.project === 'two').id;
    patch(r, newest, { favorite: true });
    const full = r.service.start({ project: 'one', prompt: 'more', requestId: r.rid() });
    expect(full.status).toBe(429);
    expect(r.service.overview().body.sessions).toHaveLength(svc.MAX_SESSIONS);
  });
});

// ---- #1003: archived at claude.ai. The numbers are the edge cases of its design -------------------

test.describe('#1003: a session archived at claude.ai leaves the list', () => {
  const HOUR = 60 * MIN;
  const PAST_ANY_BACKOFF = svc.SWEEP_MAX_WAIT_MS;
  /** A rig with one finished, read session. */
  async function one(opts = {}) {
    const r = rig(opts);
    r.state.conversation = [said('hi'), reply('done')];
    const id = await r.started();
    await r.refresh(id);
    return { r, id };
  }
  const archivePost = (r, id) => r.service.archive(id);
  /** A two-server world where both hold one session started on A. */
  async function both(opts = {}) {
    const p = pair(opts);
    p.talk([said('hi', { at: T(0) }), reply('done', 'end_turn', { at: T(1) })]);
    const id = await p.A.started();
    await p.A.refresh(id);
    await p.B.service.sync();
    return { p, id };
  }

  test('3, 8: hidden, never removed: no mark, the record and its messages stay; the answer names it', async () => {
    const { r, id } = await one();
    r.holds(id, 'archived');
    await r.swept();
    const body = r.service.overview().body;
    expect(body.sessions).toEqual([]);
    expect(body.removed).toEqual([]);
    expect(body.archived).toEqual([{ id, url: 'https://claude.ai/code/session_TEST1', at: r.clock.now() }]);
    expect(r.service.shared().body.removed).toEqual([]);
    expect(r.stored(id)).toMatchObject({ archived: true });
    expect(fs.existsSync(path.join(r.dir, 'cloud-sessions', `${id}.json`))).toBe(true);
    const changed = r.stored(id).lastChangeAt;
    expect(r.service.hidden().body.sessions[0].lastChangeAt).toBe(changed); // the record's own
    r.holds(id, 'active');
    await r.swept();
    expect([r.listed(), r.archived()]).toEqual([[id], []]);
    expect(r.one(id).archived).toBe(false);
    expect(r.one(id).lastChangeAt).toBe(r.clock.now()); // shown again: it starts afresh
    expect(r.one(id).lastChangeAt).toBeGreaterThan(changed);
  });

  test('4: only `archived` or `active`, said of that very session, changes anything', async () => {
    const { r, id } = await one();
    const answers = (o) => {
      const sid = r.sidOf(id);
      const of = (session, status = 'ok') => ({ status, session });
      return {
        unavailable: (c) => c.says({ status: 'unavailable', reason: 'failed' }),
        empty: (c) => c.says({}),
        'no session': (c) => c.says({ status: 'ok' }),
        'no lifecycle': (c) => c.says(of({ id: sid, status: o })),
        'another word': (c) => c.says(of({ id: sid, lifecycle_status: 'requires_action' })),
        'another id': (c) => c.says(of({ id: 'session_OTHER', lifecycle_status: o })),
        'not ok': (c) => c.says(of({ id: sid, lifecycle_status: o }, 'partial')),
        'an error answer': (c) => c.says(of({ id: sid, lifecycle_status: o }), 'error'),
        'exit 1': (c) => c.call.child.emit('close', 1),
        'cut mid-line': (c) => { c.call.child.stdout.emit('data', '{"type":"control_response","response":{"subtype":"success",'); c.call.child.emit('close', 0); },
        silence: () => {},
      };
    };
    for (const [before, other] of [['active', 'archived'], ['archived', 'active']]) {
      r.state.onControl = null;
      r.holds(id, before);
      r.clock.advance(PAST_ANY_BACKOFF);
      await r.swept();
      expect(!!r.stored(id).archived, before).toBe(before === 'archived');
      for (const [name, answerWith] of Object.entries(answers(other))) {
        r.state.onControl = (_request, c) => answerWith(c);
        r.clock.advance(PAST_ANY_BACKOFF);
        const sweeping = r.service.sweep();
        await flush();
        r.clock.advance(MIN); // the silent one is stopped
        await sweeping;
        expect(!!r.stored(id).archived, `${before}: ${name}`).toBe(before === 'archived');
      }
    }
  });

  test('4: the answer is read as it stands; an id in the other form is the same session', () => {
    const ok = (session) => ({ status: 'ok', session });
    expect(cliLib.readCloudState('session_AB', ok({ id: 'cse_AB', lifecycle_status: 'archived' })).lifecycle).toBe('archived');
    expect(cliLib.readCloudState('session_AB', ok({ lifecycle_status: 'active', last_event_at: '2030-01-01T00:00:00Z' }))).toEqual({ lifecycle: 'active', unavailable: false, lastEventAt: T(0) });
    expect(cliLib.readCloudState('session_AB', ok({ status: 'archived' })).lifecycle).toBeNull();
    expect(cliLib.readCloudState('session_AB', ok({ id: 'session_CD', lifecycle_status: 'archived' }))).toBeNull();
    expect(cliLib.readCloudState('session_AB', undefined)).toBeNull();
  });

  test('20: a run cut part way goes on where it stopped', async () => {
    const r = rig();
    r.state.conversation = [said('hi'), reply('done')];
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await r.started());
    const sids = ids.map(r.sidOf);
    const asked = [];
    let answers = 1;
    r.state.onControl = (q, c) => { asked.push(q.session_id); if (answers > 0) { answers -= 1; c.says(c.usual()); } };
    const cut = async () => {
      asked.length = 0;
      answers = 1;
      r.clock.advance(PAST_ANY_BACKOFF);
      const sweeping = r.service.sweep();
      await flush();
      r.clock.advance(MIN);
      await sweeping;
    };
    await cut();
    expect(asked).toEqual(sids);
    await cut();
    expect(asked).toEqual([sids[2], sids[0], sids[1]]);
  });

  test('5, 6: archive: confirmed is saved; a repeat is success; refused or unanswered removes nothing', async () => {
    const { r, id } = await one();
    const update = (c) => c === 'update_cloud_session';
    // Refused, and seen as it was.
    r.state.onControl = (q, c) => c.says(update(q.subtype) ? { status: 'unavailable', reason: 'failed' } : c.usual());
    let res = await archivePost(r, id);
    expect([res.status, res.body.maybeArchived]).toEqual([502, undefined]);
    expect(res.body.error).toContain('did not archive');
    // No answer to the request, and the look afterwards says active: it may still have gone through.
    r.state.onControl = (q, c) => (update(q.subtype) ? c.call.child.emit('close', 1) : c.says(c.usual()));
    res = await archivePost(r, id);
    expect(res).toEqual({ status: 502, body: { error: cliLib.MAYBE_ARCHIVED, maybeArchived: true } });
    expect(r.listed()).toEqual([id]);
    expect(r.stored(id).archived).toBeFalsy();
    const before = r.controls().length;
    // Refused (already archived), and the look confirms it: success, saved.
    r.holds(id, 'archived');
    r.state.onControl = (q, c) => c.says(update(q.subtype) ? { status: 'unavailable' } : c.usual());
    res = await archivePost(r, id);
    expect([res.status, res.body.ok, res.body.session.archived]).toEqual([200, true, true]);
    expect(r.controls().length).toBe(before + 2); // asked once, looked once
    expect(r.stored(id)).toMatchObject({ archived: true });
    r.service.shutdown();
    const again = rig({ dir: r.dir, clock: r.clock });
    expect(again.archived()).toEqual([id]);
    expect(again.service.remove(id).status).toBe(200);
    expect(again.service.remove(id).status).toBe(404);
    expect(again.child.calls).toHaveLength(0); // a bare DELETE asks claude.ai nothing
  });

  test('5: an account that cannot reach it says so', async () => {
    const { r, id } = await one();
    r.state.onControl = (_q, c) => c.says({ status: 'unavailable', reason: 'failed' });
    const res = await archivePost(r, id);
    expect([res.status, res.body.maybeArchived]).toEqual([502, undefined]);
    expect(res.body.error).toContain('cannot reach it');
  });

  test('5: a CLI that will not start a control session sent nothing', async () => {
    const calls = [];
    const child = fakeSpawn(() => ({}), ({ request_id: requestId, request }, call) => {
      calls.push(request.subtype);
      call.child.stdout.emit('data', `${JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: requestId, error: 'no' } })}\n`);
    });
    const cli = cliLib.createCloudCli({ spawn: child.spawn, kill: (c) => c.kill() });
    const res = await cli.archive({ command: ['claude'], sessionId: 'session_AB', cwd: '.', env: {} });
    expect([res.ok, res.maybeArchived]).toEqual([false, false]);
    expect(calls).toEqual(['initialize']); // no second look: nothing was asked
  });

  test('7: the control run loads nothing, runs in the empty folder on the cloud login, and writes control requests only', async () => {
    const home = tmp('home');
    fs.writeFileSync(path.join(home, '.credentials.json'), '{}');
    const { r, id } = await one({ config: { ...CONFIG, claudeHome: home } });
    await r.swept();
    await archivePost(r, id);
    expect(r.controls().length).toBeGreaterThanOrEqual(2);
    for (const call of r.controls()) {
      expect(call.args).toEqual(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--setting-sources', '']);
      expect(path.basename(call.opts.cwd)).toBe('.send');
      expect(fs.readdirSync(call.opts.cwd)).toEqual([]);
      expect(call.opts).toMatchObject({ windowsHide: true, shell: false });
      expect(call.opts.env.CLAUDE_CONFIG_DIR).toBe(home);
      expect(call.opts.env.CLAUDECODE).toBeUndefined();
      expect(call.lines.map((l) => l.type)).toEqual(call.lines.map(() => 'control_request'));
      expect(call.input).toBeNull();
    }
  });

  test('7: a control run that cost something stops the automatic sweeps, not a person\'s', async () => {
    const { r, id } = await one({ background: true });
    r.state.onControl = (_q, c) => { c.call.child.stdout.emit('data', `${JSON.stringify({ type: 'result', total_cost_usd: 0.01, num_turns: 1 })}\n`); c.says(c.usual()); };
    r.clock.advance(MIN);
    await flush();
    expect(r.controls()).toHaveLength(1);
    expect(r.one(id).archived).toBe(false);
    r.clock.advance(HOUR);
    await flush();
    expect(r.controls()).toHaveLength(1);
    r.service.overview(true);
    await flush();
    expect(r.controls()).toHaveLength(2);
    expect(r.state.logs.filter((m) => m.includes('cost tokens'))).toHaveLength(1);
    r.service.shutdown();
  });

  test('9: the newest check wins across servers, so one that cannot ask does not keep it hidden', async () => {
    const { p, id } = await both();
    p.A.holds(id, 'archived');
    await p.A.swept();
    await p.both();
    expect([p.A.archived(), p.B.archived()]).toEqual([[id], [id]]);
    // Shown again; A can no longer ask, B can.
    p.A.state.onControl = (_q, c) => c.says({ status: 'unavailable' });
    p.clock.advance(MIN);
    await p.B.swept();
    expect(p.B.listed()).toEqual([id]);
    await p.A.service.sync();
    expect(p.A.listed()).toEqual([id]);
    // And the older word never comes back.
    await p.B.service.sync();
    expect(p.B.listed()).toEqual([id]);
  });

  test('10: a peer\'s word from the future, a missing field or nonsense changes nothing', async () => {
    const { p, id } = await both();
    const says = (patchOf) => { p.link.A = (at, body) => (body && body.sessions ? { ...body, sessions: body.sessions.map((s) => ({ ...s, ...patchOf(s) })) } : body); };
    for (const [name, fields] of [
      ['future', { archived: true, archivedCheckedAt: p.clock.now() + 60 * HOUR }],
      ['no time', { archived: true, archivedCheckedAt: null }],
      ['not a boolean', { archived: 'yes', archivedCheckedAt: p.clock.now() }],
    ]) {
      says(() => fields);
      await p.B.service.sync();
      expect(p.B.listed(), name).toEqual([id]);
    }
    says(() => ({ archived: true, archivedCheckedAt: p.clock.now() }));
    await p.B.service.sync();
    expect(p.B.archived()).toEqual([id]);
    says(() => ({ archived: undefined, archivedCheckedAt: undefined }));
    await p.B.service.sync();
    expect(p.B.archived()).toEqual([id]);
  });

  test('10, 11: the peers\' list carries hidden ones, so a copy is made hidden and does not start reading it', async () => {
    const p = pair({ background: true });
    p.talk([said('hi', { at: T(0) }), toolUse()]);
    const id = await p.A.started();
    await p.A.refresh(id);
    p.A.holds(id, 'archived');
    await p.A.swept();
    expect(p.A.service.shared().body.sessions).toMatchObject([{ id, archived: true, archivedCheckedAt: expect.any(Number) }]);
    await p.B.service.sync();
    expect([p.B.listed(), p.B.archived()]).toEqual([[], [id]]);
    expect((await p.texts(p.B, id))[0]).toBe('hi');
    expect(p.B.service.tick()).toEqual([]);
    p.A.service.shutdown();
    p.B.service.shutdown();
  });

  test('12: a hidden one waits for nobody: the alert is taken back once, also after a restart, and not repeated', async () => {
    const told = [];
    let fail = false;
    const alert = async (a) => { told.push([a.over, a.key.split('|').pop()]); return { ok: !(fail && a.over) }; };
    const ask = line('assistant', [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: [{ question: 'Which?', header: 'H', options: [{ label: 'A', description: 'a' }] }] } }], { id: 'm1', at: T(0), stop_reason: 'tool_use' });
    const r = rig({ deps: { alert } });
    r.state.conversation = [said('pick', { at: T(0) }), ask];
    const id = await r.started();
    await r.refresh(id);
    await flush();
    expect(told).toEqual([[false, 'q1']]);
    r.holds(id, 'archived');
    fail = true; // the take-back does not go out at once
    await r.swept();
    expect(told).toEqual([[false, 'q1'], [true, 'q1']]);
    expect(r.service.hidden().body.sessions[0]).toMatchObject({ waiting: null, archived: true });
    expect(r.service.hidden().body.sessions[0].state).not.toBe('waiting');
    r.service.shutdown();
    fail = false;
    const again = rig({ dir: r.dir, clock: r.clock, deps: { alert } });
    again.clock.advance(svc.BG_EVERY_MS);
    again.service.tick();
    await flush();
    again.service.tick();
    await flush();
    expect(told).toEqual([[false, 'q1'], [true, 'q1'], [true, 'q1']]);
    again.holds(id, 'active');
    await again.swept();
    expect(again.one(id).state).toBe('waiting');
    expect(told).toHaveLength(3);
    again.service.shutdown();
  });

  test('13: a copy takes the flag before the wait, so a hidden one never alerts', async () => {
    const told = [];
    const alert = async (a) => { told.push(a); return { ok: true }; };
    const { p, id } = await both();
    const B = rig({ clock: p.clock, config: { ...CONFIG, peers: ['A'] }, deps: { alert, fetchPeer: async (_n, at) => {
      if (at !== '/api/cloud?sync=1') return (await p.A.service.transcript(id, false)).body;
      const body = JSON.parse(JSON.stringify(p.A.service.shared().body));
      Object.assign(body.sessions[0], { archived: true, archivedCheckedAt: p.clock.now(), readAt: p.clock.now(), waiting: { kind: 'approval', id: 'c1', tool: 'mcp__srv__write' } });
      return body;
    } } });
    await B.service.sync();
    await flush();
    expect(B.archived()).toEqual([id]);
    expect(B.stored(id).waiting).toMatchObject({ id: 'c1' }); // the wait was taken
    expect(told).toEqual([]);
  });

  test('12, 13: a copy takes its alert back as soon as a peer says hidden, with no newer read', async () => {
    const told = [];
    const alert = async (a) => { told.push(a.over); return { ok: true }; };
    const { p, id } = await both();
    const more = {};
    const B = rig({ clock: p.clock, config: { ...CONFIG, peers: ['A'] }, deps: { alert, fetchPeer: async (_n, at) => {
      if (at !== '/api/cloud?sync=1') return (await p.A.service.transcript(id, false)).body;
      const body = JSON.parse(JSON.stringify(p.A.service.shared().body));
      Object.assign(body.sessions[0], { waiting: { kind: 'approval', id: 'c1', tool: 'mcp__srv__write' } }, more);
      return body;
    } } });
    await B.service.sync();
    await flush();
    expect(told).toEqual([false]);
    p.clock.advance(1000);
    Object.assign(more, { archived: true, archivedCheckedAt: p.clock.now() });
    await B.service.sync();
    await flush();
    expect([B.archived(), told]).toEqual([[id], [false, true]]);
  });

  test('14: what was said after the last read is read once; a failure is not repeated', async () => {
    const { r, id } = await one();
    const readAt = r.stored(id).readAt;
    r.holds(id, 'archived', { lastEventAt: readAt - 1000 });
    await r.swept();
    expect(r.reads()).toHaveLength(1); // nothing new: no read
    r.holds(id, 'archived', { lastEventAt: readAt + 1000 });
    r.state.onRead = () => ({ err: 'offline', code: 1 });
    await r.swept();
    expect(r.reads()).toHaveLength(2);
    await r.swept();
    await r.swept();
    expect(r.reads()).toHaveLength(2);
    // More was said since: one more read, and then none.
    r.state.onRead = null;
    r.state.conversation = [said('hi'), reply('done'), said('later'), reply('the last word')];
    r.holds(id, 'archived', { lastEventAt: readAt + 2000 });
    await r.swept();
    await r.swept();
    expect(r.reads()).toHaveLength(3);
    expect(r.stored(id).lastText).toContain('the last word');
    // The app's own timer leaves it alone; the person's refresh does not.
    r.clock.advance(MIN);
    await r.service.transcript(id, 'auto');
    expect(r.reads()).toHaveLength(3);
    await r.refresh(id);
    expect(r.reads()).toHaveLength(4);
  });

  test('15: hidden ones are asked about past every stop, are not read, and start afresh when shown again', async () => {
    const r = rig({ background: true });
    r.state.conversation = [said('hi'), toolUse()];
    const id = await r.started();
    r.clock.advance(2 * MIN);
    await flush();
    r.holds(id, 'archived');
    await r.swept();
    const reads = r.reads().length;
    for (let i = 0; i < 9 * 24; i++) { r.clock.advance(HOUR); await flush(); }
    expect(r.reads().length).toBe(reads);
    const asked = r.controls().length;
    r.holds(id, 'active');
    await r.swept();
    expect(r.controls().length).toBeGreaterThan(asked);
    expect(r.listed()).toEqual([id]);
    r.clock.advance(svc.BG_EVERY_MS + MIN);
    await flush();
    expect(r.reads().length).toBe(reads + 1);
    r.service.shutdown();
  });

  test('16: a sweep that began before the person archived says nothing; one removed meanwhile stays removed', async () => {
    const { r, id } = await one();
    let late = null;
    r.state.onControl = (q, c) => {
      if (q.subtype === 'get_cloud_session' && !late) { const old = c.usual(); late = () => c.says(old); return undefined; }
      return c.says(c.usual());
    };
    r.clock.advance(MIN);
    const sweeping = r.service.sweep();
    await flush();
    r.clock.advance(1000);
    expect((await archivePost(r, id)).status).toBe(200);
    late();
    await sweeping;
    expect(r.archived()).toEqual([id]);

    late = null;
    r.clock.advance(MIN);
    const second = r.service.sweep();
    await flush();
    expect(r.service.remove(id).status).toBe(200);
    late();
    await second;
    expect([r.listed(), r.archived()]).toEqual([[], []]);
  });

  test('16: the late answer about one removed meanwhile does nothing: it raises no alert', async () => {
    const told = [];
    const alert = async (a) => { told.push(a.over); return { ok: false }; }; // never goes out, so it would be tried again
    const ask = line('assistant', [{ type: 'tool_use', id: 'q1', name: 'AskUserQuestion', input: { questions: [{ question: 'Which?', header: 'H', options: [{ label: 'A', description: 'a' }] }] } }], { id: 'm1', at: T(0), stop_reason: 'tool_use' });
    const r = rig({ deps: { alert } });
    r.state.conversation = [said('pick', { at: T(0) }), ask];
    const id = await r.started();
    await r.refresh(id);
    await flush();
    r.holds(id, 'archived');
    await r.swept();
    const before = told.length;
    r.holds(id, 'active');
    let late = null;
    r.state.onControl = (_q, c) => { const is = c.usual(); late = () => c.says(is); };
    r.clock.advance(MIN);
    const sweeping = r.service.sweep();
    await flush();
    expect(r.service.remove(id).status).toBe(200);
    late();
    await sweeping;
    await flush();
    expect(told).toHaveLength(before);
  });

  test('17: polls and peer syncs start no CLI; refresh=1 does, without being waited for, one at a time and not at once again', async () => {
    const { p, id } = await both();
    const r = p.A;
    r.service.overview();
    r.service.hidden();
    r.service.shared();
    await p.both();
    await flush();
    expect([r.controls().length, p.B.controls().length]).toEqual([0, 0]);
    r.state.onControl = () => {}; // never answers
    expect(r.service.overview(true).body.sessions.map((s) => s.id)).toEqual([id]);
    await flush();
    r.clock.advance(MIN);
    r.service.overview(true);
    await flush();
    expect(r.controls()).toHaveLength(1); // still the one under way
    r.clock.advance(MIN); // it is given up
    await flush();
    r.state.onControl = null;
    r.clock.advance(svc.SWEEP_MIN_GAP_MS);
    r.service.overview(true);
    await flush();
    r.service.overview(true);
    await flush();
    expect(r.controls()).toHaveLength(2);
  });

  test('17: the timer asks by itself, every few minutes', async () => {
    const { r, id } = await one({ background: true });
    r.holds(id, 'archived');
    r.clock.advance(MIN);
    await flush();
    expect(r.archived()).toEqual([id]);
    for (let i = 0; i < 20; i++) { r.clock.advance(MIN); await flush(); }
    expect(r.controls()).toHaveLength(1 + Math.floor((20 * MIN) / svc.SWEEP_EVERY_MS));
    r.service.shutdown();
  });

  test('18: a sweep holds up no message, and a stopping server kills it', async () => {
    const { r, id } = await one();
    r.state.onControl = () => {};
    r.clock.advance(MIN);
    const sweeping = r.service.sweep();
    await flush();
    expect((await r.service.send(id, { text: 'go', requestId: r.rid() })).status).toBe(200);
    const [child] = r.controls();
    expect(child.killed).toBe(false);
    const spawned = r.child.calls.length;
    r.service.shutdown();
    await sweeping;
    expect(child.killed).toBe(true);
    expect(r.child.calls.length).toBe(spawned);
  });

  test('19: a login that reaches none of them is asked less and less, said once, and no state changes', async () => {
    const { r, id } = await one({ background: true });
    r.state.onControl = (_q, c) => c.says({ status: 'unavailable', reason: 'failed' });
    const before = r.one(id);
    for (let i = 0; i < 24 * 60; i++) { r.clock.advance(MIN); await flush(); }
    expect(r.controls().length).toBeGreaterThan(3);
    expect(r.controls().length).toBeLessThan(15);
    expect(r.one(id)).toEqual(before);
    expect(r.state.logs.filter((m) => m.includes('cannot be asked'))).toHaveLength(1);
    r.service.shutdown();
  });

  test('20: answers are matched by request id, through noise and split lines; one not answered is no news', async () => {
    const r = rig();
    const ids = [await r.started(), await r.started({ project: 'two' }), await r.started({ project: 'three' })];
    for (const id of ids) r.holds(id, 'archived');
    const held = [];
    r.state.onControl = (q, c) => {
      held.push([q, c]);
      if (held.length < 3) return;
      const line2 = (i) => {
        const [request, at] = held[i];
        const held3 = r.state.remote.get(request.session_id);
        return `${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: at.requestId, response: { status: 'ok', session: { lifecycle_status: held3.lifecycle } } } })}\n`;
      };
      const out = c.call.child.stdout;
      out.emit('data', 'not json\n{"type":"system"}\n{"type":"control_response"}\n');
      const last = line2(2);
      out.emit('data', last.slice(0, 30));
      out.emit('data', last.slice(30) + line2(0)); // the middle one is never answered
      c.call.child.emit('close', 0);
    };
    await r.swept();
    expect(r.archived().sort()).toEqual([ids[0], ids[2]].sort());
    expect(r.listed()).toEqual([ids[1]]);
    held.length = 0;
    r.state.onControl = null;
    await r.swept();
    expect(r.archived()).toHaveLength(3);
    expect(r.controls().at(-1).ended).toBe(true); // stdin closed after the last answer
  });

  test('21: a message to a hidden one is refused plainly and not sent; the CLI\'s own refusal hides nothing by itself', async () => {
    const { r, id } = await one();
    r.holds(id, 'archived');
    await r.swept();
    const sent = await r.service.send(id, { text: 'hello', requestId: r.rid() });
    expect(sent).toEqual({ status: 409, body: { error: cliLib.ARCHIVED_SAYS, reason: 'archived' } });
    expect(r.sends()).toHaveLength(0);
    expect((await r.service.transcript(id, false)).body).toMatchObject({ session: { archived: true }, messages: expect.any(Array) });
    r.holds(id, 'active');
    await r.swept();
    r.state.onControl = () => {}; // claude.ai does not say
    r.state.onSend = () => ({ out: `${JSON.stringify({ ok: false, error: `cloud session ${r.sidOf(id)} is archived and cannot accept new messages` })}\n`, code: 1 });
    const requestId = r.rid();
    r.clock.advance(MIN);
    for (let i = 0; i < 2; i++) {
      const res = await r.service.send(id, { text: 'hello', requestId });
      expect(res).toEqual({ status: 409, body: { error: cliLib.ARCHIVED_SAYS, reason: 'archived' } });
      expect(res.body.error).not.toContain('session_');
    }
    expect(r.sends()).toHaveLength(1);
    await flush();
    expect(r.listed()).toEqual([id]);
    expect(r.controls().length).toBeGreaterThan(2); // claude.ai was asked
    r.service.shutdown();
  });

  test('22: the hidden ones as rows, newest first', async () => {
    const r = rig();
    const first = await r.started();
    r.clock.advance(MIN);
    const second = await r.started({ project: 'two' });
    r.holds(first, 'archived');
    r.holds(second, 'archived');
    await r.swept();
    const rows = r.service.hidden().body.sessions;
    expect(rows.map((s) => [s.id, s.archived])).toEqual([[second, true], [first, true]]);
    expect(r.service.overview().body.archived.map((s) => s.id)).toEqual([second, first]);
  });

  test('25: no archive for one that is starting, has no session id, or has a message going out', async () => {
    const r = rig();
    expect((await archivePost(r, 'local-0000000000000000')).status).toBe(404);
    r.state.autoStart = false;
    const starting = await r.started();
    expect((await archivePost(r, starting)).status).toBe(409);
    r.state.terms[0].exit(1);
    await flush();
    expect(r.one(starting).state).toBe('failed');
    expect((await archivePost(r, starting)).status).toBe(409);
    r.state.autoStart = true;
    const id = await r.started({ project: 'two' });
    r.state.onSend = () => 'hang';
    const sending = r.service.send(id, { text: 'x', requestId: r.rid() });
    await flush();
    expect((await archivePost(r, id)).status).toBe(409);
    expect(r.controls()).toHaveLength(0);
    r.clock.advance(MIN);
    await sending;
  });
});
