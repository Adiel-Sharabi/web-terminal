#!/usr/bin/env node
'use strict';
// The ONE way to build and install the Android companion (#698), the same on every PC:
//
//   node scripts/companion.js doctor [--tools DIR]            what is missing, read-only
//   node scripts/companion.js setup  [--tools DIR]            install Flutter, a JDK, the Android SDK
//   node scripts/companion.js build  [--allow-stale]          build + verify the release APK
//   node scripts/companion.js deploy [--device N] [--dry-run] adb install -r, per device
//
// setup is per user: no admin rights, no PATH or JAVA_HOME change, nothing outside the tools
// folder (default ~/.wt-companion-tools). Every download comes from an official host and is
// checked against the checksum that host publishes. The build itself is scripts/build-apk.sh
// (release preflight included) - this file only gives it a toolchain and checks the result.
//
// Local, git-ignored inputs live under ~/.config/web-terminal/ (never in the repo):
//   google-services.json   the FCM config; `build` copies it to android/app/
//   companion.json         { "toolsDir": "...", "paths": { flutter, jdk, sdk, gradleHome, pubCache },
//                            "devices": { "<name>": "<adb serial or host:port>" } }
//                          `paths` is optional (reuse an existing install); `devices` is yours to
//                          fill in, because a device address is private.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

// ---- pinned versions: the ONLY place they are written down ---------------------------------
const PINS = {
  flutter: '3.44.4',
  jdkMajor: 17,
  sdkPackages: ['platform-tools', 'platforms;android-36', 'build-tools;36.0.0', 'ndk;28.2.13676358', 'cmake;3.22.1'],
  buildTools: '36.0.0',
  compileSdk: 36,
  ndk: '28.2.13676358',
  appId: 'net.hilashnet.aiTerminal',
  // SHA-256 of the certificate in the shared ~/.android/debug.keystore, which release builds are
  // signed with. A public fingerprint, not a secret. An APK signed by anything else cannot
  // update the installed app, so build and deploy refuse it.
  signerSha256: '00e117bb6085cab03e3ad050e25b1b55fb8b50944ec86bae3c4495263e9084c1',
};

const SRC = path.join(__dirname, '..'); // ai-terminal/
const APK = path.join(SRC, 'build', 'app', 'outputs', 'flutter-apk', 'app-release.apk');
const CONFIG_DIR = path.join(os.homedir(), '.config', 'web-terminal');
const CONFIG_FILE = path.join(CONFIG_DIR, 'companion.json');
const GOOGLE_SERVICES_HOME = path.join(CONFIG_DIR, 'google-services.json');
const GOOGLE_SERVICES_DEST = path.join(SRC, 'android', 'app', 'google-services.json');
const KEYSTORE = path.join(os.homedir(), '.android', 'debug.keystore');
const WIN = process.platform === 'win32';
const EXE = WIN ? '.exe' : '';

// ---- pure decisions (tested in tests/companion-build.spec.js) ------------------------------

/** Every download must start at one of these. The checksum then covers the bytes. */
function isOfficialUrl(u) {
  let x; try { x = new URL(u); } catch { return false; }
  if (x.protocol !== 'https:') return false;
  if (['storage.googleapis.com', 'dl.google.com', 'api.adoptium.net'].includes(x.hostname)) return true;
  return x.hostname === 'github.com' && x.pathname.startsWith('/adoptium/');
}

/** A child environment: the toolchain first on PATH, our homes set, the caller's env untouched. */
function childEnv(base, l, tail = []) {
  const env = { ...base };
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const sep = WIN ? ';' : ':';
  const add = [path.join(l.flutter, 'bin'), path.join(l.jdk, 'bin'), path.join(l.sdk, 'platform-tools')];
  // A stray quote in one inherited PATH entry makes cmd.exe lose the whole PATH (seen on a real PC): drop such entries.
  const inherited = (env[key] || '').split(sep).filter((d) => d && !d.includes('"'));
  env[key] = add.concat(inherited, tail).join(sep);
  if (WIN && !Object.keys(env).some((k) => k.toLowerCase() === 'pathext')) env.PATHEXT = '.COM;.EXE;.BAT;.CMD'; // a Git Bash parent may not pass it
  Object.assign(env, {
    JAVA_HOME: l.jdk, ANDROID_HOME: l.sdk, ANDROID_SDK_ROOT: l.sdk,
    GRADLE_USER_HOME: l.gradleHome, PUB_CACHE: l.pubCache,
  });
  return env;
}

