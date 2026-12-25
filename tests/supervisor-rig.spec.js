// @ts-check
// The isolated-server rig's own teardown (#842).
const { test, expect } = require('@playwright/test');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { removeRigDir } = require('./supervisor-rig');

/** A process whose cwd is a folder inside a fresh rig folder, until [release] ends it. */
async function heldFolder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-842-'));
  const cwd = path.join(dir, 'bridge');
  fs.mkdirSync(cwd);
  const holder = spawn(process.execPath, ['-e', "process.stdin.resume(); process.stdin.on('end', () => process.exit()); console.log('up')"],
    { cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  await new Promise((r) => { holder.stdout.once('data', r); });
  return { dir, release: () => holder.stdin.end() };
}

test.describe('#842 removing a rig folder', () => {
  test.skip(process.platform !== 'win32', 'only Windows refuses to remove a live process\'s cwd');

  test('a folder a process still sits in is removed once that process ends', async () => {
    const { dir, release } = await heldFolder();
    try {
      expect(() => fs.rmSync(dir, { recursive: true, force: true }), 'the folder is really held').toThrow(/EBUSY|EPERM/);
      setTimeout(release, 1000);
      await removeRigDir(dir);
      expect(fs.existsSync(dir)).toBe(false);
    } finally { release(); }
  });

  test('a folder that stays held fails with the real error, never silently', async () => {
    const { dir, release } = await heldFolder();
    try {
      await expect(removeRigDir(dir, 500)).rejects.toThrow(/EBUSY|EPERM/);
    } finally { release(); }
    await removeRigDir(dir);
  });
});
