// #1028 - Now on the open screen: the list's short rows ([McPickRow]) and, beside them, the selected card in
// full ([McNowPane]). WHICH card is selected is kept here ([McNowSelection]); nothing about its answer is -
// that stays [McCardLives].
import 'package:flutter/material.dart';

import '../../api/mc_models.dart';
import '../../services/mc_card_life.dart';
import '../../services/mc_hold.dart';
import '../../theme/app_theme.dart';
import '../../widgets/directional_text.dart';
import '../../widgets/notify_bell.dart';
import '../../widgets/split_list_scope.dart';
import 'card_context_sheet.dart';
import 'mc_cards.dart' show mcCardAge, mcLifeLabel;

/// The card the pane shows. Owned by Mission Control, so a fold, a tab away or a rebuild keeps it.
class McNowSelection extends ChangeNotifier {
  McCard? _card;
  String? _slot;
  String? _key;
  bool _chosen = false;
  McHeldState _state = McHeldState.live;

  McCard? get card => _card;

  /// What the pane last drew of it ([McHeld.state]).
  McHeldState get state => _state;

  /// The card's place in the held list: the id it had when its answer was taken ([McHold]).
  String? get slot => _slot;

  /// The widget identity it was last drawn under ([McHeld.key]).
  String? get key => _key;

  /// The person asked for this card (a tap, a notification, Next); false for the one picked for them.
  bool get chosen => _chosen;

  /// The person asked for [card].
  void select(McCard card, {String? slot}) {
    pick(card, slot: slot ?? card.id, chosen: true);
    notifyListeners();
  }

  /// [select] without a notice, and the card shown until the person asks for one: set while building.
  void pick(McCard card, {required String slot, bool chosen = false}) {
    _card = card;
    _slot = slot;
    _key = null;
    _chosen = chosen;
    _state = McHeldState.live;
  }

  /// What the pane drew: a renamed or changed card is followed. No notice: set while building.
  void follow(McHeld held) {
    _card = held.card;
    _key = held.key;
    _state = held.state;
  }

  /// No card: set while building.
  void forget() {
    _card = _slot = _key = null;
    _chosen = false;
  }
}

/// Whether [held] is still asked and not acted on: what a card picked for the person, or offered next, must be.
bool mcStillOpen(McHeld held, McCardLives lives) =>
    held.state != McHeldState.gone && (lives.of(held.card.id)?.state ?? McLife.open) == McLife.open;

/// The selected card as the pane draws it: its place in the held list, else the same id in the latest answer,
/// else as it was last drawn and no longer asked. Never another card.
McHeld mcSelectedCard(McNowSelection selection,
    {required List<McCard> shown, required McHome latest, required McHeld Function(McCard card) held}) {
  final card = selection.card!;
  for (final c in shown) {
    if (c.id == selection.slot) return held(c);
  }
  for (final c in shown) {
    if (held(c).card.id == card.id) return held(c);
  }
  for (final c in latest.cardsInOrder) {
    if (c.id == card.id) return McHeld(c, key: selection.key ?? c.id);
  }
  // As [McHold] says it: a machine that did not answer is never "gone".
  final server = card.server?.toLowerCase();
  final quiet = server != null && latest.silent.any((s) => s.toLowerCase() == server);
  return McHeld(card, key: selection.key ?? card.id, state: quiet ? McHeldState.unread : McHeldState.gone);
}

/// The first card after the selected one, in the list's order and wrapping, that [open] takes; null: none.
McCard? mcNextCard(List<McCard> shown, McNowSelection selection, bool Function(McCard slot) open) {
  final from = shown.indexWhere((c) => c.id == selection.slot || c.id == selection.card?.id);
  for (var step = 1; step <= shown.length; step++) {
    final i = (from + step) % shown.length;
    if (i != from && open(shown[i])) return shown[i];
  }
  return null;
}

/// A card as one short row of the list: its question, then where it runs and its age - or what was done with
/// it. It keeps its height when the card is answered, so the list holds still.
class McPickRow extends StatelessWidget {
  const McPickRow({super.key, required this.held, required this.life, required this.selected, required this.onTap, this.now});

