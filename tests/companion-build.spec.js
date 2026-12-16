// @ts-check
// #698 - ai-terminal/scripts/companion.js: the decisions behind `build` and `deploy`.
// Each test names the rule whose absence would let a wrong APK reach a device.
const { test, expect } = require('@playwright/test');
const c = require('../ai-terminal/scripts/companion');

test('only official hosts may be downloaded from, over https', () => {
  expect(c.isOfficialUrl('https://dl.google.com/android/repository/x.zip')).toBe(true);
  expect(c.isOfficialUrl('https://storage.googleapis.com/flutter_infra_release/a.zip')).toBe(true);
  expect(c.isOfficialUrl('https://github.com/adoptium/temurin17-binaries/releases/x.zip')).toBe(true);
  expect(c.isOfficialUrl('https://github.com/someone-else/x.zip')).toBe(false);
  expect(c.isOfficialUrl('http://dl.google.com/x.zip')).toBe(false);
  expect(c.isOfficialUrl('https://dl.google.com.evil.example/x.zip')).toBe(false);
});

test('a signature from another certificate, or an unverified one, is refused', () => {
  const ok = `Signer #1 certificate SHA-256 digest: ${c.PINS.signerSha256.toUpperCase()}\n`;
  expect(c.checkSigner(c.parseApksigner(ok, 0)).ok).toBe(true);
  expect(c.checkSigner(c.parseApksigner(ok.replace('00E117', 'FFE117'), 0)).ok).toBe(false);
  expect(c.checkSigner(c.parseApksigner(ok, 1)).ok).toBe(false);
});

test('keytool and badging output are read', () => {
  expect(c.parseKeytoolSha256('\t SHA256: 00:E1:17:BB\n')).toBe('00e117bb');
  expect(c.parseBadging("package: name='a.b' versionCode='247' versionName='1.127.5' platformBuildVersionName='x'")).toEqual({ id: 'a.b', code: 247, name: '1.127.5' });
  expect(c.parsePubspecVersion('name: x\nversion: 1.127.5+247\n')).toEqual({ name: '1.127.5', code: 247 });
});

test('deploy never downgrades, and skips a device that does not trust this PC', () => {
  const apk = { code: 247, name: '1.127.5' };
  expect(c.planInstall(apk, { code: 248, name: 'x' }, 'device').action).toBe('refuse');
  expect(c.planInstall(apk, { code: 246, name: 'x' }, 'device').action).toBe('install');
  expect(c.planInstall(apk, { code: 247, name: 'x' }, 'device').action).toBe('install');
  expect(c.planInstall(apk, null, 'device').action).toBe('install');
  const u = c.planInstall(apk, null, 'unauthorized');
  expect(u.action).toBe('skip');
  expect(u.why).toMatch(/not trusted/);
  expect(c.planInstall(apk, null, 'offline').action).toBe('skip');
});

test('dumpsys and adb devices output are read', () => {
  expect(c.parseDumpsys('    versionCode=244 minSdk=26 targetSdk=36\n    versionName=1.127.2\n')).toEqual({ code: 244, name: '1.127.2' });
  expect(c.parseDumpsys('')).toBeNull();
  expect(c.parseAdbDevices('List of devices attached\nabc:5555\tunauthorized\n\n')).toEqual([{ serial: 'abc:5555', state: 'unauthorized' }]);
});

test('google-services.json is never overwritten with a different file', () => {
  expect(c.planSecret(null, null)).toBe('missing');
  expect(c.planSecret('a', null)).toBe('copy');
  expect(c.planSecret('a', 'a')).toBe('ok');
  expect(c.planSecret('a', 'b')).toBe('conflict');
});

test('the child environment puts the toolchain first and leaves the caller env alone', () => {
  const base = { Path: 'X', KEEP: '1' };
  const l = c.layout('T');
  const e = c.childEnv(base, l);
  expect(e.Path.split(/[;:]/)[0]).toContain('flutter');
  expect(e.Path.endsWith('X')).toBe(true);
  expect(e.JAVA_HOME).toBe(l.jdk);
  expect(e.GRADLE_USER_HOME).toBe(l.gradleHome);
  expect(base).toEqual({ Path: 'X', KEEP: '1' });
  expect(c.childEnv({ PATH: 'A;B"bad;C' }, l).PATH.includes('bad')).toBe(false);
  expect(c.layout('T', { sdk: 'S' }).sdk).toBe('S');
});

