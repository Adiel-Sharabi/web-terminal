// @ts-check
// A session's status tracks the AGENT'S TURN, not the work running inside it.
// `run_in_background` returns as soon as the command is LAUNCHED, so PostToolUse
// fires immediately, the turn ends, Stop flips the session to idle — and the dot
// is green while a build is still running. Reported on Office: a session running
// "Launch host unit-test gate" showed idle.
//
// Status is deliberately NOT changed (from the agent's point of view it really is
// idle). This is the separate fact, and the transcript carries both ends of it,
// which is why no new hook — and no cold restart — is required.
//
// Every shape below was copied from a REAL transcript (~/.claude/projects/*.jsonl),
// not invented: the launch text, the task-notification block, and the statuses
// (`completed`, `killed`) are all as Claude Code actually writes them.
const { test, expect, request: pwRequest } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const { scanBackgroundTasks } = require('../lib/background-tasks');
const agents = require('../lib/agents');
const { claudeProjectsRoot } = require('./test-helpers');

const BASE = 'http://127.0.0.1:17681';
const AUTH = { user: 'testuser', password: 'testpass:colon' };

async function authCtx() {
  const ctx = await pwRequest.newContext({ baseURL: BASE });
  const loginRes = await ctx.post('/login', {
    form: { user: AUTH.user, password: AUTH.password },
    maxRedirects: 0,
  });
  const setCookie = loginRes.headers()['set-cookie'];
  await ctx.dispose();
  return pwRequest.newContext({
    baseURL: BASE,
    extraHTTPHeaders: { Cookie: setCookie.split(';')[0] },
  });
}

/** One JSONL line: the assistant launching a backgrounded Bash. */
function launchLine(toolUseId, description, timestamp = '2026-07-29T09:47:00.000Z') {
  return JSON.stringify({
    timestamp,
    message: {
      content: [{
        type: 'tool_use',
        id: toolUseId,
        name: 'Bash',
        input: { command: 'npm run build', description, run_in_background: true },
      }],
    },
  });
}

/** One JSONL line: the tool_result that hands back the background id. */
function launchResultLine(toolUseId, bgId, timestamp = '2026-07-29T09:47:01.000Z') {
  return JSON.stringify({
    timestamp,
    message: {
      content: [{
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: `Command running in background with ID: ${bgId}. Output is being ` +
          `written to: C:\\Users\\yourname\\AppData\\Local\\Temp\\claude\\p\\s\\tasks\\${bgId}.output. ` +
          `You will be notified when it completes.`,
      }],
    },
  });
}

/** One JSONL line: the injected notification that the task reached a terminal state. */
function finishLine(bgId, status = 'completed') {
  return JSON.stringify({
    timestamp: '2026-07-29T09:53:00.000Z',
    message: {
      content: [{
        type: 'text',
        text: `<task-notification>\n<task-id>${bgId}</task-id>\n` +
          `<tool-use-id>toolu_01ABC</tool-use-id>\n<status>${status}</status>\n` +
          `<summary>Background command "npm run build" completed</summary>\n</task-notification>`,
      }],
    },
  });
}

