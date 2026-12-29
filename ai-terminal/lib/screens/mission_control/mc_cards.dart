// #507 - the cards of Mission Control: what waits on the person ([mcWaitCard]: an Answer card, an action
// card or a supervisor card), the put-off row and folds, the to-do section, and the small parts the other
// screens share (the stale banner, a section title, ages, the tag).
//
// Every card renders the server's answer and re-derives nothing: the order of the cards, why each ranks and
// the counts are the server's. "Answer" is Mission Control's own: the answer sheet over the screen (#531).

import 'dart:async';

import 'package:flutter/material.dart';

import '../../api/api_client.dart';
import '../../api/mc_models.dart';
import '../../api/models.dart' show PendingQuestion;
import '../../services/mc_card_life.dart';
import '../../services/mc_feed.dart';
import '../../services/mc_hold.dart';
import '../../theme/app_theme.dart';
import '../../services/question_drafts.dart';
import '../../widgets/directional_text.dart';
import '../../widgets/format_utils.dart';
import '../../widgets/notify_bell.dart';
import '../../widgets/question_answer_panel.dart';
import '../../widgets/question_overlay.dart' show buildAnswerFrames;
import '../../widgets/timed_snack_bar.dart';
import 'answer_sheet.dart' show McAnswerPort, mcElsewhereWords;
import 'card_context_sheet.dart' show McCardContextSheet;
import 'card_decision.dart';
import 'card_focus.dart';
import 'question_panel.dart';
import 'supervisor_card.dart';

/// The hours a card can be put off for (`POST /api/mc/later`, 1-24).
const List<int> kMcLaterHours = [1, 2, 4, 8, 24];

/// The last answer is on screen, but the latest ask failed: says so, and how old it is.
class McStaleBanner extends StatelessWidget {
  const McStaleBanner({super.key, required this.message, this.at});
  final String message;
  final DateTime? at;

  @override
  Widget build(BuildContext context) {
    final when = at == null ? '' : ' (shown: ${relativeTime(at!.millisecondsSinceEpoch)})';
    return Card(
      key: const ValueKey('mc-stale'),
      color: AppColors.cautionContainer,
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.all(10),
        child: Row(children: [
          const Icon(Icons.warning_amber_rounded, color: AppColors.caution, size: 18),
          const SizedBox(width: 8),
          // #961 - two lines, what fits above the cards without moving them; a tap says it whole.
          Expanded(
              child: InkWell(
                  onTap: () => showTimedSnackBar(context, '$message$when'),
                  child: Text('$message$when', maxLines: 2, overflow: TextOverflow.ellipsis, style: Theme.of(context).textTheme.bodySmall))),
        ]),
      ),
    );
  }
}

Widget mcSectionTitle(BuildContext context, String text, {Key? key, String? hint}) {
  final theme = Theme.of(context);
  return Padding(
    padding: const EdgeInsets.only(bottom: 8),
    child: Row(crossAxisAlignment: CrossAxisAlignment.baseline, textBaseline: TextBaseline.alphabetic, children: [
      // #1028 - beside the pane the list can be 240 wide, with large text.
      Flexible(child: Text(text, key: key, overflow: TextOverflow.ellipsis, style: theme.textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w600))),
      if (hint != null) ...[
        const SizedBox(width: 8),
        Flexible(
          child: Text(hint,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant)),
        ),
      ],
    ]),
  );
}

String mcAge(Duration d) {
  if (d.inMinutes < 1) return 'just now';
  if (d.inMinutes < 60) return '${d.inMinutes} min';
  if (d.inHours < 24) return '${d.inHours} h';
  return '${d.inDays} d';
}

/// #706 - the ONE reason line of a card: the agent's own word (why now, what waits on it) when it gave
/// one, else the server's (what the card blocks), then the sessions waiting, else null.
String? mcReasonLine(McCard c) {
  final blocked = [for (final s in c.why.blockedSessions) ?s.name];
  final line = [
    ?(c.why.agentLine ?? c.why.text),
    if (blocked.isNotEmpty) 'waiting: ${blocked.join(', ')}',
  ].join(' - ');
  return line.isEmpty ? null : line;
}

/// How long a card has waited: the server's `ageMin`, else since `askedAt`, else null.
String? mcCardAge(McCard c, {DateTime? now}) {
  final m = c.why.ageMin;
  if (m != null && m >= 0) return mcAge(Duration(minutes: m));
  final at = c.askedAt;
  if (at == null) return null;
  final d = (now ?? DateTime.now()).difference(at);
  return mcAge(d.isNegative ? Duration.zero : d);
}

Future<void> mcRun(BuildContext context, Future<String?> Function() action) async {
  try {
    final said = await action();
    if (said != null && context.mounted) showTimedSnackBar(context, said);
  } catch (e) {
    if (context.mounted) showTimedSnackBar(context, 'Could not do it: ${e is ApiException ? e.message : '$e'}');
  }
}

/// #546 - the card of one wait on the person as a work item's page, or the banner of a line or
/// project page, offers it: a thing to DO (#522) is an action card, never phrased as a question;
/// anything else is answered in place. ONE builder for the subject screen and the banner. Its fold and
/// return are the feed's lifecycle's ([McFeed.lives], #718).
Widget mcWaitCard(BuildContext context, McFeed feed, McCard card,
        {required void Function(McCard card) onAnswer,
        required void Function(String sessionId) onOpenSession,
        DateTime? now,
        McHeldState state = McHeldState.live,
        McCard? old,
        bool held = false,
        bool roomy = false,
        bool phone = false,
        bool pane = false,
        double? paneHeight,
        String? slotKey,
        VoidCallback? onOpened}) =>
    // #702 - any card may be the one a notification tap asked for. Keyed like the card, so a list
    // of cards still matches each one by its key.
    McFocusable(
      key: ValueKey('mc-focus-${slotKey ?? card.id}'),
      cardId: card.id,
      child: _mcWaitCard(context, feed, card,
          onAnswer: onAnswer,
          onOpenSession: onOpenSession,
          now: now,
          state: state,
          old: old,
          held: held,
          roomy: roomy,
          phone: phone,
          pane: pane,
          paneHeight: paneHeight,
          slotKey: slotKey,
          onOpened: onOpened),
    );

Widget _mcWaitCard(BuildContext context, McFeed feed, McCard card,
    {required void Function(McCard card) onAnswer,
    required void Function(String sessionId) onOpenSession,
    DateTime? now,
    McHeldState state = McHeldState.live,
    McCard? old,
    bool held = false,
    bool roomy = false,
    bool phone = false,
    bool pane = false,
    double? paneHeight,
    String? slotKey,
    VoidCallback? onOpened}) {
  final sessionId = card.sessionId;
  final open = sessionId == null ? null : () => onOpenSession(sessionId);
  // #729 - the supervisor's cards and cases are answered by its own routes, never typed from here.
  if (card.isSupervisor) {
    return McSupervisorCard(
        key: ValueKey('mc-sup-${slotKey ?? card.id}'), card: card, feed: feed, onOpenSession: open, state: state, now: now);
  }
  if (card.isAction) {
    return McActionCard(
      key: ValueKey('mc-action-${slotKey ?? card.id}'),
      card: card,
      now: now,
      state: state,
      old: old,
      onDone: () => mcRun(context, () => feed.actionDone(card)),
      onLater: (h) => mcRun(context, () => feed.later(card, h)),
      lives: feed.lives,
      onBringBack: feed.canBringBack ? () => feed.bringBack(card) : null,
      onOpenSession: open,
      pane: pane,
    );
  }
  return McAnswerCard(
    key: ValueKey('mc-card-${slotKey ?? card.id}'),
    card: card,
    now: now,
    onAnswer: () => onAnswer(card),
    onOpenSession: open,
    onLater: (h) => mcRun(context, () => feed.later(card, h)),
    onTodo: () => mcRun(context, () => feed.addTodo(card)),
    onTell: card.answeredIn == null ? null : () => mcRun(context, () => feed.tellAnswered(card)),
    lives: feed.lives,
    onBringBack: feed.canBringBack ? () => feed.bringBack(card) : null,
    state: state,
    old: old,
    // #649 - a held screen (the home): the Answered row stays, and a card the server dropped says so.
    holdAnswered: held || pane,
    roomy: roomy,
    phone: phone,
    pane: pane,
    paneHeight: paneHeight,
    onOpened: onOpened,
  );
}

/// #546 - the waits of [data] that name no work item of their session, each ONCE above the items
/// (never on every item it covers: five items of one session all said the same line). Empty when
/// there are none.
List<Widget> mcWaitBanners(BuildContext context, McFeed feed, McSubjects data,
    {required void Function(McCard card) onAnswer,
    required void Function(String sessionId) onOpenSession,
    DateTime? now}) {
  if (data.waits.isEmpty) return const [];
  final muted = Theme.of(context).textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
  return [
    mcSectionTitle(context, 'Waiting on you', key: const ValueKey('mc-waits-title')),
    for (final w in data.waits)
      Padding(
        key: ValueKey('mc-wait-${w.card.id}'),
        padding: const EdgeInsets.only(bottom: 8),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          mcWaitCard(context, feed, w.card, onAnswer: onAnswer, onOpenSession: onOpenSession, now: now),
          if (w.card.subjectKey == null && w.subjects.length > 1)
            Padding(
              padding: const EdgeInsets.fromLTRB(4, 4, 4, 0),
              child: Text('It names none of the ${w.subjects.length} items it covers here.',
                  key: const ValueKey('mc-wait-covers'), style: muted),
            ),
        ]),
      ),
    const SizedBox(height: 8),
  ];
}

