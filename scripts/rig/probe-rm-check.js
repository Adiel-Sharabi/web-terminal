#!/usr/bin/env node
// #863 - which Bash commands stop a session that SKIPS permissions, what claude reports when it
// does, and whether a PermissionRequest hook can answer it.
//
// A real `claude --dangerously-skip-permissions` on a real PTY, but the MODEL is a fake endpoint on
// loopback that hands it scripted Bash calls one after another: no tokens, no login, the same
// commands every run. CLAUDE_CONFIG_DIR is a throwaway folder, so the user's hooks, settings and
// login are not read. Commands really run when allowed: keep every candidate harmless.
//
//   node scripts/rig/probe-rm-check.js                       every candidate, the hook denies
//   node scripts/rig/probe-rm-check.js --reply allow         the hook allows: did the command run?
//   node scripts/rig/probe-rm-check.js --reply none --only plain-rm-var --hold 150000
//                                                            nobody answers: what happens, and when
//   --file <path>  one extra candidate, the command read from a file
//   --json <path>  candidates from a JSON map { name: command } instead of the built-in ones
//   --ask 'Bash(echo:*)'  an `ask` rule in the settings: does it also ask, and with what payload?
// Env: CLAUDE_BIN. From a worktree set NODE_PATH to the main checkout's node_modules.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const local = path.join(__dirname, '..', '..', 'node_modules', 'node-pty');
const pty = require(fs.existsSync(local) ? local : 'node-pty');

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const REPLY = arg('reply', 'deny');
if (!['deny', 'allow', 'none'].includes(REPLY)) throw new Error('--reply is deny, allow or none');
const HOLD_MS = Number(arg('hold', '15000'));
const ONLY = arg('only', '').split(',').filter(Boolean);
const LIMIT_MS = Number(arg('timeout', '100000'));