/** Where each tool lives: the config's `paths` override, else under the tools folder. */
function layout(toolsDir, paths = {}) {
  const t = (n) => path.join(toolsDir, n);
  return {
    tools: toolsDir,
    flutter: paths.flutter || t('flutter'), jdk: paths.jdk || t('jdk'), sdk: paths.sdk || t('android-sdk'),
    gradleHome: paths.gradleHome || t('gradle-home'), pubCache: paths.pubCache || t('pub-cache'),
  };
}

function parsePubspecVersion(text) {
  const m = /^version:\s*(\d+\.\d+\.\d+)\+(\d+)\s*$/m.exec(text);
  return m ? { name: m[1], code: Number(m[2]) } : null;
}

/** `aapt2 dump badging` -> the package, versionCode and versionName inside an APK. */
function parseBadging(text) {
  const m = /package: name='([^']+)' versionCode='(\d+)' versionName='([^']*)'/.exec(text);
  return m ? { id: m[1], code: Number(m[2]), name: m[3] } : null;
}

/** `apksigner verify --print-certs` (exit code `code`) -> { verified, sha256 (lowercase hex, first signer) }. */
function parseApksigner(text, code) {
  const m = /Signer #1 certificate SHA-256 digest:\s*([0-9a-fA-F]+)/.exec(text);
  return { verified: code === 0, sha256: m ? m[1].toLowerCase() : null };
}

function checkSigner(parsed, expected = PINS.signerSha256) {
  if (!parsed.verified) return { ok: false, why: 'the APK signature does not verify' };
  if (!parsed.sha256) return { ok: false, why: 'no signing certificate found in the APK' };
  if (parsed.sha256 !== expected.toLowerCase()) {
    return { ok: false, why: `signed with certificate ${parsed.sha256}, expected ${expected.toLowerCase()}: it could not update the installed app` };
  }
  return { ok: true };
}

/** keytool -list -v of a keystore -> its first SHA256 fingerprint as lowercase hex. */
function parseKeytoolSha256(text) {
  const m = /SHA256:\s*([0-9A-Fa-f:]+)/.exec(text);
  return m ? m[1].replace(/:/g, '').toLowerCase() : null;
}

/** `adb shell dumpsys package <id>` -> the installed version, or null when not installed. */
function parseDumpsys(text) {
  const c = /versionCode=(\d+)/.exec(text);
  const n = /versionName=(\S+)/.exec(text);
  return c ? { code: Number(c[1]), name: n ? n[1] : '' } : null;
}

/** `adb devices` -> [{ serial, state }]. */
function parseAdbDevices(text) {
  return text.split(/\r?\n/).slice(1).map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 2 && p[0])
    .map(([serial, state]) => ({ serial, state }));
}

/** Install only a build that is not older than what the device runs. Never a downgrade. */
function planInstall(apk, installed, state) {
  if (state !== 'device') {
    return { action: 'skip', why: state === 'unauthorized' ? 'this PC is not trusted by the device (unauthorized): the owner must allow it on the device' : `device state is "${state}"` };
  }
  if (!installed) return { action: 'install', why: 'not installed' };
  if (apk.code < installed.code) return { action: 'refuse', why: `APK versionCode ${apk.code} is lower than the installed ${installed.code}` };
  return { action: 'install', why: apk.code === installed.code ? 'same versionCode (reinstall)' : 'upgrade' };
}

