'use strict';
// #793 - JSON API answers are sent gzipped to a client that asks for it (Accept-Encoding: gzip).
//
// Mission Control's refresh reads ~850 KB of JSON (now, home, efforts, supervisor state, sessions);
// gzipped it is ~145 KB, for ~15 ms of CPU. On a phone over mobile data that is the difference
// between a refresh that is felt and one that is not. The companion (dart:io), browsers and Node's
// fetch all ask for gzip and undo it themselves; a client that does not ask (node:http, curl without
// --compressed, the cluster proxy's own peer reads through lib/cluster-fetch.js) gets plain JSON as before.
//
// Only a JSON body is touched (res.json sets the type before it calls send): pages, files and streams
// are not. Small bodies are not worth the header.
const zlib = require('zlib');

const MIN_BYTES = 1024;
// Above this a body is compressed at the fastest level: gzipSync holds the event loop, and a 4 MB answer
// took 56 ms at the default level against 29 ms at level 1 (Office, 2026-12-21), for a body ~18% larger.
const FAST_ABOVE = 256 * 1024;

/** True when an Accept-Encoding header accepts gzip: named (or `*`) and not with q=0. */
function acceptsGzip(header) {
  if (typeof header !== 'string' || !header) return false;
  let star = null;
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().split(';').map((s) => s.trim());
    const qp = params.find((p) => /^q=/i.test(p));
    const q = qp ? parseFloat(qp.slice(2)) : 1;
    const ok = !(q <= 0) && !Number.isNaN(q);
    const n = name.toLowerCase();
    if (n === 'gzip' || n === 'x-gzip') return ok;
    if (n === '*') star = ok;
  }
  return star === true;
}

/** Express middleware: wraps res.send so a JSON body of at least MIN_BYTES goes out gzipped when asked. */
function gzipJson(req, res, next) {
  const send = res.send;
  res.send = function sendMaybeGzipped(body) {
    const type = String(this.get('Content-Type') || '');
    if ((typeof body === 'string' || Buffer.isBuffer(body)) && /^application\/json\b/i.test(type)
        && !this.get('Content-Encoding') && this.statusCode >= 200 && this.statusCode !== 204 && this.statusCode !== 304) {
      const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
      if (buf.length >= MIN_BYTES) {
        this.vary('Accept-Encoding');
        if (acceptsGzip(req.headers['accept-encoding'])) {
          this.set('Content-Encoding', 'gzip');
          const level = buf.length > FAST_ABOVE ? zlib.constants.Z_BEST_SPEED : zlib.constants.Z_DEFAULT_COMPRESSION;
          return send.call(this, zlib.gzipSync(buf, { level }));
        }
      }
    }
    return send.call(this, body);
  };
  next();
}

module.exports = { acceptsGzip, gzipJson, MIN_BYTES };
