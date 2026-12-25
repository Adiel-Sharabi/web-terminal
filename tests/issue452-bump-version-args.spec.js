// #452: the bump script must write server.js only for an argument it knows.
// Every run is against a scratch copy of the script, beside a scratch server.js.
const { test, expect } = require('@playwright/test');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'bump-server-version.js');
const BEFORE = "const SERVER_VERSION = '1.2.3'; // note\n";

function run(...args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-452-'));
  try {
    fs.mkdirSync(path.join(dir, 'scripts'));
    fs.copyFileSync(SCRIPT, path.join(dir, 'scripts', 'bump-server-version.js'));
    fs.writeFileSync(path.join(dir, 'server.js'), BEFORE);
    const r = spawnSync(process.execPath, [path.join(dir, 'scripts', 'bump-server-version.js'), ...args], { encoding: 'utf8' });
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, server: fs.readFileSync(path.join(dir, 'server.js'), 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test.describe('bump-server-version arguments (#452)', () => {
  const refused = [['--help'], ['-h'], ['--dry-run'], ['pach'], ['1.2'], ['v1.2.4'], [''], ['minor', '--dry-run'], ['--check', 'minor']];
  for (const args of refused) {
    test(`${JSON.stringify(args)} is refused and nothing is written`, () => {
      const r = run(...args);
      expect(r.status).not.toBe(0);
      expect(r.stderr).toContain('Usage:');
      expect(r.server).toBe(BEFORE);
    });
  }

  const accepted = [[[], '1.2.4'], [['patch'], '1.2.4'], [['minor'], '1.3.0'], [['major'], '2.0.0'], [['1.60.0'], '1.60.0']];
  for (const [args, version] of accepted) {
    test(`${JSON.stringify(args)} writes ${version}`, () => {
      const r = run(...args);
      expect(r.status).toBe(0);
      expect(r.server).toBe(BEFORE.replace('1.2.3', version));
    });
  }

  test('--check prints the version and writes nothing', () => {
    const r = run('--check');
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('1.2.3');
    expect(r.server).toBe(BEFORE);
  });
});
