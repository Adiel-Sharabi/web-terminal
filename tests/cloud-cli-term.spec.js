// #988 - a cloud start's PTY must name a terminal type. Without TERM (a server started by the autostart task has
// none) claude draws the trust screen's arrow as a plain '>', which nothing answers, so the start goes quiet.
const { test, expect } = require('@playwright/test');
const { createCloudCli } = require('../lib/cloud-cli');

test('the start gets a terminal type even when the server has none', async () => {
  let seen = null;
  const cli = createCloudCli({ ptySpawn: (file, args, opts) => { seen = opts; throw new Error('stop here'); } });
  await cli.start({ argv: ['claude', '--cloud', 'x'], cwd: process.cwd(), dirs: [process.cwd()], env: { PATH: 'x' } });
  expect(seen.env.TERM).toBe('xterm-256color');
  expect(seen.env.PATH).toBe('x');
});