/// #718 - card [id] was put away by the person (Later, or moved to the to-do list): its folded row keeps
/// its place, and it is not a question the person has now.
bool mcPutAway(McCardLives lives, String id) {
  final s = lives.of(id)?.state;
  return s == McLife.later || s == McLife.todo;
}

/// #1028 - card [id]'s answer is inside its Undo window or on its way: a renamed copy of it, listed beside
/// it, would look open and take a second one.
bool mcInFlight(McCardLives lives, String id) {
  final s = lives.of(id)?.state;
  return s == McLife.answering || s == McLife.sending;
}

/// One Answer-now card: project, ref + title, why it ranks, age, the options, and what
/// can be done with it.
///
/// #541 - an ask or a decision is answered where it is. An option chip on the face answers at
/// once through [onReply] (the home's reply path) after a short Undo; a tap on the card (or its
/// chevron) expands it in place: the context, every option with its consequence, a one-line
/// reply. The card sends nothing itself and decides nothing: the options, their order, the
/// recommended one and the question are the server's.
class McAnswerCard extends StatefulWidget {
  const McAnswerCard({
    super.key,
    required this.card,
    required this.onAnswer,
    required this.onLater,
    required this.onTodo,
    this.onOpenSession,
    this.onReply,
    this.onTell,
    this.lives,
    this.onBringBack,
    this.now,
    this.state = McHeldState.live,
    this.old,
    this.holdAnswered = false,
    this.roomy = false,
    this.phone = false,
    this.pane = false,
    this.paneHeight,
    this.onOpened,
  });

  final McCard card;

  /// #718 - THE card lifecycle ([McFeed.lives]): the card draws its fold and its return from it and keeps
  /// none of its own. Null: the scope's ([McQuestionScope.lives]), else one the card makes for itself.
  final McCardLives? lives;

  /// #712 - ends a Later started from this app ([McFeed.bringBack]); null: its row offers none.
  final Future<String> Function()? onBringBack;

  /// #662 - the home's card: the question large, the context (3 lines) and the options with their
  /// consequences and the reply box shown without a tap, and a quiet footer (session, Open session,
  /// Later, the rest under a More menu). Off everywhere else: those cards are as they were.
  final bool roomy;

  /// #662 - the PHONE face of a roomy card (Mission Control narrower than `kDesktopSplitWidth`,
  /// DESIGN.md "Card face"): the question, the reason line, the recommended option as one tap, and Later.
  /// The full context, every option and the reply box are one expand away (Show all); every target is
  /// 48 dp. Off: a roomy card opens on its first build, as on the desktop.
  final bool phone;

  /// #1028 - the card in full in the pane beside the list: opened and roomy, its question whole, the question
  /// panel itself (also for a simple question) and the reply box. It opens no sheet: everything is here.
  final bool pane;

  /// #1028 - the person opened the card with Show all.
  final VoidCallback? onOpened;

  /// The most a pane's question panel may stand, in logical pixels; null: the window's height.
  final double? paneHeight;

  /// #649/#661 - what the server's latest answer says of this card ([McHold.held]). A gone card is
  /// dimmed (never a line more: nothing below may move), says why and takes no answer; one whose server
  /// did not answer says so and still answers; a changed one shows [old]'s words struck out. An answer
  /// sent from a card that is no longer listed is never read as "not taken".
  final McHeldState state;

  /// The card whose words were replaced ([McHeldState.changed]).
  final McCard? old;

  /// #649 - a held screen: the "Answered" row stays (no fade, no collapse) until the person asks to
  /// see the latest list, so nothing below it moves.
  final bool holdAnswered;

  final VoidCallback onAnswer;
  final VoidCallback? onOpenSession;
  final void Function(int hours) onLater;
  final VoidCallback onTodo;

  /// #547 - tells the card's session its wait was answered in another session ([McCard.answeredIn]);
  /// null: no Tell it (the card is not marked, or the screen cannot send it).
  final VoidCallback? onTell;

  /// #541 - sends the person's reply to the card's session; null: the scope's answer port's
  /// ([McQuestionScope.answerPort]), and with neither the options only explain.
  final McReply? onReply;
  final DateTime? now;

  @override
  State<McAnswerCard> createState() => _McAnswerCardState();
}

class _McAnswerCardState extends State<McAnswerCard> {
  bool _open = false;

  /// #550 - while the card is Answered: the row is fading, then out of the way (no space). Drawing only:
  /// the fold itself is the lifecycle's ([McCardLives]).
  bool _faded = false;
  bool _hidden = false;
  DateTime? _fadeFor;
  Timer? _fadeTimer;
  Timer? _hideTimer;

  /// #541 - the AskUserQuestion on the session's screen, read each time a question card is opened
  /// (it may have changed since it was last shown); null while the card is folded. The future never
  /// errors: it starts in a tap and is listened to a frame later, so a read that fails at once
  /// (an unknown session) would be an unhandled error. A failure is its second value.
  Future<(PendingQuestion?, Object?)>? _pending;

  final TextEditingController _text = TextEditingController();

  /// #718 - the lifecycle this card draws from, and the one it made for itself when nothing above has one.
  McCardLives? _lives;
  McCardLives? _own;

  /// The card's place in the lifecycle; null: open, never acted on.
  McCardLife? get _life => _lives?.of(widget.card.id);

  /// #662 - a roomy card starts open: its options and reply box show without a tap. Done here, not in
  /// [initState]: whether it opens and the question it reads come from the scope above (a lookup that
  /// needs the context). Once, so a fold the person makes later is never undone - and only once it CAN
  /// open: a card whose options arrive on a later poll opens then ([didUpdateWidget]).
  bool _roomyOpened = false;

  /// The focus target that already opened this card ([McCardFocusTarget.open]).
  int? _openedFor;

  @override
  void initState() {
    super.initState();
    _text.addListener(() => _lives?.type(widget.card, _text.text));
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    // A sheet over this card wrote its words into the draft: read them again when it closes.
    ModalRoute.of(context);
    _listen();
    mcShowDraft(_text, _lives?.peekDraft(widget.card));
    _openRoomyOnce();
    _openWhenAsked();
  }

  /// #1028 - a fold took this card out of the pane: it stays open in the list. Once per target.
  void _openWhenAsked() {
    final target = McCardFocus.of(context);
    if (target == null || !target.open || target.cardId != widget.card.id || target.seq == _openedFor) return;
    _openedFor = target.seq;
    if (_open || _gone || !_expandable) return;
    _open = true;
    _pending ??= _readPending();
  }

  void _openRoomyOnce() {
    if (widget.pane) {
      // A pane card is always open; a gone one never reads the screen (what is there now is another question).
      _open = true;
      if (_roomyOpened || _gone) return;
      _roomyOpened = true;
      _pending = _readPending();
      return;
    }
    if (!widget.roomy || _roomyOpened || _gone || !_expandable) return;
    _roomyOpened = true;
    // #662 - the phone face starts folded; it still reads a question's options, for its one-tap answer.
    _open = !_phoneFace;
    _pending = _readPending();
  }

  static final _recommendedSuffix = RegExp(r'\s*\(recommended\)', caseSensitive: false);

  /// #662 - the phone's face of a roomy card ([McAnswerCard.phone]).
  bool get _phoneFace => _roomy && widget.phone && !widget.pane;

  bool get _roomy => widget.roomy || widget.pane;

  /// Reads the AskUserQuestion on the card's session's screen; null when the card is not one.
  Future<(PendingQuestion?, Object?)>? _readPending() =>
      _port?.pendingQuestion(widget.card).then<(PendingQuestion?, Object?)>((q) => (q, null), onError: (Object e) => (null, e));

  @override
  void didUpdateWidget(McAnswerCard old) {
    super.didUpdateWidget(old);
    _listen();
    // Another question under this State starts empty; the same one renamed keeps its words.
    if (old.card.id != widget.card.id || old.card.askedWords != widget.card.askedWords) {
      mcShowDraft(_text, _lives?.peekDraft(widget.card));
      if (widget.pane) {
        _pending = null;
        _roomyOpened = false;
      }
    }
    _openRoomyOnce();
    // #662 - folded on the phone, then the window widened: the wide roomy card has no Show all, so it opens.
    if (old.phone && !widget.phone && widget.roomy && !_open && !_gone && _expandable) {
      _open = true;
      _pending ??= _readPending();
    }
  }

