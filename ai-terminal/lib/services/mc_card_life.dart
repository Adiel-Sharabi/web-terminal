// #718 - THE card lifecycle (ai-terminal/DESIGN.md "Card lifecycle"): every Mission Control card, of every
// kind, on every screen, folds and comes back by the rules here and nowhere else. The screens only draw the
// state this model gives ([McCardLives.of]) and dispatch the person's taps to it.
//
// Why a model and not the card widgets: the state used to live in each card's State, which a rebuild, a
// scroll or a list that drew the card under another parent threw away, so a folded card came back with no
// reason (#718). Here it is kept by card id, for the app's life.
//
// The rules (the table is [mcCardStep], pure, and tested row by row in test/mc_card_life_test.dart):
// - A card comes back only on a REPORT, and says it (the Return Needs a Reason Rule): a read that lists an
//   answered card with a newer `saidAt` (the session ended a turn still asking), the worker's
//   `submitUnconfirmed`, a Later the server lists again, a to-do sent back, a Done the server refused, an answer a
//   check refused before anything was sent (#780: the check is named in the log, `send-failed-<check>`).
// - A read is judged only if it STARTED after the server took the action ([McCardLife.mark], counted in
//   reads started, [McCardLives.readStarted]): a read that raced the action says nothing of it. No clock
//   ever returns a card.
// - Every fold and every return is logged ([UiEvents.cardStep]): session, kind, from, to, reason slug.

import 'dart:async';

import 'package:flutter/foundation.dart';

import '../api/api_client.dart' show ApiException;
import '../api/mc_models.dart';
import 'question_drafts.dart';
import 'ui_events.dart';

/// How long a tapped option can still be taken back before it is sent.
const Duration kMcUndoWindow = Duration(seconds: 5);

/// How long an entry whose card the server dropped is kept, so a card listed again under the same id can
/// still say why it is back. Memory only: letting go of an entry never returns a card.
const Duration kMcLifeKeep = Duration(hours: 26);

/// #829 - the hours of a request's Later: none of the person's. How long it is put off is the server's
/// (15 minutes, back before it expires).
const int kMcRequestLater = -1;

/// How long after an answer went out the worker's "not taken" report (#179) may still be about it: the
/// report comes within seconds of the CR, so an answer older than this was taken (or is judged by reads).
const Duration kMcNotTakenWindow = Duration(minutes: 2);

/// Where a card stands. A card with no entry is [open] with no reason; a RETURNED card is [open] with a
/// reason ([McCardLife.reason]).
enum McLife {
  open('open'),
  answering('answering'),
  sending('sending'),
  answered('answered'),
  later('later'),
  todo('todo'),
  donePending('done-pending');

  const McLife(this.slug);

  /// The name the UI event log uses.
  final String slug;
}

/// One card's place in the lifecycle. Immutable: every change is a new value from [mcCardStep].
@immutable
class McCardLife {
  const McCardLife(
    this.state, {
    this.shown,
    this.reason,
    this.saidAt,
    this.mark,
    this.dropped = false,
    this.hours = 0,
    this.at,
    this.pick = 0,
    this.checking = false,
    this.ticked = false,
    this.reported = false,
  });

  final McLife state;

  /// What was answered ("sqlite", the person's words), shown in the folded row; null: keys were typed.
  /// Done-pending: the row's words when the server holds the Done (#882).
  final String? shown;

  /// A returned card's reason line ("Not taken: ..."); null on every other state.
  final String? reason;

  /// The card's `saidAt` when the answer went out: a read listing it with a newer one was not taken.
  final DateTime? saidAt;

  /// Reads started when the server took the action ([McCardLives.readStarted]); null while it is on its
  /// way. Only a read started after it judges the card.
  final int? mark;

  /// A judged read no longer listed the card.
  final bool dropped;

  /// A Later's hours.
  final int hours;

  /// When the card entered this state (an answer's time, for the Answered row's fade; a Later's start).
  final DateTime? at;

  /// Which pick an Answering belongs to: a late Undo of an earlier pick never takes back a later one.
  final int pick;

  /// Done-pending: the server checks the outcome (the card names PRs) before it tells the session.
  final bool checking;

  /// To-do: the person ticked it Done on the list. A card that comes back after that does not come "back from
  /// the to-do": the session still asks (#724).
  final bool ticked;

