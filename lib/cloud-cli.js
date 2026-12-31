'use strict';
// #975 - the things this server asks the Claude CLI about a cloud session (measured, CLI 2.1.358,
// docs/findings/operations.md):
//   start  needs a TTY: `claude --cloud=<prompt>` in a short-lived pty, in a clean clone;
//   send   `claude -p --cloud <session_id>`, the text on stdin, no reply waited for;
//   read   `claude -p /cost --teleport <session_id>`: no model call, it writes the conversation to a
//          local transcript, which is parsed and deleted here;
//   control  (#1003) `claude -p` in stream-json mode with control requests on its stdin and no prompt: is a
//          session archived, and archive it.
// Every child is one THIS module spawned, and only those are ever killed. Never a shell.

const fs = require('fs');
const path = require('path');
const { spawn: nodeSpawn } = require('child_process');
const { stripAnsi } = require('./ansi');
const { matchBlockingPrompt, renderColumns, CR } = require('./blocking-prompt');
const { getAdapter } = require('./agents');
const { isAllowedTranscriptPath, claudeProjectDirName } = require('./transcript');
const { readConversation } = require('./cloud-transcript');
const { killTree } = require('./git-safe');

const TIMINGS = Object.freeze({
  startMs: 45 * 1000,     // a start with no session id by then is given up
  silenceMs: 15 * 1000,   // ...and so is one that goes quiet this long
  answerGapMs: 600,       // #430: one key per quiet period, after that key's redraw
  settleMs: 3000,         // the id is printed: the CLI exits by itself; stop it if it does not
  sendMs: 30 * 1000,
  readMs: 3 * 60 * 1000,  // 23 s measured on a machine short of memory (#985); nobody waits for it
  controlMs: 45 * 1000,   // under 1 s measured; a loaded machine starts the CLI far slower
});
const MAX_KEYS = 8;
const PTY_COLS = 400; // wide, so the trust screen's folder path is never wrapped
const CARRY = 64 * 1024;
const OUTPUT_CAP = 400 * 1000;
const MESSAGE_CAP = 200;
const LINE_CAP = 1000 * 1000;
const MAYBE_CREATED = 'it may have been created: check claude.ai/code';
const UPLOAD_REFUSED = 'not starting from GitHub: connect GitHub at claude.ai/code';
const UPLOAD_SCREEN = /^\s*Upload\s*this\s*repository\s*to\s*Anthropic\?/im;
const REFUSE_IMPORTS = 'No, disable external imports';
const ARCHIVED_RE = /is archived and cannot accept new messages/i;
const ARCHIVED_SAYS = 'it is archived at claude.ai, so it takes no new messages';
const MAYBE_ARCHIVED = 'it may have been archived; nothing was removed here';
const SESSION_ID_RE = /^session_[A-Za-z0-9]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CONTROLS = /[\u0000-\u001f\u007f-\u009f]+/g;
const WIN_PATH = /(?:(?<![A-Za-z])[A-Za-z]:|\\\\[^\\/\s]+|~)[\\/](?:[^\\/:*?"<>|\r\n]+[\\/])*[^\\/:*?"<>|\s]*/g;
const UNIX_PATH = /(?<![A-Za-z0-9.:/_-])\/(?:[^\s/"'<>]+\/)+[^\s"'<>]*/g;

/** The CLI's (or git's) own words, fit for the wire: no escapes, controls, paths or ids; capped. */
function cliMessage(text) {
  const t = stripAnsi(String(text || ''))
    .replace(CONTROLS, ' ')
    .replace(WIN_PATH, '<path>')
    .replace(UNIX_PATH, '<path>')
    .replace(/\benv_[A-Za-z0-9]+/g, '<environment>')
    .replace(/\bsk-ant-[A-Za-z0-9_-]+/g, '<token>')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > MESSAGE_CAP ? `${t.slice(0, MESSAGE_CAP - 1)}…` : t;
}

const startArgs = (prompt, model, settingsFile) => [`--cloud=${prompt}`, '--model', model, ...(settingsFile ? ['--settings', settingsFile] : [])];
const sendArgs = (sessionId) => ['-p', '--cloud', sessionId, '--output-format', 'json'];
// `--strict-mcp-config` and `--setting-sources ""` keep the cloud branch's hooks and MCP servers from running here.
const readArgs = (sessionId) => ['-p', '/cost', '--teleport', sessionId, '--strict-mcp-config', '--setting-sources', '', '--output-format', 'json'];

// `--strict-mcp-config` and `--setting-sources ""`: nothing of any project is loaded, as for a read.
const controlArgs = () => ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--strict-mcp-config', '--setting-sources', ''];

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const idTail = (v) => String(v).replace(/^(?:session|cse)_/, '');

/** One `get_cloud_session` answer about [sessionId]: null = it says nothing about it. `lifecycle` is 'archived'
 *  or 'active' only when it says exactly that: these are internal requests, and a later CLI may answer others. */
function readCloudState(sessionId, a) {
  if (!isObject(a)) return null;
  if (a.status === 'unavailable') return { lifecycle: null, unavailable: true, lastEventAt: null };
  const s = a.session;
  if (a.status !== 'ok' || !isObject(s)) return null;
  if ([s.id, s.session_id, a.session_id].some((v) => v !== undefined && v !== null && idTail(v) !== idTail(sessionId))) return null;
  const at = typeof s.last_event_at === 'string' ? Date.parse(s.last_event_at) : s.last_event_at;
  const known = s.lifecycle_status === 'archived' || s.lifecycle_status === 'active';
  return { lifecycle: known ? s.lifecycle_status : null, unavailable: false, lastEventAt: Number.isFinite(at) ? at : null };
}

/** What a start has printed: `Created cloud session: <title>`, then the address. [ended] = no more is coming. */
function parseCreated(rendered, ended) {
  const m = /Created\s*cloud\s*session:[ \t]*([^\n]*)/.exec(rendered);
  if (!m) return { created: false, title: null, sessionId: null };
  const rest = rendered.slice(m.index + m[0].length);
  // A chunk may end inside the id: it counts only when something follows it, or nothing more will.
  const id = new RegExp(`(?:claude\\.ai/code/|--teleport\\s+)(session_[A-Za-z0-9]+)${ended ? '' : '(?=[^A-Za-z0-9])'}`).exec(rest);
  const title = m[1].replace(CONTROLS, ' ').trim().slice(0, 120);
  return { created: true, title: title || null, sessionId: id ? id[1] : null };
}

const normDir = (s) => {
  const t = String(s).trim().replace(/[\\/]+/g, '/').replace(/\/$/, '');
  return process.platform === 'win32' ? t.toLowerCase() : t;
};
/** Does a line of this screen name one of [dirs], whole? */
function namesDir(rendered, dirs) {
  const want = new Set(dirs.map(normDir));
  return rendered.split('\n').some((l) => want.has(normDir(l)));
}

const lastJson = (out) => {
  const lines = String(out || '').trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (!l.startsWith('{')) continue;
    try { return JSON.parse(l); } catch { /* not this line */ }
  }
  return null;
};

/**
 * @param {object} [deps] spawn, ptySpawn, timers {setTimeout, clearTimeout}, timings, kill(child),
 *   projectsRoots() -> the folders a transcript may be written under.
 */
function createCloudCli(deps = {}) {
  const spawn = deps.spawn || nodeSpawn;
  const ptySpawn = deps.ptySpawn || ((file, args, opts) => require('node-pty').spawn(file, args, opts));
  const timers = deps.timers || { setTimeout, clearTimeout };
  const T = { ...TIMINGS, ...(deps.timings || {}) };
  const kill = deps.kill || ((child) => {
    if (!child) return;
    if (process.platform === 'win32' && child.pid) killTree(child.pid);
    else { try { child.kill(); } catch { /* already gone */ } }
  });
  const projectsRoots = deps.projectsRoots || (() => []);
  const live = new Set(); // stop functions of the children running now
  let closed = false;     // shutdown(): no control child is started after it

  /** Drive `claude --cloud` in a pty. Resolves { ok:true, sessionId, title } or { ok:false, reason }. */
  function start({ argv, cwd, dirs, env }) {
    const cfg = getAdapter('claude').blockingPrompts;
    return new Promise((resolve) => {
      let term = null;
      let buf = '';
      let done = false;
      let exited = false;
      let keys = 0;
      let drawn = false;      // output since the last key
      let confirmed = false;  // the trust screen was answered: a session may now be in the making
      let overall = null, silence = null, quiet = null, settle = null;
      const off = (t) => { if (t !== null) timers.clearTimeout(t); };

      const outcome = (why, code, detail) => {
        const text = renderColumns(buf);
        const c = parseCreated(text, true);
        if (c.sessionId) return { ok: true, sessionId: c.sessionId, title: c.title };
        const no = (reason) => ({ ok: false, reason });
        if (why === 'upload') return no(UPLOAD_REFUSED);
        if (why === 'spawn') return no(`could not start the CLI: ${cliMessage(detail)}`);
        if (c.created) return no(`the CLI printed no session id; ${MAYBE_CREATED}`);
        if (why === 'stopped') return no(`the server stopped while it was starting; ${MAYBE_CREATED}`);
        const said = cliMessage(text.split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).join(' '));
        if (why === 'exit') {
          if (code === 0) return no(`${said || 'the CLI ended without creating a session'}; ${MAYBE_CREATED}`);
          return no(said || `the CLI exited with code ${code}`);
        }
        const dialog = matchBlockingPrompt(buf, cfg);
        if (dialog && dialog.live && !confirmed) return no(`the CLI stopped at a question this server does not answer: ${cliMessage(dialog.options.join(' / '))}`);
        return no(`${why === 'silence' ? 'the CLI went quiet' : 'the CLI did not finish in time'}; ${MAYBE_CREATED}`);
      };

      const stop = () => finish('stopped');
      function finish(why, code, detail) {
        if (done) return;
        done = true;
        live.delete(stop);
        [overall, silence, quiet, settle].forEach(off);
        if (term && !exited) { try { term.kill(); } catch { /* already gone */ } }
        resolve(outcome(why, code, detail));
      }

      const listen = () => { off(silence); silence = timers.setTimeout(() => finish('silence'), T.silenceMs); };

      function answer() {
        if (done || !drawn || keys >= MAX_KEYS) return;
        const m = matchBlockingPrompt(buf, cfg);
        if (!m || !m.live) return;
        let key = null;
        if (m.id === 'folder-trust') key = namesDir(renderColumns(buf), dirs) ? m.key : null;
        // The clone root may sit under a CLAUDE.md that imports files: refuse them, by pressing Enter only
        // while the highlight is already on the refusing row.
        else if (m.options[m.cursor] === REFUSE_IMPORTS) key = CR;
        if (!key) return;
        keys++;
        drawn = false;
        if (key === CR && m.id === 'folder-trust') confirmed = true;
        try { term.write(key); } catch { /* gone: onExit reports it */ }
        listen();
      }

      live.add(stop);
      try {
        // `name` sets no TERM on Windows, and without one claude draws the trust arrow as '>' (#988).
        term = ptySpawn(argv[0], argv.slice(1), { name: 'xterm-256color', cols: PTY_COLS, rows: 50, cwd, env: { ...env, TERM: 'xterm-256color' }, useConptyDll: true });
      } catch (e) { finish('spawn', null, e.message); return; }
      overall = timers.setTimeout(() => finish('timeout'), T.startMs);
      listen();
      term.onData((d) => {
        if (done) return;
        buf = (buf + d).slice(-CARRY);
        drawn = true;
        listen();
        off(quiet);
        quiet = timers.setTimeout(answer, T.answerGapMs);
        const text = renderColumns(buf);
        const c = parseCreated(text, false);
        // Never accept the upload: its consent is lasting. Kill at once, press nothing.
        if (!c.created && UPLOAD_SCREEN.test(text)) finish('upload');
        else if (c.sessionId && settle === null) settle = timers.setTimeout(() => finish('settled'), T.settleMs);
      });
      term.onExit((e) => { exited = true; finish('exit', e && e.exitCode); });
    });
  }

  /** One non-TTY run: the text on stdin, everything it printed back. [onCut] runs when we stop it. */
  function run({ argv, cwd, env, input, timeoutMs, onCut }) {
    return new Promise((resolve) => {
      let child = null;
      let done = false;
      let out = '', err = '';
      let timer = null;
      const finish = (r) => {
        if (done) return;
        done = true;
        live.delete(stop);
        if (timer !== null) timers.clearTimeout(timer);
        resolve({ out, err, ...r });
      };
      const stop = () => {
        kill(child);
        // Now, because a stopping server runs no further line; and again once the child is really gone.
        if (onCut && child) { onCut(); child.once('close', onCut); }
        finish({ spawned: true, timedOut: true });
      };
      try {
        child = spawn(argv[0], argv.slice(1), { cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) { finish({ spawned: false, error: e.message }); return; }
      live.add(stop);
      timer = timers.setTimeout(stop, timeoutMs);
      child.on('error', (e) => finish({ spawned: false, error: e.message }));
      child.on('close', (code) => finish({ spawned: true, code }));
      child.stdout.on('data', (d) => { if (out.length < OUTPUT_CAP) out += d; });
      child.stderr.on('data', (d) => { if (err.length < OUTPUT_CAP) err += d; });
      child.stdin.on('error', () => { /* it died before reading; 'close' reports it */ });
      child.stdin.end(input || '');
    });
  }

  /** { ok:true } or { ok:false, error, maybeSent }. Never retried here. */
  async function send({ command, sessionId, text, cwd, env }) {
    if (!SESSION_ID_RE.test(sessionId)) return { ok: false, error: 'no usable session id', maybeSent: false };
    const r = await run({ argv: [...command, ...sendArgs(sessionId)], cwd, env, input: text, timeoutMs: T.sendMs });
    if (!r.spawned) return { ok: false, error: `could not run the CLI: ${cliMessage(r.error)}`, maybeSent: false };
    if (r.timedOut) return { ok: false, error: 'the CLI did not answer in time', maybeSent: true };
    const j = lastJson(r.out);
    if (j && j.ok === true) return { ok: true };
    // #1003 - the CLI's words name the session id, so they are not passed on.
    if (j && j.ok === false && ARCHIVED_RE.test(String(j.error))) return { ok: false, error: ARCHIVED_SAYS, maybeSent: false, reason: 'archived' };
    if (j && j.ok === false) return { ok: false, error: cliMessage(j.error) || 'the CLI refused the message', maybeSent: false };
    return { ok: false, error: cliMessage(r.err || r.out) || `the CLI exited with code ${r.code}`, maybeSent: true };
  }

  /**
   * #1003 - control requests on one CLI's stdin: no prompt, no model call, and nothing else is ever written
   * there. Resolves { answers (by index; a hole = no answer), sent, costly, error }.
   */
  function control({ command, cwd, env, requests }) {
    return new Promise((resolve) => {
      const answers = new Array(requests.length);
      let child = null, timer = null;
      let done = false, sent = false, costly = false;
      let got = 0, buf = '', err = '';
      const finish = (error) => {
        if (done) return;
        done = true;
        live.delete(stop);
        if (timer !== null) timers.clearTimeout(timer);
        resolve({ answers, sent, costly, error: got === requests.length ? null : cliMessage(error || err) || 'the CLI did not answer' });
      };
      const stop = () => { kill(child); finish('the CLI did not answer in time'); };
      const write = (id, request) => child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`);
      function take(line) {
        let j;
        try { j = JSON.parse(line); } catch { return; } // noise
        if (!isObject(j)) return;
        if (j.type === 'result') { costly = costly || j.total_cost_usd > 0 || j.num_turns > 0; return; }
        const r = j.type === 'control_response' ? j.response : null;
        if (!isObject(r)) return;
        if (r.request_id === 'init') {
          if (sent) return;
          if (r.subtype !== 'success') { kill(child); finish('the CLI refused the control session'); return; }
          sent = true;
          requests.forEach((q, i) => write(`r${i}`, q));
          return;
        }
        const i = requests.findIndex((q, n) => r.request_id === `r${n}`);
        if (i < 0 || answers[i] !== undefined) return;
        answers[i] = r.subtype === 'success' && isObject(r.response) ? r.response : { status: 'error' };
        got += 1;
        if (got < requests.length) return;
        child.stdin.end(); // it exits by itself; stopped if it does not
        timers.clearTimeout(timer);
        timer = timers.setTimeout(() => { kill(child); finish(); }, T.settleMs);
      }
      if (closed) { finish('the server is stopping'); return; }
      try {
        child = spawn(command[0], [...command.slice(1), ...controlArgs()], { cwd, env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
        live.add(stop);
        timer = timers.setTimeout(stop, T.controlMs);
        child.on('error', (e) => finish(e.message));
        child.on('close', () => { if (buf) take(buf); finish(); });
        child.stdout.on('data', (d) => {
          if (done) return;
          const lines = (buf + d).split('\n');
          buf = lines.pop().slice(-LINE_CAP);
          try { for (const l of lines) take(l); } catch (e) { kill(child); finish(e.message); }
        });
        child.stderr.on('data', (d) => { if (err.length < OUTPUT_CAP) err += d; });
        child.stdin.on('error', () => { /* it died before reading; 'close' reports it */ });
        write('init', { subtype: 'initialize' });
      } catch (e) { kill(child); finish(e.message); }
    });
  }

  /** What claude.ai says of each of [sessionIds]: { states: Map(id -> readCloudState), costly, error }. A
   *  session with no entry was not answered for. */
  async function states({ command, cwd, env, sessionIds }) {
    const ids = sessionIds.filter((s) => SESSION_ID_RE.test(s));
    if (!ids.length) return { states: new Map(), costly: false, error: null };
    const r = await control({ command, cwd, env, requests: ids.map((id) => ({ subtype: 'get_cloud_session', session_id: id })) });
    const out = new Map();
    ids.forEach((id, i) => { const s = readCloudState(id, r.answers[i]); if (s) out.set(id, s); });
    return { states: out, costly: r.costly, error: r.error };
  }

  /** Archive it at claude.ai. { ok:true } = it is archived; { ok:false, error, maybeArchived }. A request that
   *  was not confirmed is looked at once, never repeated here. */
  async function archive({ command, sessionId, cwd, env }) {
    const no = (error, maybeArchived = false) => ({ ok: false, error, maybeArchived });
    if (!SESSION_ID_RE.test(sessionId)) return no('no usable session id');
    const r = await control({ command, cwd, env, requests: [{ subtype: 'update_cloud_session', session_id: sessionId, action: 'archive' }] });
    const a = r.answers[0];
    if (a && a.status === 'ok') return { ok: true };
    if (!r.sent) return no(`it was not archived: ${r.error}`);
    const is = (await states({ command, cwd, env, sessionIds: [sessionId] })).states.get(sessionId);
    if (is && is.lifecycle === 'archived') return { ok: true }; // already was, or the answer was lost
    // Refused (it was answered) and seen as it was.
    if (a && is && is.lifecycle === 'active') return no('claude.ai did not archive it; nothing was removed here');
    if (a && is && is.unavailable) return no('the Claude account on this server cannot reach it; nothing was removed here');
    return no(MAYBE_ARCHIVED, true);
  }

  /** `<root>/<any project>/<id>.jsonl`, and only one that really is under that root. */
  function findTranscript(id) {
    for (const root of projectsRoots()) {
      let dirs;
      try { dirs = fs.readdirSync(root); } catch { continue; }
      for (const d of dirs) {
        const file = path.join(root, d, `${id}.jsonl`);
        try {
          if (!fs.lstatSync(file).isFile()) continue;
          const real = fs.realpathSync.native(file);
          if (isAllowedTranscriptPath(real, fs.realpathSync.native(root)) && path.basename(real) === `${id}.jsonl`) return real;
        } catch { /* not in this one */ }
      }
    }
    return null;
  }

  /** The transcripts in the project folder of [cwd] itself. No other folder, and no link. */
  function transcriptsOf(cwd) {
    let real = cwd;
    try { real = fs.realpathSync.native(cwd); } catch { /* the given path will do */ }
    const found = [];
    for (const root of projectsRoots()) {
      for (const name of new Set([cwd, real].map(claudeProjectDirName))) {
        const dir = path.join(root, name);
        try {
          if (!name || !fs.lstatSync(dir).isDirectory()) continue;
          for (const f of fs.readdirSync(dir)) {
            const file = path.join(dir, f);
            if (f.endsWith('.jsonl') && UUID_RE.test(f.slice(0, -6)) && fs.lstatSync(file).isFile()) found.push(file);
          }
        } catch { /* no such folder yet */ }
      }
    }
    return found;
  }

  /** { ok:true, messages, ended, costly, raw } (raw: the transcript itself, for the usage ledger, #997) or { ok:false, error, costly }. */
  async function read({ command, sessionId, cwd, env }) {
    if (!SESSION_ID_RE.test(sessionId)) return { ok: false, error: 'no usable session id', costly: false };
    // A read that is cut names no session id, so what it wrote is found by what is new since it began.
    const before = new Set(transcriptsOf(cwd));
    const dropNew = () => {
      for (const file of transcriptsOf(cwd)) {
        if (!before.has(file)) { try { fs.unlinkSync(file); } catch { /* gone */ } }
      }
    };
    const r = await run({ argv: [...command, ...readArgs(sessionId)], cwd, env, timeoutMs: T.readMs, onCut: dropNew });
    if (!r.spawned) return { ok: false, error: `could not run the CLI: ${cliMessage(r.error)}`, costly: false };
    if (r.timedOut) return { ok: false, error: 'the read did not finish in time', costly: false };
    const j = lastJson(r.out);
    if (!j) return { ok: false, error: cliMessage(r.err || r.out) || `the CLI exited with code ${r.code}`, costly: false };
    const costly = j.total_cost_usd > 0 || j.num_turns > 0;
    const id = typeof j.session_id === 'string' && UUID_RE.test(j.session_id) ? j.session_id : null;
    // The file is ours: left behind, each read would add a copy to the usage ledger and the session lists.
    const file = id ? findTranscript(id) : null;
    try {
      if (j.is_error) return { ok: false, error: cliMessage(j.result || r.err) || 'the read failed', costly };
      if (!file) return { ok: false, error: cliMessage(r.err) || 'the read wrote no transcript', costly };
      const raw = fs.readFileSync(file, 'utf8');
      return { ok: true, costly, raw, ...readConversation(raw, (deps.now || Date.now)()) };
    } catch (e) {
      return { ok: false, error: `the transcript could not be read: ${cliMessage(e.code || e.message)}`, costly };
    } finally {
      if (file) { try { fs.unlinkSync(file); } catch { /* gone */ } }
    }
  }

  /** Stop the children running now: only those this module spawned. */
  function shutdown() {
    closed = true;
    for (const stop of [...live]) { try { stop(); } catch { /* gone */ } }
  }

  return { start, send, read, states, archive, shutdown, running: () => live.size };
}

module.exports = {
  createCloudCli, cliMessage, parseCreated, startArgs, sendArgs, readArgs, controlArgs, readCloudState, namesDir,
  TIMINGS, MAYBE_CREATED, MAYBE_ARCHIVED, ARCHIVED_SAYS, UPLOAD_REFUSED,
};