const lines = (n) => Array.from({ length: n }, (_, i) => `row_${i} = {"k": "v${i}", 'q': [${i}, "it's"]}`).join('\n');
const C = {
  'plain-echo': 'echo hello',
  'heredoc-quoted-short': "cat <<'EOF' | wc -l\nhello\nEOF",
  'heredoc-quoted-9k': "cat <<'EOF' | wc -c\n" + lines(230) + '\nEOF',
  'heredoc-python-9k': "node - <<'EOF'\nconst a = `\n" + lines(200) + '\n`;\nconsole.log(a.length)\nEOF',
  'heredoc-unquoted-subst': 'cat <<EOF\nnow $(date +%s) and `echo x` ${HOME}\nEOF',
  'heredoc-word-rm': "cat <<'EOF' | wc -c\nThis text says rm -rf / but only as words.\nEOF",
  'heredoc-in-subst': 'X="$(cat <<\'EOF\'\nit\'s (a "test")\nEOF\n)"; echo "$X"',
  'two-heredocs': "cat <<'A' > a.txt\nfoo 'bar\nA\ncat <<'B' > b.txt\n$(x) `y`\nB\nwc -c a.txt b.txt",
  'dollar-quote': "echo $'a\\x41\\n\\'b'",
  'array-and-brace': 'a=(1 2 3); for i in "${a[@]}"; do echo "$i"; done; echo {1..3} ${a[@]:0:2}',
  'process-subst': 'diff <(echo a) <(echo b); true',
  'function-def': 'f() { local x="$1"; echo "${x##*/}"; }; f /a/b/c',
  'regex-test': 'x=abc; if [[ $x =~ ^a(b|c)+$ ]]; then echo "${BASH_REMATCH[1]}"; fi',
  'nested-subst': 'echo "$(echo "$(echo "$(echo "$(echo deep)")")")"',
  'many-subst': Array.from({ length: 60 }, (_, i) => `echo "$(echo ${i})"`).join('; '),
  'bash-c-echo': "bash -c 'echo inner; echo \"$0\"'",
  'eval-echo': 'x="echo hi"; eval "$x"',
  'case-stmt': 'case "$OSTYPE" in msys*) echo win;; *) echo other;; esac',
  'plain-rm-file': 'rm -f ./probe-none.txt',
  'plain-rm-var': 'S=./probe-none; rm -rf $S/run',
  'rm-unset-var': 'rm -rf "$PROBE_UNSET_DIR/run-none"',
  'rm-in-heredoc-run': "bash <<'EOF'\nS=./probe-none\nrm -rf $S/run\nEOF",
  'node-rmsync': "node -e \"require('fs').rmSync('./probe-none',{recursive:true,force:true})\"",
  'cr-in-command': 'echo a\r\necho b',
  'bg-and-trap': 'trap "echo bye" EXIT; (sleep 0.1; echo sub) & wait',
  'control-char': 'echo "a\u0001b"',
  'nbsp': 'echo a\u00a0b',
  'zsh-equals': 'echo =ls; echo ~+; echo a#b',
  'line-continuation': "printf '%s\\n' \\\n  one \\\n  two",
  'unbalanced-comment': "# don't stop here\necho ok # it's fine",
  'rm-subst-target': 'rm -rf "$(echo ./probe-none)/run"',
  'rm-backtick-target': 'rm -rf `echo ./probe-none`/run',
  'rm-var-glob': 'S=./probe-none; rm -rf "$S"/*',
  'rm-unset-bare': 'rm -rf $PROBE_UNSET_A/$PROBE_UNSET_B/none',
  'rm-loop-var': 'for d in probe-a probe-b; do rm -rf "$d"; done',
  'rm-in-function': 'c() { rm -rf "$1"; }; c ./probe-none',
  'rm-bash-c-var': 'S=./probe-none; bash -c "rm -rf $S/run"',
  'rm-after-heredoc': "S=./probe-none; cat > n.js <<'EOF'\nconsole.log(`it's ${1+1}`)\nEOF\nnode n.js; rm -rf $S/run",
  'rm-abs-temp': 'S=$(mktemp -d); rm -rf $S/run "$S"',
  'xargs-rm': 'printf "" | xargs -r rm -rf',
  'find-delete': 'find . -name "probe-none*" -delete',
  'unterminated-heredoc': "cat <<'EOF'\nno end here",
  'heredoc-js-template': "cat > n.js <<'EOF'\nconst f = (x) => `a${x}b`; // don't\nconsole.log(f('$(id)'), \"q'\")\nEOF\nnode n.js",
  'heredoc-in-func': "f() { cat <<'EOF'\nit's $(x\nEOF\n}; f",
  'arith-shift': 'x=$((1<<4)); echo $x; echo $(( x << 2 ))',
  'heredoc-delim-odd': "cat <<'E O F'\nit's\nE O F",
  'heredoc-delim-partquote': "cat <<E\"O\"F\nit's $HOME\nEOF",
  'comment-in-subst': 'x=$(echo a # it is\n); echo "$x"',
  'case-in-subst': 'x=$(case a in a) echo y;; esac); echo $x',
  'parameter-nest': 'v=a.b.c; echo "${v%"${v##*.}"}" ${v//./\\/}',
  'subst-60': Array.from({ length: 60 }, (_, i) => `v${i}="$(echo ${i})"`).join('\n'),
  'subst-110': Array.from({ length: 110 }, (_, i) => `v${i}="$(echo ${i})"`).join('\n'),
  'subst-110-from-file': "node -e \"let s='';for(let i=0;i<110;i++)s+='v'+i+'=\$(echo '+i+')\\n';require('fs').writeFileSync('s.sh',s+'echo end')\"; bash s.sh",
  'heredoc-dash-tab': "cat <<-EOF\n\tx \\\n\ty $((1+2))\n\tEOF",
};
if (arg('file')) C.file = fs.readFileSync(arg('file'), 'utf8');
if (arg('json')) { for (const k of Object.keys(C)) delete C[k]; Object.assign(C, JSON.parse(fs.readFileSync(arg('json'), 'utf8'))); }
const names = Object.keys(C).filter((k) => !ONLY.length || ONLY.includes(k) || (arg('file') && k === 'file'));
if (!names.length) throw new Error('no candidate named ' + ONLY.join(','));

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rmcheck-'));
const cwd = path.join(root, 'work');
const cfg = path.join(root, 'cfg');
fs.mkdirSync(cwd); fs.mkdirSync(cfg);
const t0 = Date.now();
const at = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
const rows = new Map(names.map((n) => [n, { hooks: [], result: null }]));
const byId = new Map(); // tool_use id -> candidate
let current = null, next = 0, finished = false, samplePayload = null, screenAtAsk = '';

