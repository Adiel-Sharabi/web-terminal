// #792 - a session's own screen shows the Mission Control cards that belong to it, and answers them there.
//
// Since Mission Control most questions reach the person as cards, not as an AskUserQuestion inside the
// session, so a session opened from Mission Control used to show nothing of what it waits on. The chip
// says how many cards this session has ([mcCurrentCardsForSession]: the ONE filter, by session id AND
// server), and a tap lists them with the cards Now draws ([mcWaitCard]), answered by the scope's own
// paths, so a fold, a return and an answered card are the feed's lifecycle's ([McCardLives]).
//
// It needs the scope Mission Control places ([McQuestionScope.feed]): a session opened by a notification
// tap, standalone or in a detached window has none, and shows nothing.

import 'dart:async';

import 'package:flutter/material.dart';

import '../../api/models.dart';
import '../../services/mc_feed.dart' show McFeed;
import '../../services/mc_session_cards.dart';
import '../../widgets/app_bottom_sheet.dart';
import 'now_view.dart' show mcWaitCard;
import 'question_panel.dart';

/// The header chip. [bannerBuilder] draws it (the session screen's own attention banner), so it looks
/// like the question banner beside it. [ownQuestion]: the screen already shows its own AskUserQuestion.
class McSessionCardsChip extends StatelessWidget {
  const McSessionCardsChip({
    super.key,
    required this.sessionId,
    required this.server,
    required this.ownQuestion,
    required this.bannerBuilder,
    this.clock = DateTime.now,
  });

  final String sessionId;
  final ServerConfig server;
  final bool ownQuestion;
  final Widget Function(String text, VoidCallback onTap) bannerBuilder;
  final DateTime Function() clock;

  @override
  Widget build(BuildContext context) {
    final scope = McQuestionScope.maybeOf(context);
    final feed = scope?.feed;
    if (scope == null || feed == null) return const SizedBox.shrink();
    return _CurrentCards(
      feed: feed,
      sessionId: sessionId,
      server: server,
      ownQuestion: ownQuestion,
      clock: clock,
      builder: (context, cards) {
        if (cards == null || cards.isEmpty) return const SizedBox.shrink();
        return KeyedSubtree(
          key: const ValueKey('mc-session-cards-chip'),
          child: bannerBuilder(cards.label, () => _open(context, scope)),
        );
      },
    );
  }

  void _open(BuildContext context, McQuestionScope scope) {
    showAppBottomSheet<void>(
      context: context,
      isScrollControlled: true,
      builder: (sheet) => scope.carry(McSessionCardsSheet(sessionId: sessionId, server: server, ownQuestion: ownQuestion, clock: clock)),
    );
  }
}

/// The sheet: this session's cards, the same widgets Now uses. Reads the feed itself, so an answered card
/// leaves at once and the list never shows an old read as current.
class McSessionCardsSheet extends StatelessWidget {
  const McSessionCardsSheet({
    super.key,
    required this.sessionId,
    required this.server,
    required this.ownQuestion,
    this.clock = DateTime.now,
  });

  final String sessionId;
  final ServerConfig server;
  final bool ownQuestion;
  final DateTime Function() clock;

  @override
  Widget build(BuildContext context) {
    final scope = McQuestionScope.maybeOf(context);
    final feed = scope?.feed;
    final theme = Theme.of(context);
    Widget say(String text) => Padding(
          padding: const EdgeInsets.fromLTRB(24, 8, 24, 32),
          child: Text(text, key: const ValueKey('mc-session-cards-note'), style: theme.textTheme.bodyMedium),
        );
    if (scope == null || feed == null) return say('Mission Control is not available here.');
    return _CurrentCards(
      feed: feed,
      sessionId: sessionId,
      server: server,
      ownQuestion: ownQuestion,
      clock: clock,
      builder: (context, cards) {
        if (cards == null) return say('Mission Control could not be read just now: nothing is shown as current.');
        if (cards.isEmpty) return say('Nothing is waiting on you in this session.');
        // #804 - showAppBottomSheet leaves the keyboard to the body: lift above it and size to what is
        // left, so the list scrolls and a focused answer field is scrolled into view by its Scrollable.
        final mq = MediaQuery.of(context);
        return Padding(
          padding: EdgeInsets.only(bottom: mq.viewInsets.bottom),
          child: ConstrainedBox(
          constraints: BoxConstraints(maxHeight: (mq.size.height - mq.viewInsets.bottom) * 0.8),
          child: ListView(
            key: const ValueKey('mc-session-cards-list'),
            shrinkWrap: true,
            padding: const EdgeInsets.fromLTRB(12, 0, 12, 24),
            children: [
              for (final c in cards.all)
                Padding(
                  padding: const EdgeInsets.only(bottom: 8),
                  child: mcWaitCard(context, feed, c,
                      onAnswer: scope.onAnswer,
                      // This IS the session: nothing to open, the card's own "Open session" closes the sheet.
                      onOpenSession: (_) => Navigator.of(context).pop(),
                      phone: true),
                ),
            ],
          ),
        ));
      },
    );
  }
}

/// The one reader of [mcCurrentCardsForSession] for the chip and the sheet: redrawn when the feed changes
/// AND when its read grows old ([kMcSessionCardsMaxAge]) with no change to tell it so (polling stopped).
class _CurrentCards extends StatefulWidget {
  const _CurrentCards({
    required this.feed,
    required this.sessionId,
    required this.server,
    required this.ownQuestion,
    required this.clock,
    required this.builder,
  });

  final McFeed feed;
  final String sessionId;
  final ServerConfig server;
  final bool ownQuestion;
  final DateTime Function() clock;
  final Widget Function(BuildContext context, McSessionCards? cards) builder;

  @override
  State<_CurrentCards> createState() => _CurrentCardsState();
}

class _CurrentCardsState extends State<_CurrentCards> {
  Timer? _stale;

  @override
  void dispose() {
    _stale?.cancel();
    super.dispose();
  }

  /// A redraw for the moment the read in hand turns old; none when it already is, or there is none.
  void _watchAge() {
    _stale?.cancel();
    _stale = null;
    final at = widget.feed.receivedAt;
    if (at == null) return;
    final left = kMcSessionCardsMaxAge - widget.clock().difference(at);
    if (left <= Duration.zero) return;
    _stale = Timer(left + const Duration(milliseconds: 50), () {
      if (mounted) setState(() {});
    });
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
        listenable: widget.feed,
        builder: (context, _) {
          _watchAge();
          return widget.builder(
              context,
              mcCurrentCardsForSession(widget.feed,
                  sessionId: widget.sessionId, server: widget.server, ownQuestion: widget.ownQuestion, clock: widget.clock));
        },
      );
}
