// The cards and the to-do list on one plain page, built as the pages that show them build them ([mcWaitCard],
// [McTodoSection]) over the feed's Now answer: the harness of the tests that are about a CARD or the to-do
// list, not about where a screen places it (that is mc_home_test's).
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/screens/mission_control/mc_cards.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:flutter/material.dart';

class McCardsHost extends StatelessWidget {
  const McCardsHost({super.key, required this.feed, this.onAnswer, this.onOpenSession, this.now});
  final McFeed feed;
  final void Function(McCard card)? onAnswer;
  final void Function(String sessionId)? onOpenSession;
  final DateTime? now;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
        listenable: feed,
        builder: (context, _) {
          final data = feed.now;
          if (data == null) return const SizedBox.shrink();
          Widget card(McCard c) => Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: mcWaitCard(context, feed, c,
                    onAnswer: onAnswer ?? (_) {}, onOpenSession: onOpenSession ?? (_) {}, now: now),
              );
          return ListView(
            key: const ValueKey('cards-host'),
            padding: const EdgeInsets.fromLTRB(12, 8, 12, 24),
            children: [
              for (final c in data.answerNow) card(c),
              for (final c in data.actions) card(c),
              McTodoSection(feed: feed, todos: data.todo, onOpenSession: onOpenSession ?? (_) {}, now: now),
            ],
          );
        },
      );
}
