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
const { parseRefParam } = require('./work-items');

/** The longest session name the server keeps (server.js, pty-worker.js). */
const NAME_MAX = 100;
/** How long after it was opened a session's first reported item may still name it. */
const NEW_MS = 2 * 60 * 60 * 1000;

const AND = String.raw`(?:\s*(?:,|/|&|\+|and\b|or\b))+\s*`;
// A pull request's number is not a work item's: taken out of a text first, with a list of them.
const PULLS_RE = new RegExp(String.raw`\b(?:prs?|pull[ -]requests?|mrs?|merge[ -]requests?)\b\s*:?\s*(?:[\w.-]+/[\w.-]+)?[#!]?\d+(?:${AND}[#!]?\d+)*`, 'gi');
// `owner/repo#12`, `ado:12`, `AB#12`, `WI 12`, `gh#12`, `#12`; and "bug 24325", where a short number may be a place in a list.
const REFS_RE = /(?<![\w./#-])(?:[\w.-]+\/[\w.-]+#\d+|ado:\s?\d+|ab#\d+|wi[ #:]?\d+|gh#\d+|#\d+)(?![\w-])/gi;
const WORDS_RE = /\b(?:bug|issue|task|item|work[ -]item|user story|pbi|ado)\s*:?\s+(\d{3,})(?![\w-]|\.\d)/gi;
/** What follows a ref that starts a list ("ado:1, 2", "bug 24815 and 24816"): several items, though only the first is written as one. */
const LIST_RE = new RegExp(String.raw`^${AND}#?\d{2,}(?![\w-])`, 'i');

/** The number in ref [ref] (any spelling a report takes), or null when it names no filed work item. */
function numberOf(ref) {
  const m = /(?<!\d)(\d+)$/.exec(parseRefParam(ref) || '');
  return m && m[1] !== '0' ? m[1] : null;
}

/** The number of the ONE work item [text] names (as a string), or null: none, or more than one. */
function itemInText(text) {
  if (typeof text !== 'string') return null;
  const s = text.replace(PULLS_RE, ' ');
  const found = new Set();
  for (const [re, of] of [[REFS_RE, (m) => numberOf(m[0])], [WORDS_RE, (m) => numberOf(`#${m[1]}`)]]) {
    for (const m of s.matchAll(re)) {
      if (LIST_RE.test(s.slice(m.index + m[0].length))) return null;
      const n = of(m);
      if (n) found.add(n);
    }
  }
  return found.size === 1 ? [...found][0] : null;
}

/** The number of the ONE item in a report's [items], or null. Several are a lead's list: none of them is what it is FOR. */
function itemOfReport(items) {
  return Array.isArray(items) && items.length === 1 && items[0] ? numberOf(items[0].ref) : null;
}

/** Whether [name] holds item [number] (a short one only as `#5`: "Phase 5" is no item), or names some item already: `#12`, or a bare
 *  number of five digits or more. A hand-off's counter and a pull request's number are neither. */
function hasItem(name, number) {
  const s = name.replace(/ \(\d+\)$/, '').replace(PULLS_RE, ' ');
  return (number.length >= 3 && new RegExp(`(?<!\\d)0*${number}(?!\\d)`).test(s)) || /#\d|(?<!\d)\d{5,}(?!\d)/.test(s);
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

/** The new name for a session whose agent has just reported [items], or null to leave it: the first report that holds an item ([seen]:
 *  an earlier one did), holding one alone, within [NEW_MS] of [openedAt] (null: not known to be new). */
function nameFromReport({ name, seen, items, openedAt, now }) {
  if (typeof name !== 'string' || !name || seen) return null;
  if (!Number.isFinite(openedAt) || now - openedAt > NEW_MS) return null;
  const next = withItem(name, itemOfReport(items));
  return next === name ? null : next;
}

module.exports = { NAME_MAX, NEW_MS, itemInText, itemOfReport, hasItem, withItem, isNamed, nameFromReport };
