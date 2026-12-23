'use strict';
// The work item in a session's NAME: every session opened for one carries its number, so a list of names says who
// works on what. The server puts it there itself, on NEW sessions only, wherever a name is made:
//   - a create (POST /api/sessions, and so Mission Control's start and an agent's own) - from its `goal`;
//   - a hand-off's successor - from the session it replaces;
//   - else the first work item the new session's agent reports, while it is new (server.js nameFromReport).
// Never a guess: a text or a report that names several items, or none, leaves the name as it was written. A name that
// holds an item already is left alone too: its writer chose it.
//
// Pure: strings and items in, a name or null out.
const { refKey, isUnfiledRef } = require('./session-brief');

/** The longest session name the server keeps (server.js, pty-worker.js). */
const NAME_MAX = 100;
/** How long after it was opened a session's first reported item may still name it. */
const NEW_MS = 2 * 60 * 60 * 1000;

// A pull request's number is not a work item's: taken out of the text first, with a list of them.
const PULLS_RE = /\b(?:prs?|pull[ -]requests?|mrs?|merge[ -]requests?)\s*[#!]?\d+(?:\s*(?:,|and|\+|&)\s*[#!]?\d+)*/gi;
// `owner/repo#12`, `ado:12`, `AB#12`, `WI 12`, `gh#12`, `#12`; and "bug 24325", where a short number may be a place in a list.
const REFS_RE = /(?<![\w./#-])(?:[\w.-]+\/[\w.-]+#\d+|ado:\s?\d+|ab#\d+|wi[ #:]?\d+|gh#\d+|#\d+)(?![\w-])/gi;
const WORDS_RE = /\b(?:bug|issue|task|item|work[ -]item|user story)\s+(\d{3,})(?![\w.-])/gi;

const numberOf = (key) => { const m = /(\d+)$/.exec(key); return m ? m[1] : null; };

/** The number of the ONE work item [text] names (as a string), or null: none, or more than one. */
function itemInText(text) {
  if (typeof text !== 'string') return null;
  const s = text.replace(PULLS_RE, ' ');
  const keys = [...s.matchAll(REFS_RE)].map((m) => m[0]).filter((r) => !isUnfiledRef(r)).map((r) => numberOf(refKey(r)));
  const found = new Set([...keys, ...[...s.matchAll(WORDS_RE)].map((m) => String(Number(m[1])))].filter(Boolean));
  return found.size === 1 ? [...found][0] : null;
}

/** The number of the ONE item in a report's [items], or null. Several are a lead's list: none of them is what it is FOR. */
function itemOfReport(items) {
  const list = (Array.isArray(items) ? items : []).filter((it) => it && !isUnfiledRef(it.ref));
  return list.length === 1 ? numberOf(refKey(list[0].ref)) : null;
}

/** Whether [name] holds item [number], or names some item already (`#12`, or a bare number of five digits or more). */
function hasItem(name, number) {
  return new RegExp(`(?<!\\d)0*${number}(?!\\d)`).test(name) || /#\d|(?<!\d)\d{5,}(?!\d)/.test(name);
}

/** [name] with `#number` in it, before a hand-off's counter ("x (2)" -> "x #12 (2)"). It is the words that are cut to fit, never
 *  the number. Unchanged with no [number], or when it holds an item already. */
function withItem(name, number) {
  if (!number || typeof name !== 'string' || hasItem(name, number)) return name;
  const m = /^(.*?)( \(\d+\))?$/s.exec(name);
  const tail = ` #${number}${m[2] || ''}`;
  let words = m[1].slice(0, NAME_MAX - tail.length);
  if (/[\ud800-\udbff]$/.test(words)) words = words.slice(0, -1); // never half a character
  return `${words.trimEnd()}${tail}`;
}

/** Whether session name [name] is the one a caller calls [said]: the same, or [said] with the number [withItem] put in it. */
function isNamed(name, said) {
  if (name === said) return true;
  const m = typeof name === 'string' ? / #(\d+)(?: \(\d+\))?$/.exec(name) : null;
  return Boolean(m && typeof said === 'string' && said && withItem(said, m[1]) === name);
}

/** The new name for a session whose agent has just reported [items], or null to leave it: its first report that holds an item, holding
 *  one alone, within [NEW_MS] of [openedAt] (null: not known to be new). [prev]: the items it reported before. */
function nameFromReport({ name, prev, items, openedAt, now }) {
  if (typeof name !== 'string' || !name || (Array.isArray(prev) && prev.length)) return null;
  if (!Number.isFinite(openedAt) || now - openedAt > NEW_MS) return null;
  const next = withItem(name, itemOfReport(items));
  return next === name ? null : next;
}

module.exports = { NAME_MAX, NEW_MS, itemInText, itemOfReport, hasItem, withItem, isNamed, nameFromReport };
