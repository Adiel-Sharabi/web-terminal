'use strict';
// --- #864 Is a prompt the server typed still sitting UNSENT in the agent's input line? ----
//
// The Enter behind a typed prompt can be lost (a Claude busy starting takes text and CR in one
// read and keeps the CR as a newline, #626). A second Enter sends it - but an Enter must never
// be sent on a guess: on an empty composer it may accept a suggestion, and in a dialog it
// answers it. So the text itself has to be seen in the box. Measured with
// scripts/rig/probe-held-notice.js (claude 2.1.358):
//
//   held       the text is drawn after the last composer marker (readiness.composer, U+276F +
//              U+00A0), and no marker is drawn after it
//   submitted  the text is echoed into the transcript (caret + U+0020, not the marker) and an
//              EMPTY composer is drawn below it, marker first
//
// So the rule is ORDER, as in lib/menu-state.js: what follows the LAST marker is the box. A full
// redraw (a resize) of a held box draws the marker, then the text: the same answer.
//
// This one leads to a keystroke, so #138 applies: it is asked only about a session the server
// typed this very text into and that has not reported taking it, and it needs most of the text.
//
// Pure: no I/O, no clock.

const { stripAnsi } = require('./ansi');

// The TUI redraws by difference: a character that was already on screen is skipped (seen), and
// words are placed with cursor moves instead of spaces. So spaces are ignored and the text is
// looked for in pieces, most of which must be there.
const PIECE = 12;
const squash = (s) => String(s).replace(/[\s\u0000-\u001f\u007f-\u009f\u00a0]+/g, '');

/// @param {string} output          the tail of the session's PTY output
/// @param {string} text            the one-line prompt the server typed
/// @param {RegExp|null} composer   the agent's composer marker (lib/agents.js readinessMarker)
/// @returns {boolean} true only when the text is seen in the box; every doubt is false
function composerHolds(output, text, composer) {
  if (!(composer instanceof RegExp) || typeof output !== 'string') return false;
  const re = new RegExp(composer.source, composer.flags.replace(/[gy]/g, '') + 'g');
  let end = -1;
  for (const m of output.matchAll(re)) end = m.index + m[0].length;
  if (end < 0) return false;
  const box = squash(stripAnsi(output.slice(end)));
  const want = squash(text);
  const pieces = [];
  for (let i = 0; i + PIECE <= want.length; i += PIECE) pieces.push(want.slice(i, i + PIECE));
  if (!pieces.length) return false;
  return pieces.filter((p) => box.includes(p)).length * 2 > pieces.length;
}

module.exports = { composerHolds };