/** google-services.json: copy from its one home, never overwrite a different file. */
function planSecret(homeHash, destHash) {
  if (!homeHash && !destHash) return 'missing';
  if (!homeHash) return 'ok'; // only the working copy exists
  if (!destHash) return 'copy';
  return homeHash === destHash ? 'ok' : 'conflict';
}

/** Flutter's own release list -> { url, sha256 } for a pinned version on the stable channel. */
function pickFlutter(json, version) {
  const r = (json.releases || []).find((x) => x.version === version && x.channel === 'stable');
  return r ? { url: `${json.base_url}/${r.archive}`, sha256: r.sha256 } : null;
}

/** Google's SDK repository XML -> { url, sha1 } for the Windows command-line tools. */
function pickCmdlineTools(xml, hostOs = WIN ? 'windows' : process.platform === 'darwin' ? 'macosx' : 'linux') {
  const pkg = /<remotePackage path="cmdline-tools;latest">([\s\S]*?)<\/remotePackage>/.exec(xml);
  if (!pkg) return null;
  for (const a of pkg[1].split('<archive>').slice(1)) {
    if (!new RegExp(`<host-os>${hostOs}</host-os>`).test(a)) continue;
    const url = /<url>([^<]+)<\/url>/.exec(a); const sum = /<checksum type="sha1">([0-9a-f]+)<\/checksum>/.exec(a);
    if (url && sum) return { url: `https://dl.google.com/android/repository/${url[1]}`, sha1: sum[1] };
  }
  return null;
}

/** Adoptium's latest-release answer -> { url, sha256, name } for the JDK zip. */
function pickJdk(json) {
  const p = (Array.isArray(json) ? json : []).map((x) => x.binary && x.binary.package).find((x) => x && /\.zip$/.test(x.name));
  return p ? { url: p.link, sha256: p.checksum, name: p.name } : null;
}

function javaMajor(text) {
  const m = /version "(\d+)(?:\.(\d+))?/.exec(text);
  if (!m) return null;
  return m[1] === '1' ? Number(m[2]) : Number(m[1]);
}

/** The compileSdk and ndk Flutter itself assumes, read from its gradle plugin: keeps PINS honest. */
function flutterGradleDefaults(kt) {
  const c = /val compileSdkVersion: Int = (\d+)/.exec(kt); const n = /val ndkVersion: String = "([^"]+)"/.exec(kt);
  return { compileSdk: c ? Number(c[1]) : null, ndk: n ? n[1] : null };
}

// ---- small IO helpers ----------------------------------------------------------------------

const say = (s = '') => process.stdout.write(s + '\n');
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const exists = (p) => fs.existsSync(p);
const sha256File = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const fail = (m) => { const e = new Error(m); e.expected = true; throw e; };

function loadConfig() { return readJson(CONFIG_FILE) || {}; }
function saveConfig(c) { fs.mkdirSync(CONFIG_DIR, { recursive: true }); fs.writeFileSync(CONFIG_FILE, JSON.stringify(c, null, 2) + '\n'); }

function resolveLayout(opts) {
  const cfg = loadConfig();
  const tools = path.resolve(opts.tools || process.env.WT_COMPANION_TOOLS || cfg.toolsDir || path.join(os.homedir(), '.wt-companion-tools'));
  return { cfg, l: layout(tools, cfg.paths) };
}

/** Run a program and capture its output. No window, no shell. */
function capture(cmd, args, o = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, env: o.env, cwd: o.cwd, input: o.input, maxBuffer: 64 << 20 });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

/** Run a program with its output shown. */
function stream(cmd, args, o = {}) {
  return new Promise((res, rej) => {
    const c = spawn(cmd, args, { stdio: [o.input ? 'pipe' : 'ignore', 'inherit', 'inherit'], windowsHide: true, env: o.env, cwd: o.cwd });
    if (o.input) { c.stdin.on('error', () => {}); c.stdin.end(o.input); }
    c.on('error', rej); c.on('close', res);
  });
}

