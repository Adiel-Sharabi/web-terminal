'use strict';
// #797 - the signed link that opens the Claude logins page (claude-logins.html) on the owner's PC
// WITHOUT a web-terminal password. One purpose only: the page, its overview and a restart of a
// renewal the overview lists (server.js reloginLinkGate). It is never a login: no cookie, no other route.
//
// The ACTOR (the one machine that sends the notice, claude-relogin-cluster.js pickActor) mints it and is
// the only judge of it: the PC that opens the link asks the actor whether it is good, so no secret is
// copied between machines, and the expiry is read on the actor's clock only (skew between machines
// cannot matter). Pure: no fs, no network; the secret and the clock are arguments.
const crypto = require('crypto');

const PURPOSE = 'claude-relogin';
const MAX_TTL_MS = 12 * 60 * 60 * 1000;
const HEADER = 'x-relogin-link';
const MAX_TOKEN_LENGTH = 600;

const enc = (s) => Buffer.from(s).toString('base64url');
const dec = (s) => { try { return Buffer.from(s, 'base64url').toString('utf8'); } catch { return null; } };
// The signing key is derived per purpose, so the session secret itself never signs a link and a
// token minted for another purpose with the same secret cannot verify here.
const keyFor = (secret) => crypto.createHmac('sha256', String(secret)).update(`${PURPOSE}-link-v1`).digest();
const sign = (secret, payloadB64) => crypto.createHmac('sha256', keyFor(secret)).update(payloadB64).digest('base64url');

/** Mint a link token. It ends at the latest waiting renewal's ceiling, never later than 12 h from [now]. */
function mint(secret, { actor, now = Date.now(), ceilingAt } = {}) {
  if (!secret) throw new Error('no secret');
  if (typeof actor !== 'string' || !actor) throw new Error('actor is required');
  const exp = Math.min(Number.isFinite(ceilingAt) ? ceilingAt : now + MAX_TTL_MS, now + MAX_TTL_MS);
  if (exp <= now) throw new Error('nothing waits for an approval');
  const payload = enc(JSON.stringify({ p: PURPOSE, a: actor, exp, n: crypto.randomBytes(8).toString('hex') }));
  return { token: `${payload}.${sign(secret, payload)}`, expiresAt: exp, actor };
}

/** The machine that claims to have minted [token] - UNVERIFIED, only to know whom to ask. */
function claimedActor(token) {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
  const [payload, sig, extra] = token.split('.');
  if (!payload || !sig || extra !== undefined) return null;
  const raw = dec(payload);
  if (!raw) return null;
  try {
    const j = JSON.parse(raw);
    return j && j.p === PURPOSE && typeof j.a === 'string' && j.a ? j.a : null;
  } catch { return null; }
}

/** Verify on the actor: signature, purpose, the actor's own name, expiry. Every refusal is the same `{ ok: false }`. */
function verify(secret, token, { now = Date.now(), actor } = {}) {
  const bad = { ok: false };
  if (!secret || typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return bad;
  const [payload, sig, extra] = token.split('.');
  if (!payload || !sig || extra !== undefined) return bad;
  const want = Buffer.from(sign(secret, payload));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return bad;
  let j;
  try { j = JSON.parse(dec(payload)); } catch { return bad; }
  if (!j || j.p !== PURPOSE || typeof j.a !== 'string' || (actor !== undefined && j.a !== actor)) return bad;
  if (!Number.isFinite(j.exp) || j.exp <= now || j.exp - now > MAX_TTL_MS) return bad;
  return { ok: true, expiresAt: j.exp, actor: j.a };
}

/** A request URL with the link token removed, for any line that is logged or recorded. */
function redactUrl(url) {
  return String(url).replace(/([?&])t=[^&#]*/g, '$1t=REDACTED');
}

module.exports = { PURPOSE, MAX_TTL_MS, HEADER, mint, verify, claimedActor, redactUrl };