  /// Later: the server reported it (another device, or before an app restart), not this app's own tap (#724).
  final bool reported;

  bool get returned => state == McLife.open && reason != null;

  /// The Later is on its way: no Bring back yet (the server has not taken it).
  bool get pending => mark == null;

  McCardLife _with({String? shown, bool? dropped, int? mark, DateTime? at, bool? ticked}) => McCardLife(state,
      shown: shown ?? this.shown,
      reason: reason,
      saidAt: saidAt,
      mark: mark ?? this.mark,
      dropped: dropped ?? this.dropped,
      hours: hours,
      at: at ?? this.at,
      pick: pick,
      checking: checking,
      ticked: ticked ?? this.ticked,
      reported: reported);

  @override
  String toString() => 'McCardLife(${state.slug}${reason == null ? '' : ', $reason'})';
}

/// What moves a card. Each is either the person's tap, the server's answer to it, or a report.
sealed class McCardEvent {
  const McCardEvent();
}

/// An option was tapped: [kMcUndoWindow] to take it back.
class McPicked extends McCardEvent {
  const McPicked(this.shown, this.pick);
  final String shown;
  final int pick;
}

/// Take it back (or the toast's Undo) for pick [pick].
class McUndone extends McCardEvent {
  const McUndone(this.pick);
  final int pick;
}

/// The answer is on its way (the Undo window ended, or typed words were sent).
class McSending extends McCardEvent {
  const McSending(this.shown);
  final String? shown;
}

/// The server took the answer: [mark] reads had started, the card said [saidAt].
class McSentOk extends McCardEvent {
  const McSentOk({required this.mark, this.saidAt, required this.at});
  final int mark;
  final DateTime? saidAt;
  final DateTime at;
}

/// The answer was refused or failed. [why]: which check refused it and the words the person was told, shown on the
/// card (#780); null: the sender said it, or keeps it on the card itself (a supervisor card).
class McSendFailed extends McCardEvent {
  const McSendFailed([this.why]);
  final ({String slug, String words})? why;
}

/// An answer to this card went out from elsewhere in the app (the answer sheet, the ask dialog).
class McAnsweredElsewhere extends McCardEvent {
  const McAnsweredElsewhere({this.shown, required this.mark, this.saidAt, required this.at});
  final String? shown;
  final int mark;
  final DateTime? saidAt;
  final DateTime at;
}

class McLaterAsked extends McCardEvent {
  const McLaterAsked(this.hours, this.at);
  final int hours;
  final DateTime at;
}

class McLaterTaken extends McCardEvent {
  const McLaterTaken(this.mark, this.at);
  final int mark;
  final DateTime at;
}

class McLaterFailed extends McCardEvent {
  const McLaterFailed();
}

/// #712 - the person ended the Later from its row, and the server took it.
class McBroughtBack extends McCardEvent {
  const McBroughtBack();
}

class McTodoAsked extends McCardEvent {
  const McTodoAsked(this.at);
  final DateTime at;
}

/// #724 - the person ticked the to-do of this card Done ([ticked]) or opened it again, on the to-do list.
class McTodoTicked extends McCardEvent {
  const McTodoTicked(this.ticked);
  final bool ticked;
}

/// #724 - the server reports a Later running on this card ([McNow.laters]) that this app has no row for (set on
/// another device, or before an app restart): the row is drawn, so Bring back can be reached.
class McLaterReported extends McCardEvent {
  const McLaterReported({required this.hours, required this.at, required this.mark});
  final int hours;
  final DateTime at;
  final int mark;
}

class McTodoTaken extends McCardEvent {
  const McTodoTaken(this.mark);
  final int mark;
}

class McTodoFailed extends McCardEvent {
  const McTodoFailed();
}

/// Done on an action card; [checking]: the server checks the card's PRs first.
class McDoneAsked extends McCardEvent {
  const McDoneAsked({this.checking = false, this.saidAt, required this.at});
  final bool checking;

  /// When Done was pressed: an entry the server dropped is let go of after [kMcLifeKeep] (#724).
  final DateTime at;

  /// When the session last said it waits on the card, as the app saw it: a NEWER one listed after a drop
  /// says the session asks again.
  final DateTime? saidAt;
}

class McDoneTaken extends McCardEvent {
  const McDoneTaken(this.mark, {this.held});
  final int mark;

