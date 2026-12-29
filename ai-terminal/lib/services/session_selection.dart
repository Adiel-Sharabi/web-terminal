import 'package:flutter/widgets.dart';

import '../api/models.dart';

/// What the detail pane of the wide split shows: one session, the sessions board
/// (#337), the supervisor's journal (#466) or the Supervisor (#475).
///
/// The board IS what the pane shows when nothing else is picked: it is the default on
/// launch and where closing a session lands, so there is no "nothing picked" state
/// whose placeholder only said "pick something". One value, so the pane can never be
/// asked to show a session AND a board at once.
@immutable
class DetailPane {
  const DetailPane._(this.sessionId, {this.isJournal = false, this.isSupervisor = false});

  /// The sessions board, beside the list (#337). Also the start state.
  static const DetailPane board = DetailPane._(null);

  /// The supervisor's journal, beside the list (#466).
  static const DetailPane journal = DetailPane._(null, isJournal: true);

  /// The Supervisor (#475): its dispatcher, cases, autonomy and decisions, beside the list.
  static const DetailPane supervisor = DetailPane._(null, isSupervisor: true);

  /// One session, by id.
  const DetailPane.session(String id) : this._(id);

  /// The session shown, or null when the pane shows the board, the journal or the Supervisor.
  final String? sessionId;

  /// The pane shows the supervisor's journal.
  final bool isJournal;

  /// The pane shows the Supervisor (#475).
  final bool isSupervisor;

  bool get isBoard => sessionId == null && !isJournal && !isSupervisor;

  @override
  bool operator ==(Object other) =>
      other is DetailPane && other.sessionId == sessionId && other.isJournal == isJournal &&
      other.isSupervisor == isSupervisor;

  @override
  int get hashCode => Object.hash(sessionId, isJournal, isSupervisor);

  @override
  String toString() => isJournal
          ? 'DetailPane.journal'
          : isSupervisor
          ? 'DetailPane.supervisor'
          : (isBoard ? 'DetailPane.board' : 'DetailPane($sessionId)');
}

/// Single source of truth for "what the wide split view's detail pane shows".
///
/// Two things open a session and they used to be unrelated mechanisms (#76):
///
///  * the session list, in wide mode, opened one by setting local state inside
///    `AdaptiveHome` — no routing at all;
///  * a notification tap opened one from `main.dart`, which has no
///    `BuildContext`, by pushing a route on the global navigator.
///
/// Only the second knew about notifications and only the first knew about the
/// split, so a notification tap on desktop pushed a full-screen `SessionScreen`
/// **on top of** the master-detail layout the user was already in — list rail
/// gone, Back required. Rather than teach the routing path a second way to
/// reach `AdaptiveHome`'s private state, both paths now agree on one answer to
/// "which session is showing", which is what this holds.
///
/// The selection is an **id**, not a `Session`: a notification carries only an
/// id, exactly as the pushed route always has, and `SessionScreen` has always
/// accepted an id alone. Anything richer would be a second source of truth for
/// the same fact.
///
/// #337 makes the sessions board what the pane shows whenever no session is open, so
/// the value is a [DetailPane] rather than a bare id; see there for why it is one value.
class SessionSelection {
  SessionSelection._();

  static final SessionSelection instance = SessionSelection._();

  /// What the split view's detail pane shows.
  final ValueNotifier<DetailPane> pane = ValueNotifier<DetailPane>(DetailPane.board);

  /// #507 - ticks on EVERY ask to show a session, even one for what the
  /// pane already shows ([pane] notifies only a change). Mission Control reads it (#513): an
  /// ask brings Browse's Sessions forward.
  final ValueNotifier<int> asked = ValueNotifier<int>(0);

  /// The session the split view shows, or null when the board, the journal or the Supervisor is showing.
  String? get selectedId => pane.value.sessionId;

  /// Whether the split view's detail pane shows the board (#337).
  bool get boardShown => pane.value.isBoard;

  Session? _initial;

  /// What the opener knew about session [id], for the screen's first frame only (a
  /// session just created is not in the repository yet). The id stays the truth.
  Session? initialFor(String id) => _initial?.id == id ? _initial : null;

  /// Where Back goes once it closes the pane's session: the place it was opened from, when
  /// that was not the list itself. Any other pick forgets it.
  VoidCallback? back;

  /// Shows session [id] in the pane, replacing whatever was there (the board too).
  void select(String id, {Session? initial, VoidCallback? back}) {
    _initial = initial;
    this.back = back;
    pane.value = DetailPane.session(id);
    asked.value++;
  }

  /// Shows the board in the pane. Already showing it: a no-op, exactly as
  /// selecting the session that is already showing is.
  void showBoard() => pane.value = DetailPane.board;

  /// Shows the supervisor's journal in the pane (#466).
  void showJournal() => pane.value = DetailPane.journal;

  /// Whether the split view's detail pane shows the journal.
  bool get journalShown => pane.value.isJournal;

  /// Shows the Supervisor in the pane (#475).
  void showSupervisor() {
    pane.value = DetailPane.supervisor;
    asked.value++;
  }

  /// Whether the split view's detail pane shows the Supervisor.
  bool get supervisorShown => pane.value.isSupervisor;

  /// No session open any more (it ended): back to the board.
  void clear() => pane.value = DetailPane.board;

  ({String id, GlobalKey key})? _paneKey;

  /// #1025 - the key of the pane's screen for session [id]. The same one while the pane
  /// keeps showing it, so the screen's State can move to a route and back.
  GlobalKey paneKeyFor(String id) {
    final kept = _paneKey;
    if (kept != null && kept.id == id) return kept.key;
    final key = GlobalKey(debugLabel: 'session $id');
    _paneKey = (id: id, key: key);
    return key;
  }

  /// The pane takes over a screen that was on a route of its own.
  void adoptPaneKey(String id, GlobalKey key) => _paneKey = (id: id, key: key);

  /// The screen under the pane's key left for a route: the next pane starts a new one.
  void dropPaneKey() => _paneKey = null;

  /// #1025 - the session whose screen waits off stage after a fold ([AdaptiveHome] keeps it).
  String? heldId;

  /// Lets the held screen go, for whoever is about to show session [opening]: its key when it
  /// is that session, so it moves to the new route and no second copy of it starts.
  GlobalKey? releaseHeld(String opening) {
    final id = heldId;
    if (id == null) return null;
    final key = id == opening ? paneKeyFor(id) : null;
    heldId = null;
    dropPaneKey();
    clear();
    return key;
  }

  /// True while a **wide** `AdaptiveHome` is mounted — i.e. while selecting is
  /// a real alternative to pushing a route.
  ///
  /// Narrow windows leave this false, so the notification path keeps exactly
  /// the push behaviour #45 specified and verified (one screen above the list,
  /// one Back to return). Read by `open_supervisor.dart`; written by `AdaptiveHome` as it
  /// crosses the breakpoint. Deliberately a plain field and not a notifier —
  /// it is written during build, and anything that rebuilt in response would
  /// loop.
  bool splitMounted = false;

  /// Test seam: widget tests share a process, and a static singleton would
  /// otherwise leak one test's selection into the next.
  @visibleForTesting
  void reset() {
    pane.value = DetailPane.board;
    asked.value = 0;
    splitMounted = false;
    _paneKey = null;
    _initial = null;
    back = null;
    heldId = null;
  }
}