  /// Follows the lifecycle given ([McAnswerCard.lives]), else the scope's, else one of its own. A card
  /// built on a fold already under way (scrolled back, rebuilt) tells its list after the frame: the list
  /// is building now.
  void _listen() {
    final lives = widget.lives ?? McQuestionScope.maybeOf(context)?.lives ?? (_own ??= McCardLives());
    if (identical(lives, _lives)) return;
    _lives?.removeListener(_onLives);
    _lives = lives..addListener(_onLives);
    _followFade();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) setState(() {});
    });
  }

  void _onLives() {
    if (!mounted) return;
    // The draft goes when the answer is taken, from wherever it was given.
    mcShowDraft(_text, _lives?.peekDraft(widget.card));
    _followFade();
    setState(() {});
  }

  @override
  void dispose() {
    _lives?.removeListener(_onLives);
    _own?.dispose();
    _fadeTimer?.cancel();
    _hideTimer?.cancel();
    _text.dispose();
    super.dispose();
  }

  /// The reply path, when this card can use one: an ask, a possible unreported question or a
  /// decision, of a session the app can name.
  McReply? get _reply {
    final c = widget.card;
    if (c.sessionId == null) return null;
    // The pane has no sheet to open: a reported wait is replied to on the card itself.
    final typedHere = widget.pane && (c.kind == 'wait' || c.kind == 'decision');
    if (!(typedHere || c.isAsk || c.isPossibleAsk || (c.kind == 'decision' && c.decision != null))) return null;
    return widget.onReply ?? McQuestionScope.maybeOf(context)?.answerPort?.send;
  }

  /// The answer port, for a card that is a pending AskUserQuestion of a session the app can name.
  McAnswerPort? get _port {
    final c = widget.card;
    return c.kind == 'question' && c.sessionId != null ? McQuestionScope.maybeOf(context)?.answerPort : null;
  }

  /// #882 - Tell it, unless one is already held or may have arrived (it would send nothing).
  VoidCallback? get _onTell => widget.card.tell?.holdsSecondPress == true ? null : widget.onTell;

  /// #882 - what became of a Tell that has not arrived.
  String? get _tellWords {
    final t = widget.card.tell;
    if (t == null) return null;
    if (t.held) return 'Where it was answered: it will be ${t.heldWords}';
    if (t.notSent) return 'Its session was not told: ${t.reason ?? t.refused ?? 'refused'}';
    return t.maybeSent ? 'The message may have reached its session' : null;
  }

  /// Being answered: inside its Undo window, or on its way.
  bool get _busy => _life?.state == McLife.answering || _life?.state == McLife.sending;

  /// #661 - no longer asked: nothing on it answers.
  bool get _gone => widget.state == McHeldState.gone;

  /// Context and options to show, a sentence to answer, or a question on its session's screen.
  bool get _expandable => widget.card.decision != null || widget.card.isPossibleAsk || _port != null;

  void _toggle() => setState(() {
        _open = !_open;
        // A gone card never reads the screen: what is there now is another question. Opened, it reads
        // the question afresh; folded, the phone face keeps the read its one-tap answer was drawn from.
        _pending = _gone ? null : (_open ? _readPending() : (_phoneFace ? _pending : null));
        if (_open) widget.onOpened?.call();
      });

  /// A decision or ask option tapped: its text is the reply.
  void _pickOption(String label) {
    final send = _reply;
    if (send == null) return;
    final card = widget.card;
    _startPick(label, () => send(card, label));
  }

  /// A pending question's option [i] tapped: the answer is the frames [buildAnswerFrames] makes
  /// for that pick (the panel's own rule), sent for the question the person was shown.
  void _pickQuestionOption(PendingQuestion q, int i) {
    final port = _port;
    if (port == null) return;
    final card = widget.card;
    _startPick(q.questions.single.options[i].label, () => port.answerQuestion(card, q, buildAnswerFrames(q.questions, [<int>{i}])));
  }

  /// Tells the person a failure, while the card is there to.
  void _say(String text) {
    if (mounted) showTimedSnackBar(context, text);
  }

  /// An option tapped: for [kMcUndoWindow] it can be taken back (the toast's Undo, or the card's own
  /// "Take it back" - the toast may be gone by then), then [send] runs. The window is the lifecycle's
  /// ([McCardLives.pick]), so a card scrolled away or rebuilt still sends. With no messenger there is no
  /// Undo to offer, so it goes at once. [label] is what the folded row says.
  void _startPick(String label, Future<bool> Function() send) {
    final lives = _lives;
    if (_busy || lives == null) return;
    final card = widget.card;
    late final int seq;
    final toast = showTimedSnackBar(
      context,
      'Answering "$label" - Undo stops it',
      duration: kMcUndoWindow,
      action: SnackBarAction(label: 'Undo', onPressed: () => lives.undo(card, seq)),
    );
    seq = lives.pick(card, label, send, say: _say, undoable: toast != null);
  }

  /// The "Answered" row's fade (#550): it shows for [kMcAnsweredShow] from when the answer went out
  /// ([McCardLife.at]), fades over [kMcAnsweredFade] and is then out of the way. A held screen keeps it.
  void _followFade() {
    final life = _life;
    final at = life?.state == McLife.answered ? life!.at : null;
    if (at == _fadeFor) return;
    _fadeFor = at;
    _fadeTimer?.cancel();
    _hideTimer?.cancel();
    _faded = false;
    _hidden = false;
    final lives = _lives;
    if (at == null || lives == null || widget.holdAnswered) return;
    var since = lives.now.difference(at);
    if (since.isNegative) since = Duration.zero;
    void hide() {
      if (mounted && _fadeFor == at) setState(() => _hidden = true);
    }

    void fade() {
      if (!mounted || _fadeFor != at) return;
      setState(() => _faded = true);
      _hideTimer = Timer(kMcAnsweredFade, hide);
    }

    if (since >= kMcAnsweredShow + kMcAnsweredFade) {
      _faded = true;
      _hidden = true;
    } else if (since >= kMcAnsweredShow) {
      _faded = true;
      _hideTimer = Timer(kMcAnsweredShow + kMcAnsweredFade - since, hide);
    } else {
      _fadeTimer = Timer(kMcAnsweredShow - since, fade);
    }
  }

  Future<void> _sendTyped() async {
    final send = _reply;
    final lives = _lives;
    final words = _text.text.trim();
    if (send == null || lives == null || words.isEmpty || _busy) return;
    final card = widget.card;
    final ok = await lives.deliver(card, words, () => send(card, words), say: _say);
    if (ok && mounted) _text.clear();
  }

  /// #718 - the face's status line: the report that brought the card back (the Return Needs a Reason
  /// Rule). While it is folded it shows no face.
  String? get _status => _life?.returned == true ? _life!.reason : null;

  /// #718 - a tap on a folded Answered row opens the card's full context, read-only: a delivered answer
  /// cannot be taken back (the Every Fold Opens Rule). Null: no context sheet here.
  VoidCallback? get _openContext {
    final port = McQuestionScope.maybeOf(context)?.contextPort;
    return port == null ? null : () => McCardContextSheet.open(context, card: widget.card, port: port, now: widget.now);
  }

  /// The folded card: answered (#550; fades unless the screen is held), being answered (inside its
  /// Undo window, with Take it back, or on its way), put off with Later or on the to-do list
  /// ([mcLifeRow]). Null: the whole card shows.
  Widget? _foldedRow(BuildContext context) {
    final life = _life;
    if (life == null) return null;
    switch (life.state) {
      case McLife.answered:
        if (_hidden) return const SizedBox.shrink();
        final said = mcLifeLabel(widget.card, life)!;
        return AnimatedOpacity(
          opacity: _faded ? 0 : 1,
          duration: kMcAnsweredFade,
          child: mcFoldedRow(context, widget.card,
              icon: said.icon, label: said.label, labelKey: const ValueKey('mc-card-answered'), onTap: _openContext),
        );
      case McLife.answering:
      case McLife.sending:
        final said = mcLifeLabel(widget.card, life)!;
        return mcFoldedRow(context, widget.card,
            icon: said.icon,
            label: said.label,
            labelKey: const ValueKey('mc-card-answering'),
            trailing: life.state == McLife.sending
                ? null
                : TextButton(
                    key: const ValueKey('mc-card-undo'),
                    onPressed: () => _lives?.undo(widget.card, life.pick),
                    child: const Text('Take it back'),
                  ));
      case McLife.open:
      case McLife.later:
      case McLife.todo:
      case McLife.donePending:
        return mcLifeRow(context, widget.card, life, onBringBack: widget.onBringBack, onOpen: _openContext);
    }
  }

  /// Later: hides the card for a while.
  Widget _later(bool gone) => PopupMenuButton<int>(
        key: const ValueKey('mc-card-later'),
        enabled: !gone,
        tooltip: 'Later: hide it for a while; it comes back if it still waits',
        onSelected: widget.onLater,
        itemBuilder: (_) => [
          for (final h in kMcLaterHours)
            PopupMenuItem(key: ValueKey('mc-later-$h'), value: h, child: Text(h == 1 ? 'In an hour' : 'In $h hours')),
        ],
        // #662 - 48 dp tall on the phone face (DESIGN.md "Touch targets").
        // Its own width, never the row's: a Wrap gives it a bounded width an aligned Container would fill.
        child: ConstrainedBox(
          constraints: BoxConstraints(minHeight: _phoneFace ? 48 : 0),
          child: Align(
            widthFactor: 1,
            heightFactor: 1,
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
              child: Text('Later', style: TextStyle(color: gone ? AppColors.onSurfaceVariant : AppColors.primary)),
            ),
          ),
        ),
      );

  /// #662 - the phone face's one-tap answer: the recommended option, starred, and what it leads to. A
  /// tap answers like the option's own row (the same Undo window); off while a pick is on its way.
  Widget _oneTap(BuildContext context, {required String label, String? consequence, required VoidCallback? onPressed}) {
    final muted = Theme.of(context).textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    return Padding(
      padding: const EdgeInsets.only(top: 6),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        FilledButton.tonalIcon(
          key: const ValueKey('mc-card-recommended'),
          style: FilledButton.styleFrom(minimumSize: const Size(48, 48), alignment: Alignment.centerLeft),
          onPressed: onPressed,
          icon: const Icon(Icons.star, size: 18, color: AppColors.favorite),
          // The star says it is recommended: the label's own "(Recommended)" is dropped (display only).
          label: Text(label.replaceAll(_recommendedSuffix, '').trim(), maxLines: 2, overflow: TextOverflow.ellipsis),
        ),
        if (consequence != null && consequence.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 2, left: 4),
            child: Text(consequence, key: const ValueKey('mc-card-recommended-consequence'), maxLines: 2, overflow: TextOverflow.ellipsis, style: muted),
          ),
      ]),
    );
  }

  /// #662 - the folded phone face's answer: the decision's recommended option, or the recommended option
  /// of a simple question on the session's screen (the server marks it, `lib/transcript.js`). Nothing
  /// when none is recommended or the card cannot answer from here: the options are one expand away.
  Widget? _phoneAnswer(BuildContext context, {required void Function(String label)? onPick}) {
    final c = widget.card;
    final enabled = !_busy && !_gone;
    final d = c.decision;
    if (d != null) {
      final i = d.recommended;
      if (i == null || onPick == null) return null;
      final o = d.options[i];
      return _oneTap(context, label: o.label, consequence: o.consequence, onPressed: enabled ? () => onPick(o.label) : null);
    }
    if (_pending == null) return null;
    return FutureBuilder<(PendingQuestion?, Object?)>(
      future: _pending,
      builder: (context, snap) {
        final q = snap.data?.$1;
        if (q == null || !mcSimpleQuestion(q)) return const SizedBox.shrink();
        final opts = q.questions.single.options;
        final i = opts.indexWhere((o) => o.recommended);
        if (i < 0) return const SizedBox.shrink();
        return _oneTap(context,
            label: opts[i].label,
            consequence: opts[i].description,
            onPressed: enabled ? () => _pickQuestionOption(q, i) : null);
      },
    );
  }

  /// #662 - the roomy card's footer: where it runs, Open session, Later, and the rest under More.
  /// Answer ([answer], null: off) is a button of its own on a card whose face answers nowhere, and
  /// in More when it does ([inline]). Each keeps the key it has on other cards.
  Widget _roomyFooter(BuildContext context, {required String session, required bool inline, VoidCallback? answer, bool answersInPlace = false}) {
    final muted = Theme.of(context).textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final c = widget.card;
    final gone = _gone;
    final questions = McQuestionScope.maybeOf(context);
    final phone = _phoneFace;
    // #662 - on the phone face Show all opens the card's own answer (options, reply box): Answer, which
    // would open the same in a sheet, moves under More, so Show all and Later share a 48 dp row.
    // #1028 - the pane answers on the card: there is no Answer to open.
    final answerable = c.answerable && !widget.pane;
    final answerInMore = inline || (phone && answersInPlace && _expandable);
    final more = <(String, String, VoidCallback?)>[
      // #662 - on the phone face Open session moves here, so the row keeps room for 48 dp targets.
      if (phone && widget.onOpenSession != null) ('mc-card-open', 'Open session', widget.onOpenSession),
      if (answerable && answerInMore) ('mc-card-answer', 'Answer', answer),
      if (_onTell != null) ('mc-card-tell', 'Tell it', gone ? null : _onTell),
      if (questions != null) ('mc-card-ask', 'Ask about this', gone ? null : () => questions.open(context, c, askFirst: true)),
      if (questions != null) ('mc-card-context', 'More context', gone ? null : () => questions.open(context, c)),
      ('mc-card-todo', 'To my to-do', gone ? null : widget.onTodo),
    ];
    final moreButton = PopupMenuButton<int>(
      key: const ValueKey('mc-card-more'),
      tooltip: 'More',
      icon: const Icon(Icons.more_vert),
      onSelected: (i) => more[i].$3?.call(),
      itemBuilder: (_) => [
        for (var i = 0; i < more.length; i++)
          PopupMenuItem(key: ValueKey(more[i].$1), value: i, enabled: more[i].$3 != null, child: Text(more[i].$2)),
      ],
    );
    if (phone) {
      // #662 - the phone face: where it runs on a line of its own, then Show all (the full context and
      // every option), Answer only where the card has no answer of its own to open, Later and More.
      return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        if (session.isNotEmpty)
          Text(session, key: const ValueKey('mc-card-session'), maxLines: 1, overflow: TextOverflow.ellipsis, style: muted),
        Row(children: [
          Expanded(
            child: Wrap(crossAxisAlignment: WrapCrossAlignment.center, children: [
              if (_expandable)
                TextButton.icon(
                  key: const ValueKey('mc-card-expand'),
                  onPressed: _toggle,
                  icon: Icon(_open ? Icons.expand_less : Icons.expand_more, size: 18),
                  label: Text(_open ? 'Show less' : 'Show all'),
                ),
              if (c.answerable && !answerInMore)
                TextButton.icon(
                  key: const ValueKey('mc-card-answer'),
                  onPressed: answer,
                  icon: const Icon(Icons.reply, size: 18),
                  label: const Text('Answer'),
                ),
              _later(gone),
            ]),
          ),
          moreButton,
        ]),
      ]);
    }
    final where = Text(session, key: const ValueKey('mc-card-session'), maxLines: 1, overflow: TextOverflow.ellipsis, style: muted);
    final buttons = <Widget>[
      if (answerable && !inline)
        TextButton.icon(
          key: const ValueKey('mc-card-answer'),
          onPressed: answer,
          icon: const Icon(Icons.reply, size: 18),
          label: const Text('Answer'),
        ),
      if (widget.onOpenSession != null)
        TextButton.icon(
          key: const ValueKey('mc-card-open'),
          onPressed: widget.onOpenSession,
          icon: const Icon(Icons.open_in_new, size: 18),
          label: const Text('Open session'),
        ),
      _later(gone),
      moreButton,
    ];
    // #1028 - the pane is narrow and takes large text: the buttons wrap under where it runs.
    if (widget.pane) {
      return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        if (session.isNotEmpty) where,
        Wrap(alignment: WrapAlignment.end, crossAxisAlignment: WrapCrossAlignment.center, children: buttons),
      ]);
    }
    return Row(children: [Expanded(child: where), ...buttons]);
  }

  /// What an opened question card shows of its question: the options of a simple one, to answer
  /// from here; for any other a line saying it is answered in the sheet; or why it cannot be shown.
  Widget _questionBody(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    return FutureBuilder<(PendingQuestion?, Object?)>(
      future: _pending,
      builder: (context, snap) {
        if (snap.connectionState != ConnectionState.done || snap.data == null) {
          return const LinearProgressIndicator(key: ValueKey('mc-card-q-loading'));
        }
        final (q, e) = snap.data!;
        if (e != null) {
          return Text(e is ApiException ? e.message : 'The question could not be read ($e)',
              key: const ValueKey('mc-card-q-error'), style: TextStyle(color: theme.colorScheme.error));
        }
        if (q == null) {
          return Text('This question is no longer on its screen: it was answered, or the session moved on.',
              key: const ValueKey('mc-card-q-gone'), style: muted);
        }
        if (!mcSimpleQuestion(q)) {
          return Text('This question has several parts or a layout of its own: Answer opens it.',
              key: const ValueKey('mc-card-q-sheet'), style: muted);
        }
        return McQuestionOptions(
            item: q.questions.single,
            enabled: !_busy && !_gone,
            minRowHeight: _phoneFace ? 48 : 0,
            onPick: (i) => _pickQuestionOption(q, i));
      },
    );
  }

  /// #1028 - the pane's question: the whole panel (options, Other, notes, previews, chat), for a simple one
  /// too. A gone or unreadable one says what was asked, and what was typed stays readable and selectable.
  Widget _paneQuestion(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final c = widget.card;
    Widget asked(List<Widget> below) => Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          McCardQuestions(questions: c.questions),
          const SizedBox(height: 4),
          ...below,
        ]);
    if (_gone) {
      final d = _lives?.peekDraft(c)?.question;
      final typed = [...?d?.other, ...?d?.note].nonNulls.map((w) => w.trim()).where((w) => w.isNotEmpty);
      return asked([
        if (typed.isNotEmpty) ...[
          Text('You typed, not sent:', style: muted),
          SelectableText(typed.join('\n'), key: const ValueKey('mc-card-typed')),
        ],
      ]);
    }
    final port = _port;
    if (port == null || _pending == null) {
      return asked([Text(mcElsewhereWords(c.kind), key: const ValueKey('mc-card-elsewhere'), style: muted)]);
    }
    // A read that failed or found nothing is not for good: the pane has no other button that asks again.
    final again = TextButton.icon(
      key: const ValueKey('mc-card-q-retry'),
      onPressed: _readAgain,
      icon: const Icon(Icons.refresh, size: 18),
      label: const Text('Try again'),
    );
    return FutureBuilder<(PendingQuestion?, Object?)>(
      future: _pending,
      builder: (context, snap) {
        if (snap.connectionState != ConnectionState.done || snap.data == null) {
          return const LinearProgressIndicator(key: ValueKey('mc-card-q-loading'));
        }
        final (q, e) = snap.data!;
        if (e != null) {
          return asked([
            Text(e is ApiException ? e.message : 'The question could not be read ($e)',
                key: const ValueKey('mc-card-q-error'), style: TextStyle(color: theme.colorScheme.error)),
            again,
          ]);
        }
        if (q == null) {
          return asked([
            Text('This question is no longer on its screen: it was answered, or the session moved on.',
                key: const ValueKey('mc-card-q-gone'), style: muted),
            again,
          ]);
        }
        // Built only while the card's face is shown, so an answered card (its draft spent) makes no new one.
        final lives = _lives;
        return ConstrainedBox(
          constraints: BoxConstraints(maxHeight: widget.paneHeight ?? MediaQuery.sizeOf(context).height),
          child: QuestionAnswerPanel(
            key: ValueKey('mc-pane-panel-${questionSignature(q)}'),
            question: q,
            elsewhereLabel: 'Open session',
            drafts: lives?.draftOf(c).question,
            draftKey: questionSignature(q),
            onDismiss: () => widget.onOpenSession?.call(),
            onSend: (frames) => unawaited(_sendAnswer(port, q, frames)),
          ),
        );
      },
    );
  }

  /// The panel's answer, as the card's life while it travels, so no second one can go.
  Future<void> _sendAnswer(McAnswerPort port, PendingQuestion q, List<AnswerFrame> frames) async {
    final lives = _lives;
    if (lives == null || _busy || _gone) return;
    final card = widget.card;
    final sent = await lives.deliver(card, null, () => port.answerQuestion(card, q, frames), say: _say);
    // Refused: what is on its screen may have changed (only its options, say), so it is read again.
    if (!sent && mounted && widget.card.id == card.id && !_gone) _readAgain();
  }

  void _readAgain() => setState(() {
        _pending = _readPending();
      });

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final small = theme.textTheme.bodySmall;
    final muted = small?.copyWith(color: AppColors.onSurfaceVariant);
    final c = widget.card;
    final age = mcCardAge(c, now: widget.now);
    final why = c.why;
    final heading = [?c.ref, ?c.title].join('  ');
    final session = [?c.sessionName, ?c.server].join(' · ');
    final decision = c.decision;
    final questions = McQuestionScope.maybeOf(context);
    final reply = _reply;
    final decisionQuestion = mcDecisionQuestionToShow(c);
    final status = _status;
    // The reply box and the rows only answer when a reply path exists.
    final onPick = reply == null || decision == null ? null : _pickOption;
    final gone = _gone;
    final held = mcHeldTag(widget.state, c);
    final oldWords = widget.old?.askedWords;
    final roomy = _roomy;
    final pane = widget.pane;
    // #961 - what a [McTag] adds around its text: the header is as high without a tag as with one.
    const tagHigh = EdgeInsets.symmetric(vertical: 2);
    // #662 - the phone face, folded: the question, the reason line, the recommended option and Later.
    final folded = _phoneFace && !_open;
    // The question in full: on an opened card, and on a roomy one but the folded phone face.
    final whole = _open || (roomy && !folded);
    // #662 - the roomy card's large line: the question itself, else what the session waits for, else
    // the heading of the card as everywhere else.
    final title = heading.isNotEmpty ? heading : ((c.kind == 'question' ? null : c.what) ?? c.sessionName ?? 'A session');
    final asked = roomy ? (decision?.question ?? (c.kind == 'question' ? null : c.what) ?? title) : title;
    // The card's own line under a roomy question, when it says something the question does not.
    final roomyWhat = decision != null && c.what != null && !mcSameQuestion(c.what!, decision.question);
    // Answered on the card itself (options, a reply box or a question's options): Answer goes to More.
    final inline = _open && (reply != null || _pending != null);
    final VoidCallback? answer =
        !c.answerable || gone ? null : (c.usesReplyDialog && reply != null ? () => setState(() => _open = true) : widget.onAnswer);
    final face = Card(
      margin: EdgeInsets.zero,
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        // #571: a tap opens the card's full context (the chevron still unfolds it in place). #662: on the
        // phone face the full context is ONE expand: a tap unfolds it in place (More context stays under More).
        // #823 - long-press / right-click: the session's notify level, as on a Sessions row.
        onLongPress: c.sessionId == null ? null : () => openNotifyControl(context, sessionId: c.sessionId, serverName: c.server),
        onSecondaryTapUp: c.sessionId == null
            ? null
            : (d) => openNotifyControl(context, sessionId: c.sessionId, serverName: c.server, at: d.globalPosition),
        onTap: gone || pane
            ? null
            : _phoneFace && _expandable
                ? _toggle
                : questions?.contextPort != null
                ? () => McCardContextSheet.open(context, card: c, port: questions!.contextPort!, now: widget.now)
                : (_expandable ? _toggle : null),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 10, 12, 6),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            // #718 - a card that came back says why, at its top (the Return Needs a Reason Rule).
            if (status != null) ...[
              Text(status,
                  key: const ValueKey('mc-card-status'),
                  maxLines: 3,
                  overflow: TextOverflow.ellipsis,
                  style: small?.copyWith(color: AppColors.primary)),
              const SizedBox(height: 4),
            ],
            Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              if (roomy)
                Expanded(
                  // #961 - one line, whatever a poll adds to it: a tag on a line of its own would push down
                  // every card below, under the person's finger.
                  child: Row(spacing: 6, children: [
                    if (heading.isNotEmpty && asked != heading)
                      Flexible(
                          flex: 3,
                          child: Padding(
                              padding: tagHigh,
                              child: Text(heading, key: const ValueKey('mc-card-ref'), maxLines: 1, overflow: TextOverflow.ellipsis, style: muted))),
                    if (held != null) Flexible(flex: 2, child: held),
                    if (c.maybeAnswered && !gone)
                      Flexible(
                          flex: 2,
                          child: McTag(c.answeredIn?.name == null ? 'may be answered' : 'may be answered in "${c.answeredIn!.name}"',
                              muted: true, key: const ValueKey('mc-card-maybe-answered'))),
                    if (why.severity != null) McTag('severity ${why.severity}', color: AppColors.caution),
                  ]),
                )
              else
              Expanded(
                child: Wrap(spacing: 6, runSpacing: 4, children: [
                  if (c.project != null) McTag(c.project!, key: const ValueKey('mc-card-project')),
                  // #661 - a gone or unheard card says so in the place of its kind, so it does not grow.
                  if (held == null || widget.state == McHeldState.changed) McTag(c.isPossibleAsk ? 'possible unreported question' : c.kindLabel, muted: true),
                  ?held,
                  // #526 - a prompt typed into the session since it asked: it may be settled.
                  // #547 - or a wait answered in another session: the tag says which one.
                  if (c.maybeAnswered && !gone)
                    McTag(c.answeredIn?.name == null ? 'may be answered' : 'may be answered in "${c.answeredIn!.name}"',
                        muted: true, key: const ValueKey('mc-card-maybe-answered')),
                  if (why.severity != null) McTag('severity ${why.severity}', color: AppColors.caution),
                ]),
              ),
              if (age != null) ...[
                const SizedBox(width: 8),
                Padding(padding: roomy ? tagHigh : EdgeInsets.zero, child: Text(age, key: const ValueKey('mc-card-age'), style: muted)),
              ],
              if (c.sessionId != null) NotifyBell(compact: true, sessionId: c.sessionId!, serverName: c.server),
              if (_expandable && !roomy)
                IconButton(
                  key: const ValueKey('mc-card-expand'),
                  tooltip: _open ? 'Fold the card' : 'Show its context and options',
                  visualDensity: VisualDensity.compact,
                  iconSize: 20,
                  padding: EdgeInsets.zero,
                  constraints: const BoxConstraints(minWidth: 32, minHeight: 28),
                  icon: Icon(_open ? Icons.expand_less : Icons.expand_more),
                  onPressed: _toggle,
                ),
            ]),
            const SizedBox(height: 6),
            if (oldWords != null) ...[
              mcOldWords(oldWords, const ValueKey('mc-card-old'), small),
              const SizedBox(height: 4),
            ],
            // #541: a card the server says is about no item (no ref, no title) has the question itself
            // for a heading - never a title borrowed from another item - and the session's name
            // stands beneath it (the line below); the question is then not printed a second time.
            // A question card's own words ("answer a question") say nothing: its questions follow.
            if (pane)
              DirectionalText(asked, key: const ValueKey('mc-card-heading'), style: theme.textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w600))
            else
              Text(asked,
                  key: const ValueKey('mc-card-heading'),
                  // A question for a heading can run to 240 characters: folded, a few lines of it.
                  maxLines: whole ? null : 4,
                  overflow: whole ? TextOverflow.visible : TextOverflow.ellipsis,
                  style: roomy
                      ? theme.textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w600)
                      : theme.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600)),
            // #531: a question card shows the questions themselves; its own words ("answer a
            // question") say nothing about what is asked. The pane's panel shows them whole, below.
            if (c.kind == 'question' && !pane) ...[
              const SizedBox(height: 4),
              McCardQuestions(questions: c.questions),
            ] else if (c.kind != 'question' && (roomy ? roomyWhat && !folded : (c.what != null && heading.isNotEmpty))) ...[
              const SizedBox(height: 4),
              if (pane)
                DirectionalText(c.what!, key: const ValueKey('mc-card-what'), style: c.maybeAnswered ? muted : null)
              else
                Text(c.what!,
                    key: const ValueKey('mc-card-what'),
                    maxLines: _open ? null : 3,
                    overflow: _open ? TextOverflow.visible : TextOverflow.ellipsis,
                    style: c.maybeAnswered ? muted : null),
            ],
            // #541: the decision's own question only when the line above does not already say it.
            if (decisionQuestion != null && !roomy) ...[
              const SizedBox(height: 4),
              Text(decisionQuestion, key: const ValueKey('mc-card-decision-question'), style: small),
            ],
            // #548: the decision's context, its first line, on the face; the opened card shows it whole.
            // #662 - the folded phone face leaves the context to Show all.
            if (!_open && !folded && mcContextLine(decision?.context) != null) ...[
              const SizedBox(height: 4),
              Text(mcContextLine(decision?.context)!,
                  key: const ValueKey('mc-card-context-line'), maxLines: 2, overflow: TextOverflow.ellipsis, style: muted),
            ],
            if (decision != null && !folded) ...[
              const SizedBox(height: 4),
              if (_open)
                McCardDetail(
                  decision: decision,
                  controller: _text,
                  enabled: !_busy && !gone,
                  onPick: onPick,
                  onSend: reply == null ? null : _sendTyped,
                  // The whole context is a tap away, on the context sheet; on the phone it is this expand.
                  contextMaxLines: roomy && !_phoneFace && !pane ? 3 : null,
                  minRowHeight: _phoneFace ? 48 : 0,
                  boxLines: pane ? 5 : null,
                )
              else
                McCardOptionChips(decision: decision, onPick: onPick, enabled: !_busy && !gone),
            ] else if (_open && reply != null) ...[
              const SizedBox(height: 4),
              McCardDetail(decision: null, controller: _text, enabled: !_busy && !gone, onPick: null, onSend: _sendTyped, boxLines: pane ? 5 : null),
            ],
            // #1028 - nothing answers it here: say why. Open session is in the footer. Never an approve button.
            if (pane && c.kind != 'question' && reply == null && decision == null) ...[
              const SizedBox(height: 4),
              Text(mcElsewhereWords(c.kind), key: const ValueKey('mc-card-elsewhere'), style: muted),
            ],
            if (folded) ?_phoneAnswer(context, onPick: onPick),
            // #541: a pending AskUserQuestion, read when the card was opened.
            if (pane && c.kind == 'question') ...[
              const SizedBox(height: 4),
              _paneQuestion(context),
            ] else if (_open && _pending != null) ...[
              const SizedBox(height: 4),
              _questionBody(context),
            ],
            if (_tellWords != null) ...[
              const SizedBox(height: 4),
              Text(_tellWords!, key: const ValueKey('mc-card-tell-state'), style: muted),
            ],
            if (mcReasonLine(c) != null) ...[
              const SizedBox(height: 4),
              Text(
                mcReasonLine(c)!,
                key: const ValueKey('mc-card-why'),
                // An ask holds nobody up: its line says what the session does instead, not a warning.
                // #706 - what the agent says waits on it is a warning on any card.
                style: small?.copyWith(color: c.blocking || c.why.saidBlocks != null ? AppColors.caution : AppColors.onSurfaceVariant),
              ),
            ],
            if (roomy) ...[
              const SizedBox(height: 2),
              _roomyFooter(context, session: session, answer: answer, inline: inline, answersInPlace: reply != null || _pending != null),
            ] else ...[
            if (session.isNotEmpty) ...[
              const SizedBox(height: 2),
              Text(session, style: muted),
            ],
            const SizedBox(height: 2),
            Wrap(spacing: 2, children: [
              if (c.answerable)
                TextButton.icon(
                  key: const ValueKey('mc-card-answer'),
                  // #541: an ask is answered on the card, not in a dialog over it.
                  onPressed: gone ? null : (c.usesReplyDialog && reply != null ? () => setState(() => _open = true) : widget.onAnswer),
                  icon: const Icon(Icons.reply, size: 18),
                  label: const Text('Answer'),
                ),
              // #547 - one tap to tell the waiting session where it was answered.
              if (_onTell != null)
                TextButton.icon(
                  key: const ValueKey('mc-card-tell'),
                  onPressed: gone ? null : _onTell,
                  icon: const Icon(Icons.forward_to_inbox, size: 18),
                  label: const Text('Tell it'),
                ),
              if (widget.onOpenSession != null)
                TextButton.icon(
                  key: const ValueKey('mc-card-open'),
                  onPressed: widget.onOpenSession,
                  icon: const Icon(Icons.open_in_new, size: 18),
                  label: const Text('Open session'),
                ),
              // #531 - one tap to ask the Analyst about this card; the session never sees it.
              if (questions != null)
                TextButton.icon(
                  key: const ValueKey('mc-card-ask'),
                  onPressed: gone ? null : () => questions.open(context, c, askFirst: true),
                  icon: const Icon(Icons.help_outline, size: 18),
                  label: const Text('Ask about this'),
                ),
              // #510 - the card's context at three levels, follow-ups, suggested options.
              if (questions != null)
                TextButton(
                  key: const ValueKey('mc-card-context'),
                  onPressed: gone ? null : () => questions.open(context, c),
                  child: const Text('More context'),
                ),
              _later(gone),
              TextButton(
                key: const ValueKey('mc-card-todo'),
                onPressed: gone ? null : widget.onTodo,
                child: const Text('To my to-do'),
              ),
            ]),
            ],
          ]),
        ),
      ),
    );
    // The card folds into its row the moment the person acts on it (#550 answered; an option picked,
    // inside its Undo; a reply on its way; Later; to-do), and opens again only on a report (#718).
    final row = _foldedRow(context);
    return McFold(
      folded: row != null,
      row: row ?? const SizedBox.shrink(),
      // #649 - a held card the server no longer lists is dimmed, at the same height.
      face: Opacity(key: const ValueKey('mc-card-dim'), opacity: gone && !_busy ? 0.5 : 1, child: face),
    );
  }
}

