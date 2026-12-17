// #603 - the sessions home's shared pieces: the four text sizes, the plain-words rules for a row and a
// card (the SERVER decides what is true; these only word it), the waiting card, and the two small pickers
// (attach a tracker item, move into a mission).
//
// Visual rules of the issue: ONE level of containers (a card is never inside a card), rows separated by
// hairlines, four text sizes - 28 page, 20 question, 15 body, 13 meta - in the app's own font (Inter is not
// bundled, and no font asset is added for this), the palette of `app_theme.dart`.

import 'dart:async';

import 'package:flutter/material.dart';

import '../../api/api_client.dart' show ApiException;
import '../../api/mc_models.dart';
import '../../api/models.dart' show BriefDecision;
import '../../services/mc_hold.dart';
import '../../theme/app_theme.dart';
import '../../widgets/timed_snack_bar.dart';
import 'card_context_sheet.dart' show McCardContextSheet;
import 'card_decision.dart' show McSentWatch, kMcSentGrace, kMcUndoWindow;
import 'now_view.dart' show McFold, kMcGoneTag, mcCardAge, mcFoldedRow, mcOldWords;
import 'question_panel.dart' show McQuestionScope;

/// The four text sizes of the sessions home.
abstract final class McSessText {
  static const TextStyle page = TextStyle(fontSize: 28, fontWeight: FontWeight.w700, color: AppColors.onSurface);
  static const TextStyle question = TextStyle(fontSize: 20, height: 1.4, fontWeight: FontWeight.w600, color: Colors.white);
  static const TextStyle body = TextStyle(fontSize: 15, height: 1.45, color: AppColors.onSurface);
  static const TextStyle meta = TextStyle(fontSize: 13, color: AppColors.onSurfaceVariant);
}

/// The hairline that separates rows.
const BorderSide kMcHairline = BorderSide(color: AppColors.outline);

// ---------------------------------------------------------------------------
// The words. Each takes what the server sent and words it; none decides anything.

/// "3 things wait for you", "1 thing waits for you", "Nothing waits for you."
String mcWaitingTitle(int n) => n <= 0 ? 'Nothing waits for you.' : (n == 1 ? '1 thing waits for you' : '$n things wait for you');

/// A session's generation under its mission's lead: 1 a child, 2 a grandchild.
String mcGeneration(int depth) => switch (depth) {
      0 => 'main session',
      1 => 'child',
      2 => 'grandchild',
      _ => 'descendant',
    };

/// Who in a row asks: worded by the depth of the session (0 the lead, 1 a child, 2 a grandchild, deeper
/// "a session below"), then its name when it is not the main session.
String mcWaitsYouLine(McWaitsYou w) {
  final who = switch (w.depth) {
    0 => 'The main session asks you',
    1 => 'A child asks you',
    2 => 'A grandchild asks you',
    _ => 'A session below asks you',
  };
  return w.depth >= 1 && w.sessionName != null ? '$who: ${w.sessionName}' : who;
}

/// A stage as the row's count line says it: `in-review` -> "in review", `to-start` -> "to start".
String mcOpenStageWord(String stage) => switch (stage) {
      'pr-open' => 'PR open',
      _ => stage.replaceAll('-', ' '),
    };

/// "Open: 4 in review · 2 fixing · 1 to start"; with nothing open, "No open work items".
String mcOpenLine(List<McOpenCount> open) =>
    open.isEmpty ? 'No open work items' : 'Open: ${open.map((o) => '${o.count} ${mcOpenStageWord(o.stage)}').join(' · ')}';

/// The parts of a finished count: "39 merged, 9 tested"; null when it has none to say.
String? mcFinishedBreakdown(McFinishedCount f) {
  final parts = [if (f.merged > 0) '${f.merged} merged', if (f.tested > 0) '${f.tested} tested', if (f.done > 0) '${f.done} done'];
  return parts.isEmpty ? null : parts.join(', ');
}

