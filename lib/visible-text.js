'use strict';
// What a person cannot see in a text, for every card whose words are typed or written once the owner approves it (message
// requests #756, Azure DevOps requests #777, start requests #763). A leaf: it requires nothing.

/** What the owner reads must be what is typed. Refused: everything Unicode says to draw as nothing (zero-width and
 *  filler characters, variation selectors, tags, the bidi overrides and isolates), every format character, the line
 *  and paragraph separators, and the blank braille cell. */
const HIDDEN_RE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Zl}\p{Zp}\u2800]/u;
/** An emoji keeps its own invisible parts, in their own place only: U+FE0F on a pictograph or a keycap, U+200D
 *  between two pictographs. Anywhere else they hide text. */
const EMOJI_RE = /[#*0-9]\uFE0F\u20E3|\p{Extended_Pictographic}\uFE0F?[\u{1F3FB}-\u{1F3FF}]?(?:\u200D\p{Extended_Pictographic}\uFE0F?[\u{1F3FB}-\u{1F3FF}]?)*/gu;
/** A left-to-right or right-to-left MARK (Hebrew text holds them) stays, one at a time: a run of them is invisible
 *  and can spell anything. */
const MARK_RE = /[\u200E\u200F]/g;
const MARK_RUN_RE = /[\u200E\u200F]{2}/;
/** Does [text] hold anything the owner would not see on the card? */
function hides(text) {
  return MARK_RUN_RE.test(text) || HIDDEN_RE.test(text.replace(EMOJI_RE, ' ').replace(MARK_RE, ''));
}

const HIDDEN_ALL_RE = new RegExp(HIDDEN_RE.source, 'gu');
/** [text] with everything [hides] would refuse taken out: for words someone ELSE wrote that a card quotes (a tracker
 *  title, a field read from it), which are shown to the owner and never refused (#777). */
function visible(text) {
  return String(text).replace(HIDDEN_ALL_RE, '');
}

module.exports = { hides, visible };
