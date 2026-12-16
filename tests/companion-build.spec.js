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
  const ok = `Verifies\nSigner #1 certificate SHA-256 digest: ${c.PINS.signerSha256.toUpperCase()}\n`;
  expect(c.checkSigner(c.parseApksigner(ok)).ok).toBe(true);
  expect(c.checkSigner(c.parseApksigner(ok.replace('00E117', 'FFE117'))).ok).toBe(false);
  expect(c.checkSigner(c.parseApksigner('DOES NOT VERIFY\n')).ok).toBe(false);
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

test('PINS match what Flutter itself assumes (compileSdk, ndk)', () => {
  const kt = 'val compileSdkVersion: Int = 36\n    val ndkVersion: String = "28.2.13676358"';
  expect(c.flutterGradleDefaults(kt)).toEqual({ compileSdk: c.PINS.compileSdk, ndk: c.PINS.ndk });
});
