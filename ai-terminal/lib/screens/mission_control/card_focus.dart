// #702 - the card a notification tap asked for: scrolled into view and outlined for a moment.
//
// Mission Control holds the target ([McCardFocus], above every view); each card drawn by
// `mcWaitCard` sits in an [McFocusable], so the home, an effort's page and a line's page all
// show it the same way without each knowing about taps.

import 'package:flutter/material.dart';

import '../../theme/app_theme.dart';

/// The card to show: [cardId], for the tap numbered [seq] (a second tap on the same card
/// scrolls to it again).
@immutable
class McCardFocusTarget {
  const McCardFocusTarget(this.cardId, this.seq, {this.open = false});
  final String cardId;
  final int seq;

  /// #1028 - the card is also opened in full (a fold took it out of the pane).
  final bool open;

  @override
  bool operator ==(Object other) => other is McCardFocusTarget && other.cardId == cardId && other.seq == seq;

  @override
  int get hashCode => Object.hash(cardId, seq);
}

/// Hands the focused card down to every card of Mission Control.
class McCardFocus extends InheritedNotifier<ValueNotifier<McCardFocusTarget?>> {
  const McCardFocus({super.key, required ValueNotifier<McCardFocusTarget?> super.notifier, required super.child});

  /// The card to show under [context]; null: none (or not under Mission Control).
  static McCardFocusTarget? of(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<McCardFocus>()?.notifier?.value;
}

/// One card that a tap may ask for: while it is the target it is outlined, and it is scrolled
/// into view once per tap.
class McFocusable extends StatefulWidget {
  const McFocusable({super.key, required this.cardId, required this.child});
  final String cardId;
  final Widget child;

  @override
  State<McFocusable> createState() => _McFocusableState();
}

class _McFocusableState extends State<McFocusable> {
  int? _scrolledFor;

  @override
  Widget build(BuildContext context) {
    final target = McCardFocus.of(context);
    final on = target != null && target.cardId == widget.cardId;
    if (on && target.seq != _scrolledFor) {
      _scrolledFor = target.seq;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        Scrollable.ensureVisible(context, alignment: 0.1, duration: const Duration(milliseconds: 300));
      });
    }
    // One shape whether outlined or not: wrapping only the focused card would rebuild its state.
    return DecoratedBox(
      key: const ValueKey('mc-card-focus'),
      position: DecorationPosition.foreground,
      decoration: on
          ? BoxDecoration(
              border: Border.all(color: AppColors.primary, width: 2),
              borderRadius: BorderRadius.circular(12),
            )
          : const BoxDecoration(),
      child: widget.child,
    );
  }
}