/// Finished work as ONE muted line: "48 finished (39 merged, 9 tested)"; null when none.
String? mcFinishedLine(McFinishedCount f) {
  if (f.total <= 0) return null;
  final parts = mcFinishedBreakdown(f);
  return parts == null ? '${f.total} finished' : '${f.total} finished ($parts)';
}

/// "3 finished sessions not shown".
String mcClosedNote(int n) => '$n finished session${n == 1 ? '' : 's'} not shown';

/// What a row says under its name: the attached item, else "single session" or the size of the mission,
/// then the machines it runs on (its own server when it names none).
String mcRowMeta(McSessionRow r) {
  final what = r.item?.name ?? (r.single ? 'single session' : '${r.kids.length + 1} sessions');
  final where = r.machines.isNotEmpty ? r.machines.join(', ') : r.server;
  return where == null ? what : '$what · $where';
}

/// The chain of a card: `mission › child (child) › grandchild (grandchild)`, then the age. A step's
/// generation is its place on the path (the chain runs from the lead down).
String mcChainText(McSessionsCard c, {String? age}) {
  final b = StringBuffer(c.mission.name ?? c.mission.id);
  for (var i = 0; i < c.chain.length; i++) {
    final s = c.chain[i];
    b.write(' › ${s.name ?? s.id} (${mcGeneration(i + 1)})');
  }
  if (age != null) b.write(' · $age');
  return b.toString();
}

/// "1 of 7 items under Feature 26016 Health checks"; null when the item has no tracker parent.
String? mcUnderLine(McItemFace item) {
  final u = item.under;
  if (u == null) return null;
  final parent = [?u.type, ?u.ref, ?u.title].join(' ');
  return '1 of ${u.count} items under $parent';
}

/// A kid line's meta: its generation, then what it is doing or asking.
String mcKidMeta(McSessionKid k) {
  final what = k.asksYou ? 'asks you' : (k.status ?? 'idle');
  return '${mcGeneration(k.depth)} · $what';
}

/// The dot of a row or a session: amber when it asks the person, teal when it is moving, grey otherwise.
Color mcRowDot(String? state) => switch (state) {
      'needs-you' || 'stuck' => AppColors.caution,
      'moving' => AppColors.primary,
      _ => AppColors.onSurfaceVariant,
    };

Color mcKidDot(McSessionKid k) => k.asksYou
    ? AppColors.caution
    : (k.status == 'working' ? AppColors.primary : AppColors.onSurfaceVariant);

class McDot extends StatelessWidget {
  const McDot(this.color, {super.key, this.size = 9});
  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) =>
      Container(width: size, height: size, decoration: BoxDecoration(color: color, shape: BoxShape.circle));
}

// ---------------------------------------------------------------------------
// The waiting card.

/// #661 - the card of [entry] as the held screen draws it ([McHold.held]): the home and a mission's page.
McSessionsWaitCard mcHeldSessionsCard(McSessionsCard entry, McHeld held,
        {required void Function(String leadId) onOpenMission, required VoidCallback onSent, DateTime? now}) =>
    McSessionsWaitCard(
      key: ValueKey('mc-sess-wait-${held.key}'),
      entry: entry.withCard(held.card),
      now: now,
      onOpenMission: onOpenMission,
      onSent: onSent,
      state: held.state,
      old: held.old,
      reads: held.reads,
    );

/// One thing that waits for the person: where it comes from, the item it is about, the question as the
/// biggest text, its context, the options as buttons, and Open. A card that may already be answered is
/// shown muted. Answering goes through the answer port Mission Control's home placed
/// ([McQuestionScope.answerPort]) - the same writers every other card uses, with the same Undo window and
/// the same "not taken" outcome; Open is the card's full-context sheet (#571).
class McSessionsWaitCard extends StatefulWidget {
  const McSessionsWaitCard(
      {super.key,
      required this.entry,
      required this.onOpenMission,
      required this.onSent,
      this.now,
      this.state = McHeldState.live,
      this.old,
      this.reads});