/// #1028 - [box] shows what the card's draft holds: another place (the sheet, the pane) may have written it.
void mcShowDraft(TextEditingController box, McCardDraft? draft) {
  final words = draft?.words ?? '';
  if (box.text == words) return;
  box.value = TextEditingValue(text: words, selection: TextSelection.collapsed(offset: words.length));
}

/// The one-line row a card folds into: what happened to it, and which card it was.
Widget mcFoldedRow(BuildContext context, McCard c,
    {required IconData icon, required String label, required Key labelKey, Widget? trailing, VoidCallback? onTap}) {
  final theme = Theme.of(context);
  final what = [?c.ref, ?c.title].join('  ');
  return Card(
    margin: EdgeInsets.zero,
    clipBehavior: Clip.antiAlias,
    child: InkWell(
      onTap: onTap,
      child: Padding(
      padding: EdgeInsets.fromLTRB(12, trailing == null ? 8 : 0, trailing == null ? 12 : 4, trailing == null ? 8 : 0),
      child: Row(children: [
        Icon(icon, size: 18, color: AppColors.primary),
        const SizedBox(width: 8),
        Expanded(
          child: Text.rich(
            TextSpan(children: [
              TextSpan(text: label, style: const TextStyle(fontWeight: FontWeight.w600)),
              if (what.isNotEmpty)
                TextSpan(text: '   $what', style: theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant)),
            ]),
            key: labelKey,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
          ),
        ),
        ?trailing,
      ]),
    ),
    ),
  );
}

