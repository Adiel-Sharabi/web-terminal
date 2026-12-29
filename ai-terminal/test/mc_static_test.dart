// #550 - an answered card leaves at once (that the list holds still around it is mc_home_test's).
//   * an answered card folds into a slim "Answered: <choice>" row at once, the row fades out, and
//     a card the server still lists after the grace comes back as "not taken";
//   * after an answer the feed asks again quickly (McFeed.hurry) instead of waiting for the poll.
// From SYNTHETIC rows over a faked server.
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/api/mc_ask_models.dart';
import 'package:ai_terminal/screens/mission_control/card_decision.dart';
import 'package:ai_terminal/screens/mission_control/mc_home.dart';
import 'package:ai_terminal/screens/mission_control/mc_cards.dart';
import 'package:ai_terminal/services/mc_card_life.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/mc_pick_sender.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/question_overlay.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

const _decision = {
  'question': 'Which database?',
  'context': 'The migration runs tonight.',
  'options': [
    {'label': 'sqlite', 'consequence': 'one file, no server'},
    {'label': 'postgres', 'consequence': 'a server to run'},
  ],
  'recommended': 0,
};

String _id(String n) => 'Home|s$n|ask:$n.abcd1234';

/// When a card's session said it (`saidAt`, ms); [_saidAgain]: it said it again after an answer (#718: a
/// turn that ended still asking), so the answer was not taken.
const int _saidAt = 1765900000000;
const int _saidAgain = _saidAt + 60000;

Map<String, dynamic> _ask(String n, {int saidAt = _saidAt}) => {
      'id': _id(n),
      'kind': 'ask',
      'blocking': false,
      'server': 'Home',
      'sessionId': 's$n',
      'sessionName': 'Lead $n',
      'ref': 'acme/web#$n',
      'title': 'Fix $n',
      'what': 'Which database for $n?',
      'why': {
        'blocks': 0,
        'blockedSessions': <dynamic>[],
        'subjects': <dynamic>[],
        'severity': null,
        'ageMin': 12,
        'text': 'the session is still working: this does not hold it up',
      },
      'rank': 2,
      'askedAt': 1000,
      'saidAt': saidAt,
      'askId': 'abcd1234',
      'replyPrefix': 'Answer to "Which database for $n?" [ask:abcd1234]: ',
      'maybeAnswered': false,
      'decision': _decision,
      'hasQuestion': false,
    };

class _Server {
  /// The server's Answer-now list, in its order (asks), then [extra] (any other kind of card).
  List<String> cards = [];
  List<Map<String, dynamic>> extra = [];
  int nowCalls = 0;

  /// The cards (by [cards]' names) whose session said them again since they were answered.
  Set<String> saidAgain = {};

  McFeed feed({Duration pollInterval = const Duration(seconds: 10)}) => McFeed(
        servers: () => const [_a],
        pollInterval: pollInterval,
        client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
          final listed = [for (final n in cards) _ask(n, saidAt: saidAgain.contains(n) ? _saidAgain : _saidAt), ...extra];
          // The home Now shows: the same cards on one project.
          if (req.url.path == '/api/mc/home') {
            return http.Response(
                jsonEncode({
                  'projects': [
                    {'id': 'p', 'name': 'P', 'missions': <Object>[], 'cards': listed},
                  ],
                  'order': [for (final c in listed) c['id']],
                  'servers': [
                    {'name': _a.name, 'ok': true},
                  ],
                  'complete': true,
                }),
                200);
          }
          if (req.url.path != '/api/mc/now') return http.Response(jsonEncode({'error': 'Not found'}), 404);
          nowCalls++;
          final fixture = jsonDecode(File('test/fixtures/mc_now.json').readAsStringSync()) as Map<String, dynamic>;
          return http.Response(jsonEncode({...fixture, 'answerNow': listed}), 200);
        })),
      );
}

/// What the home sends an answer through: every send is a success, and is written down.
class _FakePicks implements McPickSender {
  final List<String> sends = [];
  final List<String> questions = [];

  @override
  Future<bool> send(McCard card, String text, {McQuestionAsk? shown}) async {
    sends.add(text);
    return true;
  }

  @override
  Future<PendingQuestion?> pendingQuestion(McCard card) async => PendingQuestion(toolUseId: 'tu-1', questions: [
        PendingQuestionItem(
          header: 'Color',
          question: 'Pick a color',
          multiSelect: false,
          hasPreview: false,
          options: const [QuestionOption(label: 'Red'), QuestionOption(label: 'Blue')],
        ),
      ]);