test.describe('scanBackgroundTasks — running = launched − finished', () => {
  test('a launched, unfinished command is reported running (the reported bug)', () => {
    const text = [
      launchLine('toolu_1', 'Launch host unit-test gate'),
      launchResultLine('toolu_1', 'bzsosbai7'),
    ].join('\n');
    const running = scanBackgroundTasks(text);
    expect(running).toHaveLength(1);
    expect(running[0].id).toBe('bzsosbai7');
    // The description is what makes the badge worth reading.
    expect(running[0].description).toBe('Launch host unit-test gate');
    expect(running[0].startedAt).toBe(Date.parse('2026-07-29T09:47:01.000Z'));
  });

  test('a finished command is not running', () => {
    const text = [
      launchLine('toolu_1', 'build'),
      launchResultLine('toolu_1', 'bzsosbai7'),
      finishLine('bzsosbai7', 'completed'),
    ].join('\n');
    expect(scanBackgroundTasks(text)).toHaveLength(0);
  });

  test('a killed command is finished too — any notification for that id ends it', () => {
    const text = [
      launchLine('toolu_1', 'build'),
      launchResultLine('toolu_1', 'bd5n06po2'),
      finishLine('bd5n06po2', 'killed'),
    ].join('\n');
    expect(scanBackgroundTasks(text)).toHaveLength(0);
  });

  test('only the unfinished one of several is reported', () => {
    const text = [
      launchLine('toolu_1', 'windows build'),
      launchResultLine('toolu_1', 'bbqnf6nhn'),
      launchLine('toolu_2', 'apk build'),
      launchResultLine('toolu_2', 'bht81bbyu'),
      finishLine('bbqnf6nhn', 'completed'),
    ].join('\n');
    const running = scanBackgroundTasks(text);
    expect(running.map(t => t.id)).toEqual(['bht81bbyu']);
    expect(running[0].description).toBe('apk build');
  });

  test('a task KILLED from the orchestrator is finished (no notification is written)', () => {
    // Caught against the live API: a suite I had stopped was still listed as
    // running. TaskStop writes NO <task-notification> — only the tool call — so
    // the launch never got an end and lingered until the age backstop.
    const killLine = JSON.stringify({
      timestamp: '2026-07-29T10:07:26.000Z',
      message: {
        content: [{ type: 'tool_use', id: 'toolu_kill', name: 'TaskStop', input: { task_id: 'bockzxmlr' } }],
      },
    });
    const text = [
      launchLine('toolu_1', 'Final full server suite run'),
      launchResultLine('toolu_1', 'bockzxmlr'),
      killLine,
    ].join('\n');
    expect(scanBackgroundTasks(text)).toEqual([]);
  });

  test('a QUOTED "Successfully stopped task" cannot end a running command', () => {
    // Same discipline as the launch side: the kill is read off the tool_use, never
    // off result text, so grepping transcripts can neither invent nor cancel a task.
    const quotedStop = JSON.stringify({
      timestamp: '2026-07-29T10:08:00.000Z',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_grep',
          content: 'Successfully stopped task: bzsosbai7 (some command)',
        }],
      },
    });
    const text = [
      launchLine('toolu_1', 'build'),
      launchResultLine('toolu_1', 'bzsosbai7'),
      quotedStop,
    ].join('\n');
    expect(scanBackgroundTasks(text).map(t => t.id)).toEqual(['bzsosbai7']);
  });

  test('a subagent task-notification cannot finish what it never launched', () => {
    // Subagents notify under their OWN ids (af5772d…). A finish is only ever
    // applied to an id seen launching, so an unrelated id matches nothing.
    const text = [
      launchLine('toolu_1', 'build'),
      launchResultLine('toolu_1', 'bzsosbai7'),
      finishLine('af5772d171a4d131d', 'completed'),
    ].join('\n');
    expect(scanBackgroundTasks(text).map(t => t.id)).toEqual(['bzsosbai7']);
  });

  test('a subagent notification alone never invents a running task', () => {
    expect(scanBackgroundTasks(finishLine('af5772d171a4d131d'))).toHaveLength(0);
  });

  test('QUOTED launch text is not a launch (caught against a real transcript)', () => {
    // This is the one that matters. A session that greps its own transcripts
    // records the sentence "Command running in background with ID: …" as
    // ordinary tool OUTPUT. Matching on the text alone reported 12 long-finished
    // builds as still running against a live 4.5MB transcript — a badge that
    // could never clear. A launch counts only when the result pairs back to a
    // run_in_background Bash tool_use, which quoted text never does.
    const quoted = JSON.stringify({
      timestamp: '2026-07-29T10:00:00.000Z',
      message: {
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_grep', // a Bash GREP, not a background launch
          content: 'RESULT(bg Bash) = Command running in background with ID: bzsosbai7. ' +
            'Output is being written to: ...',
        }],
      },
    });
    expect(scanBackgroundTasks(quoted)).toEqual([]);
  });

  test('an unpaired launch result is ignored — pairing is the discriminator', () => {
    // The cost of the rule above: a tail slicing between the tool_use and its
    // result loses that task. They are written as ADJACENT lines, so this is
    // vanishingly rare, and silence beats a badge that can never clear.
    expect(scanBackgroundTasks(launchResultLine('toolu_1', 'bzsosbai7'))).toEqual([]);
  });

  test('a partial first line (the usual tail fragment) does not throw', () => {
    const text = [
      '{"timestamp":"2026-07-29T09:00:00.000Z","message":{"cont', // truncated JSON
      launchLine('toolu_1', 'build'),
      launchResultLine('toolu_1', 'bzsosbai7'),
    ].join('\n');
    expect(scanBackgroundTasks(text).map(t => t.id)).toEqual(['bzsosbai7']);
  });

  test('the same command is never double-counted', () => {
    const text = [
      launchLine('toolu_1', 'build'),
      launchResultLine('toolu_1', 'bzsosbai7'),
      launchResultLine('toolu_1', 'bzsosbai7'), // replayed/duplicated line
    ].join('\n');
    expect(scanBackgroundTasks(text)).toHaveLength(1);
  });

  test('empty and absent input yield nothing and do not throw', () => {
    expect(scanBackgroundTasks('')).toEqual([]);
    // @ts-expect-error — deliberately abusive input
    expect(scanBackgroundTasks(null)).toEqual([]);
    // @ts-expect-error
    expect(scanBackgroundTasks(undefined)).toEqual([]);
  });

  test('an ordinary transcript with no background work reports nothing', () => {
    const text = JSON.stringify({
      timestamp: '2026-07-29T09:00:00.000Z',
      message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.js' } }] },
    });
    expect(scanBackgroundTasks(text)).toEqual([]);
  });
});

