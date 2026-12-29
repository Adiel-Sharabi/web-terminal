/// The identity of a pending question, one copy: the session screen's card, the board's and the
/// notification's answer buttons (#1026) all compare by it.
library;

import '../api/models.dart';

/// A STABLE identity for a pending question, derived from its CONTENT (headers,
/// question text, multiSelect, option labels) instead of the volatile
/// `toolUseId`.
///
/// The server reports a synthetic `hook-<session>-<seq>` id while the question is
/// LIVE (captured from the PreToolUse hook), but the real `toolu_…` id once it
/// falls back to scanning the transcript — and that `seq` changes on every hook
/// event. Keying "already answered / dismissed" on the id therefore made the SAME
/// question look brand-new: the dismissal was cleared, the overlay re-appeared,
/// and the user answered a SECOND time. Claude had already closed the selector by
/// then, so that second frame set was typed as literal text onto the prompt line
/// — needing a manual Enter/clear. Content is stable across both id forms.
/// Pure so the identity rule is enforceable.
String questionSignature(PendingQuestion? q) {
  if (q == null) return '';
  final b = StringBuffer();
  for (final item in q.questions) {
    b
      ..write(item.header)
      ..write('\u0001')
      ..write(item.question)
      ..write('\u0001')
      ..write(item.multiSelect ? '1' : '0')
      ..write('\u0001');
    for (final o in item.options) {
      b
        ..write(o.label)
        ..write('\u0002');
    }
    b.write('\u0003');
  }
  return b.toString();
}
