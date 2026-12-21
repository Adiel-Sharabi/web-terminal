// #792 - the Mission Control cards that belong to ONE session, for its own screen.
//
// [mcCardsForSession] is the only filter: the header chip counts what it returns and the sheet lists
// it, so they can never disagree. The feed is read, never copied; a card's fold and return are the
// feed's lifecycle's ([McCardLives], #718) and nothing here keeps a second one.

import '../api/mc_models.dart';
import '../api/models.dart';
import 'mc_card_life.dart';
import 'mc_feed.dart';

/// A read of Now older than this is not shown as the count: the poll runs every 10 s while the app is
/// in front, so an older one means it stopped (the app was in the background, the link is down).
const Duration kMcSessionCardsMaxAge = Duration(seconds: 60);

/// The cards of one session, as the chip and the sheet show them.
class McSessionCards {
  const McSessionCards({this.blocking = const [], this.asks = const [], this.todos = const []});

  /// Waits and decisions the session is held up by (blocking, not an action).
  final List<McCard> blocking;

  /// Asks and possible asks: decisions the session works around.
  final List<McCard> asks;

  /// Action cards: things for the person to do.
  final List<McCard> todos;

  int get total => blocking.length + asks.length + todos.length;
  bool get isEmpty => total == 0;

  /// Every card, in the order the sheet draws them: what holds the session up first.
  List<McCard> get all => [...blocking, ...asks, ...todos];

  /// "2 waiting on you", then what is not blocking apart: "2 waiting on you, 1 ask, 1 to-do".
  String get label {
    final parts = <String>[
      if (blocking.isNotEmpty) '${blocking.length} waiting on you',
      if (asks.isNotEmpty) '${asks.length} ${asks.length == 1 ? 'ask' : 'asks'}',
      if (todos.isNotEmpty) '${todos.length} to-do${todos.length == 1 ? '' : 's'}',
    ];
    return parts.join(', ');
  }
}

/// [McSessionCards] of [now] for the session [sessionId] on [server] - matched by id AND server (the
/// same id on another machine is another session; a card with no server url is no one's here).
///
/// [lives]: a card the person has dealt with (sent, answered, put off, moved to the to-do list) is
/// gone at once, and stays gone until the lifecycle itself returns it ([McCardLives], #718); a card
/// inside its Undo window is still owed. [ownQuestion]: the screen shows its own AskUserQuestion card,
/// so a `question` card for the same wait is not drawn a second time. Only this session's cards: a
/// child's card has the child's id.
McSessionCards mcCardsForSession(
  McNow now, {
  required String sessionId,
  required ServerConfig server,
  McCardLives? lives,
  bool ownQuestion = false,
}) {
  bool mine(McCard c) =>
      c.sessionId == sessionId && serverForUrl([server], c.serverUrl) != null && !c.isSupervisor;
  bool open(McCard c) {
    final s = lives?.of(c.id)?.state;
    return s == null || s == McLife.open || s == McLife.answering;
  }

  final blocking = <McCard>[], asks = <McCard>[], todos = <McCard>[];
  final seen = <String>{};
  for (final c in [...now.answerNow, ...now.actions]) {
    if (!mine(c) || !open(c) || !seen.add(c.id)) continue;
    if (ownQuestion && c.kind == 'question') continue;
    if (c.isAction) {
      todos.add(c);
    } else if (c.blocking && !c.usesReplyDialog) {
      blocking.add(c);
    } else {
      asks.add(c);
    }
  }
  return McSessionCards(blocking: blocking, asks: asks, todos: todos);
}

/// The cards of [feed] for a session, or null when the feed cannot say: no answer yet, a failed or
/// old read ([McFeed.message], or one older than [kMcSessionCardsMaxAge] by [clock], the time
/// [McFeed.receivedAt] is taken from). A count is never shown as current on an old read.
McSessionCards? mcCurrentCardsForSession(McFeed feed,
    {required String sessionId, required ServerConfig server, bool ownQuestion = false, DateTime Function() clock = DateTime.now}) {
  final now = feed.now;
  final at = feed.receivedAt;
  if (now == null || at == null || feed.status != McStatus.ok || feed.message != null) return null;
  if (clock().difference(at) > kMcSessionCardsMaxAge) return null;
  return mcCardsForSession(now, sessionId: sessionId, server: server, lives: feed.lives, ownQuestion: ownQuestion);
}
