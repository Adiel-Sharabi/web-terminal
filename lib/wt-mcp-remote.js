'use strict';

/// #772 - the pure half of wt-mcp's REMOTE mode (scripts/wt-mcp.js): the bridge that lives on another
/// box (the Duet bridge) reads ONE config file named by WT_MCP_CONFIG and nothing else. No I/O of its
/// own: the caller passes the file's text, the environment and a reader, so every rule here is tested
/// without a server (tests/wt-mcp-remote.spec.js). docs/MCP.md "Remote mode".
///
/// The file holds one or two ENTRY servers (each with its own bridge-grant token, #769) and, optionally,
/// the url of the entry that is the Mission Control authority. The token of a server goes ONLY to that
/// server's own origin, never to a redirect target and never to the authority unless it is that server.
/// Every refusal is ONE plain line that names the config key to fix, never the token.

const { TOKEN_SHAPE } = require('./wt-grants');

/** A config problem: one plain line, never a stack, never a token. */
class ConfigRefusal extends Error {}
/** An entry server that did not answer (refused to connect, timed out, 5xx). [notSent]: the request provably never
 *  reached it (a refused or unresolvable connection), so a filing may go to the next one; false = it may have. */
class DoorDown extends Error {
  constructor(name, cause, notSent) { super(`${name} did not answer`); this.door = name; this.cause = cause; this.notSent = Boolean(notSent); }
}
/** An entry server that answered with a refusal of the bridge token (401/403) or a redirect: never retried. */
class DoorRefused extends Error {
  constructor(name, line) { super(line); this.door = name; }
}
/** No entry server a READ could go to answered: nothing was read and nothing filed, so the read may be tried again. */
class AllDown extends Error {
  constructor(names) { super(allDownLine(names)); }
}

const SERVER_KEYS = Object.freeze(['name', 'url', 'tokenFile', 'tokenEnv']);
const TOP_KEYS = Object.freeze(['servers', 'authority']);
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,23}$/;
const ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MAX_SERVERS = 2;
/** Connect errors that prove nothing left the machine. UND_ERR_CONNECT_TIMEOUT is how an OFFLINE tailnet peer fails: the TCP connect
 *  never completed, so no request byte was sent (measured: a dead tailnet address gives it after ~10 s, not ECONNREFUSED). */
const NOT_SENT_CODES = Object.freeze(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

const keyOf = (e) => (e.tokenFile !== undefined ? 'tokenFile' : 'tokenEnv');
const at = (i, k) => `servers[${i}].${k}`;

/** Is [host] (a WHATWG hostname: lower-case, IPv6 in brackets) a place plain http may go: this machine or the tailnet? */
function plainHttpOk(host) {
  const h = host.replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  if (h === '::1') return true;
  if (h.endsWith('.ts.net')) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 127 || (a === 100 && b >= 64 && b <= 127);
  }
  return /^fd7a:115c:a1e0:/.test(h);
}

