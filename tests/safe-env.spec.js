// @ts-check
// #876 - the environment a session's shell and /api/exec start with (lib/safe-env.js). Pure.
const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const { buildSafeEnv } = require('../lib/safe-env');

const mac = { PATH: '/usr/bin', USER: 'someone', LOGNAME: 'someone', SHELL: '/bin/zsh', TMPDIR: '/tmp/x', HOME: '/Users/someone', SECRET_TOKEN: 's' };
const win = { PATH: 'C:\\bin', USERPROFILE: 'C:\\Users\\someone', TEMP: 'C:\\t', USER: 'someone', SECRET_TOKEN: 's' };

test('off Windows the shell learns who the user is, and unset names are left out', () => {
  const e = buildSafeEnv({ env: mac, platform: 'darwin' });
  expect(e).toMatchObject({ USER: 'someone', LOGNAME: 'someone', SHELL: '/bin/zsh', TMPDIR: '/tmp/x', PATH: '/usr/bin' });
  for (const name of ['TMP', 'APPDATA', 'USERPROFILE', 'SystemRoot']) expect(Object.keys(e), name).not.toContain(name);
  expect(Object.values(e)).not.toContain(undefined);
  expect(e.SECRET_TOKEN).toBeUndefined();
});

test('on Windows the list is the Windows one', () => {
  const e = buildSafeEnv({ env: win, platform: 'win32' });
  expect(e).toMatchObject({ PATH: 'C:\\bin', USERPROFILE: 'C:\\Users\\someone', HOME: 'C:\\Users\\someone', TEMP: 'C:\\t', TERM: 'xterm-256color', LANG: 'en_US.UTF-8' });
  expect(e.USER).toBeUndefined();
  expect(e.SECRET_TOKEN).toBeUndefined();
  expect(Object.values(e)).not.toContain(undefined);
});

test('passAll hands on everything, and the caller\'s own variables win in both modes', () => {
  expect(buildSafeEnv({ passAll: true, env: mac, extra: { INPUTRC: 'i' } })).toMatchObject({ SECRET_TOKEN: 's', INPUTRC: 'i', TERM: 'xterm-256color' });
  expect(buildSafeEnv({ env: mac, platform: 'linux', extra: { INPUTRC: 'i' } }).INPUTRC).toBe('i');
  expect(buildSafeEnv({ env: mac, platform: 'linux', extra: { PATH: 'mine' } }).PATH).toBe('mine');
});

// One owner: a second list in the worker or the web server would drift again.
test('the server and the worker build their environment here', () => {
  for (const file of ['server.js', 'pty-worker.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
    expect(src, file).toContain("require('./lib/safe-env')");
    expect(src, file).not.toContain('USERPROFILE: process.env.USERPROFILE');
  }
});