// An MCP call Claude Code moved to the background (measured on claude 2.1.346, interactive:
// a 200 s call was backgrounded at 120 s, the session read idle with NO live work). Line
// shapes copied from that probe's transcript.
test.describe('scanBackgroundTasks - a backgrounded MCP call is live work', () => {
  const mcpUse = (id, name = 'mcp__wt__wt_wait') => JSON.stringify({ timestamp: '2026-12-13T17:00:00.000Z',
    message: { content: [{ type: 'tool_use', id, name, input: { ids: ['x'] } }] } });
  const bgText = (task, tool = 'wt/wt_wait') => `MCP tool "${tool}" is still running after 120s. It was moved to the background as task ${task} and keeps running; you'll receive a notification with the result when it completes. You can keep working in the meantime. To stop it, use TaskStop with task_id "${task}". Note: it does not survive exiting this session.`;
  const mcpResult = (id, text) => JSON.stringify({ timestamp: '2026-12-13T17:02:00.000Z',
    message: { content: [{ tool_use_id: id, type: 'tool_result', content: [{ type: 'text', text }] }] } });
  const done = (task) => JSON.stringify({ timestamp: '2026-12-13T17:05:00.000Z', type: 'user',
    message: { role: 'user', content: `<task-notification>\n<task-id>${task}</task-id>\n<status>completed</status>\n<summary>MCP task ${task} (wt/wt_wait) completed.</summary>\n<result>\nok\n</result>\n</task-notification>` } });

  test('launched and not finished: one `mcp` entry named after the tool', () => {
    const running = scanBackgroundTasks([mcpUse('toolu_m1'), mcpResult('toolu_m1', bgText('ksoecwext'))].join('\n'));
    expect(running).toEqual([{ id: 'ksoecwext', kind: 'mcp', description: 'wt/wt_wait', startedAt: Date.parse('2026-12-13T17:02:00.000Z') }]);
  });

  test('its task-notification ends it', () => {
    expect(scanBackgroundTasks([mcpUse('toolu_m1'), mcpResult('toolu_m1', bgText('ksoecwext')), done('ksoecwext')].join('\n'))).toEqual([]);
  });

  test('TaskStop naming it ends it', () => {
    const stop = JSON.stringify({ timestamp: '2026-12-13T17:03:00.000Z', message: { content: [{ type: 'tool_use', id: 'toolu_s', name: 'TaskStop', input: { task_id: 'ksoecwext' } }] } });
    expect(scanBackgroundTasks([mcpUse('toolu_m1'), mcpResult('toolu_m1', bgText('ksoecwext')), stop].join('\n'))).toEqual([]);
  });

  test('an MCP result that merely QUOTES the sentence (a transcript read) is not a launch', () => {
    const quoted = 'wt_read transcript (data):\n' + bgText('quoted1');
    expect(scanBackgroundTasks([mcpUse('toolu_m2', 'mcp__wt__wt_read'), mcpResult('toolu_m2', quoted)].join('\n'))).toEqual([]);
  });

  test('the sentence in a NON-MCP result (a Read of a transcript) is not a launch', () => {
    const read = JSON.stringify({ timestamp: '2026-12-13T17:00:00.000Z', message: { content: [{ type: 'tool_use', id: 'toolu_r', name: 'Read', input: { file_path: 'x.jsonl' } }] } });
    expect(scanBackgroundTasks([read, mcpResult('toolu_r', bgText('quoted2'))].join('\n'))).toEqual([]);
  });
});

