'use strict';
// #992 - what the owner puts on a cloud session: a star (it shows in Favorites) and a name of their own.
// #1003 - and whether claude.ai holds it as archived (`archived`, `archivedCheckedAt`): not a mark of the
// owner's, but it travels the same way, with its own time, the later one winning.
//
// Both live on the record in cloud-sessions.json, never in favorites.json: `star: { rank, at }` and
// `name: { text, at }`. `rank: null` is "unstarred" and is KEPT, or a peer would bring the old star back.
// `title` stays what the CLI called the session. Each field has its own time, and the later one wins on
// every server (#988).
// HOT-RELOAD ONLY: loaded by lib/cloud-sessions.js and lib/cloud-peers.js, never by pty-worker.js.

const MAX_NAME = 100;
const MAX_TIME = 8.64e15; // the last time a Date can hold; far above it `at + 1 === at` and a mark freezes
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const time = (v) => (typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_TIME ? v : null);

/** A name: refused when it will not do, never cut or changed past its ends. */
function checkName(value) {
  if (typeof value !== 'string') return { ok: false, error: 'title must be text' };
  const text = value.trim();
  if (!text) return { ok: false, error: 'title is empty' };
  if (text.length > MAX_NAME) return { ok: false, error: `title is longer than ${MAX_NAME} characters` };
  if (CONTROL_RE.test(text)) return { ok: false, error: 'title holds a control character' };
  return { ok: true, text };
}

/** A peer's `star` / `name`, or null: missing or not usable says nothing. */
function readStar(s) {
  if (!isObject(s) || time(s.at) === null || !(s.rank === null || Number.isFinite(s.rank))) return null;
  return { rank: s.rank, at: s.at };
}
function readName(n) {
  if (!isObject(n) || time(n.at) === null) return null;
  const checked = checkName(n.text);
  return checked.ok && checked.text === n.text ? { text: n.text, at: n.at } : null;
}

// Two changes of the very same time: every server picks the same one, by the values themselves.
const WINS_A_TIE = {
  star: (a, b) => a.rank !== null && (b.rank === null || a.rank < b.rank),
  name: (a, b) => a.text > b.text,
};

/** A peer's marks into [rec]. A time ahead of our clock is taken as it is: the next change here goes past it. */
function mergeMarks(rec, theirs) {
  for (const field of ['star', 'name']) {
    const their = theirs[field];
    const own = rec[field];
    if (their && (!own || their.at > own.at || (their.at === own.at && WINS_A_TIE[field](their, own)))) rec[field] = { ...their };
  }
}

/** A peer's `archived` and when it was confirmed, or null: missing or not usable says nothing. */
function readArchived(s) {
  if (!isObject(s) || typeof s.archived !== 'boolean' || time(s.archivedCheckedAt) === null) return null;
  return { value: s.archived, at: s.archivedCheckedAt };
}

/** #1003 - claude.ai's word, confirmed at [checkedAt], into [rec]. Only a later word changes anything. True =
 *  it was hidden or shown just now. One shown again starts its background reads afresh. */
function applyArchived(rec, value, checkedAt, now) {
  if (rec.archivedCheckedAt && checkedAt <= rec.archivedCheckedAt) return false;
  const flipped = !!rec.archived !== value;
  rec.archived = value;
  rec.archivedCheckedAt = checkedAt;
  if (flipped && !value) Object.assign(rec, { lastChangeAt: now, bgFrom: now, unchanged: 0 });
  return flipped;
}

const isArchived = (rec) => !!rec.archived;

/** When a change made now is stamped: later than what it replaces here, and than what the app was showing
 *  ([after], which may be another server's and not copied here yet), however the clocks differ. */
const stampFor = (at, own, after) => Math.max(at, own ? own.at + 1 : 0, after ? after + 1 : 0);

const isStarred = (rec) => !!rec.star && rec.star.rank !== null;
const titleOf = (rec) => (rec.name ? rec.name.text : rec.title);

/** The rank of a new star: above every other, as server.js ranks a new pin (#714). */
const nextRank = (list, at) => Math.min(-at, list.reduce((m, r) => (isStarred(r) && r.star.rank < m ? r.star.rank : m), 0) - 1);

module.exports = { checkName, readStar, readName, readArchived, mergeMarks, applyArchived, isArchived, stampFor, isStarred, titleOf, nextRank, time, MAX_NAME };