test('the official listings are parsed to a url and the published checksum', () => {
  expect(c.pickFlutter({ base_url: 'B', releases: [{ version: '1', channel: 'beta', archive: 'a', sha256: 'x' }, { version: '1', channel: 'stable', archive: 'p/a.zip', sha256: 's' }] }, '1')).toEqual({ url: 'B/p/a.zip', sha256: 's' });
  expect(c.pickFlutter({ releases: [] }, '9')).toBeNull();
  const xml = '<remotePackage path="cmdline-tools;latest"><archives><archive><complete><checksum type="sha1">aa</checksum><url>l.zip</url></complete><host-os>linux</host-os></archive><archive><complete><checksum type="sha1">bb</checksum><url>w.zip</url></complete><host-os>windows</host-os></archive></archives></remotePackage>';
  expect(c.pickCmdlineTools(xml, 'windows')).toEqual({ url: 'https://dl.google.com/android/repository/w.zip', sha1: 'bb' });
  expect(c.pickJdk([{ binary: { package: { name: 'j.msi', link: 'l1', checksum: 'c1' } } }, { binary: { package: { name: 'j.zip', link: 'l2', checksum: 'c2' } } }])).toEqual({ url: 'l2', sha256: 'c2', name: 'j.zip' });
  expect(c.javaMajor('openjdk version "17.0.21" 2026')).toBe(17);
  expect(c.javaMajor('java version "1.8.0_341"')).toBe(8);
});


// ---- fixtures: a tools folder in the OS temp dir ----
const fs = require('fs');
const os = require('os');
const path = require('path');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'wt-companion-'));
const writeFlutter = (dir, version, kt) => {
  fs.mkdirSync(path.join(dir, 'bin', 'cache'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', 'cache', 'flutter.version.json'), JSON.stringify({ frameworkVersion: version }));
  if (kt !== undefined) {
    const d = path.join(dir, 'packages', 'flutter_tools', 'gradle', 'src', 'main', 'kotlin');
    fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'FlutterExtension.kt'), kt);
  }
};
const KT_OK = `val compileSdkVersion: Int = ${c.PINS.compileSdk}\n val ndkVersion: String = "${c.PINS.ndk}"`;
const row = (rows, name) => rows.find((r) => r.name === name);