  final McSessionsCard entry;

  /// #649/#661 - what the latest answer says of this card. The tab holds what it shows ([McHold]): a gone
  /// card stays, dimmed at the same height, says why and takes no answer; a changed one shows [old]'s words
  /// struck out; an answer sent from a card no longer listed is never read as "not taken".
  final McHeldState state;
  final McCard? old;

  /// How many answers the held list has taken in ([McHeld.reads]): "not taken" is judged only on one that
  /// came in after the grace ([McSentWatch]). Null: never "not taken".
  final int? reads;

  /// The breadcrumb opens the mission the card comes from.
  final void Function(String leadId) onOpenMission;

  /// An answer went out: the home reads again soon.
  final VoidCallback onSent;
  final DateTime? now;

  @override
  State<McSessionsWaitCard> createState() => _McSessionsWaitCardState();
}

enum _Phase { idle, undo, sending, sent, stale }

class _McSessionsWaitCardState extends State<McSessionsWaitCard> {
  _Phase _phase = _Phase.idle;
  String? _choice;
  int _seq = 0;
  Timer? _undoTimer;
  Timer? _staleTimer;
  final McSentWatch _watch = McSentWatch();

  McCard get _card => widget.entry.card;

  bool get _notTaken => _phase == _Phase.sent && _watch.notTaken(reads: widget.reads, listed: widget.state.listed);

  @override
  void didUpdateWidget(McSessionsWaitCard old) {
    super.didUpdateWidget(old);
    // A new read came in: still listed after the grace, the session did not take it and the card
    // answers again. Set before this build, which follows.
    if (_notTaken) _phase = _Phase.stale;
  }

  @override
  void dispose() {
    _undoTimer?.cancel();
    _staleTimer?.cancel();
    super.dispose();
  }

  bool get _busy => _phase != _Phase.idle && _phase != _Phase.stale;

  /// #661 - no longer asked: nothing on it answers.
  bool get _gone => widget.state == McHeldState.gone;

  /// The options that answer in place: an ask, a possible unreported question or a decision of a session
  /// the app can name - the rule of every other card (`McAnswerCard`). Anything else is answered on Open.
  BriefDecision? get _decision {
    final c = _card;
    if (c.sessionId == null) return null;
    if (!(c.isAsk || c.isPossibleAsk || (c.kind == 'decision' && c.decision != null))) return null;
    if (McQuestionScope.maybeOf(context)?.answerPort == null) return null;
    return c.decision;
  }

  void _pick(String label) {
    if (_busy) return;
    final seq = ++_seq;
    final toast = showTimedSnackBar(context, 'Answering "$label" - Undo stops it',
        duration: kMcUndoWindow, action: SnackBarAction(label: 'Undo', onPressed: () => _undo(seq)));
    if (toast == null) {
      unawaited(_deliver(label));
      return;
    }
    setState(() {
      _phase = _Phase.undo;
      _choice = label;
    });
    _undoTimer = Timer(kMcUndoWindow, () {
      _undoTimer = null;
      unawaited(_deliver(label));
    });
  }

  void _undo(int seq) {
    final t = _undoTimer;
    if (t == null || seq != _seq) return;
    t.cancel();
    _undoTimer = null;
    if (mounted) setState(() => _phase = _Phase.idle);
  }

  Future<void> _deliver(String label) async {
    final port = McQuestionScope.maybeOf(context)?.answerPort;
    if (port == null) {
      if (mounted) setState(() => _phase = _Phase.idle);
      return;
    }
    if (mounted) setState(() => _phase = _Phase.sending);
    var ok = false;
    try {
      ok = await port.send(_card, label);
    } catch (e) {
      if (mounted) showTimedSnackBar(context, 'Could not send: ${e is ApiException ? e.message : '$e'}');
    }
    if (!mounted) return;
    setState(() => _phase = ok ? _Phase.sent : _Phase.idle);
    if (ok) {
      widget.onSent();
      // Still listed by a read after the grace: the session did not take it ([didUpdateWidget]).
      _staleTimer?.cancel();
      _watch.sent();
      _staleTimer = Timer(kMcSentGrace, () {
        if (mounted) _watch.graceOver(widget.reads);
      });
    }
  }