async function download(url, dest, algo, want, label) {
  if (!isOfficialUrl(url)) fail(`refusing to download from a host that is not an official source: ${url}`);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (exists(dest) && crypto.createHash(algo).update(fs.readFileSync(dest)).digest('hex') === want.toLowerCase()) { say(`  ${label}: already downloaded`); return; }
  const r = await fetch(url);
  if (!r.ok) fail(`download of ${label} failed: HTTP ${r.status}`);
  const total = Number(r.headers.get('content-length')) || 0;
  const h = crypto.createHash(algo); const out = fs.createWriteStream(dest + '.part');
  let got = 0, shown = -1;
  for await (const chunk of r.body) {
    h.update(chunk); got += chunk.length;
    if (!out.write(chunk)) await new Promise((x) => out.once('drain', x));
    const pct = total ? Math.floor((got / total) * 10) * 10 : -1;
    if (pct !== shown) { shown = pct; say(`  ${label}: ${total ? pct + '%' : (got >> 20) + ' MB'}`); }
  }
  await new Promise((x) => out.end(x));
  const gotSum = h.digest('hex');
  if (gotSum !== want.toLowerCase()) { fs.rmSync(dest + '.part', { force: true }); fail(`${label}: ${algo} mismatch (got ${gotSum}, published ${want}); nothing installed`); }
  fs.renameSync(dest + '.part', dest);
}

const getJson = async (u) => { if (!isOfficialUrl(u)) fail(`not an official source: ${u}`); const r = await fetch(u); if (!r.ok) fail(`${u}: HTTP ${r.status}`); return r; };

/** Unzip with bsdtar on Windows (Git Bash's GNU tar reads a drive letter as a remote host). */
function unzip(zip, dest) {
  fs.mkdirSync(dest, { recursive: true });
  const tar = WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const r = capture(tar, ['-xf', zip, '-C', dest]);
  if (r.code !== 0) fail(`could not extract ${zip}: ${r.out.slice(-300)}`);
}

function moveInto(extractedRoot, target) {
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Right after a big extract, a virus scanner or the indexer can hold the folder for a while (EPERM).
  for (let i = 0; ; i++) {
    try { fs.renameSync(extractedRoot, target); return; } catch (e) {
      if (i >= 40 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
    }
  }
}

// ---- state probes --------------------------------------------------------------------------

const flutterVersionOf = (l) => (readJson(path.join(l.flutter, 'bin', 'cache', 'flutter.version.json')) || {}).frameworkVersion || null;
const javaExe = (l) => path.join(l.jdk, 'bin', 'java' + EXE);
const javaMajorOf = (l) => (exists(javaExe(l)) ? javaMajor(capture(javaExe(l), ['-version']).out) : null);
const sdkHas = (l, pkg) => exists(path.join(l.sdk, ...pkg.split(';')));
const apkTool = (l, name) => path.join(l.sdk, 'build-tools', PINS.buildTools, name + EXE);
const adbExe = (l) => { const p = path.join(l.sdk, 'platform-tools', 'adb' + EXE); return exists(p) ? p : 'adb'; };

/** Directories flutter.bat needs but a stripped PATH may lack: System32 (where) and Git's cmd dir (git). */
function winTail() {
  if (!WIN) return [];
  const b = (() => { try { return findBash(); } catch { return null; } })();
  return [path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), ...(b ? [path.join(path.dirname(path.dirname(b)), 'cmd')] : [])];
}

/** Certificate fingerprint of the shared debug keystore, or null. */
function keystoreSha256(l) {
  if (!exists(KEYSTORE)) return null;
  return parseKeytoolSha256(capture(path.join(l.jdk, 'bin', 'keytool' + EXE), ['-list', '-v', '-keystore', KEYSTORE, '-storepass', 'android', '-alias', 'androiddebugkey']).out);
}