/// #718 / #1028 - what a card's [life] says in one line: its folded row here and on a supervisor card, and its
/// short row beside the pane. Null: nothing was done with it.
({IconData icon, String label})? mcLifeLabel(McCard c, McCardLife life) {
  final w = life.shown ?? '';
  return switch (life.state) {
    McLife.open => null,
    McLife.answered => (icon: Icons.check_circle_outline, label: w.isEmpty ? 'Answered' : 'Answered: $w'),
    McLife.answering => (icon: Icons.schedule_send_outlined, label: 'Answering: $w'),
    McLife.sending => (icon: Icons.schedule_send_outlined, label: w.isEmpty ? 'Sending your answer' : 'Sending: $w'),
    McLife.later => (
        icon: Icons.snooze,
        label: life.hours == kMcRequestLater
            ? 'Later: back within ${c.proposal?.request?.later ?? 15} minutes'
            : life.hours == 1
                ? 'Later: hidden for an hour'
                : 'Later: hidden for ${life.hours} hours',
      ),
    McLife.todo => (icon: Icons.playlist_add_check, label: 'On your to-do list'),
    McLife.donePending => (icon: Icons.check_circle_outline, label: w.isNotEmpty ? w : (life.checking ? 'Done - checking' : 'Done: told the session')),
  };
}