  void _open() {
    final scope = McQuestionScope.maybeOf(context);
    if (scope == null) return;
    final port = scope.contextPort;
    if (port != null) {
      McCardContextSheet.open(context, card: _card, port: port, now: widget.now);
    } else {
      scope.onAnswer(_card);
    }
  }

  VoidCallback? get _openSession {
    final port = McQuestionScope.maybeOf(context)?.answerPort;
    return port == null || _card.sessionId == null ? null : () => port.openSession(_card);
  }

  /// The face's status line: only an answer that was not taken (while an answer is picked, on its way
  /// or sent, the card is folded into its row and shows no face).
  String? get _status => _phase == _Phase.stale
      ? 'Not taken: "$_choice" was sent, but the session still asks. Answer again if you need to.'
      : null;

  /// The row the card folds into the moment the person acts on it (as `McAnswerCard`, #693): being
  /// answered (inside its Undo window, with the Take it back, or on its way) or sent. Null: the whole
  /// card shows - and it opens again when the answer does not hold.
  Widget? _foldedRow(BuildContext context) {
    final c = _card;
    final w = _choice ?? '';
    final key = ValueKey('mc-sess-status-${c.id}');
    // A card the server stopped asking while its answer is still on its way says so in the row: the
    // answer is sent all the same, and Take it back is the person's chance.
    final tag = _gone && (_phase == _Phase.undo || _phase == _Phase.sending) ? ' ($kMcGoneTag)' : '';
    switch (_phase) {
      case _Phase.undo:
        return mcFoldedRow(context, c,
            icon: Icons.schedule_send_outlined,
            label: 'Answering: $w$tag',
            labelKey: key,
            trailing: TextButton(
              key: ValueKey('mc-sess-undo-${c.id}'),
              onPressed: () => _undo(_seq),
              child: const Text('Take it back'),
            ));
      case _Phase.sending:
        return mcFoldedRow(context, c, icon: Icons.schedule_send_outlined, label: 'Sending: $w$tag', labelKey: key);
      case _Phase.sent:
        return mcFoldedRow(context, c, icon: Icons.check_circle_outline, label: 'Answered: $w', labelKey: key);
      case _Phase.idle:
      case _Phase.stale:
        return null;
    }
  }