function findBash() {
  if (!WIN) return 'bash';
  const pf = [process.env.EXEPATH, process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git'),
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'Git')].filter(Boolean);
  const hit = pf.map((d) => path.join(d, 'bin', 'bash.exe')).find(exists);
  if (!hit) fail('Git Bash (bash.exe) not found: install Git for Windows');
  return hit;
}

// ---- commands ------------------------------------------------------------------------------

async function setup(opts) {
  const { cfg, l } = resolveLayout(opts);
  if (l.sdk.includes(' ') || l.tools.includes(' ')) fail(`the tools folder must not contain spaces (${l.tools}): choose one with --tools`);
  fs.mkdirSync(l.tools, { recursive: true });
  saveConfig({ ...cfg, toolsDir: l.tools });
  say(`tools folder: ${l.tools}`);
  const dl = path.join(l.tools, '_downloads');
  const scratch = path.join(l.tools, '_extract');

  // Flutter
  if (flutterVersionOf(l) === PINS.flutter) say(`flutter ${PINS.flutter}: present`);
  else {
    const rel = pickFlutter(await (await getJson('https://storage.googleapis.com/flutter_infra_release/releases/releases_windows.json')).json(), PINS.flutter);
    if (!rel) fail(`Flutter ${PINS.flutter} is not in Google's stable release list`);
    const zip = path.join(dl, path.basename(rel.url));
    await download(rel.url, zip, 'sha256', rel.sha256, `flutter ${PINS.flutter}`);
    fs.rmSync(scratch, { recursive: true, force: true }); unzip(zip, scratch);
    moveInto(path.join(scratch, 'flutter'), l.flutter); fs.rmSync(zip, { force: true });
    say(`flutter ${PINS.flutter}: installed`);
  }

  // JDK
  if ((javaMajorOf(l) || 0) >= PINS.jdkMajor) say(`jdk: present (${javaMajorOf(l)})`);
  else {
    const jdk = pickJdk(await (await getJson(`https://api.adoptium.net/v3/assets/latest/${PINS.jdkMajor}/hotspot?architecture=x64&image_type=jdk&os=windows&vendor=eclipse`)).json());
    if (!jdk) fail('Adoptium returned no JDK zip');
    const zip = path.join(dl, jdk.name);
    await download(jdk.url, zip, 'sha256', jdk.sha256, jdk.name);
    fs.rmSync(scratch, { recursive: true, force: true }); unzip(zip, scratch);
    const root = fs.readdirSync(scratch).find((d) => d.startsWith('jdk'));
    moveInto(path.join(scratch, root), l.jdk); fs.rmSync(zip, { force: true });
    say(`jdk ${root}: installed`);
  }

  // Android SDK: command-line tools, licences, packages
  const latest = path.join(l.sdk, 'cmdline-tools', 'latest');
  if (!exists(path.join(latest, 'lib'))) {
    const t = pickCmdlineTools(await (await getJson('https://dl.google.com/android/repository/repository2-3.xml')).text());
    if (!t) fail('the Android SDK repository lists no command-line tools for this OS');
    const zip = path.join(dl, path.basename(t.url));
    await download(t.url, zip, 'sha1', t.sha1, 'android cmdline-tools');
    fs.rmSync(scratch, { recursive: true, force: true }); unzip(zip, scratch);
    moveInto(path.join(scratch, 'cmdline-tools'), latest); fs.rmSync(zip, { force: true });
  }
  fs.rmSync(scratch, { recursive: true, force: true });
  const env = childEnv(process.env, l, winTail());
  const sdkm = (args, input) => stream(javaExe(l), ['-Dcom.android.sdklib.toolsdir=' + latest, '-classpath', path.join(latest, 'lib', '*'),
    'com.android.sdklib.tool.sdkmanager.SdkManagerCli', '--sdk_root=' + l.sdk, ...args], { env, input });
  const missing = PINS.sdkPackages.filter((p) => !sdkHas(l, p));
  if (missing.length) {
    // The owner already accepted these licences on their own PCs for these same packages.
    await sdkm(['--licenses'], 'y\n'.repeat(40));
    if (await sdkm(missing) !== 0) fail('sdkmanager could not install: ' + missing.join(', '));
  } else say('android sdk packages: present');
  say('flutter: fetching the Android build artifacts ...');
  const fl = path.join(l.flutter, 'bin', WIN ? 'flutter.bat' : 'flutter'); // a .bat cannot be spawned directly
  const pre = ['--suppress-analytics', 'precache', '--android'];
  if (await (WIN ? stream(process.env.ComSpec || 'cmd.exe', ['/d', '/c', fl, ...pre], { env }) : stream(fl, pre, { env })) !== 0) fail('flutter precache failed');
  say('\nsetup done. Next: `doctor`, then `build`.');
  say(`Devices: to deploy, list them in ${CONFIG_FILE} as "devices": { "tablet": "<adb serial or host:port>" }. Addresses are private: keep them there, not in the repo.`);
}

