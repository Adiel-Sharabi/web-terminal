// Which way a paragraph reads (#383): the questions inbox shows prose in Hebrew and
// English side by side, and Flutter lays a widget out in the APP's direction unless it
// is told otherwise, so a Hebrew paragraph would start at the wrong edge.

import 'package:flutter/painting.dart';

/// The direction of [text] (#654): right to left when right-to-left letters make up
/// at least [kRtlShareMin] of its PROSE letters, else left to right.
///
/// Not the first strong character (Unicode bidi P2/P3, #383's rule): Hebrew written
/// here is full of English terms, so a Hebrew sentence often OPENS with one
/// (`Nano Banana 3 ...`) and P2 laid it out left to right. Prose means the letters
/// outside code (fenced and inline), URLs and paths, which are English whatever
/// language surrounds them. The share keeps an English reply that quotes one Hebrew
/// name left to right: measured on real transcripts, those sit at 0.4-5% Hebrew, and
/// Hebrew prompts and replies full of terms and paths at 19% and up. Digits,
/// punctuation, spaces and symbols carry no direction and are not counted. Text with
/// no right-to-left letter is LTR.
///
/// Right-to-left here is Hebrew, Arabic, Syriac, Thaana, N'Ko and the scripts after
/// them up to U+08FF, plus the Hebrew and Arabic presentation forms. Strong
/// left-to-right is any letter outside those (Latin, Greek, Cyrillic, CJK, ...).
TextDirection textDirectionFor(String text) {
  var rtl = 0, ltr = 0;
  for (final r in text.replaceAll(_notProse, ' ').runes) {
    if (_isRtl(r)) {
      rtl++;
    } else if (_isStrongLtr(r)) {
      ltr++;
    }
  }
  return rtl > 0 && rtl >= kRtlShareMin * (rtl + ltr) ? TextDirection.rtl : TextDirection.ltr;
}

/// The share of right-to-left letters from which [textDirectionFor] reads text right
/// to left (#654).
const double kRtlShareMin = 0.1;

/// Code fences (closed or still open), inline code, and any token holding a `/` or
/// `\` (URLs, paths): text that is not prose, whatever language surrounds it.
final RegExp _notProse = RegExp(r'```[\s\S]*?(?:```|$)|`[^`\n]*`|\S*[/\\]\S*');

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