  /// #882 - the row's words when the server holds the Done; null: the session was told.
  final String? held;
}

/// Done was not done: [reason] is the server's check verdict ("Still open: PR #703"), shown on the card;
/// null: it was refused or failed, and the sender said why.
class McDoneRefused extends McCardEvent {
  const McDoneRefused([this.reason]);
  final String? reason;
}

/// The worker's report that the session did not take what was typed (`submitUnconfirmed`, #179).
class McNotTaken extends McCardEvent {
  const McNotTaken();
}

/// A Now read that started as read [seq]: whether it lists the card, and the card's `saidAt` there.
class McRead extends McCardEvent {
  const McRead(this.seq, {required this.listed, this.saidAt, this.notTold = false});
  final int seq;
  final bool listed;
  final DateTime? saidAt;

  /// #882 - the card is listed saying its Done was not delivered.
  final bool notTold;
}

/// One step: the card's next life (null: open, no reason) and the reason slug the log gives the move.
typedef McCardStep = ({McCardLife? life, String reason});

McCardStep _to(McCardLife? life, String reason) => (life: life, reason: reason);

McCardLife _back(String reason) => McCardLife(McLife.open, reason: reason);

String _quoted(String? shown) => shown == null || shown.isEmpty ? 'your answer' : '"$shown"';

/// THE lifecycle table. [e] is the card's life (null: open, never acted on), [ev] what happened. Returns
/// null when [ev] does not move the card from where it is (an Undo after the send, a read that started
/// before the server took the action, a fold tapped twice).
McCardStep? mcCardStep(McCardLife? e, McCardEvent ev) {
  final state = e?.state ?? McLife.open;
  final open = state == McLife.open;
  switch (ev) {
    case McPicked(:final shown, :final pick):
      return open ? _to(McCardLife(McLife.answering, shown: shown, pick: pick), 'pick') : null;
    case McUndone(:final pick):
      return state == McLife.answering && e!.pick == pick ? _to(null, 'undo') : null;
    case McSending(:final shown):
      return open || state == McLife.answering ? _to(McCardLife(McLife.sending, shown: shown ?? e?.shown), 'send') : null;
    case McSentOk(:final mark, :final saidAt, :final at):
      return state == McLife.sending ? _to(McCardLife(McLife.answered, shown: e!.shown, saidAt: saidAt, mark: mark, at: at), 'sent') : null;
    case McSendFailed(:final why):
      if (why == null) return state == McLife.sending ? _to(null, 'send-failed') : null;
      // Refused from the sheet or the dialog, the card is open: it says so too. Never over an answer that is in its
      // Undo window or went out.
      return open || state == McLife.sending ? _to(_back(why.words), 'send-failed-${why.slug}') : null;
    case McAnsweredElsewhere(:final shown, :final mark, :final saidAt, :final at):
      // An answer typed on the card is already on its way; one from the sheet folds an open card, and one
      // inside a pick's Undo window takes its place (the pick never goes: McCardLives cancels its timer).
      return open || state == McLife.answering || state == McLife.answered
          ? _to(McCardLife(McLife.answered, shown: shown, saidAt: saidAt, mark: mark, at: at), 'answered-elsewhere')
          : null;
    case McLaterAsked(:final hours, :final at):
      return open ? _to(McCardLife(McLife.later, hours: hours, at: at), 'later') : null;
    case McLaterTaken(:final mark, :final at):
      return state == McLife.later && e!.pending ? _to(e._with(mark: mark, at: at), 'later-taken') : null;
    case McLaterFailed():
      return state == McLife.later ? _to(null, 'later-failed') : null;
    case McBroughtBack():
      return state == McLife.later ? _to(null, 'brought-back') : null;
    case McTodoAsked(:final at):
      return open ? _to(McCardLife(McLife.todo, at: at), 'todo') : null;
    case McTodoTicked(:final ticked):
      return state == McLife.todo && e!.ticked != ticked ? _to(e._with(ticked: ticked), ticked ? 'todo-ticked' : 'todo-reopened') : null;
    case McLaterReported(:final hours, :final at, :final mark):
      return open
          ? _to(McCardLife(McLife.later, hours: hours, at: at, mark: mark, reported: true), 'later-reported')
          : null;
    case McTodoTaken(:final mark):
      return state == McLife.todo && e!.pending ? _to(e._with(mark: mark), 'todo-taken') : null;
    case McTodoFailed():
      return state == McLife.todo ? _to(null, 'todo-failed') : null;
    case McDoneAsked(:final checking, :final saidAt, :final at):
      return open ? _to(McCardLife(McLife.donePending, checking: checking, saidAt: saidAt, at: at), 'done') : null;
    case McDoneTaken(:final mark, :final held):
      return state == McLife.donePending && e!.pending ? _to(e._with(mark: mark, shown: held), 'done-taken') : null;
    case McDoneRefused(:final reason):
      if (state != McLife.donePending) return null;
      return reason == null ? _to(null, 'done-refused') : _to(_back(reason), 'check-failed');
    case McNotTaken():
      return state == McLife.answered ? _to(_back('Not taken: the session did not take ${_quoted(e!.shown)}.'), 'unconfirmed') : null;
    case McRead(:final seq, :final listed, :final saidAt, :final notTold):
      return _judge(e, seq: seq, listed: listed, saidAt: saidAt, notTold: notTold);
  }
}