function doctor(opts) {
  const { cfg, l } = resolveLayout(opts);
  const rows = []; const row = (ok, name, detail, blocks = true) => rows.push({ ok, name, detail, blocks });
  row(true, 'tools folder', l.tools);
  const fv = flutterVersionOf(l);
  row(fv === PINS.flutter, 'flutter', fv ? `${fv} (want ${PINS.flutter})` : `missing at ${l.flutter}: run setup`);
  if (fv) {
    const d = flutterGradleDefaults(fs.readFileSync(path.join(l.flutter, 'packages', 'flutter_tools', 'gradle', 'src', 'main', 'kotlin', 'FlutterExtension.kt'), 'utf8'));
    row(d.compileSdk === PINS.compileSdk && d.ndk === PINS.ndk, 'pins match flutter', `flutter wants compileSdk ${d.compileSdk}, ndk ${d.ndk}; PINS say ${PINS.compileSdk}, ${PINS.ndk}`);
  }
  const jm = javaMajorOf(l);
  row((jm || 0) >= PINS.jdkMajor, 'jdk', jm ? `${jm}` : `missing at ${l.jdk}: run setup`);
  for (const p of PINS.sdkPackages) row(sdkHas(l, p), `sdk ${p}`, sdkHas(l, p) ? 'present' : 'missing: run setup');
  row(exists(path.join(l.sdk, 'licenses')), 'sdk licences', exists(path.join(l.sdk, 'licenses')) ? 'accepted' : 'not accepted: run setup');
  try { row(!!findBash(), 'git bash', 'found'); } catch (e) { row(false, 'git bash', e.message); }
  if (exists(KEYSTORE) && jm) {
    const fp = keystoreSha256(l);
    row(fp === PINS.signerSha256, 'signing key', fp === PINS.signerSha256 ? 'matches the expected certificate' : `certificate ${fp || 'unreadable'} is not the expected one: its APK could not update the installed app`);
  } else row(false, 'signing key', `${KEYSTORE} missing or no JDK to read it`);
  const home = exists(GOOGLE_SERVICES_HOME) ? sha256File(GOOGLE_SERVICES_HOME) : null;
  const dest = exists(GOOGLE_SERVICES_DEST) ? sha256File(GOOGLE_SERVICES_DEST) : null;
  const sec = planSecret(home, dest);
  row(sec !== 'missing' && sec !== 'conflict', 'google-services.json', sec === 'ok' ? 'present' : sec === 'copy' ? `will be copied from ${GOOGLE_SERVICES_HOME}` : sec === 'conflict' ? 'android/app has a DIFFERENT file than the one in ~/.config/web-terminal: resolve by hand' : `missing: put it at ${GOOGLE_SERVICES_HOME}`);
  row(true, 'spike_config.dart', exists(path.join(SRC, 'lib', 'spike_config.dart')) ? 'present' : 'will be created from the example');
  const devs = cfg.devices || {};
  if (!Object.keys(devs).length) row(true, 'devices', `none configured (optional, for deploy): see ${CONFIG_FILE}`, false);
  else if (exists(adbExe(l)) || adbExe(l) === 'adb') {
    for (const [name, serial] of Object.entries(devs)) row(true, `device ${name}`, deviceState(l, serial, true).note, false);
  }
  let bad = 0;
  for (const r of rows) { say(`${r.ok ? 'ok  ' : (r.blocks ? 'FAIL' : 'note')}  ${r.name}: ${r.detail}`); if (!r.ok && r.blocks) bad++; }
  say(bad ? `\n${bad} problem(s). \`setup\` fixes the tools; the rest is named above.` : '\nready to build.');
  return bad ? 1 : 0;
}