test.describe('the registry gates who is scanned at all', () => {
  test('only an agent that DECLARES the channel is scanned', () => {
    expect(agents.hasBackgroundTasksInTranscript('claude')).toBe(true);
    // Codex's rollout records no such thing — and a plain shell has no transcript
    // to resolve, so the default keeps their poll cost at exactly zero.
    expect(agents.hasBackgroundTasksInTranscript('codex')).toBe(false);
    expect(agents.hasBackgroundTasksInTranscript(null)).toBe(false);
    expect(agents.hasBackgroundTasksInTranscript('nope')).toBe(false);
  });
});

test.describe('GET /api/sessions carries backgroundTasks', () => {
  let ctx;
  let sessionId;

  test.beforeAll(async () => {
    ctx = await authCtx();
    const res = await ctx.post('/api/sessions', { data: { name: `BgTasks-${Date.now()}` } });
    sessionId = (await res.json()).id;
    expect(sessionId).toBeTruthy();
  });

  test.afterAll(async () => {
    if (sessionId) { try { await ctx.delete(`/api/sessions/${sessionId}`); } catch {} }
    await ctx.dispose();
  });

  test('every session reports the field, as an array', async () => {
    const list = await (await ctx.get('/api/sessions')).json();
    const s = list.find(x => x.id === sessionId);
    expect(s).toBeTruthy();
    expect(Array.isArray(s.backgroundTasks)).toBe(true);
    // A brand-new shell session has launched nothing.
    expect(s.backgroundTasks).toEqual([]);
  });

  test('the cluster list carries it for LOCAL sessions too', async () => {
    // The cluster merge shapes local rows field-by-field while spreading a peer's
    // row whole, so a field added only to /api/sessions shows a peer's builds and
    // never your own. Pin both paths.
    const data = await (await ctx.get('/api/cluster/sessions')).json();
    const s = data.sessions.find(x => x.id === sessionId);
    expect(s).toBeTruthy();
    expect(Array.isArray(s.backgroundTasks)).toBe(true);
  });

  test('the badge is independent of status — a session can be idle AND building', async () => {
    // The whole point: this rides alongside `status`, it does not modify it.
    const list = await (await ctx.get('/api/sessions')).json();
    const s = list.find(x => x.id === sessionId);
    expect(s.status).toBeTruthy();
    expect(s).toHaveProperty('backgroundTasks');
  });
});

