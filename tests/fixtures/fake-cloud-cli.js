'use strict';
// #975 - a stand-in for `claude` in tests/cloud-sessions.spec.js: it dumps its argv into FAKE_CLOUD_DIR and
// plays the calls (start, send, read, and the control requests of #1003). The trust screen comes in both measured drawings: every word placed with CHA, the
// caret hard against one (FAKE_CLOUD_TRUST=1), or with spaces (=spaced, #993). Never the real CLI.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const dir = process.env.FAKE_CLOUD_DIR;
const args = process.argv.slice(2);
const ESC = String.fromCharCode(27);
const CARET = String.fromCodePoint(0x276f);
const out = (s) => process.stdout.write(s);
const col = (n) => `${ESC}[${n}G`;
const words = (from, text) => {
  let at = from;
  return text.split(' ').map((w) => { const s = col(at) + w; at += w.length + 1; return s; }).join('');
};
const save = (name, value) => fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
const kind = args.includes('--teleport') ? 'read' : args.includes('--input-format') ? 'control' : args[0] === '-p' ? 'send' : 'start';
save(`${kind}-argv.json`, args);

const SID = 'session_TESTfakeCloudSession';
const created = () => out(`Created cloud session: Fake title\r\nView: https://claude.ai/code/${SID}?from=cli&m=0\r\nResume with: claude --teleport ${SID}\r\n`);

if (kind === 'start') {
  const settings = args[args.indexOf('--settings') + 1];
  if (args.includes('--settings')) save('start-settings.json', JSON.parse(fs.readFileSync(settings, 'utf8')));
  if (!process.env.FAKE_CLOUD_TRUST) { created(); process.exit(0); }
  const spaced = process.env.FAKE_CLOUD_TRUST === 'spaced';
  const keys = [];
  let step = 0;
  process.stdin.setRawMode(true);
  process.stdin.on('data', (d) => {
    const k = d.toString('utf8');
    keys.push(k);
    save('start-keys.json', keys);
    if (step === 0 && k === `${ESC}[B`) {
      step = 1;
      out(spaced ? `${ESC}[4B\r${ESC}[4A   No, exit\r\n ${CARET} ${col(4)}Yes, I trust this folder${ESC}[m${col(2)}`
        : `${ESC}[1C${ESC}[4A ${words(4, 'No, exit')}\r${ESC}[1C${ESC}[1B${CARET}${words(4, 'Yes, I trust this folder')}\r\n\n\n`);
    } else if (step === 1 && k === '\r') {
      out('\r\n');
      created();
      process.exit(0);
    } else {
      process.exit(1); // Enter on "No, exit"
    }
  });
  out(spaced ? `\r\n Trust this folder?\r\n\r\n ${process.cwd()}\r\n\r\n ${CARET} ${col(4)}No, exit${ESC}[m\r\n   Yes, I trust this folder\r\n\r\n enter to confirm\r\n${col(2)}${ESC}[4A`
    : `\r\n${words(2, 'Trust this folder?')}\r\n\r\n${col(2)}${process.cwd()}\r\n\r\n`
    + `${col(2)}${CARET}${words(4, 'No, exit')}\r\n${words(4, 'Yes, I trust this folder')}\r\n\r\n${words(2, 'enter to confirm')}\r\n`);
} else if (kind === 'control') {
  // #1003 - archived.flag: the session is archived. Nothing but control requests is taken.
  const flag = path.join(dir, 'archived.flag');
  let buf = '';
  process.stdin.on('data', (d) => {
    const lines = (buf + d).split('\n');
    buf = lines.pop();
    for (const l of lines) {
      const { type, request_id, request } = JSON.parse(l);
      if (type !== 'control_request') process.exit(1);
      let response = {};
      if (request.subtype === 'update_cloud_session') { fs.writeFileSync(flag, request.action); response = { status: 'ok' }; }
      if (request.subtype === 'get_cloud_session') {
        const lifecycle = fs.existsSync(flag) ? 'archived' : 'active';
        response = { status: 'ok', session: { status: lifecycle, lifecycle_status: lifecycle } };
      }
      out(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id, response } })}\n`);
    }
  });
  process.stdin.on('end', () => process.exit(0));
} else if (kind === 'send') {
  let text = '';
  process.stdin.on('data', (d) => { text += d; });
  process.stdin.on('end', () => {
    save('send-text.json', text);
    out(`${JSON.stringify({ ok: true, session_id: SID })}\n`);
  });
} else {
  const id = crypto.randomUUID();
  const folder = path.join(dir, 'projects', 'p');
  fs.mkdirSync(folder, { recursive: true });
  let sent = null;
  try { sent = JSON.parse(fs.readFileSync(path.join(dir, 'send-text.json'), 'utf8')); } catch { /* nothing sent */ }
  const line = (type, content, extra) => JSON.stringify({ type, timestamp: new Date().toISOString(), message: { role: type, content, ...extra } });
  const lines = [line('user', 'first prompt'), line('assistant', [{ type: 'text', text: 'first answer' }], { stop_reason: 'end_turn' })];
  if (sent) lines.push(line('user', sent), line('assistant', [{ type: 'text', text: 'second answer' }], { stop_reason: 'end_turn' }));
  // #991 - ask.flag: the conversation stops on a question; answered.flag: it went on.
  if (fs.existsSync(path.join(dir, 'ask.flag'))) {
    const input = { questions: [{ question: 'Which one?', header: 'Pick', multiSelect: false, options: [{ label: 'Apple', description: 'a' }] }] };
    lines.push(line('assistant', [{ type: 'tool_use', id: 'toolu_fake1', name: 'AskUserQuestion', input }], { id: 'msg_q', stop_reason: 'tool_use' }));
    if (fs.existsSync(path.join(dir, 'answered.flag'))) lines.push(line('user', [{ type: 'tool_result', tool_use_id: 'toolu_fake1', content: 'Apple' }]));
  }
  fs.writeFileSync(path.join(folder, `${id}.jsonl`), `${lines.join('\n')}\n`);
  save('read-file.json', path.join(folder, `${id}.jsonl`));
  out(`${JSON.stringify({ session_id: id, total_cost_usd: 0, num_turns: 0, result: '' })}\n`);
}