  @override
  Widget build(BuildContext context) {
    final e = widget.entry;
    final c = e.card;
    final age = mcCardAge(c, now: widget.now);
    final decision = _decision;
    final question = c.askedWords ?? 'Waiting for you';
    final gone = _gone;
    final oldWords = widget.old?.askedWords;
    final context0 = c.decision?.context;
    final item = e.item;
    final under = item == null ? null : mcUnderLine(item);
    final status = _status;
    final row = _foldedRow(context);
    final maybe = !e.owed || c.maybeAnswered;
    final chain = mcChainText(e, age: age);
    final body = Padding(
      padding: const EdgeInsets.symmetric(vertical: 22),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        InkWell(
          key: ValueKey('mc-sess-chain-${c.id}'),
          onTap: () => widget.onOpenMission(e.mission.id),
          child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            const Padding(padding: EdgeInsets.only(top: 4, right: 8), child: McDot(AppColors.caution, size: 8)),
            Expanded(child: Text(chain, style: McSessText.meta.copyWith(color: AppColors.onSurface))),
          ]),
        ),
        if (item != null) ...[
          const SizedBox(height: 10),
          Wrap(spacing: 8, runSpacing: 4, crossAxisAlignment: WrapCrossAlignment.center, children: [
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2),
              decoration: BoxDecoration(color: AppColors.surfaceContainerHigh, borderRadius: BorderRadius.circular(6)),
              child: Text(item.name, style: McSessText.meta.copyWith(fontWeight: FontWeight.w600)),
            ),
            if (item.title != null) Text(item.title!, style: McSessText.meta.copyWith(color: AppColors.onSurface)),
            if (under != null) Text('· $under', key: ValueKey('mc-sess-under-${c.id}'), style: McSessText.meta),
          ]),
        ],
        const SizedBox(height: 12),
        if (oldWords != null) ...[
          mcOldWords(oldWords, ValueKey('mc-sess-old-${c.id}'), McSessText.body),
          const SizedBox(height: 4),
        ],
        Text(question, key: ValueKey('mc-sess-question-${c.id}'), style: McSessText.question),
        if (context0 != null) ...[
          const SizedBox(height: 8),
          Text(context0, maxLines: 4, overflow: TextOverflow.ellipsis, style: McSessText.body.copyWith(color: AppColors.onSurfaceVariant)),
        ],
        if (maybe) ...[
          const SizedBox(height: 8),
          Text(
            c.answeredIn?.name == null ? 'It may already be answered' : 'It may already be answered in "${c.answeredIn!.name}"',
            key: ValueKey('mc-sess-maybe-${c.id}'),
            style: McSessText.meta,
          ),
        ],
        if (status != null) ...[
          const SizedBox(height: 8),
          Text(status, key: ValueKey('mc-sess-status-${c.id}'), style: McSessText.meta.copyWith(color: AppColors.primary)),
        ],
        const SizedBox(height: 12),
        Wrap(spacing: 10, runSpacing: 10, crossAxisAlignment: WrapCrossAlignment.center, children: [
          if (decision != null)
            for (var i = 0; i < decision.options.length; i++)
              OutlinedButton(
                key: ValueKey('mc-sess-option-${c.id}-$i'),
                style: OutlinedButton.styleFrom(
                  minimumSize: const Size(0, 44),
                  alignment: Alignment.centerLeft,
                  padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 10),
                  side: BorderSide(color: decision.recommended == i ? AppColors.primary : AppColors.outline),
                  foregroundColor: AppColors.onSurface,
                ),
                onPressed: _busy || gone ? null : () => _pick(decision.options[i].label),
                child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(decision.options[i].label, style: McSessText.body.copyWith(fontWeight: FontWeight.w600)),
                  if (decision.options[i].consequence != null || decision.recommended == i)
                    Text(
                      [if (decision.recommended == i) 'Recommended', ?decision.options[i].consequence].join(' · '),
                      style: McSessText.meta,
                    ),
                ]),
              ),
          TextButton(
            key: ValueKey('mc-sess-open-${c.id}'),
            style: TextButton.styleFrom(minimumSize: const Size(0, 44)),
            // #661 - a gone card's context sheet would offer an answer: it opens the session instead.
            onPressed: gone ? _openSession : _open,
            child: Text(gone ? 'Open session' : 'Open', style: const TextStyle(fontSize: 15)),
          ),
        ]),
      ]),
    );
    return Container(
      key: ValueKey('mc-sess-card-${c.id}'),
      decoration: const BoxDecoration(border: Border(bottom: kMcHairline)),
      // #649 dims a held card the server dropped.
      // #661 - what became of it is said in the top padding, over the card: it never adds a line.
      child: Stack(children: [
        McFold(
          folded: row != null,
          row: Padding(padding: const EdgeInsets.symmetric(vertical: 8), child: row ?? const SizedBox.shrink()),
          face: Opacity(key: ValueKey('mc-sess-dim-${c.id}'), opacity: gone ? 0.4 : (maybe ? 0.6 : 1), child: body),
        ),
        if (row == null && gone)
          Positioned(top: 2, right: 0, child: Text(kMcGoneTag, key: ValueKey('mc-sess-gone-${c.id}'), style: McSessText.meta))
        else if (row == null && widget.state == McHeldState.unread)
          Positioned(
              top: 2,
              right: 0,
              child: Text('not heard from ${c.server ?? 'its server'}',
                  key: ValueKey('mc-sess-unread-${c.id}'), style: McSessText.meta.copyWith(color: AppColors.caution))),
      ]),
    );
  }
}