/// What a read says of a card that was acted on. Only a read started after the server took the action.
McCardStep? _judge(McCardLife? e, {required int seq, required bool listed, DateTime? saidAt, bool notTold = false}) {
  if (e == null || e.mark == null || seq <= e.mark!) return null;
  if (!listed) return e.dropped ? null : _to(e._with(dropped: true), 'dropped');
  switch (e.state) {
    case McLife.answered:
      // A card listed again proves nothing by itself: a read a peer did not answer leaves its cards out, and a
      // card keeps its id across re-reports. Only a NEWER saidAt says the session asks (again).
      if (_newer(saidAt, e.saidAt)) {
        return e.dropped
            ? _to(_back('Asked again: the session asks this again.'), 'asked-again')
            : _to(_back('Not taken: ${_quoted(e.shown)} was sent, but the session still asks.'), 'not-taken');
      }
      // Listed again with nothing newer: the drop was a read that missed it, not the session taking it.
      return e.dropped ? _to(e._with(dropped: false), 'relisted') : null;
    case McLife.later:
      // A Later the server reported was ended elsewhere (or ran out) when its card is listed: not "did not hold".
      // #829 - a request is back after minutes, which a sleeping app never saw it leave for.
      return e.dropped || e.reported || e.hours == kMcRequestLater
          ? _to(_back('Later ended: it still waits on you.'), 'later-ended')
          : _to(_back('Still listed: the Later did not hold.'), 'later-not-held');
    case McLife.todo:
      return e.ticked
          ? _to(_back('Still waiting: you ticked the to-do done, but the session still asks.'), 'todo-ticked-still-asks')
          : _to(_back('Back from your to-do.'), 'todo-back');
    case McLife.donePending:
      // #882 - a held Done the server gave up: the card says why itself.
      if (notTold) return _to(_back('Back: your Done was not delivered.'), 'done-not-told');
      return e.dropped && _newer(saidAt, e.saidAt)
          ? _to(_back('Asked again: the session asks this again.'), 'asked-again')
          : _to(_back('Not told for sure: Done may not have reached the session.'), 'done-unsure');
    case McLife.open:
    case McLife.answering:
    case McLife.sending:
      return null;
  }
}

bool _newer(DateTime? listed, DateTime? was) => was != null && listed != null && listed.isAfter(was);

/// #1028 - what a person typed or picked on a card and has not sent: the reply's words and a pending
/// question's picks. One per card, so the list, the sheet and the pane show the same. Memory only.
class McCardDraft {
  McCardDraft(this.asked);

  /// The question it was typed for ([McCard.askedWords]): words never reach another question.
  final String asked;
  String words = '';
  final QuestionDrafts question = QuestionDrafts(keepPicks: true);

  bool get isBlank => words.trim().isEmpty && question.isBlank;
}

/// The app's card lives, by card id. Owned by [McFeed] (its Now reads are the reports it judges) and
/// reached by every card through [McQuestionScope]. A card widget keeps nothing of its own.
class McCardLives extends ChangeNotifier {
  McCardLives({DateTime Function()? clock, void Function(McCard card, String from, String to, String reason)? log})
      : _clock = clock ?? DateTime.now,
        _log = log ?? _uiLog;

