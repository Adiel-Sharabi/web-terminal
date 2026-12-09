// #649 - what a Mission Control home SHOWS, held still while the person works through its cards.
//
// The feeds keep the server's latest answer and poll on; a home draws the answer this holds. ONE rule,
// for the home (#589, [McHome]) and the Missions tab (#603, [McSessionsHome]):
//
//  - The latest answer is taken the first time, when the person asks to see it (`epoch` changed: the
//    Refresh button, a pull to refresh, the "N new" pill, coming back to Mission Control), or while the
//    screen shows no card at all (there is nothing to move under the person).
//  - Otherwise the screen keeps what it shows: no card leaves (an answered one keeps its row), no card
//    or row moves, and the cards that arrived since wait behind the pill ([fresh]).
//
// #550 held the old Now screen's Answer-now list the same way; the homes that replaced it drew every
// poll as it came, so an answer (re-read every 2 s by `hurry`) made the cards below it jump.
//
// Pure: no clock, no I/O, no Flutter.

class McHold<T extends Object> {
  McHold(this.cardIds);

  /// The ids of the cards an answer shows.
  final Set<String> Function(T answer) cardIds;

  T? _shown;
  int? _epoch;

  /// The answer on screen; null until one was taken.
  T? get shown => _shown;

  /// The answer to draw, given the feed's [latest] and its `seenEpoch` [epoch]. A null [latest] (not read
  /// yet, or lost) keeps what is shown.
  T? take(T? latest, int epoch) {
    if (latest == null) return _shown;
    final shown = _shown;
    if (shown == null || epoch != _epoch || cardIds(shown).isEmpty) {
      _shown = latest;
      _epoch = epoch;
    }
    return _shown;
  }

  /// How many cards [latest] lists that the screen does not show yet.
  int fresh(T? latest) {
    final shown = _shown;
    if (latest == null || shown == null) return 0;
    return cardIds(latest).difference(cardIds(shown)).length;
  }

  /// How many cards the screen shows that [latest] no longer lists (answered, or moved on).
  int done(T? latest) {
    final shown = _shown;
    if (latest == null || shown == null) return 0;
    return cardIds(shown).difference(cardIds(latest)).length;
  }

  /// The ids [latest] lists (to mark a held card the server dropped); null: no answer, every card counts as listed.
  Set<String>? listedIn(T? latest) => latest == null ? null : cardIds(latest);
}

/// How much older than the latest answer a held one may be before its pill says so, though no card changed:
/// a held screen also holds what is around the cards (a mission's state), and must not hide that it is old.
const Duration kMcHoldStale = Duration(minutes: 1);

/// The label of the pill that shows the latest list, or null when there is nothing to show. [older]: the
/// screen is [kMcHoldStale] or more behind the latest answer.
String? mcHoldPillLabel(int fresh, int done, {bool older = false}) {
  if (fresh <= 0 && done <= 0) return older ? 'Updated' : null;
  return [
    if (fresh > 0) '$fresh new',
    if (done > 0) '$done done',
  ].join(' · ');
}