/** The state adb reports for a configured device; connects tcp devices first (never pairs). */
function deviceState(l, serial, quiet) {
  const adb = adbExe(l);
  if (serial.includes(':')) capture(adb, ['connect', serial]);
  const st = (parseAdbDevices(capture(adb, ['devices']).out).find((d) => d.serial === serial) || {}).state || 'offline';
  return { state: st, note: st === 'device' ? 'reachable, trusts this PC' : st === 'unauthorized' ? 'reachable, but does NOT trust this PC' : `not reachable (${st})` };
}

async function build(opts) {
  const { l } = resolveLayout(opts);
  if (!flutterVersionOf(l) || !javaMajorOf(l) || !exists(path.join(l.sdk, 'licenses'))) fail('the toolchain is not installed here: run `setup` first (and `doctor` to see what is missing)');
  // Gradle would silently make a NEW debug keystore when it is absent: refuse before it can.
  if (keystoreSha256(l) !== PINS.signerSha256) fail(`${KEYSTORE} is missing or is not the shared signing key, so this build could not update the installed app. The owner must put the shared keystore there (it is never copied by this script).`);
  const home = exists(GOOGLE_SERVICES_HOME) ? sha256File(GOOGLE_SERVICES_HOME) : null;
  const dest = exists(GOOGLE_SERVICES_DEST) ? sha256File(GOOGLE_SERVICES_DEST) : null;
  const sec = planSecret(home, dest);
  if (sec === 'missing') fail(`google-services.json is missing: put it at ${GOOGLE_SERVICES_HOME}`);
  if (sec === 'conflict') fail('android/app/google-services.json differs from ~/.config/web-terminal/google-services.json. Not overwriting it: decide which is right and remove the other.');
  if (sec === 'copy') { fs.copyFileSync(GOOGLE_SERVICES_HOME, GOOGLE_SERVICES_DEST); say('copied google-services.json into android/app'); }
  const spike = path.join(SRC, 'lib', 'spike_config.dart');
  if (!exists(spike)) { fs.copyFileSync(path.join(SRC, 'lib', 'spike_config.example.dart'), spike); say('created lib/spike_config.dart from the example'); }

  fs.rmSync(APK, { force: true }); // a failed build must never leave an old APK to be mistaken for the new one
  const code = await stream(findBash(), ['scripts/build-apk.sh', ...(opts.allowStale ? ['--allow-stale'] : [])], { env: childEnv(process.env, l, winTail()), cwd: SRC });
  if (code !== 0) fail(`build-apk.sh exited ${code}`);
  const v = verifyApk(l, APK);
  say(`\nAPK ${APK}\n  versionName ${v.badging.name}  versionCode ${v.badging.code}\n  signer SHA-256 ${v.signer.sha256}  -> ${v.check.ok ? 'MATCHES the expected certificate' : 'MISMATCH'}\n  apk SHA-256 ${sha256File(APK)}`);
  if (!v.check.ok) fail(v.check.why);
}