test('a download whose checksum differs from the published one is refused and leaves nothing', async () => {
  const dir = tmp(); const dest = path.join(dir, 'x.zip');
  const real = global.fetch;
  global.fetch = async () => ({ ok: true, headers: { get: () => '3' }, body: (async function* () { yield Buffer.from('abc'); })() });
  try {
    const sum = require('crypto').createHash('sha256').update('abc').digest('hex');
    await expect(c.download('https://dl.google.com/x.zip', dest, 'sha256', '0'.repeat(64), 'x')).rejects.toThrow(/mismatch/);
    expect(fs.existsSync(dest)).toBe(false);
    expect(fs.existsSync(dest + '.part')).toBe(false);
    await c.download('https://dl.google.com/x.zip', dest, 'sha256', sum, 'x'); // the right checksum installs
    expect(fs.readFileSync(dest, 'utf8')).toBe('abc');
    await expect(c.download('https://evil.example/x.zip', path.join(dir, 'y'), 'sha256', sum, 'y')).rejects.toThrow(/official/);
  } finally { global.fetch = real; fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the command line refuses unknown flags, missing values and another command\'s flags', () => {
  expect(c.parseArgs(['deploy', '--dry-run', '--device', 'tab'])).toMatchObject({ dryRun: true, device: 'tab' });
  expect(c.parseArgs(['--tools', 'T', 'doctor'])).toMatchObject({ tools: 'T', _: ['doctor'] });
  expect(c.parseArgs(['build', '--allow-stale']).allowStale).toBe(true);
  expect(() => c.parseArgs(['deploy', '--dryrun'])).toThrow(/unknown flag/);
  expect(() => c.parseArgs(['deploy', '--device'])).toThrow(/needs a value/);
  expect(() => c.parseArgs(['deploy', '--device', '--dry-run'])).toThrow(/needs a value/);
  expect(() => c.parseArgs(['doctor', '--dry-run'])).toThrow(/does not belong/);
  expect(() => c.parseArgs(['deploy', '--allow-stale'])).toThrow(/does not belong/);
  expect(() => c.parseArgs(['build', 'extra'])).toThrow(/unexpected/);
});

test('build and doctor share one pin check: a wrong or incomplete toolchain is refused with the same row', () => {
  const dir = tmp();
  try {
    const l = c.layout(dir);
    writeFlutter(l.flutter, '1.0.0', KT_OK);
    expect(row(c.pinRows(l), 'flutter').ok).toBe(false);
    expect(() => c.requirePins(l)).toThrow(/flutter: 1\.0\.0 \(want /);
    writeFlutter(l.flutter, c.PINS.flutter, KT_OK);
    expect(row(c.pinRows(l), 'flutter').ok).toBe(true);
    expect(row(c.pinRows(l), 'pins match flutter').ok).toBe(true);
    writeFlutter(l.flutter, c.PINS.flutter, KT_OK.replace(String(c.PINS.compileSdk), '99')); // Flutter moved on
    expect(row(c.pinRows(l), 'pins match flutter').ok).toBe(false);
    fs.rmSync(path.join(l.flutter, 'packages'), { recursive: true }); // FlutterExtension.kt missing: a failed row, no crash
    expect(row(c.pinRows(l), 'pins match flutter').ok).toBe(false);
    expect(() => c.requirePins(l)).toThrow(/pins match flutter/);
    expect(c.pinRows(l).some((r) => r.name === 'jdk' && !r.ok)).toBe(true); // no JDK here
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('an SDK package counts only when its package.xml is there', () => {
  const dir = tmp();
  try {
    const l = c.layout(dir);
    fs.mkdirSync(path.join(l.sdk, 'platform-tools'), { recursive: true });
    expect(c.sdkHas(l, 'platform-tools')).toBe(false);
    fs.writeFileSync(path.join(l.sdk, 'platform-tools', 'package.xml'), '<x/>');
    expect(c.sdkHas(l, 'platform-tools')).toBe(true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('setup never deletes or writes into an install outside its tools folder', () => {
  const dir = tmp(); const own = path.join(dir, 'tools'); const mine = path.join(dir, 'my-flutter');
  try {
    writeFlutter(mine, '1.0.0', KT_OK); // the owner's own Flutter of another version
    const keep = path.join(mine, 'keep.txt'); fs.writeFileSync(keep, 'x');
    const l = c.layout(own, { flutter: mine });
    expect(() => c.assertSetupSafe(l)).toThrow(/outside the tools folder/);
    const extracted = path.join(own, '_extract', 'flutter'); fs.mkdirSync(extracted, { recursive: true });
    expect(() => c.moveInto(extracted, mine, own)).toThrow(/outside the tools folder/);
    expect(fs.existsSync(keep)).toBe(true);
    expect(fs.existsSync(extracted)).toBe(true);
    // inside the tools folder replacing is fine
    const inside = path.join(own, 'flutter'); fs.mkdirSync(inside, { recursive: true }); fs.writeFileSync(path.join(inside, 'old'), 'o');
    c.moveInto(extracted, inside, own);
    expect(fs.existsSync(path.join(inside, 'old'))).toBe(false);
    // a configured install that meets the pins is left alone and is not an error
    writeFlutter(mine, c.PINS.flutter, KT_OK);
    expect(() => c.assertSetupSafe(c.layout(own, { flutter: mine }))).not.toThrow();
    expect(c.within(own, own)).toBe(false);
    expect(c.within(own, path.join(own, '..', 'x'))).toBe(false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('setup refuses paths cmd.exe would parse, and any platform but Windows', () => {
  for (const ch of ['&', '^', '%', '|', '<', '>', '(', '!', ' ', ';']) expect(c.cmdUnsafeChar('C:\\a' + ch + 'b')).toBe(ch);
  expect(c.cmdUnsafeChar('D:\\wt-companion-tools')).toBeNull();
  expect(() => c.assertWindows('linux')).toThrow(/only runs on Windows/);
  expect(() => c.assertWindows('win32')).not.toThrow();
});

test('an install counts only on "Success" AND the new versionCode read back from the device', () => {
  expect(c.installSucceeded('Performing Streamed Install\nSuccess', { code: 247 }, 247)).toBe(true);
  expect(c.installSucceeded('Success', null, 247)).toBe(false); // no read-back
  expect(c.installSucceeded('Success', { code: 246 }, 247)).toBe(false); // device still on the old build
  expect(c.installSucceeded('Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]', { code: 247 }, 247)).toBe(false);
});