/// #718 - the row of a card folded by a step that is not an answer ([McCardLives]): put off with Later,
/// moved to the to-do list, or Done and waiting to be told it held. Null for any other state (the card's
/// own row, or the whole card). [onBringBack] ends a Later started from this app; [onOpen] opens the
/// card's context from a Done row, read-only (the Every Fold Opens Rule).
Widget? mcLifeRow(BuildContext context, McCard c, McCardLife life,
    {Future<String> Function()? onBringBack, VoidCallback? onOpen}) {
  switch (life.state) {
    case McLife.later:
      return mcPutOffRow(context, c, life, bringBack: onBringBack);
    case McLife.todo:
      final said = mcLifeLabel(c, life)!;
      return mcFoldedRow(context, c, icon: said.icon, label: said.label, labelKey: const ValueKey('mc-card-todo-row'));
    case McLife.donePending:
      final said = mcLifeLabel(c, life)!;
      return mcFoldedRow(context, c,
          icon: said.icon, label: said.label, labelKey: const ValueKey('mc-card-done-pending'), onTap: onOpen);
    case McLife.open:
    case McLife.answering:
    case McLife.sending:
    case McLife.answered:
      return null;
  }
}

/// The row of a card put off with Later ([McCardLives.later]). A tap opens the card with a way to bring
/// it back now (#712), once the server took the Later and where it was started from this app.
Widget mcPutOffRow(BuildContext context, McCard c, McCardLife life, {Future<String> Function()? bringBack}) {
  final said = mcLifeLabel(c, life)!;
  return mcFoldedRow(context, c,
      icon: said.icon,
      label: said.label,
      labelKey: const ValueKey('mc-card-put-off'),
      onTap: bringBack == null || life.pending ? null : () => mcPutOffDialog(context, c, life.hours, bringBack));
}

/// #712 - the card put off, as far as the row knows it (its words and session), with Bring it back now.
Future<void> mcPutOffDialog(BuildContext context, McCard c, int hours, Future<String> Function() bringBack) {
  final words = c.askedWords;
  return showDialog<void>(
    context: context,
    builder: (dialog) => AlertDialog(
      key: const ValueKey('mc-put-off-dialog'),
      title: Text([?c.ref, ?c.title].join('  ').isEmpty ? (c.sessionName ?? 'Put off') : [?c.ref, ?c.title].join('  ')),
      content: SingleChildScrollView(
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          if (words != null) Text(words),
          if (c.sessionName != null) Text(c.sessionName!, style: Theme.of(dialog).textTheme.bodySmall),
          const SizedBox(height: 8),
          Text(
              hours == 1 ? 'Hidden for an hour; it comes back by itself if it still waits.' : 'Hidden for $hours hours; it comes back by itself if it still waits.',
              style: Theme.of(dialog).textTheme.bodySmall),
        ]),
      ),
      actions: [
        TextButton(key: const ValueKey('mc-put-off-close'), onPressed: () => Navigator.of(dialog).pop(), child: const Text('Close')),
        FilledButton(
          key: const ValueKey('mc-put-off-bring-back'),
          onPressed: () {
            Navigator.of(dialog).pop();
            mcRun(context, bringBack);
          },
          child: const Text('Bring it back now'),
        ),
      ],
    ),
  );
}