/** Version inside the APK must equal pubspec.yaml's, and the signer must be the expected one. */
function verifyApk(l, apk) {
  if (!exists(apk)) fail(`no APK at ${apk}: run \`build\``);
  const badging = parseBadging(capture(apkTool(l, 'aapt2'), ['dump', 'badging', apk]).out);
  if (!badging) fail('could not read the APK version with aapt2');
  if (badging.id !== PINS.appId) fail(`APK application id is ${badging.id}, expected ${PINS.appId}`);
  const pub = parsePubspecVersion(fs.readFileSync(path.join(SRC, 'pubspec.yaml'), 'utf8'));
  if (!pub || pub.name !== badging.name || pub.code !== badging.code) fail(`APK is ${badging.name}+${badging.code} but pubspec.yaml says ${pub && pub.name}+${pub && pub.code}: this APK is not from this tree`);
  const sg = capture(javaExe(l), ['-jar', path.join(l.sdk, 'build-tools', PINS.buildTools, 'lib', 'apksigner.jar'), 'verify', '--print-certs', apk]);
  const signer = parseApksigner(sg.out, sg.code);
  return { badging, signer, check: checkSigner(signer) };
}

async function deploy(opts) {
  const { cfg, l } = resolveLayout(opts);
  const apk = opts.apk ? path.resolve(opts.apk) : APK;
  const v = verifyApk(l, apk);
  if (!v.check.ok) fail(v.check.why);
  const devs = Object.entries(cfg.devices || {}).filter(([n, s]) => !opts.device || opts.device === n || opts.device === s);
  if (!devs.length) fail(`no device to deploy to: list them in ${CONFIG_FILE} ("devices": {"name": "<serial or host:port>"}) or pass --device`);
  say(`${opts.dryRun ? 'DRY RUN ' : ''}APK ${v.badging.name}+${v.badging.code}, signer matches`);
  const adb = adbExe(l); let worst = 0;
  for (const [name, serial] of devs) {
    const { state } = deviceState(l, serial);
    const read = () => parseDumpsys(capture(adb, ['-s', serial, 'shell', 'dumpsys', 'package', PINS.appId]).out);
    const before = state === 'device' ? read() : null;
    const plan = planInstall(v.badging, before, state);
    let line = `${name}: ${state}; installed ${before ? before.name + '+' + before.code : 'none'}; ${plan.action} (${plan.why})`;
    if (plan.action === 'install' && !opts.dryRun) {
      const r = capture(adb, ['-s', serial, 'install', '-r', apk]); // -r only: never uninstall, never clear data
      const after = read();
      const ok = /Success/.test(r.out) && after && after.code === v.badging.code;
      line += ` -> ${ok ? 'now ' + after.name + '+' + after.code : 'FAILED: ' + r.out.trim().split(/\r?\n/).pop()}`;
      if (!ok) worst = 1;
    } else if (plan.action !== 'install') worst = 1;
    say(line);
  }
  return worst;
}

function parseArgs(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tools') o.tools = argv[++i]; else if (a === '--device') o.device = argv[++i]; else if (a === '--apk') o.apk = argv[++i];
    else if (a === '--dry-run') o.dryRun = true; else if (a === '--allow-stale') o.allowStale = true; else o._.push(a);
  }
  return o;
}

async function main() {
  const o = parseArgs(process.argv.slice(2)); const cmd = o._[0];
  const table = { doctor, setup, build, deploy };
  if (!table[cmd]) { say('usage: node scripts/companion.js <doctor|setup|build|deploy> [--tools DIR] [--allow-stale] [--device NAME] [--apk FILE] [--dry-run]'); return 2; }
  return (await table[cmd](o)) || 0;
}

if (require.main === module) {
  main().then((c) => process.exit(c), (e) => { console.error(e.expected ? `REFUSED: ${e.message}` : e.stack); process.exit(1); });
}

module.exports = { PINS, isOfficialUrl, childEnv, layout, parsePubspecVersion, parseBadging, parseApksigner, checkSigner, parseKeytoolSha256, parseDumpsys, parseAdbDevices, planInstall, planSecret, pickFlutter, pickCmdlineTools, pickJdk, javaMajor, flutterGradleDefaults };