// safeTranscriptPath() only trusts a .jsonl strictly under the realpath'd Claude
// projects root, so a fixture must live there. Mirrors transcript-api.spec.js.

// A launch whose finish never arrives must still stop being badged.
//
// Reported on Home 2026-07-30: an idle session with nothing alive in it showed
// "Full server suite with the running-shell detection", a command launched 16 HOURS
// earlier. Its transcript's last line was 30 seconds after that launch — Claude Code
// exited holding the task, so no <task-notification> was ever written. The 6h backstop
// exists for precisely that, and it did not fire: it was applied only on the path that
// re-SCANS the transcript, and an unfinished launch is by definition one whose
// transcript stopped growing, so the size cache short-circuited to the verdict formed
// while the task was minutes old — forever. The backstop's own trigger condition
// disabled it. Freshness is now decided on every return, cache hits included.
//
// The horizon is WT_BG_TASK_MAX_AGE_MS (2.5s under test, 6h in production), so this
// watches a real expiry rather than asserting around one.
test.describe('a stranded launch expires — a cached badge cannot outlive the backstop', () => {
  const FIXTURE_DIR = path.join(claudeProjectsRoot(), '__wt-bgtask-fixture__');
  const fixture = path.join(FIXTURE_DIR, `wt_bg_${process.pid}.jsonl`);
  let ctx;
  let sessionId;

  /** The launch pair, timestamped `when` — and NEVER a finish. */
  function writeStrandedLaunch(when) {
    fs.writeFileSync(fixture, [
      launchLine('toolu_stranded', 'Full server suite', when),
      launchResultLine('toolu_stranded', 'bgstranded', when),
    ].join('\n') + '\n', 'utf8');
  }

  test.beforeAll(async () => {
    ctx = await authCtx();
    fs.mkdirSync(FIXTURE_DIR, { recursive: true });
    writeStrandedLaunch(new Date().toISOString());
    // agent:'claude' — the registry gates who is scanned at all, so a plain shell
    // session would report nothing no matter what its transcript said.
    const res = await ctx.post('/api/sessions', {
      data: { name: `BgStranded-${Date.now()}`, agent: 'claude' },
    });
    sessionId = (await res.json()).id;
    expect(sessionId).toBeTruthy();
    // Stash the fixture as this session's transcript the way the real hook does.
    const hr = await ctx.post('/api/hook', {
      headers: { 'X-WT-Session-ID': sessionId },
      data: { hook_event_name: 'UserPromptSubmit', transcript_path: fixture, prompt: 'go' },
    });
    expect(hr.status()).toBe(200);
  });

  test.afterAll(async () => {
    if (sessionId) { try { await ctx.delete(`/api/sessions/${sessionId}`); } catch {} }
    try { fs.rmSync(FIXTURE_DIR, { recursive: true, force: true }); } catch {}
    await ctx.dispose();
  });

  test('badged while fresh, then cleared though the transcript never changes again', async () => {
    const badge = async () => {
      const list = await (await ctx.get('/api/sessions')).json();
      return (list.find(x => x.id === sessionId) || {}).backgroundTasks;
    };
    // Re-stamp immediately before the first read so the horizon is spent here, not on
    // session setup — this is the poll that primes the cache with a genuinely fresh task.
    writeStrandedLaunch(new Date().toISOString());
    expect(await badge()).toMatchObject([{ description: 'Full server suite' }]);

    const sizeAtLaunch = fs.statSync(fixture).size;
    const mtimeAtLaunch = fs.statSync(fixture).mtimeMs;
    await expect.poll(badge, { timeout: 20000, intervals: [500] }).toEqual([]);
    // The file is untouched — the badge cleared on age alone, which is the only thing
    // that can rescue a launch whose agent died before writing its finish.
    expect(fs.statSync(fixture).size).toBe(sizeAtLaunch);
    expect(fs.statSync(fixture).mtimeMs).toBe(mtimeAtLaunch);
  });
});