  @override
  Future<bool> answerQuestion(McCard card, PendingQuestion shown, List<AnswerFrame> frames) async {
    questions.add(card.id);
    return true;
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

/// Past the Undo window and the toast's exit (the card's own `sent` state, and its row, start here).
Future<void> _pastUndo(WidgetTester tester) async {
  await tester.pump(const Duration(milliseconds: 500));
  await tester.pump(kMcUndoWindow + const Duration(seconds: 1));
  await tester.pumpAndSettle();
}

void main() {
  // #715: McFeed reads its cold-launch cache from the store before its first ask.
  setUp(() => SharedPreferences.setMockInitialValues({}));
  Finder key(String k) => find.byKey(ValueKey(k));
  Finder card(String n) => key('mc-card-${_id(n)}');
  Finder inCard(String n, String k) => find.descendant(of: card(n), matching: key(k));

  group('one card answered', () {
    late List<String> sent;
    late McCardLives lives;

    Future<void> pumpCard(WidgetTester tester) async {
      sent = [];
      lives = McCardLives();
      tester.view.physicalSize = const Size(900, 1800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: SingleChildScrollView(
            child: McAnswerCard(
              card: McCard.fromJson(_ask('1'))!,
              lives: lives,
              onAnswer: () {},
              onLater: (_) {},
              onTodo: () {},
              onReply: (c, text) async {
                sent.add(text);
                return true;
              },
            ),
          ),
        ),
      ));
    }

    testWidgets('an answered card folds into a slim "Answered: <choice>" row at once', (tester) async {
      await pumpCard(tester);
      final before = tester.getSize(find.byType(McAnswerCard)).height;
      await tester.tap(key('mc-card-option-1'));
      await tester.pump();
      await tester.pump(kMcCollapse);
      expect(key('mc-card-heading'), findsNothing, reason: 'folded at the pick, inside the Undo window too');
      expect(find.textContaining('Answering: postgres'), findsOneWidget);
      await _pastUndo(tester);
      expect(sent, ['postgres']);
      expect(find.textContaining('Answered: postgres'), findsOneWidget);
      expect(key('mc-card-heading'), findsNothing, reason: 'the card is folded away, not left full-size');
      expect(key('mc-card-option-0'), findsNothing);
      final row = tester.getSize(find.byType(McAnswerCard)).height;
      expect(row, lessThan(before / 3), reason: 'a slim row, not the card');
      expect(row, greaterThan(20));
    });

    testWidgets('the row fades out and leaves no space; the list is told', (tester) async {
      await pumpCard(tester);
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      // the row stays for kMcAnsweredShow, then fades (its opacity goes to 0), then leaves
      var faded = false;
      for (var i = 0; i < 80 && !faded; i++) {
        await tester.pump(const Duration(milliseconds: 50));
        final fade = find.ancestor(of: key('mc-card-answered'), matching: find.byType(AnimatedOpacity));
        faded = fade.evaluate().isNotEmpty && tester.widget<AnimatedOpacity>(fade).opacity == 0;
      }
      expect(faded, isTrue, reason: 'the row fades out');
      expect(key('mc-card-answered'), findsOneWidget, reason: 'while it fades it still takes its place');
      await tester.pump(kMcAnsweredFade + const Duration(seconds: 1));
      await tester.pumpAndSettle();
      expect(key('mc-card-answered'), findsNothing);
      expect(tester.getSize(find.byType(McAnswerCard)).height, 0);
    });

    testWidgets('a card a read says was not taken comes back saying so, and answers again', (tester) async {
      await pumpCard(tester);
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      await tester.pump(kMcAnsweredShow + kMcAnsweredFade + const Duration(seconds: 1));
      await tester.pumpAndSettle();
      expect(key('mc-card-heading'), findsNothing, reason: 'folded, faded and out of the way meanwhile');
      await tester.pump(const Duration(minutes: 1));
      await tester.pumpAndSettle();
      expect(key('mc-card-heading'), findsNothing, reason: 'the clock alone proves nothing: no read since');
      // A read after the send: the session ended its turn still asking (it said the card again).
      lives.observeRead(lives.readStarted(), {_id('1'): DateTime.fromMillisecondsSinceEpoch(_saidAgain)});
      await tester.pumpAndSettle();
      expect(key('mc-card-heading'), findsOneWidget, reason: 'the read says it was not taken: it is back');
      expect(find.textContaining('Not taken'), findsOneWidget);
      expect(key('mc-card-answered'), findsNothing);
      expect(tester.widget<ActionChip>(key('mc-card-option-1')).onPressed, isNotNull, reason: 'it answers again');
      await tester.tap(key('mc-card-option-1'));
      await tester.pump();
      await _pastUndo(tester);
      expect(sent, ['sqlite', 'postgres']);
    });

    testWidgets('a refused send folds nothing', (tester) async {
      await pumpCard(tester);
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: SingleChildScrollView(
            child: McAnswerCard(
              card: McCard.fromJson(_ask('1'))!,
              onAnswer: () {},
              onLater: (_) {},
              onTodo: () {},
              onReply: (c, text) async => false,
            ),
          ),
        ),
      ));
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      expect(key('mc-card-answered'), findsNothing);
      expect(key('mc-card-heading'), findsOneWidget);
    });
  });

  group('Mission Control home: an answer folds its card wherever it was typed, and Now is read again', () {
    const wait = {
      'id': 'Alpha|s1|wait:7',
      'kind': 'wait',
      'server': 'Alpha',
      'sessionId': 's1',
      'sessionName': 'fixer',
      'ref': 'acme/web#7',
      'title': 'Federator',
      'what': 'Try the build and tell me',
    };
    const question = {
      'id': 'Alpha|s2|question:8',
      'kind': 'question',
      'server': 'Alpha',
      'sessionId': 's2',
      'sessionName': 'builder',
      'ref': 'acme/web#8',
      'title': 'Colors',
      'what': 'answer a question',
      'questions': [
        {'header': 'Color', 'text': 'Pick a color'},
      ],
    };

    late _Server server;
    late McFeed feed;
    late _FakePicks picks;

    Future<void> pumpHome(WidgetTester tester,
        {List<String> cards = const [], List<Map<String, dynamic>> extra = const [], bool realPicks = false}) async {
      tester.view.physicalSize = const Size(1400, 1800);
      tester.view.devicePixelRatio = 1.0;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      SharedPreferences.setMockInitialValues({
        ServerStore.storageKey: jsonEncode([
          {'name': _a.name, 'baseUrl': _a.baseUrl, 'bearerToken': _a.bearerToken},
        ]),
      });
      final store = ServerStore.forTest();
      await store.init();
      final repo = SessionRepository.forTest(
          store: store, clientFactory: (sv) => ApiClient(sv, httpClient: MockClient((_) async => http.Response('[]', 200))));
      server.cards = cards;
      server.extra = extra;
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: MissionControlHome(feed: feed, picks: realPicks ? null : picks, repository: repo, servers: () => const [_a]),
      ));
      await tester.pumpAndSettle();
    }

    /// Leaves the home (it stops the feed's timers), as a test must before it ends.
    Future<void> leave(WidgetTester tester) => tester.pumpWidget(const SizedBox());

    setUp(() {
      server = _Server();
      feed = server.feed(pollInterval: const Duration(hours: 1));
      picks = _FakePicks();
    });
    tearDown(() => feed.dispose());

    testWidgets('an option tapped on a card: sent, folded, and Now is read again within seconds', (tester) async {
      await pumpHome(tester, cards: ['1', '2']);
      final base = server.nowCalls;
      await tester.tap(inCard('1', 'mc-card-opt-0'));
      await tester.pump();
      await _pastUndo(tester);
      expect(picks.sends, ['sqlite']);
      expect(find.textContaining('Answered: sqlite'), findsOneWidget);
      await tester.pump(const Duration(seconds: 3));
      expect(server.nowCalls - base, greaterThanOrEqualTo(2), reason: 'the poll is an hour away: only the quick re-reads explain these');
      await leave(tester);
    }, variant: TargetPlatformVariant.only(TargetPlatform.windows));

    testWidgets('#780 an answer that is refused leaves its reason on the card, from the card and from the sheet', (tester) async {
      // The app knows no session, so the real sender refuses both.
      await pumpHome(tester, cards: ['1'], extra: [wait], realPicks: true);
      final ids = [for (final c in feed.now!.answerNow) c.id];
      await tester.tap(inCard('1', 'mc-card-opt-0'));
      await tester.pump();
      await _pastUndo(tester);
      final onCard = feed.lives.of(ids.first)!;
      expect(onCard.returned, isTrue);
      expect(onCard.reason, contains("not in this app's list"));
      await tester.pump(const Duration(seconds: 10)); // the toast is gone, the reason is not
      expect(find.descendant(of: card('1'), matching: find.textContaining("not in this app's list")), findsOneWidget);
      await tester.tap(key('mc-card-answer'));
      await tester.pumpAndSettle();
      await tester.enterText(key('mc-answer-text'), 'built, works');
      await tester.tap(key('mc-answer-send'));
      await tester.pumpAndSettle();
      expect(key('mc-answer-sheet'), findsOneWidget, reason: 'nothing was sent: the words stay');
      expect(feed.lives.of(ids.last)!.reason, contains("not in this app's list"));
      await leave(tester);
    }, variant: TargetPlatformVariant.only(TargetPlatform.windows));

    testWidgets('a wait answered on the sheet folds its card at once and Now is read again', (tester) async {
      await pumpHome(tester, extra: [wait]);
      final base = server.nowCalls;
      await tester.tap(key('mc-card-answer'));
      await tester.pumpAndSettle();
      await tester.enterText(key('mc-answer-text'), 'built, works');
      await tester.tap(key('mc-answer-send'));
      await tester.pumpAndSettle();
      expect(picks.sends, ['built, works']);
      expect(key('mc-answer-sheet'), findsNothing);
      expect(find.textContaining('Answered: built, works'), findsOneWidget, reason: 'the card on Now folded, though the card itself was not the one answered');
      expect(server.nowCalls - base, greaterThanOrEqualTo(1));
      await leave(tester);
    }, variant: TargetPlatformVariant.only(TargetPlatform.windows));

    testWidgets('a question answered on its card: Now is read again within seconds', (tester) async {
      await pumpHome(tester, extra: [question]);
      final base = server.nowCalls;
      await tester.tap(key('mc-card-qopt-1'));
      await tester.pump();
      await _pastUndo(tester);
      expect(picks.questions, ['Alpha|s2|question:8']);
      await tester.pump(const Duration(seconds: 3));
      expect(server.nowCalls - base, greaterThanOrEqualTo(2), reason: 'the poll is an hour away: only the quick re-reads explain these');
      await leave(tester);
    }, variant: TargetPlatformVariant.only(TargetPlatform.windows));
  });

  group('McFeed', () {
    testWidgets('seenEpoch changes with an answer asked for after a refresh(show: true), never with a plain poll', (tester) async {
      final server = _Server()..cards = ['1'];
      final feed = server.feed(pollInterval: const Duration(hours: 1));
      addTearDown(feed.dispose);
      await feed.refresh();
      final e0 = feed.seenEpoch;
      await feed.refresh();
      expect(feed.seenEpoch, e0, reason: 'a poll is not a request to see the latest');
      final pending = feed.refresh(show: true);
      expect(feed.seenEpoch, e0, reason: 'not before the answer arrives');
      await pending;
      expect(feed.seenEpoch, e0 + 1);
      feed.showLatest();
      expect(feed.seenEpoch, e0 + 2);
    });

    testWidgets('hurry asks again every couple of seconds for a while, then stops', (tester) async {
      final server = _Server()..cards = ['1'];
      final feed = server.feed(pollInterval: const Duration(hours: 1));
      addTearDown(() {
        feed.active = false;
        feed.dispose();
      });
      feed.active = true;
      await tester.pump();
      final base = server.nowCalls;
      feed.hurry();
      await tester.pump();
      await tester.pump(const Duration(seconds: 7));
      expect(server.nowCalls - base, greaterThanOrEqualTo(4), reason: 'now, then every 2 s');
      await tester.pump(const Duration(seconds: 30));
      final settled = server.nowCalls;
      await tester.pump(const Duration(seconds: 30));
      expect(server.nowCalls, settled, reason: 'the window is over: back to the poll alone');
      feed.active = false; // its poll timer must not outlive the test
    });

    testWidgets('answerWentOut folds the card in the lifecycle, re-reads Now quickly, and judges it by later reads', (tester) async {
      final server = _Server()..cards = ['1', '2'];
      final feed = server.feed(pollInterval: const Duration(hours: 1));
      addTearDown(() {
        feed.active = false;
        feed.dispose();
      });
      await feed.refresh();
      final c1 = feed.now!.answerNow.first;
      expect(feed.lives.of(c1.id), isNull);
      feed.active = true;
      await tester.pump();
      final base = server.nowCalls;
      var told = 0;
      feed.addListener(() => told++);
      feed.answerWentOut(c1, shown: 'sqlite');
      expect(told, greaterThanOrEqualTo(1), reason: 'the cards are told at once');
      expect(feed.lives.of(c1.id)?.state, McLife.answered);
      expect(feed.lives.of(c1.id)?.shown, 'sqlite');
      expect(feed.wasAnswered(c1.id), isTrue);
      await tester.pump(const Duration(seconds: 5));
      expect(server.nowCalls - base, greaterThanOrEqualTo(2), reason: 'Now is read again within seconds, not at the next poll');
      expect(feed.lives.of(c1.id)?.state, McLife.answered, reason: 'still listed as it was said: no verdict');
      feed.active = false; // its timers must not outlive the test (and no re-read is in flight below)
      await tester.pump();
      server.cards = ['2']; // the server dropped it: taken
      await feed.refresh();
      expect(feed.lives.of(c1.id)?.dropped, isTrue);
      expect(feed.lives.of(c1.id)?.returned, isNot(true));
    });

    testWidgets('a feed that is not active does not hurry', (tester) async {
      final server = _Server()..cards = ['1'];
      final feed = server.feed(pollInterval: const Duration(hours: 1));
      addTearDown(feed.dispose);
      feed.hurry();
      await tester.pump(const Duration(seconds: 10));
      expect(server.nowCalls, 0);
    });
  });
}