/// A card's place: the whole card, or the row it folded into. The fold runs for [kMcCollapse] the moment
/// it starts. A card is often taller than the screen (#662's roomy card, scrolled down to its options):
/// when its top is above the view as it folds, the list follows it, so the row stays in sight and what
/// was below it does not jump past.
class McFold extends StatefulWidget {
  const McFold({super.key, required this.folded, required this.row, required this.face});

  final bool folded;
  final Widget row;
  final Widget face;

  @override
  State<McFold> createState() => _McFoldState();
}

class _McFoldState extends State<McFold> {
  @override
  void didUpdateWidget(McFold old) {
    super.didUpdateWidget(old);
    if (!widget.folded || old.folded) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final pos = Scrollable.maybeOf(context)?.position;
      // Never on a screen not shown (a tab behind another), and the person's own scrolling wins.
      if (pos == null || !_onScreen || pos.isScrollingNotifier.value) return;
      // Only when its top is out of view above: a card in full view folds where it is.
      Scrollable.ensureVisible(context,
          duration: kMcCollapse, alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtStart);
    });
  }

  /// Whether the screen is shown (its tickers run), as of the last build.
  bool _onScreen = true;

  @override
  Widget build(BuildContext context) {
    _onScreen = TickerMode.valuesOf(context).enabled;
    return AnimatedSize(
      duration: kMcCollapse,
      alignment: Alignment.topCenter,
      child: widget.folded ? widget.row : widget.face,
    );
  }
}

/// #661 - why a gone card takes no answer: it was answered, or its session moved on. Short, so a header
/// line on a phone does not wrap and nothing below moves.
const String kMcGoneTag = 'no longer asked';

/// #661 - what a held card says of itself in its header: why it takes no answer, that its server was
/// not heard from, or that its question changed. Null for a card that is as sent.
Widget? mcHeldTag(McHeldState state, McCard card) => switch (state) {
      McHeldState.live => null,
      McHeldState.gone => const McTag(kMcGoneTag, muted: true, key: ValueKey('mc-card-gone')),
      McHeldState.unread =>
        McTag('not heard from ${card.server ?? 'its server'}', color: AppColors.caution, key: const ValueKey('mc-card-unread')),
      McHeldState.changed => const McTag('the question changed', color: AppColors.caution, key: ValueKey('mc-card-changed')),
    };

/// #661 - the words a changed card had, struck out above the new ones.
Widget mcOldWords(String words, Key key, TextStyle? style) => Text(words,
    key: key,
    maxLines: 2,
    overflow: TextOverflow.ellipsis,
    style: style?.copyWith(decoration: TextDecoration.lineThrough, color: AppColors.onSurfaceVariant));

/// How many of a question card's questions its face shows; the rest are counted ("+2 more").
const int kMcCardQuestionsShown = 2;

/// #531 - what a question card asks: each question's header and text (the server's one line
/// each), the first [kMcCardQuestionsShown], then "+N more". A card whose question could not
/// be read says so instead.
class McCardQuestions extends StatelessWidget {
  const McCardQuestions({super.key, required this.questions});
  final List<McCardQuestion> questions;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    if (questions.isEmpty) {
      return Text('A question is on its screen; its text could not be read here.',
          key: const ValueKey('mc-card-q-unread'), style: muted);
    }
    final shown = questions.take(kMcCardQuestionsShown).toList();
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      for (var i = 0; i < shown.length; i++)
        Padding(
          key: ValueKey('mc-card-q-$i'),
          padding: EdgeInsets.only(bottom: i == shown.length - 1 ? 0 : 6),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            if (shown[i].header != null)
              Text(shown[i].header!, style: theme.textTheme.labelMedium?.copyWith(color: AppColors.primary, fontWeight: FontWeight.w600)),
            Text(shown[i].text, maxLines: 3, overflow: TextOverflow.ellipsis),
          ]),
        ),
      if (questions.length > shown.length)
        Padding(
          padding: const EdgeInsets.only(top: 4),
          child: Text('+${questions.length - shown.length} more', key: const ValueKey('mc-card-q-more'), style: muted),
        ),
    ]);
  }
}

class McTag extends StatelessWidget {
  const McTag(this.text, {super.key, this.muted = false, this.color});
  final String text;
  final bool muted;
  final Color? color;

  @override
  Widget build(BuildContext context) {
    final c = color ?? (muted ? AppColors.onSurfaceVariant : AppColors.primary);
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 1),
      decoration: BoxDecoration(
        border: Border.all(color: c.withValues(alpha: 0.6)),
        borderRadius: BorderRadius.circular(4),
      ),
      child: Text(text, maxLines: 1, overflow: TextOverflow.ellipsis, style: Theme.of(context).textTheme.labelSmall?.copyWith(color: c)),
    );
  }
}

/// My to-do: what the person parked for the desk. Open ones first; done ones folded. What a session
/// waits for the person to DO (#522) is a card of its own ([McActionCard]).
class McTodoSection extends StatefulWidget {
  const McTodoSection({
    super.key,
    required this.feed,
    required this.todos,
    required this.onOpenSession,
    this.now,
  });
  final McFeed feed;
  final List<McTodo> todos;
  final void Function(String sessionId) onOpenSession;
  final DateTime? now;

  @override
  State<McTodoSection> createState() => _McTodoSectionState();
}

class _McTodoSectionState extends State<McTodoSection> {
  bool _doneOpen = false;

  @override
  Widget build(BuildContext context) {
    // #711: a to-do the person just acted on follows the tap, before the read that shows it: Done moves
    // it under Done, Send back takes it off the list (its card is in Answer now again), Reopen opens it.
    bool isDone(McTodo t) => switch (widget.feed.todoActedFor(t.id)?.action) {
          'done' => true,
          'reopen' => false,
          _ => t.done,
        };
    final listed = widget.todos.where((t) => widget.feed.todoActedFor(t.id)?.action != 'back').toList();
    final open = listed.where((t) => !isDone(t)).toList();
    final done = listed.where(isDone).toList();
    final muted = Theme.of(context).textTheme.bodyMedium?.copyWith(color: AppColors.onSurfaceVariant);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      mcSectionTitle(context, 'My to-do (${open.length})',
          key: const ValueKey('mc-todo-title'), hint: 'things to do; a session waits for the first ones'),
      if (open.isEmpty)
        Padding(
          key: const ValueKey('mc-todo-empty'),
          padding: const EdgeInsets.symmetric(vertical: 8),
          child: Text('Nothing to do.', style: muted),
        ),
      for (final t in open) _row(t, done: false),
      if (done.isNotEmpty)
        TextButton.icon(
          key: const ValueKey('mc-todo-done-toggle'),
          onPressed: () => setState(() => _doneOpen = !_doneOpen),
          icon: Icon(_doneOpen ? Icons.expand_less : Icons.expand_more),
          label: Text('Done (${done.length})'),
        ),
      if (_doneOpen) for (final t in done) _row(t, done: true),
    ]);
  }

  Widget _row(McTodo t, {required bool done}) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    // #711: a possible-ask or a decision has no title and no ref: its session's name heads it, and what it
    // asked sits under it.
    final headline = t.text ?? t.title ?? t.ref ?? t.sessionName ?? 'To-do';
    final asked = t.text == null && t.what != null && t.what != headline ? t.what : null;
    final line = [
      if (t.text != null) ...[?t.ref, ?t.title] else if (t.title != null) ?t.ref,
      if (t.sessionName != null && t.sessionName != headline) t.sessionName!,
      ?t.project,
      if (t.createdAt != null) relativeTime(t.createdAt!.millisecondsSinceEpoch, now: widget.now),
    ].join(' · ');
    void act(String action) => mcRun(context, () => widget.feed.todoAction(t, action));
    // The park message, when the session was NOT told: why, and the one way to try again.
    final park = t.park;
    final notTold = done
        ? null
        : park.notSent
            ? 'Its session was not told: ${park.reason ?? park.refused ?? 'refused'}'
            : (park.maybeSent ? 'The message may have reached its session' : null);
    final toldLater = done || !park.held ? null : 'Its session is ${park.heldWords}';
    return Card(
      key: ValueKey('mc-todo-${t.id}'),
      margin: const EdgeInsets.only(bottom: 6),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 8, 4, 4),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(headline,
                  style: done
                      ? theme.textTheme.bodyMedium?.copyWith(decoration: TextDecoration.lineThrough, color: AppColors.onSurfaceVariant)
                      : theme.textTheme.bodyMedium),
              if (asked != null) Text(asked, key: ValueKey('mc-todo-asked-${t.id}'), maxLines: 3, overflow: TextOverflow.ellipsis, style: muted),
              if (line.isNotEmpty) Text(line, style: muted),
              // #713 - a to-do the server ended by itself says why.
              if (t.endedWords != null) Text(t.endedWords!, key: ValueKey('mc-todo-ended-${t.id}'), style: muted),
              if (notTold != null)
                Text(notTold, key: ValueKey('mc-todo-park-${t.id}'), style: muted?.copyWith(color: AppColors.caution)),
              if (toldLater != null) Text(toldLater, key: ValueKey('mc-todo-park-${t.id}'), style: muted),
            ]),
          ),
          if (done) ...[
            // A to-do whose session closed has nothing to reopen: its card is gone with the session.
            if (t.ended == null) TextButton(key: ValueKey('mc-todo-reopen-${t.id}'), onPressed: () => act('reopen'), child: const Text('Reopen')),
          ] else ...[
            if (park.isRefused)
              IconButton(
                key: ValueKey('mc-todo-tell-${t.id}'),
                tooltip: 'Tell its session again',
                icon: const Icon(Icons.send, size: 18),
                onPressed: () => act('park'),
              ),
            if (t.sessionId != null)
              IconButton(
                tooltip: 'Open its session',
                icon: const Icon(Icons.open_in_new, size: 18),
                onPressed: () => widget.onOpenSession(t.sessionId!),
              ),
            IconButton(
              key: ValueKey('mc-todo-back-${t.id}'),
              tooltip: 'Back to Answer now',
              icon: const Icon(Icons.undo, size: 18),
              onPressed: () => act('back'),
            ),
            IconButton(
              key: ValueKey('mc-todo-done-${t.id}'),
              tooltip: 'Done',
              icon: const Icon(Icons.check, size: 18),
              onPressed: () => act('done'),
            ),
          ],
        ]),
      ),
    );
  }
}

