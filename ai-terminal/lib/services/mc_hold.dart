// #649 - what a Mission Control home SHOWS, held still while the person works through its cards.
//
// The feeds keep the server's latest answer and poll on; a home draws the answer this holds. ONE rule,
// for the home (#589, [McHome]) and the missions (#603, [McSessionsHome]):
//
//  - The latest answer is taken the first time, when the person asks to see it (`epoch` changed: the
//    Refresh button, a pull to refresh, the "N new" pill), or while the
//    screen shows no card at all (there is nothing to move under the person).
//  - Otherwise the screen keeps what it shows: no card leaves (an answered one keeps its row), no card
//    or row moves, and the cards that arrived since wait behind the pill ([fresh]).
//  - #661 - each card held is a SLOT that follows its successor in the latest answer ([held]): the same
//    card, or the same session's same question under a new id (an older peer renames a card at every
//    report), is drawn from the latest answer with its state kept; a session's question that changed is
//    drawn with the new words, the old ones beside them, under a new widget key (typed words must never
//    reach another question); a card that is gone is kept and said so; one whose server did not answer
//    is kept and said so, never "gone". A card ANSWERED from this app has no successor but its own id:
//    its "Answered" row stays and whatever its session asks next waits behind the pill.
//
// #550 held the Answer-now list of the screen before this one the same way; the home that replaced it drew every
// poll as it came, so an answer (re-read every 2 s by `hurry`) made the cards below it jump.
//
// Pure: no clock, no I/O, no Flutter.

import '../api/mc_models.dart';

/// #661 - what the latest answer says about a held card.
enum McHeldState {
  live,
  changed,
  gone,
  unread;

  /// The latest answer still lists the card: as it was, or with new words.
  bool get listed => this == live || this == changed;
}

/// #661 - a held card as it is drawn.
class McHeld {
  const McHeld(this.card, {required this.key, this.state = McHeldState.live, this.old});

  /// The card to draw: the successor when the latest answer has one.
  final McCard card;

  /// The widget's identity: kept while the question is the same, new when it changed.
  final String key;
  final McHeldState state;

  /// The card whose words were replaced ([McHeldState.changed]); struck out beside the new ones.
  final McCard? old;
}

class McHold<T extends Object> {
  McHold({required this.cards, required this.silent, required this.answered, this.renamed});

  /// #1028 - the same question is listed under a new id (an older peer renames a card): what was typed for
  /// it follows ([McCardLives.moveDraft]).
  final void Function(String fromId, String toId)? renamed;

  /// The cards an answer shows.
  final Iterable<McCard> Function(T answer) cards;

  /// The names of the servers that did not answer.
  final Iterable<String> Function(T answer) silent;

  /// #661 - whether an answer went out to card [id] from this app ([McFeed.wasAnswered]).
  final bool Function(String id) answered;

  T? _shown;
  T? _followed;
  int? _epoch;
  int _changes = 0;

  /// The slots, by the id each card had when its answer was taken.
  final Map<String, McHeld> _slots = {};

  /// The answer on screen; null until one was taken.
  T? get shown => _shown;

  /// The answer to draw, given the feed's [latest] and its `seenEpoch` [epoch]. A null [latest] (not read
  /// yet, or lost) keeps what is shown.
  T? take(T? latest, int epoch) {
    if (latest == null) return _shown;
    final shown = _shown;
    if (shown == null || epoch != _epoch || cards(shown).isEmpty) {
      _shown = latest;
      _followed = latest;
      _epoch = epoch;
      _slots
        ..clear()
        ..addEntries([for (final c in cards(latest)) MapEntry(c.id, McHeld(c, key: c.id))]);
    } else if (!identical(latest, _followed)) {
      _followed = latest;
      _follow(latest);
    }
    return _shown;
  }

  /// How [card] of the shown answer is drawn now.
  McHeld held(McCard card) {
    final h = _slots[card.id];
    return h == null ? McHeld(card, key: card.id) : McHeld(h.card, key: h.key, state: h.state, old: h.old);
  }

