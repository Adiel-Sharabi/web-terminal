'use strict';
// --- Which project a session worked in (#529, #679) ----------------------------------------
//
// The project key of a cwd is the NAME of the repository it sits in: the last path segment
// of the repo's `origin` URL, lower-cased, `.git` stripped. Every worktree of one repo
// therefore shares one key, and a clone made under another folder name still groups with its
// siblings. No repo -> '(none)'; a repo with no origin -> the folder's name; a folder that is
// gone (a removed worktree) -> its own name.
//
// #679, rule 1: a session that STARTED outside any repository (in the folder that holds them) takes the
// repository its tool calls named most: per call, the folder of its line, the paths given to file tools and
// the absolute paths in a shell command; one count per repository per call; a tie or none stays '(none)'.
// The calls are tallied as path strings with no file system (`createCallTally`, in the transcript reader),
// and resolved afterwards by `namedProject` through the SAME walk-up `projectKey` uses (`repoOf`). No path
// is ever kept: only the winning key leaves this module.
//
// #679, rule 2: a project's FAMILY is the Azure DevOps organisation of its origin (`familyOfUrl`), a fact
// about the project, published once per machine with its repository inventory (`inventoryOf`).
//
// Read straight from the `.git` files, never by spawning git (the collector runs in a worker
// thread and must not start processes). A worktree's `.git` is a FILE naming its gitdir; the
// gitdir's `commondir` names the main repo's `.git`, where the shared `config` lives.

const fs = require('fs');
const path = require('path');

const NONE = '(none)';

function readText(file, fsx) {
  try { return fsx.readFileSync(file, 'utf8'); } catch { return null; }
}

/** The `url` of `[remote "origin"]` in a git config's text, or null. */
function originUrl(configText) {
  if (typeof configText !== 'string') return null;
  let inOrigin = false;
  for (const raw of configText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) { inOrigin = /^\[remote\s+"origin"\]$/.test(line); continue; }
    if (!inOrigin) continue;
    const m = /^url\s*=\s*(.+)$/.exec(line);
    if (m) return m[1].trim();
  }
  return null;
}

/** `https://host/org/_git/My_Repo.git`, `git@host:org/repo.git`, `C:\x\repo` -> `my_repo` / `repo`. */
function keyOfUrl(url) {
  const parts = String(url).replace(/[/\\]+$/, '').split(/[/\\:]/).filter(Boolean);
  const last = parts[parts.length - 1] || '';
  return last.replace(/\.git$/i, '').toLowerCase() || null;
}

/** The Azure DevOps ORGANISATION an origin URL belongs to, lower case, or null (#679). One organisation has
 *  two https forms (`https://dev.azure.com/<org>/<project>/_git/<repo>` and `https://<org>.visualstudio.com/
 *  [DefaultCollection/]<project>/_git/<repo>`, either with a `user@`) and two ssh ones (`git@ssh.dev.azure.com:v3/
 *  <org>/<project>/<repo>`, `<org>@vs-ssh.visualstudio.com:v3/<org>/...`, also as `ssh://`): all give the same name.
 *  A GitHub URL, a local path and no URL give null: nothing is invented for them. */
