// #876 - the ONE list of variables a session's shell (pty-worker.js) and `/api/exec`
// (server.js) start with when `passAllEnv` is off (the default): nothing else of the server's
// environment, which can hold secrets, reaches them.
//
// A name that is not set is LEFT OUT: handed on as `undefined` it arrives as the literal text
// "undefined", and tools then make a folder of that name.
const os = require('os');

const PASSED = ['USERPROFILE', 'PATH', 'SystemRoot', 'SystemDrive', 'COMSPEC', 'TEMP', 'TMP', 'APPDATA',
  'LOCALAPPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'HOMEDRIVE', 'HOMEPATH'];
// Off Windows: who the user is (without USER, Claude Code cannot find its login in the macOS
// Keychain), their shell and their temp folder.
const PASSED_POSIX = ['USER', 'LOGNAME', 'SHELL', 'TMPDIR'];

/// The environment to spawn with. [extra] is the caller's own, set in both modes.
function buildSafeEnv({ passAll = false, extra = {}, env = process.env, platform = process.platform } = {}) {
  if (passAll) return { ...env, TERM: 'xterm-256color', ...extra };
  const out = {
    TERM: 'xterm-256color',
    HOME: env.USERPROFILE || os.homedir(),
    LANG: env.LANG || 'en_US.UTF-8',
  };
  for (const name of platform === 'win32' ? PASSED : PASSED.concat(PASSED_POSIX)) {
    if (env[name] !== undefined) out[name] = env[name];
  }
  return Object.assign(out, extra);
}

module.exports = { buildSafeEnv };