  /// How many cards [latest] lists that no slot holds.
  int fresh(T? latest, {bool Function(McCard card)? where}) {
    if (latest == null || _shown == null) return 0;
    final mine = {for (final h in _slots.values) h.card.id};
    return {for (final c in cards(latest)) if (where == null || where(c)) c.id}.difference(mine).length;
  }

  /// How many held cards [latest] no longer has (answered, or moved on).
  int done(T? latest) {
    if (latest == null || _shown == null) return 0;
    return _slots.values.where((h) => h.state == McHeldState.gone).length;
  }

  void _follow(T latest) {
    final open = {for (final c in cards(latest)) c.id: c};
    final quiet = {for (final s in silent(latest)) s.toLowerCase()};
    final same = <String, McCard>{};
    final spent = {for (final e in _slots.entries) if (answered(e.value.card.id)) e.key};
    // The same card first, for every slot, so no slot takes another's.
    for (final e in _slots.entries) {
      final c = open.remove(e.value.card.id);
      if (c != null) same[e.key] = c;
    }
    for (final e in _slots.entries) {
      // #729 - a supervisor card keeps its id for good: it has no successor under another one.
      if (same.containsKey(e.key) || spent.contains(e.key) || e.value.card.isSupervisor) continue;
      for (final c in open.values) {
        if (!c.isSupervisor && _sameSession(c, e.value.card) && _sameQuestion(c, e.value.card)) {
          same[e.key] = c;
          open.remove(c.id);
          break;
        }
      }
    }
    // Then a session's question that changed: only when one vanished and one appeared, so no guess.
    final left = [
      for (final e in _slots.entries)
        if (!same.containsKey(e.key) && !spent.contains(e.key) && !e.value.card.isSupervisor) e
    ];
    final other = <String, McCard>{};
    for (final e in left) {
      bool alike(McCard c) => !c.isSupervisor && _sameSession(c, e.value.card) && _family(c) == _family(e.value.card);
      final gone = left.where((o) => alike(o.value.card));
      final came = open.values.where(alike);
      if (gone.length == 1 && came.length == 1) other[e.key] = came.single;
    }
    for (final id in _slots.keys.toList()) {
      final was = _slots[id]!;
      final successor = same[id];
      final next = other[id];
      if (successor != null) {
        if (successor.id != was.card.id) renamed?.call(was.card.id, successor.id);
        _slots[id] = McHeld(successor,
            key: was.key, old: was.old, state: was.old == null ? McHeldState.live : McHeldState.changed);
      } else if (next != null) {
        _slots[id] = McHeld(next, key: '$id~${++_changes}', old: was.card, state: McHeldState.changed);
      } else {
        // #729 - a supervisor card is the authority's own word: its session's machine not answering is no reason.
        final unread = !was.card.isSupervisor && was.card.server != null && quiet.contains(was.card.server!.toLowerCase());
        _slots[id] = McHeld(was.card, key: was.key, old: was.old, state: unread ? McHeldState.unread : McHeldState.gone);
      }
    }
  }

  static bool _sameSession(McCard a, McCard b) =>
      a.sessionId != null && a.sessionId == b.sessionId && (a.server ?? '').toLowerCase() == (b.server ?? '').toLowerCase();

  /// A session has one wait at a time (a report, a decision, a prompt on its screen), any number of asks.
  static String _family(McCard c) => c.isAsk ? 'ask' : (c.isPossibleAsk ? 'possible' : 'wait');

  static bool _sameQuestion(McCard a, McCard b) =>
      a.kind == b.kind &&
      a.what == b.what &&
      a.decision?.question == b.decision?.question &&
      a.questions.length == b.questions.length &&
      [for (var i = 0; i < a.questions.length; i++) a.questions[i].text == b.questions[i].text].every((x) => x);
}

/// The label of the pill that shows the latest list, or null when no held card is new or done. Only cards:
/// the home draws what is around them from the latest answer, so there is nothing else to wait behind it.
String? mcHoldPillLabel(int fresh, int done) {
  if (fresh <= 0 && done <= 0) return null;
  return [
    if (fresh > 0) '$fresh new',
    if (done > 0) '$done done',
  ].join(' · ');
}