  final McHeld held;
  final McCardLife? life;
  final bool selected;
  final VoidCallback onTap;
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final c = held.card;
    final words = (c.askedWords ?? c.sessionName ?? 'A session').replaceAll(RegExp(r'\s*\n\s*'), ' ');
    final done = life == null ? null : mcLifeLabel(c, life!);
    final meta = done?.label ??
        (held.state == McHeldState.gone ? 'no longer asked' : [?c.sessionName, ?mcCardAge(c, now: now)].join(' · '));
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final session = c.sessionId;
    return Semantics(
      selected: selected,
      child: Card(
        margin: EdgeInsets.zero,
        clipBehavior: Clip.antiAlias,
        color: selected ? AppColors.primaryContainer : null,
        child: InkWell(
          onTap: onTap,
          // #823 - the session's notify level, as on the card itself.
          onLongPress: session == null ? null : () => openNotifyControl(context, sessionId: session, serverName: c.server),
          onSecondaryTapUp: session == null
              ? null
              : (d) => openNotifyControl(context, sessionId: session, serverName: c.server, at: d.globalPosition),
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 56),
            child: Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
              child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, mainAxisAlignment: MainAxisAlignment.center, children: [
                DirectionalText(words,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodyMedium?.copyWith(fontWeight: FontWeight.w600)),
                Row(children: [
                  if (done != null) ...[Icon(done.icon, size: 14, color: AppColors.primary), const SizedBox(width: 4)],
                  Expanded(child: Text(meta, maxLines: 1, overflow: TextOverflow.ellipsis, style: muted)),
                ]),
              ]),
            ),
          ),
        ),
      ),
    );
  }
}

/// The right-hand column: the selected card in full, the next one once it is done with, then the session's
/// last reply and the work items it names.
class McNowPane extends StatelessWidget {
  const McNowPane({
    super.key,
    required this.held,
    required this.lives,
    required this.card,
    required this.listClosed,
    required this.onToggleList,
    required this.next,
    required this.onNext,
    required this.onOpenSubject,
    this.contextPort,
    this.now,
  });

  final McHeld held;
  final McCardLives lives;

  /// The card's own widget, given the height the pane has for it.
  final Widget Function(double height) card;

  final bool listClosed;
  final VoidCallback onToggleList;

  /// The card offered once this one is done with; null: none waits.
  final McCard? next;
  final VoidCallback onNext;
  final void Function(String key) onOpenSubject;
  final McCardContextPort? contextPort;
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    final c = held.card;
    final port = contextPort;
    // #1027 - a question too narrow to compare its previews offers to close the list.
    return SplitListScope(
      closed: listClosed,
      toggle: onToggleList,
      child: Column(key: const ValueKey('mc-now-pane'), crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Align(
          alignment: Alignment.centerLeft,
          child: IconButton(
            key: const ValueKey('mc-now-list-toggle'),
            tooltip: listClosed ? 'Show the list' : 'Hide the list',
            icon: Icon(listClosed ? Icons.menu : Icons.menu_open),
            onPressed: onToggleList,
          ),
        ),
        Expanded(
          child: LayoutBuilder(
            builder: (context, box) => SingleChildScrollView(
              // Another card starts at its top.
              key: ValueKey('mc-now-pane-scroll-${held.key}'),
              padding: const EdgeInsets.fromLTRB(12, 0, 12, 32),
              child: Center(
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 900),
                  child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    card(box.maxHeight),
                    ListenableBuilder(listenable: lives, builder: (context, _) => _next(context)),
                    // #729 - a supervisor card is the authority's own word, not its session's reply.
                    if (port != null && !c.isSupervisor) ...[
                      const SizedBox(height: 16),
                      McContextReplySection(key: ValueKey('mc-now-reply-${c.id}'), card: c, read: port.reply, now: now),
                      McContextItemsSection(
                          key: ValueKey('mc-now-items-${c.id}'), card: c, read: port.items, onOpen: onOpenSubject),
                    ],
                  ]),
                ),
              ),
            ),
          ),
        ),
      ]),
    );
  }

  /// Offered, never forced: nothing moves until it is tapped.
  Widget _next(BuildContext context) {
    if (mcStillOpen(held, lives)) return const SizedBox.shrink();
    final n = next;
    if (n == null) {
      return const Padding(
        padding: EdgeInsets.only(top: 12),
        child: Text('Nothing else waits on you.', key: ValueKey('mc-now-none'), textAlign: TextAlign.center),
      );
    }
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: FilledButton.tonal(
        key: const ValueKey('mc-now-next'),
        onPressed: onNext,
        child: Text('Next: ${n.askedWords ?? n.sessionName ?? 'A session'}', maxLines: 2, overflow: TextOverflow.ellipsis),
      ),
    );
  }
}