/** [text] as the origin it names, or throws ConfigRefusal naming [key]. http(s) only; no user, path, query or fragment. */
function originOf(text, key) {
  if (typeof text !== 'string' || !text.trim()) throw new ConfigRefusal(`${key}: give the server's address, like https://name.example`);
  const raw = text.trim();
  if (/[?#]/.test(raw)) throw new ConfigRefusal(`${key}: the address takes no query or fragment, only scheme, host and port`);
  let u;
  try { u = new URL(raw); } catch { throw new ConfigRefusal(`${key}: not an address (give http(s)://host[:port])`); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new ConfigRefusal(`${key}: only http or https addresses`);
  if (u.username || u.password) throw new ConfigRefusal(`${key}: the address must not hold a user name or password`);
  if (u.pathname !== '/') throw new ConfigRefusal(`${key}: the address takes no path, only scheme, host and port`);
  if (u.protocol === 'http:' && !plainHttpOk(u.hostname)) throw new ConfigRefusal(`${key}: plain http only to this machine or the tailnet; use https for ${u.hostname}`);
  return u.origin;
}

/** The config file's [text] -> `{servers: [{name, origin, tokenFile|tokenEnv, index}], authority: origin|null}`. Throws ConfigRefusal. */
function parseConfig(text) {
  if (typeof text !== 'string' || !text.trim()) throw new ConfigRefusal('the config file is empty: it needs "servers" (one or two entry servers)');
  let j;
  // A leading BOM (Notepad, PowerShell 5.1 Set-Content -Encoding utf8) is not part of the JSON.
  try { j = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new ConfigRefusal('the config file is not valid JSON'); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw new ConfigRefusal('the config file must be one JSON object with "servers"');
  const extra = Object.keys(j).find((k) => !TOP_KEYS.includes(k));
  if (extra) throw new ConfigRefusal(`unknown key "${extra.slice(0, 30).replace(/[^\x20-\x7e]/g, '?')}": the file takes ${TOP_KEYS.join(' and ')}`);
  if (!Array.isArray(j.servers) || !j.servers.length) throw new ConfigRefusal('servers: give one or two entry servers');
  if (j.servers.length > MAX_SERVERS) throw new ConfigRefusal(`servers: at most ${MAX_SERVERS} entry servers`);
  const servers = j.servers.map((s, i) => {
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new ConfigRefusal(`servers[${i}]: must be an object with name, url and a token source`);
    if (Object.prototype.hasOwnProperty.call(s, 'token')) throw new ConfigRefusal(`${at(i, 'token')}: never put a token in this file; use tokenFile (a file that holds it) or tokenEnv (the name of an environment variable)`);
    const bad = Object.keys(s).find((k) => !SERVER_KEYS.includes(k));
    if (bad) throw new ConfigRefusal(`servers[${i}]: unknown key "${bad.slice(0, 30).replace(/[^\x20-\x7e]/g, '?')}" (takes ${SERVER_KEYS.join(', ')})`);
    if (typeof s.name !== 'string' || !NAME_RE.test(s.name)) throw new ConfigRefusal(`${at(i, 'name')}: 1 to 24 letters, digits, space, dot, dash or underscore, starting with a letter or digit`);
    const origin = originOf(s.url, at(i, 'url'));
    const hasFile = s.tokenFile !== undefined;
    const hasEnv = s.tokenEnv !== undefined;
    if (hasFile === hasEnv) throw new ConfigRefusal(`servers[${i}]: give exactly one of tokenFile and tokenEnv`);
    if (hasFile && (typeof s.tokenFile !== 'string' || !s.tokenFile.trim() || s.tokenFile.length > 500 || s.tokenFile.includes('\0'))) throw new ConfigRefusal(`${at(i, 'tokenFile')}: give the path of a file that holds the token`);
    if (hasEnv && (typeof s.tokenEnv !== 'string' || !ENV_RE.test(s.tokenEnv))) throw new ConfigRefusal(`${at(i, 'tokenEnv')}: give the NAME of an environment variable (letters, digits, underscore)`);
    return { name: s.name, origin, index: i, ...(hasFile ? { tokenFile: s.tokenFile.trim() } : { tokenEnv: s.tokenEnv }) };
  });
  const lower = servers.map((s) => s.name.toLowerCase());
  const dupName = lower.findIndex((n, i) => lower.indexOf(n) !== i);
  if (dupName >= 0) throw new ConfigRefusal(`${at(dupName, 'name')}: the two servers need different names`);
  const dupUrl = servers.findIndex((s, i) => servers.findIndex((o) => o.origin === s.origin) !== i);
  if (dupUrl >= 0) throw new ConfigRefusal(`${at(dupUrl, 'url')}: the two servers need different addresses`);
  let authority = null;
  if (j.authority !== undefined && j.authority !== null) {
    authority = originOf(j.authority, 'authority');
    if (!servers.some((s) => s.origin === authority)) throw new ConfigRefusal('authority: must be the address of one of the two servers (the owner\'s inbox is reached through an entry server)');
  }
  return { servers, authority };
}

/** The config file at [file] (the value of WT_MCP_CONFIG), read with [readFile] -> parseConfig. */
function loadConfig(file, readFile) {
  if (typeof file !== 'string' || !file.trim()) throw new ConfigRefusal('WT_MCP_CONFIG is set but names no file');
  let text;
  try { text = readFile(file.trim(), 'utf8'); } catch (e) { throw new ConfigRefusal(`WT_MCP_CONFIG: cannot read the config file (${String((e && e.code) || 'error').slice(0, 20)})`); }
  return parseConfig(text);
}

/** [entry]'s token, read NOW (tokens are replaced by hand: never cached). Throws ConfigRefusal naming the key; never the token. */
function readToken(entry, env, readFile) {
  const key = keyOf(entry);
  const where = at(entry.index, key);
  let raw;
  if (entry.tokenFile !== undefined) {
    try { raw = readFile(entry.tokenFile, 'utf8'); } catch (e) { throw new ConfigRefusal(`${where}: cannot read the token file (${String((e && e.code) || 'error').slice(0, 20)}); fix ${where}`); }
  } else {
    raw = env && env[entry.tokenEnv];
    if (typeof raw !== 'string' || !raw.trim()) throw new ConfigRefusal(`${where}: the environment variable ${entry.tokenEnv} is not set; fix ${where}`);
  }
  const t = String(raw).trim();
  if (!TOKEN_SHAPE.test(t)) throw new ConfigRefusal(`${where}: that is not a bridge token (wts_ and 43 characters); mint one with scripts/wt-scoped-token.js create --grant bridge`);
  return t;
}

/** The authority a `409 {role:'peer', authority:{name,url}}` answer names -> `{name, url}`, else null. */
function peerAnswer(status, json) {
  if (status !== 409 || !json || json.role !== 'peer' || !json.authority || typeof json.authority.url !== 'string') return null;
  return { name: typeof json.authority.name === 'string' ? json.authority.name : '', url: json.authority.url };
}

/** The entry of [servers] that [named] (`{name, url}` from peerAnswer) is: by origin first, then by name. null: not an entry. */
function matchAuthority(servers, named) {
  let origin = null;
  try { origin = new URL(named.url).origin; } catch { /* not an address: the name may still match */ }
  const byOrigin = origin && servers.find((s) => s.origin === origin);
  if (byOrigin) return byOrigin;
  const n = String(named.name || '').toLowerCase();
  return n ? servers.find((s) => s.name.toLowerCase() === n) || null : null;
}

/** Is [route] answered by a PEER behind the entry server's cluster proxy (not by the entry server itself)? */
const isProxiedRoute = (route) => String(route).startsWith('/cluster/');

/** Does fetch's rejection [e] prove the request never left (so a filing may go elsewhere)? */
function notSent(e) {
  const c = e && (e.code || (e.cause && e.cause.code));
  return NOT_SENT_CODES.includes(c);
}

// ---------------------------------------------------------------- the one-line texts

const skipNote = (downNames, usedName) => `${downNames.join(', ')} unreachable, read from ${usedName}`;
const allDownLine = (names) => `no server answered (${names.join(', ')}): nothing could be read; try again in a minute`;
const refusedLine = (entry) => `the bridge token was refused by ${entry.name}: fix ${at(entry.index, keyOf(entry))} (mint a new one with scripts/wt-scoped-token.js create --grant bridge)`;
const redirectLine = (entry) => `${entry.name} answered with a redirect, which is refused: a redirect could carry the bridge token to another server. Fix ${at(entry.index, 'url')}`;
const noEntryLine = () => 'the owner\'s inbox is on a server that is not one of the entry servers in the config: add it under servers. Nothing was filed';
const disagreeLine = () => 'the servers do not agree on where the owner\'s inbox is: refused. Nothing was filed';
/** [kind]: start | message | close | ado | restart. [wasNotSent]: true = it never left this machine. */
const inboxDownLine = (kind, wasNotSent) => (wasNotSent
  ? 'the owner\'s inbox is unreachable, nothing was filed'
  : `the owner's inbox did not answer in time: the ${kind === 'ado' ? 'Azure DevOps' : kind} request may or may not have been filed; ask the owner before filing again`);

module.exports = {
  ConfigRefusal, DoorDown, DoorRefused, AllDown, NAME_RE, ENV_RE, MAX_SERVERS, NOT_SENT_CODES,
  parseConfig, loadConfig, readToken, peerAnswer, matchAuthority, notSent, isProxiedRoute, plainHttpOk,
  skipNote, allDownLine, refusedLine, redirectLine, noEntryLine, disagreeLine, inboxDownLine,
};
