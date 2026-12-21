'use strict';
// #770 - SERVICE SESSIONS: a long-lived agent session that a keeper recreates and that nobody
// attends (the Duet bridge: no shell, no Edit/Write). This leaf is the ONE owner of the question
// "is this a service session?" - every reader (the restart hold, the check-in, the automatic
// hand-off, the close-out, the replacement, the idle reaper, the usage freeze, Mission Control)
// imports `isService`; nobody re-tests the field by hand.
//
// The flag is a NAME (`service: "duet-bridge"`), not a boolean: a keeper must be able to find "the live
// duet-bridge session on any reachable server" (plan v2 M2). It is not called `role`, which a row already
// carries for the dispatcher (`role: 'supervisor'`, derived). It is set at create time (POST /api/sessions)
// or by the owner (PATCH /api/sessions/:id/service) and stored by lib/spawn-store.js (`_services`); it
// travels on every session row as `service`, so a peer's row and the cluster graph carry it too.
// It is never inherited: a child of a service session, or a session that replaces one, is an ordinary one.

/** A service name: a lower-case word, digits and hyphens, at most 40 characters. */
const SERVICE_NAME_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** Validate a `service` value: `{ok:true, service}` (null when absent) or `{ok:false, error}`.
 *  Refused, never coerced: `true` is not a name, and a name cut or lower-cased is another name. */
function serviceOf(raw) {
  if (raw === undefined || raw === null) return { ok: true, service: null };
  if (typeof raw !== 'string' || !SERVICE_NAME_RE.test(raw)) {
    return { ok: false, error: 'service must be a name: lower-case letters, digits and hyphens, starting with a letter, at most 40 characters' };
  }
  return { ok: true, service: raw };
}

/** The service name of a session row or graph node, or null. A peer's row is data, not trusted:
 *  the name goes through the same rule as the one that accepted it. */
function serviceName(x) {
  const v = serviceOf(x && x.service);
  return v.ok ? v.service : null;
}

/** Is this session row (or graph node) a service session? */
function isService(x) {
  return serviceName(x) !== null;
}

module.exports = { SERVICE_NAME_RE, serviceOf, serviceName, isService };
