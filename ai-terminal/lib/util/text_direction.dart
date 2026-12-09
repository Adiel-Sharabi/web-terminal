// Which way a paragraph reads (#383): the questions inbox shows prose in Hebrew and
// English side by side, and Flutter lays a widget out in the APP's direction unless it
// is told otherwise, so a Hebrew paragraph would start at the wrong edge.

import 'package:flutter/painting.dart';

/// The direction of [text]'s PROSE: the words outside code (fenced and inline),
/// URLs and paths, which are English whatever language surrounds them.
///
/// Right to left when the first strong letter of the prose is right-to-left (the
/// Unicode bidi rule for a paragraph, P2/P3, #383), and ALSO (#654) when the prose
/// opens with an English letter but holds at least [kRtlWordsMin] right-to-left
/// words that make up at least [kRtlShareMin] of its letters: Hebrew written here is
/// full of English terms, so a Hebrew sentence often OPENS with one
/// (`Nano Banana 3 ...`) and P2 alone laid it out left to right. Both bounds keep
/// English that quotes a Hebrew name left to right: measured on real transcripts,
/// such replies sit at 0.4-5% Hebrew, while every Hebrew message that opened with
/// English held 6 or more Hebrew words; and a short question quoting one name
/// (`Rename session to '<name>'?`) is a quarter Hebrew but one Hebrew word. Digits,
/// punctuation, spaces and symbols carry no direction and are not counted. Text
/// with no strong letter is LTR.
///
/// One pass, linear in the text: it runs on every keystroke of the compose bar
/// and on every build of a chat bubble, and a pasted blob can be 256 KB.
///
/// Right-to-left here is Hebrew, Arabic, Syriac, Thaana, N'Ko and the scripts after
/// them up to U+08FF, plus the Hebrew and Arabic presentation forms. Strong
/// left-to-right is any letter outside those (Latin, Greek, Cyrillic, CJK, ...).
TextDirection textDirectionFor(String text) {
  var rtl = 0, ltr = 0, rtlWords = 0;
  TextDirection? first;
  final word = <int>[];
  void endWord() {
    // A token holding a slash or a backslash is a URL or a path, not prose.
    if (word.isNotEmpty && !word.contains(0x2F) && !word.contains(0x5C)) {
      var rtlWord = false;
      for (final r in word) {
        if (_isRtl(r)) {
          rtl++;
          rtlWord = true;
          first ??= TextDirection.rtl;
        } else if (_isStrongLtr(r)) {
          ltr++;
          first ??= TextDirection.ltr;
        }
      }
      if (rtlWord) rtlWords++;
    }
    word.clear();
  }

  for (final r in text.replaceAll(_code, ' ').runes) {
    if (_isSpace(r)) {
      endWord();
    } else {
      word.add(r);
    }
  }
  endWord();
  if (first == TextDirection.rtl) return TextDirection.rtl;
  return rtlWords >= kRtlWordsMin && rtl >= kRtlShareMin * (rtl + ltr)
      ? TextDirection.rtl
      : TextDirection.ltr;
}

/// The share of right-to-left letters from which prose that opens with an English
/// letter reads right to left (#654).
const double kRtlShareMin = 0.1;

/// The right-to-left words prose that opens with an English letter needs before it
/// reads right to left (#654): one quoted Hebrew name is not a Hebrew sentence.
const int kRtlWordsMin = 3;

/// Code fences (closed or still open) and inline code: not prose, whatever language
/// surrounds them. Every branch starts at a backtick and ends at the first closing
/// one, so the scan stays linear (a `\S*`-style branch here was quadratic in the
/// length of a long word: 4 s for 24 KB of minified JSON).
final RegExp _code = RegExp(r'```[\s\S]*?(?:```|$)|`[^`\n]*`');

bool _isSpace(int r) =>
    r <= 0x20 || r == 0xA0 || (r >= 0x2000 && r <= 0x200A) || r == 0x2028 || r == 0x2029 || r == 0x3000;

bool _isRtl(int r) =>
    (r >= 0x0590 && r <= 0x08FF) || // Hebrew .. Arabic Extended-A
    (r >= 0xFB1D && r <= 0xFDFF) || // Hebrew and Arabic presentation forms A
    (r >= 0xFE70 && r <= 0xFEFF) || // Arabic presentation forms B
    (r >= 0x10800 && r <= 0x10FFF) || // historic RTL scripts
    (r >= 0x1E800 && r <= 0x1EFFF); // Mende Kikakui, Adlam, Arabic math

/// A letter that is not right-to-left. ASCII and Latin-1 are decided exactly; above
/// them anything that is not a known neutral block counts as a letter.
bool _isStrongLtr(int r) {
  if (r < 0x80) return (r >= 0x41 && r <= 0x5A) || (r >= 0x61 && r <= 0x7A);
  if (r < 0x100) return r >= 0xC0 && r != 0xD7 && r != 0xF7;
  if (r >= 0x2000 && r <= 0x2BFF) return false; // punctuation, symbols, arrows, shapes
  if (r >= 0x3000 && r <= 0x303F) return false; // CJK punctuation
  if (r >= 0xFE00 && r <= 0xFE6F) return false; // variation selectors, small forms
  if (r >= 0xFF00 && r <= 0xFF20) return false; // fullwidth digits and punctuation
  if (r >= 0x1F000 && r <= 0x1FFFF) return false; // emoji and pictographs
  if (r >= 0x0300 && r <= 0x036F) return false; // combining marks
  return true;
}

/// [text] cut into paragraphs at blank lines, the unit [textDirectionFor] decides
/// (#383): one reply can hold a Hebrew paragraph and an English one, and each starts
/// at its own edge. A blank line inside a fenced code block does not cut it, so a
/// fence is never split across two paragraphs. Paragraphs keep their own text,
/// trimmed of the blank lines around them; empty ones are dropped.
List<String> paragraphsOf(String text) {
  final out = <String>[];
  final cur = <String>[];
  var inFence = false;
  void flush() {
    final p = cur.join('\n').trim();
    if (p.isNotEmpty) out.add(p);
    cur.clear();
  }

  for (final line in text.split('\n')) {
    if (line.trimLeft().startsWith('```')) inFence = !inFence;
    if (!inFence && line.trim().isEmpty) {
      flush();
    } else {
      cur.add(line);
    }
  }
  flush();
  return out;
}

/// Whether every paragraph of [text] reads the same way, so it can be laid out as one
/// block in that direction. Null when they differ.
TextDirection? uniformDirectionOf(String text) {
  TextDirection? dir;
  for (final p in paragraphsOf(text)) {
    final d = textDirectionFor(p);
    if (dir != null && d != dir) return null;
    dir = d;
  }
  return dir ?? TextDirection.ltr;
}