function sse(res, content, stop) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const ev = (type, o) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
  ev('message_start', { message: { id: 'msg_' + Date.now(), type: 'message', role: 'assistant', model: 'claude-sonnet-5-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
  if (content.type === 'tool_use') {
    ev('content_block_start', { index: 0, content_block: { type: 'tool_use', id: content.id, name: content.name, input: {} } });
    ev('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(content.input) } });
  } else {
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: content.text } });
  }
  ev('content_block_stop', { index: 0 });
  ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } });
  ev('message_stop', {});
  res.end();
}

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (d) => { raw += d; });
  req.on('end', () => {
    let o = {}; try { o = JSON.parse(raw); } catch { /* not JSON */ }
    if (req.url === '/hook') {
      const e = o.hook_event_name;
      const who = byId.get(o.tool_use_id) || current;
      if (who) rows.get(who).hooks.push(e + (o.notification_type ? ':' + o.notification_type : '') + '@' + at());
      if (e === 'PermissionRequest') {
        if (!samplePayload) samplePayload = o;
        setTimeout(() => { if (!screenAtAsk) screenAtAsk = plain(buf).slice(-1800); }, 1500);
        if (REPLY !== 'none') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ hookSpecificOutput: { hookEventName: e, decision: REPLY === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: 'probe says no' } } }));
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end('{}');
    }
    if (!/\/v1\/messages(\?|$)/.test(req.url)) { res.writeHead(404, { 'Content-Type': 'application/json' }); return res.end('{"type":"error","error":{"type":"not_found_error","message":"no"}}'); }
    // Only the main loop carries the Bash tool; titles and the like get a word.
    if (!(o.tools || []).some((t) => t.name === 'Bash')) return sse(res, { type: 'text', text: 'ok' }, 'end_turn');
    // The newest result anywhere: a reminder may follow it as a message of its own.
    const tr = o.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((b) => b.type === 'tool_result').pop();
    if (tr && byId.has(tr.tool_use_id)) rows.get(byId.get(tr.tool_use_id)).result = (tr.is_error ? 'ERR ' : 'ok ') + (typeof tr.content === 'string' ? tr.content : (tr.content || []).map((b) => b.text || '').join(' '));
    if (next >= names.length && tr && byId.get(tr.tool_use_id) === current) { finished = true; return sse(res, { type: 'text', text: 'finished' }, 'end_turn'); }
    // Asked again without an answer to the last call (a retry): the same call again, never the next one.
    if (!current || (tr && byId.get(tr.tool_use_id) === current)) current = names[next++];
    const id = 'toolu_' + String(next).padStart(20, '0');
    byId.set(id, current);
    sse(res, { type: 'tool_use', id, name: 'Bash', input: { command: C[current], description: current } }, 'tool_use');
  });
});

let buf = '';
const plain = (s) => s.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[(\d*)C/g, ' ').replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, '').replace(/\x1b[=>()][A-Za-z0-9]?/g, '');
let term = null;
function finish(why) {
  if (term) { try { term.kill(); } catch { /* gone */ } term = null; }
  server.close();
  console.log(`\n${why} after ${at()}; the hook replied: ${REPLY}`);
  for (const [n, r] of rows) {
    const asked = r.hooks.some((h) => h.startsWith('PermissionRequest'));
    console.log(`${asked ? 'ASKED' : r.result === null ? '?    ' : 'ran  '} ${n.padEnd(24)} ${String(r.result).replace(/\s+/g, ' ').slice(0, 150)}${asked ? '\n        ' + r.hooks.join(' ') : ''}`);
  }
  if (samplePayload) console.log('\nfirst PermissionRequest payload:', JSON.stringify({ ...samplePayload, tool_input: undefined, cwd: undefined, transcript_path: undefined }));
  if (screenAtAsk) console.log('\nscreen:\n' + screenAtAsk);
  if (why !== 'done') console.log('\nlast output:\n' + plain(buf).slice(-1500));
  setTimeout(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { console.log('left behind: ' + root); } process.exit(why === 'done' ? 0 : 1); }, 1500);
}

server.listen(0, '127.0.0.1', () => {
  const base = 'http://127.0.0.1:' + server.address().port;
  const hook = [{ hooks: [{ type: 'http', url: base + '/hook', timeout: 10 }] }];
  const hooks = {};
  for (const e of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'Notification', 'Stop']) hooks[e] = hook;
  fs.writeFileSync(path.join(cfg, 'settings.json'), JSON.stringify({ hooks, skipDangerousModePermissionPrompt: true, ...(arg('ask') ? { permissions: { ask: [arg('ask')] } } : {}) }));
  fs.writeFileSync(path.join(cfg, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', bypassPermissionsModeAccepted: true,
    projects: { [cwd.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }));
  const env = { ...process.env };
  for (const k of Object.keys(env)) if ((/^CLAUDE/i.test(k) && k !== 'CLAUDE_CODE_GIT_BASH_PATH') || /^WT_/i.test(k) || /^ANTHROPIC/i.test(k)) delete env[k];
  Object.assign(env, { CLAUDE_CONFIG_DIR: cfg, ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: 'probe', DISABLE_AUTOUPDATER: '1' });
  const bin = process.env.CLAUDE_BIN || path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  term = pty.spawn(bin, ['--dangerously-skip-permissions', 'go'], { name: 'xterm-256color', cols: 120, rows: 45, cwd, env });
  term.onData((d) => { buf = (buf + d).slice(-200000); });
  term.onExit(() => { if (term) { term = null; finish('claude exited'); } });
  const poll = setInterval(() => {
    const askedAt = current && rows.get(current).hooks.find((h) => h.startsWith('PermissionRequest'));
    const waited = askedAt ? (Date.now() - t0) - parseFloat(askedAt.split('@')[1]) * 1000 : 0;
    if (finished) { clearInterval(poll); setTimeout(() => finish('done'), 500); }
    else if (REPLY === 'none' && waited > HOLD_MS) { clearInterval(poll); finish('done'); }
    else if (Date.now() - t0 > LIMIT_MS) { clearInterval(poll); finish('TIMED OUT'); }
  }, 300);
});