// ---------------------------------------------------------------------------
// The pickers.

/// The tracker item to attach, typed as `ado:12345` or `owner/repo#12`; null when cancelled. The server
/// takes only those two forms and says so when it refuses another.
Future<String?> showMcAttachDialog(BuildContext context, {required String title, String? initial}) {
  final c = TextEditingController(text: initial ?? '');
  return showDialog<String>(
    context: context,
    builder: (ctx) => AlertDialog(
      title: Text(title),
      content: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
        TextField(
          key: const ValueKey('mc-attach-field'),
          controller: c,
          autofocus: true,
          autocorrect: false,
          decoration: const InputDecoration(labelText: 'Tracker item', hintText: 'ado:12345 or owner/repo#12'),
          onSubmitted: (v) => Navigator.pop(ctx, v.trim().isEmpty ? null : v.trim()),
        ),
        const SizedBox(height: 8),
        const Text('An Epic, Feature, PBI or bug (ado:12345), or a GitHub issue (owner/repo#12). Its open work items become this mission\'s progress.',
            style: McSessText.meta),
      ]),
      actions: [
        TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel')),
        FilledButton(
          key: const ValueKey('mc-attach-ok'),
          onPressed: () => Navigator.pop(ctx, c.text.trim().isEmpty ? null : c.text.trim()),
          child: const Text('Attach'),
        ),
      ],
    ),
  );
}

/// A session or mission a session can be moved into, or one that can be moved in.
class McMoveTarget {
  const McMoveTarget({required this.id, required this.name, this.server, this.meta});
  final String id;
  final String name;
  final String? server;
  final String? meta;
}

/// What the move picker answered: [target] the pick, or null for "Its own" (a top-level session).
class McMovePick {
  const McMovePick(this.target);
  final McMoveTarget? target;
}

/// The picker of "Move into a mission" and "Move a session in": [targets] one per line, and - for a session
/// that is inside a mission - "Its own". Null when cancelled.
Future<McMovePick?> showMcMovePicker(
  BuildContext context, {
  required String title,
  required List<McMoveTarget> targets,
  bool offerOwn = false,
  String? note,
}) {
  return showDialog<McMovePick>(
    context: context,
    builder: (ctx) => Dialog(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 480, maxHeight: 560),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
          Padding(padding: const EdgeInsets.fromLTRB(20, 20, 20, 8), child: Text(title, style: McSessText.body.copyWith(fontWeight: FontWeight.w600))),
          Flexible(
            child: ListView(shrinkWrap: true, children: [
              if (offerOwn)
                ListTile(
                  key: const ValueKey('mc-move-own'),
                  title: const Text('Its own'),
                  subtitle: const Text('a top-level session'),
                  onTap: () => Navigator.pop(ctx, const McMovePick(null)),
                ),
              if (targets.isEmpty && !offerOwn)
                const Padding(padding: EdgeInsets.all(20), child: Text('There is nothing to pick.', style: McSessText.meta)),
              for (final t in targets)
                ListTile(
                  key: ValueKey('mc-move-pick-${t.id}'),
                  title: Text(t.name),
                  subtitle: t.meta == null ? null : Text(t.meta!),
                  onTap: () => Navigator.pop(ctx, McMovePick(t)),
                ),
            ]),
          ),
          if (note != null) Padding(padding: const EdgeInsets.fromLTRB(20, 8, 20, 0), child: Text(note, style: McSessText.meta)),
          Align(
            alignment: Alignment.centerRight,
            child: Padding(padding: const EdgeInsets.all(8), child: TextButton(onPressed: () => Navigator.pop(ctx), child: const Text('Cancel'))),
          ),
        ]),
      ),
    ),
  );
}