  final DateTime Function() _clock;
  final void Function(McCard card, String from, String to, String reason) _log;

  static void _uiLog(McCard card, String from, String to, String reason) =>
      UiEvents.instance.cardStep(session: card.sessionId, kind: _slug(card.kind), from: from, to: to, reason: reason);

  static String _slug(String kind) => RegExp(r'^[a-z][a-z0-9-]{0,39}$').hasMatch(kind) ? kind : 'other';

  final Map<String, McCardLife> _lives = {};
  final Map<String, McCard> _cards = {};
  final Map<String, Timer> _undo = {};
  final Map<String, McCardDraft> _drafts = {};

  /// Card id -> the id its question is listed under now ([moveDraft]).
  final Map<String, String> _renamed = {};

  /// Where [card]'s draft is kept: under its new name, unless another question's draft is there.
  String _draftId(McCard card) {
    var id = card.id;
    while (_renamed.containsKey(id)) {
      id = _renamed[id]!;
    }
    final d = _drafts[id];
    return d == null || d.asked == (card.askedWords ?? '') ? id : card.id;
  }

  /// Card id -> the reads started when the person brought its Later back: a read numbered up to that was already
  /// on its way and may still list the Later, which says nothing of what the person just did (#724).
  final Map<String, int> _laterEnded = {};

  /// The newest saidAt the last judged read listed, by card id: an action's baseline is the newest the app
  /// saw, never older than the card object the tap held.
  final Map<String, DateTime> _seenSaidAt = {};
  int _reads = 0;
  int _picks = 0;
  bool _disposed = false;

  /// Card [id]'s life; null: open, never acted on (or let go).
  McCardLife? of(String id) => _lives[id];

  /// What is typed for [card]'s question, made empty on first ask. A draft of another question under
  /// this id is let go. A keystroke writes into it and tells nobody.
  McCardDraft draftOf(McCard card) => peekDraft(card) ?? (_drafts[_draftId(card)] = McCardDraft(card.askedWords ?? ''));

  /// The draft of [card]'s question, or null when nothing was ever typed for it.
  McCardDraft? peekDraft(McCard card) {
    final d = _drafts[_draftId(card)];
    return d != null && d.asked == (card.askedWords ?? '') ? d : null;
  }

  /// The reply box's words for [card]; an empty box with nothing held makes no draft.
  void type(McCard card, String words) {
    if (words.isEmpty && peekDraft(card) == null) return;
    draftOf(card).words = words;
  }

  /// The same question's card was renamed (an older server renames it at every report).
  void moveDraft(String fromId, String toId) {
    // The new name ends the chain (no loop when a server goes back to an earlier id).
    _renamed.remove(toId);
    _renamed[fromId] = toId;
    final d = _drafts.remove(fromId);
    if (d != null) _drafts[toId] = d;
  }

  /// Every card id with a life (folded, or returned with its reason).
  Iterable<String> get ids => _lives.keys;

  /// Every card id that is folded now (answering, sending, answered, later, to-do, Done-pending).
  Iterable<String> get folded => _lives.entries.where((e) => e.value.state != McLife.open).map((e) => e.key);

  /// A Now read is starting: its number. Only reads started after an action was taken judge it.
  int readStarted() => ++_reads;

  /// How many reads have started: an action the server takes now is judged by reads numbered above it.
  int get readsStarted => _reads;

  /// The lifecycle's own time: an Answered row fades this long after [McCardLife.at].
  DateTime get now => _clock();

  /// Applies [ev] to [card]; logs and tells the screens when it moved.
  void apply(McCard card, McCardEvent ev) {
    if (_disposed) return;
    final before = _lives[card.id];
    final step = mcCardStep(before, ev);
    // The answer was taken: what was typed for it is spent. A refusal, an Undo and a Later keep it.
    if (step != null && (ev is McSentOk || ev is McAnsweredElsewhere)) _drafts.remove(_draftId(card));
    if (step == null) return;
    final after = step.life;
    if (after == null) {
      _lives.remove(card.id);
      _cards.remove(card.id);
    } else {
      _lives[card.id] = after;
      _cards[card.id] = card;
    }
    final from = before?.state ?? McLife.open;
    final to = after?.state ?? McLife.open;
    // A fold, a return, or a reason that changed: logged. A read that only marks a card dropped is not. Every refused
    // answer is, the same one again from the sheet too (#780).
    if (from != to || after?.reason != before?.reason || ev is McSendFailed) _log(card, from.slug, to.slug, step.reason);
    notifyListeners();
  }

