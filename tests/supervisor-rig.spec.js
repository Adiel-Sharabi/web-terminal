// @ts-check
// The isolated-server rig's own teardown (#842).
const { test, expect } = require('@playwright/test');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { removeRigDir } = require('./supervisor-rig');

/** A process whose cwd is a folder inside a fresh rig folder, gone by itself after [ms]. */
async function heldFolder(ms) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-842-'));
  const cwd = path.join(dir, 'bridge');
  fs.mkdirSync(cwd);
  const holder = spawn(process.execPath, ['-e', `console.log('up'); setTimeout(() => {}, ${ms})`], { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const gone = new Promise((r) => { holder.once('exit', r); });
  await new Promise((r) => { holder.stdout.once('data', r); });
  return { dir, gone };
}

test.describe('#842 removing a rig folder', () => {
  test.skip(process.platform !== 'win32', 'only Windows refuses to remove a live process\'s cwd');

  test('a folder a process still sits in is removed once that process ends', async () => {
    const { dir, gone } = await heldFolder(1500);
    expect(() => fs.rmSync(dir, { recursive: true, force: true }), 'the folder is really held').toThrow(/EBUSY|EPERM/);
    await removeRigDir(dir);
    expect(fs.existsSync(dir)).toBe(false);
    await gone;
  });

  test('a folder that stays held fails with the real error, never silently', async () => {
    const { dir, gone } = await heldFolder(2500);
    await expect(removeRigDir(dir, 500)).rejects.toThrow(/EBUSY|EPERM/);
    await gone;
    await removeRigDir(dir);
  });
});