function familyOfUrl(url) {
  if (typeof url !== 'string') return null;
  const u = url.trim();
  const m = /^https?:\/\/(?:[^@/]+@)?dev\.azure\.com\/([^/?#]+)/i.exec(u)
    || /^https?:\/\/(?:[^@/]+@)?(?!vs-ssh\.)([^./@:]+)\.visualstudio\.com(?=[/:?#]|$)/i.exec(u)
    || /^(?:ssh:\/\/)?(?:[^@/]+@)?(?:ssh\.dev\.azure\.com|vs-ssh\.visualstudio\.com)(?::\d+)?[:/]v3\/([^/]+)\//i.exec(u);
  if (!m) return null;
  let org = m[1];
  try { org = decodeURIComponent(org); } catch { /* kept as written */ }
  org = org.trim().toLowerCase();
  return org && org.length <= 100 ? org : null;
}

/** The directory holding the repo's shared `config` for the repo whose top folder is [top], or
 *  null when [top] has no `.git`. */
function gitCommonDir(top, fsx) {
  const dotGit = path.join(top, '.git');
  let st;
  try { st = fsx.statSync(dotGit); } catch { return null; }
  if (st.isDirectory()) return dotGit;
  const m = /^gitdir:\s*(.+)$/m.exec(readText(dotGit, fsx) || '');
  if (!m) return null;
  const gitdir = path.resolve(top, m[1].trim());
  const common = readText(path.join(gitdir, 'commondir'), fsx);
  return common ? path.resolve(gitdir, common.trim()) : gitdir;
}

/** What the repository whose top folder is [top] says about itself: `{key, family}`, or null when [top] has no
 *  `.git`. The ONE place a repository's key and family are read. */
function readRepo(top, fsx) {
  const common = gitCommonDir(top, fsx);
  if (!common) return null;
  const url = originUrl(readText(path.join(common, 'config'), fsx));
  return { key: (url && keyOfUrl(url)) || (path.basename(top).toLowerCase() || NONE), family: url ? familyOfUrl(url) : null };
}

/** The repository whose working tree holds [start] - a folder, a file, or a path that is gone: `{key, family}`,
 *  or null when no folder above it is one. THE walk-up (`projectKey` and `namedProject` both go through it).
 *  [dirs] (a Map) remembers the answer for every folder visited, so a pass walks each folder once. */
function repoOf(start, { fsx = fs, dirs = new Map() } = {}) {
  if (typeof start !== 'string' || !start) return null;
  let dir = path.resolve(start);
  const visited = [];
  let found = null;
  for (;;) {
    if (dirs.has(dir)) { found = dirs.get(dir); break; }
    visited.push(dir);
    const repo = readRepo(dir, fsx);
    if (repo) { found = repo; break; }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  for (const d of visited) dirs.set(d, found);
  return found;
}

/** The project key of [cwd]. [cache] (a Map) remembers the answer per cwd. */
function projectKey(cwd, { fsx = fs, cache = new Map(), dirs = new Map() } = {}) {
  if (typeof cwd !== 'string' || !cwd) return NONE;
  if (cache.has(cwd)) return cache.get(cwd);
  let existing = false;
  try { existing = fsx.statSync(cwd).isDirectory(); } catch { /* gone */ }
  let key;
  if (!existing) key = (path.basename(cwd) || '').toLowerCase() || NONE;
  else { const repo = repoOf(cwd, { fsx, dirs }); key = repo ? repo.key : NONE; }
  cache.set(cwd, key);
  return key;
}

// --- rule 1: the repository a session's tool calls named (#679) -------------------------------

const SHELLS = new Set(['Bash', 'PowerShell']);
const PATH_KEYS = ['file_path', 'notebook_path', 'path', 'filePath']; // what the file tools call a path
const MAX_PATHS = 12;     // per tool call
const MAX_SCAN = 20000;   // characters of a command that are read
const MAX_SETS = 20000;   // distinct path sets one session keeps
const STOP = String.raw`\s"'` + '`' + String.raw`<>|;&*?(){}\[\],`;
// `C:\dev\x`, `C:/dev/x`; the letter must not end a word (`abc:/x` is no drive)
const WIN_RE = new RegExp(String.raw`(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^${STOP}]*`, 'g');
// Git Bash `/c/dev/x`: not after a word, a dot, a slash or a colon (`https://h/c/x`, `./c/x`, `s/c/d/`)
const BASH_RE = new RegExp(String.raw`(?<![\w.~:/\\-])/([A-Za-z])/([^${STOP}]*)`, 'g');
const POSIX_RE = new RegExp(String.raw`(?<![\w.~:/\\-])/[^${STOP}/][^${STOP}]*`, 'g');
const UNC_RE = /^[\\/]{2}/;   // \\host\share, //host/share, \\?\ and \\.\ : never looked up (a dead host blocks the worker for seconds, and Windows sends credentials to a live one)
const MAX_PATH = 1024;        // characters of one candidate path
/** [s] without the dots and colons a sentence puts after a path (a loop: a regex `[.:]+$` is quadratic on a long run of dots). */
function trimTail(s) { let e = s.length; while (e > 0 && (s[e - 1] === '.' || s[e - 1] === ':')) e--; return s.slice(0, e); }

/** `/c/dev/x` (Git Bash on Windows) -> `C:/dev/x`; anything else as it is. */
function fromGitBash(p, platform) {
  const m = platform === 'win32' ? /^\/([A-Za-z])(\/.*)?$/.exec(p) : null;
  return m ? `${m[1].toUpperCase()}:${m[2] || '/'}` : p;
}

/** The absolute paths a shell command names, in the forms seen: `C:\dev\x`, `C:/dev/x`, and on Windows Git Bash's
 *  `/c/dev/x`; elsewhere a `/posix/path`. Text only: nothing is looked up. */
function pathsInText(text, platform = process.platform) {
  const out = [];
  for (const m of text.matchAll(WIN_RE)) out.push(trimTail(m[0]));
  if (platform === 'win32') for (const m of text.matchAll(BASH_RE)) out.push(trimTail(fromGitBash(`/${m[1]}/${m[2]}`, platform)));
  else for (const m of text.matchAll(POSIX_RE)) out.push(trimTail(m[0]));
  return out;
}

/** The candidate paths of ONE tool call: the folder its transcript line ran from, the paths its file-tool input
 *  names (a relative one resolved against that folder), the absolute paths in a shell command. Distinct, at most
 *  MAX_PATHS. Pure. */
function pathsOfCall({ cwd, name, input, platform = process.platform }) {
  const out = new Set();
  if (typeof cwd === 'string' && cwd) out.add(cwd);
  if (input && typeof input === 'object') {
    if (SHELLS.has(name)) {
      if (typeof input.command === 'string') for (const p of pathsInText(input.command.slice(0, MAX_SCAN), platform)) { if (out.size >= MAX_PATHS) break; if (p.length <= MAX_PATH) out.add(p); }
    } else if (typeof name !== 'string' || !name.startsWith('mcp__')) {   // an MCP tool's `path` is the remote's, not a folder here
      for (const k of PATH_KEYS) {
        const v = input[k];
        if (typeof v !== 'string' || !v || v.length > MAX_PATH) continue;
        const p = fromGitBash(v, platform);
        if (path.isAbsolute(p)) out.add(p);
        else if (typeof cwd === 'string' && cwd) out.add(path.resolve(cwd, p));
      }
    }
  }
  return [...out].filter((p) => !UNC_RE.test(p)).slice(0, MAX_PATHS);
}

/** A session's tool calls as path sets, with no file system: `call()` once per tool_use block (an id is counted
 *  once, however many lines carry it), `sets` = `Map<'\n'-joined candidate paths of a call, number of calls>`.
 *  Only `namedProject` reads it; it is never put in a summary or a record. */
function createCallTally({ platform = process.platform } = {}) {
  const sets = new Map();
  const seen = new Set();
  return {
    sets,
    call(id, cwd, name, input) {
      if (typeof id !== 'string' || seen.has(id)) return;
      seen.add(id);
      const paths = pathsOfCall({ cwd, name, input, platform });
      if (!paths.length) return;
      const k = paths.join('\n');
      if (sets.has(k)) sets.set(k, sets.get(k) + 1);
      else if (sets.size < MAX_SETS) sets.set(k, 1);
    },
  };
}

/** The repository a session's calls named most ([sets] is a call tally's): each call counts once for each
 *  repository it names, a path counting only where a repository is found walking up from it. The top count wins;
 *  none, or a tie for the top, is '(none)'. */
function namedProject(sets, { fsx = fs, dirs = new Map() } = {}) {
  const count = new Map();
  for (const [joined, n] of sets) {
    const keys = new Set();
    for (const p of joined.split('\n')) { const r = repoOf(p, { fsx, dirs }); if (r) keys.add(r.key); }
    for (const k of keys) count.set(k, (count.get(k) || 0) + n);
  }
  let best = null;
  let top = 0;
  let tie = false;
  for (const [k, n] of count) {
    if (n > top) { best = k; top = n; tie = false; } else if (n === top) tie = true;
  }
  return best !== null && !tie ? best : NONE;
}

// --- the inventory: repositories, and the family of each (#679) -------------------------------

/** The git repositories directly under [root]: `Map<name, family|null>` (a worktree under the same name once). */
function inventoryUnder(root, fsx = fs) {
  let entries;
  try { entries = fsx.readdirSync(root, { withFileTypes: true }); } catch { return new Map(); }
  const out = new Map();
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const repo = readRepo(path.join(root, e.name), fsx);
    if (!repo) continue;
    if (!out.get(repo.key)) out.set(repo.key, repo.family);
  }
  return out;
}

/** The names of the git repositories directly under [root] (a folder that has a `.git`). */
function reposUnder(root, fsx = fs) {
  return [...inventoryUnder(root, fsx).keys()].sort();
}

/** What a machine publishes about its repositories: `{projects: [name...], families: {name: organisation}}` over
 *  every root; `families` holds only the repositories that have one. */
function inventoryOf(roots, fsx = fs) {
  const all = new Map();
  for (const root of roots || []) for (const [name, family] of inventoryUnder(root, fsx)) if (!all.get(name)) all.set(name, family);
  const projects = [...all.keys()].sort();
  return { projects, families: Object.fromEntries(projects.filter((p) => all.get(p)).map((p) => [p, all.get(p)])) };
}

module.exports = {
  NONE, originUrl, keyOfUrl, familyOfUrl, repoOf, projectKey, reposUnder, inventoryOf,
  pathsInText, pathsOfCall, createCallTally, namedProject,
};