  // --- answering --------------------------------------------------------------------------------

  /// An option was tapped on [card]: it folds into "Answering: [shown]" and goes after [kMcUndoWindow]
  /// unless taken back ([undo]); with [undoable] false it goes at once. [send] sends it; [say] tells the
  /// person a failure. The window runs here, so a card scrolled away or rebuilt still sends.
  int pick(McCard card, String shown, Future<bool> Function() send, {void Function(String)? say, bool undoable = true}) {
    final seq = ++_picks;
    if (!undoable) {
      unawaited(deliver(card, shown, send, say: say));
      return seq;
    }
    apply(card, McPicked(shown, seq));
    if (_lives[card.id]?.pick != seq) return seq;
    _undo[card.id]?.cancel();
    _undo[card.id] = Timer(kMcUndoWindow, () {
      _undo.remove(card.id);
      unawaited(deliver(card, shown, send, say: say));
    });
    return seq;
  }

  /// Takes back pick [seq] of [card] inside its window; nothing once it went.
  void undo(McCard card, int seq) {
    final l = _lives[card.id];
    if (l == null || l.state != McLife.answering || l.pick != seq) return;
    _undo.remove(card.id)?.cancel();
    apply(card, McUndone(seq));
  }

  /// Sends [shown] to [card] now through [send]; true when the server took it. A refusal was said by the
  /// sender, which names it through [sendRefused] (#780); an exception is said through [say] and named here.
  Future<bool> deliver(McCard card, String? shown, Future<bool> Function() send, {void Function(String)? say}) async {
    _undo.remove(card.id)?.cancel();
    apply(card, McSending(shown));
    if (_lives[card.id]?.state != McLife.sending) return false;
    var ok = false;
    try {
      ok = await send();
    } catch (e) {
      final words = 'Could not send: ${_message(e)}';
      say?.call(words);
      sendRefused(card, 'error', words);
    }
    apply(card, ok ? McSentOk(mark: _reads, saidAt: _saidAt(card), at: _clock()) : const McSendFailed());
    return ok;
  }

  /// #780 - an answer to [card] was refused by the check [slug], and [words] said so: the card is open and keeps
  /// saying it, whether the answer was given on the card, the sheet or the ask dialog. A card that is folded for
  /// something else (another answer that went out, a pick in its Undo window) stays so; the log still names the check.
  void sendRefused(McCard card, String slug, String words) {
    if (_disposed) return;
    final ev = McSendFailed((slug: slug, words: words));
    final life = _lives[card.id];
    if (mcCardStep(life, ev) != null) return apply(card, ev);
    final at = (life?.state ?? McLife.open).slug;
    _log(card, at, at, 'send-failed-$slug');
  }

  /// An answer to [card] went out from elsewhere in the app (the answer sheet, the ask dialog).
  void answeredElsewhere(McCard card, {String? shown}) {
    if (_lives[card.id]?.state == McLife.answering) _undo.remove(card.id)?.cancel();
    apply(card, McAnsweredElsewhere(shown: shown, mark: _reads, saidAt: _saidAt(card), at: _clock()));
  }

  DateTime? _saidAt(McCard card) {
    final a = card.saidAt;
    final b = _seenSaidAt[card.id];
    return a == null ? b : (b != null && b.isAfter(a) ? b : a);
  }

  /// The worker said the session did not take what was typed into session [sessionId] (#179): a card of
  /// it answered from here within [kMcNotTakenWindow], and not yet dropped by a read, comes back saying so.
  void notTakenBy(String? server, String sessionId) {
    final now = _clock();
    for (final id in _lives.keys.toList()) {
      final c = _cards[id];
      final l = _lives[id];
      if (c == null || l == null || c.sessionId != sessionId || (server != null && c.server != null && c.server != server)) continue;
      // #729 - the report is about words this app typed; a supervisor card's answer goes to the supervisor.
      if (c.isSupervisor) continue;
      final at = l.at;
      if (l.state != McLife.answered || l.dropped || at == null || now.difference(at) > kMcNotTakenWindow) continue;
      apply(c, const McNotTaken());
    }
  }