/// #522 - one thing a session waits for the person to DO: what, where, the steps in order,
/// what it unblocks, and Done (tells the session once) or Not now. Never phrased as a question.
class McActionCard extends StatelessWidget {
  const McActionCard({
    super.key,
    required this.card,
    required this.onDone,
    required this.onLater,
    this.onOpenSession,
    this.now,
    this.state = McHeldState.live,
    this.old,
    this.lives,
    this.onBringBack,
    this.pane = false,
  });

  final McCard card;

  /// #1028 - in the pane beside the list: a tap opens no sheet (its context is below the card).
  final bool pane;

  /// #718 - as [McAnswerCard.lives] and [McAnswerCard.onBringBack]. With neither a lifecycle nor a scope
  /// that has one, nothing folds the card (a fresh one of its own would hold nothing).
  final McCardLives? lives;
  final Future<String> Function()? onBringBack;

  /// #661 - as [McAnswerCard.state] and [McAnswerCard.old].
  final McHeldState state;
  final McCard? old;
  final VoidCallback onDone;
  final void Function(int hours) onLater;
  final VoidCallback? onOpenSession;
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    final lives = this.lives ?? McQuestionScope.maybeOf(context)?.lives;
    if (lives == null) return _build(context, null);
    return ListenableBuilder(listenable: lives, builder: (context, _) => _build(context, lives.of(card.id)));
  }

  /// The card as its [life] draws it: Done-pending or put off folds it into its row ([mcLifeRow]); a
  /// returned one says why at its top (#718).
  Widget _build(BuildContext context, McCardLife? life) {
    final theme = Theme.of(context);
    final small = theme.textTheme.bodySmall;
    final muted = small?.copyWith(color: AppColors.onSurfaceVariant);
    final c = card;
    final age = mcCardAge(c, now: now);
    final steps = c.action?.steps ?? const <String>[];
    final where = c.action?.where;
    final heading = [?c.ref, ?c.title].join('  ');
    final session = [?c.sessionName, ?c.server].join(' · ');
    final done = c.done;
    final notTold = done != null && done.notSent ? 'Its session was not told: ${done.reason ?? done.refused ?? 'refused'}' : null;
    // It may have landed (no answer came): never sent twice, so no Done; the card goes once
    // its session's wait ends.
    final maybeTold = done != null && done.maybeSent;
    // Told (a subject's card until its wait leaves the view): never offered again.
    // #882 - a held Done reads delivered too: it says when the session is told instead.
    final later = done?.heldWords;
    final told = done != null && done.state == 'delivered' && later == null;
    // #706 - the agent's own word first; the server's "blocks ..." text drops its verb below.
    final unblocks = c.why.agentLine ?? c.why.text;
    final ctx = McQuestionScope.maybeOf(context)?.contextPort;
    final gone = state == McHeldState.gone;
    final held = mcHeldTag(state, c);
    final oldWords = old?.askedWords;
    final face = Card(
      margin: EdgeInsets.zero,
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        // #571: a tap opens the card's full context.
        onTap: ctx == null || gone || pane ? null : () => McCardContextSheet.open(context, card: c, port: ctx, now: now),
        // #823 - long-press / right-click: the session's notify level, as on a Sessions row.
        onLongPress: c.sessionId == null ? null : () => openNotifyControl(context, sessionId: c.sessionId, serverName: c.server),
        onSecondaryTapUp: c.sessionId == null
            ? null
            : (d) => openNotifyControl(context, sessionId: c.sessionId, serverName: c.server, at: d.globalPosition),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(12, 10, 12, 6),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            // #718 - a card that came back says why, at its top ("Still open: PR #703").
            if (life != null && life.returned) ...[
              Text(life.reason!,
                  key: const ValueKey('mc-action-status'), style: small?.copyWith(color: AppColors.primary)),
              const SizedBox(height: 4),
            ],
            Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Expanded(
                child: Wrap(spacing: 6, runSpacing: 4, crossAxisAlignment: WrapCrossAlignment.center, children: [
                  if (c.project != null) McTag(c.project!),
                  if (!gone) const McTag('to do', muted: true),
                  ?held,
                  if (where != null)
                    Row(key: const ValueKey('mc-action-where'), mainAxisSize: MainAxisSize.min, children: [
                      const Icon(Icons.place_outlined, size: 14, color: AppColors.caution),
                      const SizedBox(width: 2),
                      Text(where, style: small?.copyWith(color: AppColors.caution, fontWeight: FontWeight.w600)),
                    ]),
                ]),
              ),
              if (age != null) ...[
                const SizedBox(width: 8),
                Text(age, style: muted),
              ],
              if (c.sessionId != null) NotifyBell(compact: true, sessionId: c.sessionId!, serverName: c.server),
            ]),
            const SizedBox(height: 6),
            if (oldWords != null) ...[
              mcOldWords(oldWords, const ValueKey('mc-card-old'), small),
              const SizedBox(height: 4),
            ],
            Text(c.what ?? (heading.isEmpty ? 'Something to do' : heading),
                key: const ValueKey('mc-action-what'),
                style: theme.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600)),
            if (c.what != null && heading.isNotEmpty) Text(heading, style: muted),
            if (steps.isNotEmpty) ...[
              const SizedBox(height: 6),
              for (var i = 0; i < steps.length; i++)
                Padding(
                  key: ValueKey('mc-action-step-$i'),
                  padding: const EdgeInsets.only(bottom: 2),
                  child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    SizedBox(width: 22, child: Text('${i + 1}.', style: muted)),
                    Expanded(child: Text(steps[i], style: theme.textTheme.bodyMedium)),
                  ]),
                ),
            ],
            if (unblocks != null) ...[
              const SizedBox(height: 4),
              Text(c.why.agentLine != null ? unblocks : 'Done unblocks: ${unblocks.replaceFirst('blocks ', '')}',
                  key: const ValueKey('mc-action-why'), style: small?.copyWith(color: AppColors.caution)),
            ],
            if (session.isNotEmpty) Text(session, style: muted),
            if (notTold != null) ...[
              const SizedBox(height: 2),
              Text(notTold, key: const ValueKey('mc-action-not-told'), style: small?.copyWith(color: AppColors.caution)),
            ],
            if (later != null) ...[
              const SizedBox(height: 2),
              Text('Done: $later.', key: const ValueKey('mc-action-held'), style: muted),
            ],
            if (told) ...[
              const SizedBox(height: 2),
              Text('Done: its session was told to carry on.', key: const ValueKey('mc-action-told'), style: muted),
            ],
            if (maybeTold) ...[
              const SizedBox(height: 2),
              Text('Done was sent; it may have reached its session. It goes once the session carries on.',
                  key: const ValueKey('mc-action-maybe-told'), style: muted),
            ],
            const SizedBox(height: 4),
            Wrap(spacing: 4, crossAxisAlignment: WrapCrossAlignment.center, children: [
              if (!maybeTold && !told && later == null)
                FilledButton.tonalIcon(
                  key: const ValueKey('mc-action-done'),
                  onPressed: gone ? null : onDone,
                  icon: const Icon(Icons.check, size: 18),
                  label: const Text('Done'),
                ),
              if (onOpenSession != null)
                TextButton.icon(
                  onPressed: onOpenSession,
                  icon: const Icon(Icons.open_in_new, size: 18),
                  label: const Text('Open session'),
                ),
              PopupMenuButton<int>(
                key: const ValueKey('mc-action-later'),
                enabled: !gone,
                tooltip: 'Not now: hide it for a while; it comes back if the session still waits',
                onSelected: onLater,
                itemBuilder: (_) => [
                  for (final h in kMcLaterHours)
                    PopupMenuItem(value: h, child: Text(h == 1 ? 'In an hour' : 'In $h hours')),
                ],
                child: Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                  child: Text('Not now', style: TextStyle(color: gone ? AppColors.onSurfaceVariant : AppColors.primary)),
                ),
              ),
            ]),
          ]),
        ),
      ),
    );
    // One Opacity always (a changed tree would rebuild the card).
    final row = life == null
        ? null
        : mcLifeRow(context, c, life,
            onBringBack: onBringBack,
            onOpen: ctx == null ? null : () => McCardContextSheet.open(context, card: c, port: ctx, now: now));
    return McFold(
      folded: row != null,
      row: row ?? const SizedBox.shrink(),
      face: Opacity(key: const ValueKey('mc-card-dim'), opacity: gone ? 0.5 : 1, child: face),
    );
  }
}