  // --- Later, to-do, Done -------------------------------------------------------------------------

  /// Later on [card] for [hours]: folded at once; [ask] asks the server (its answer returned). A failure
  /// opens the card again and is thrown on, for the caller to say.
  Future<T> later<T>(McCard card, int hours, Future<T> Function() ask) async {
    apply(card, McLaterAsked(hours, _clock()));
    try {
      final r = await ask();
      apply(card, McLaterTaken(_reads, _clock()));
      return r;
    } catch (_) {
      apply(card, const McLaterFailed());
      rethrow;
    }
  }

  /// #712 - [ask] ended the Later of [card] on the server: the whole card is back.
  Future<T> bringBack<T>(McCard card, Future<T> Function() ask) async {
    final r = await ask();
    apply(card, const McBroughtBack());
    _laterEnded[card.id] = _reads;
    return r;
  }

  /// #724 - the person ticked the to-do of card [cardId] Done (or opened it again) on the list: a card that comes
  /// back after a tick says the session still asks. Nothing when the app holds no to-do life for it.
  void todoTicked(String cardId, bool ticked) {
    final c = _cards[cardId];
    if (c != null) apply(c, McTodoTicked(ticked));
  }

  /// To my to-do on [card]: it leaves Needs you at once.
  Future<T> todo<T>(McCard card, Future<T> Function() ask) async {
    apply(card, McTodoAsked(_clock()));
    try {
      final r = await ask();
      apply(card, McTodoTaken(_reads));
      return r;
    } catch (_) {
      apply(card, const McTodoFailed());
      rethrow;
    }
  }

  /// Done on action [card]: Done-pending at once ("Done - checking" when the server checks its PRs).
  Future<McTodoResult> done(McCard card, Future<McTodoResult> Function() ask) async {
    apply(card, McDoneAsked(checking: card.checks.isNotEmpty, saidAt: _saidAt(card), at: _clock()));
    final McTodoResult r;
    try {
      r = await ask();
    } catch (_) {
      apply(card, const McDoneRefused());
      rethrow;
    }
    if (r.notDone != null) {
      apply(card, McDoneRefused(r.notDone));
    } else if (r.refused != null) {
      apply(card, const McDoneRefused());
    } else {
      apply(card, McDoneTaken(_reads, held: r.held ? 'Done: ${r.heldWords}' : null));
    }
    return r;
  }

  // --- reads ---------------------------------------------------------------------------------------

  /// What Now read [seq] (from [readStarted]) says: [listed] is every card id it lists, with its saidAt.
  /// [unknown]: ids this read cannot speak of (a home that could not be read): left as they are.
  void observeRead(int seq, Map<String, DateTime?> listed,
      {Set<String> unknown = const {}, List<McLater> laters = const [], Set<String> notTold = const {}}) {
    if (_disposed) return;
    final now = _clock();
    // #724 - a Later the server reports that this app holds no row for is drawn (it is not in [listed]: hidden).
    for (final l in laters) {
      if (unknown.contains(l.card.id)) continue;
      final ended = _laterEnded[l.card.id];
      if (ended != null && seq <= ended) continue;
      apply(l.card, McLaterReported(hours: l.hours, at: l.at ?? now, mark: seq));
    }
    _laterEnded.removeWhere((_, ended) => seq > ended);
    for (final id in _lives.keys.toList()) {
      final c = _cards[id];
      final l = _lives[id];
      if (c == null || l == null || unknown.contains(id)) continue;
      apply(c, McRead(seq, listed: listed.containsKey(id), saidAt: listed[id], notTold: notTold.contains(id)));
      // Let go of a returned card the server dropped (its reason line has nothing left to say) and of an
      // entry whose card is long gone (memory only: nothing comes back for it).
      final at = l.at;
      if (!listed.containsKey(id) && (l.returned || (at != null && now.difference(at) > kMcLifeKeep))) {
        _lives.remove(id);
        _cards.remove(id);
      }
    }
    _seenSaidAt
      ..clear()
      ..addAll({for (final e in listed.entries) if (e.value != null) e.key: e.value!});
  }

  static String _message(Object e) => e is ApiException ? e.message : '$e';

  @override
  void dispose() {
    _disposed = true;
    for (final t in _undo.values) {
      t.cancel();
    }
    _undo.clear();
    super.dispose();
  }
}
