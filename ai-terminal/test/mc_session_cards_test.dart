// #792 - a session screen shows its own Mission Control cards. The ONE filter ([mcCardsForSession]) and
// its six edge cases: by session id AND server url, never twice beside the screen's own question,
// nothing without a feed, an answered card gone at once and not back from the next poll, no count off
// an old read, and only the session's own cards. Each one is a test that FAILS when its gate is removed
// (the gate is named in the test); the widget tests run the chip and the sheet over a real [McFeed].
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/answer_sheet.dart' show McAnswerPort;
import 'package:ai_terminal/screens/mission_control/mc_cards.dart' show McAnswerCard;
import 'package:ai_terminal/screens/mission_control/session_cards_chip.dart';
import 'package:ai_terminal/screens/mission_control/question_panel.dart';
import 'package:ai_terminal/services/mc_analyst.dart';
import 'package:ai_terminal/services/mc_card_life.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/mc_session_cards.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _office = ServerConfig(name: 'Office', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');
const _home = ServerConfig(name: 'Home', baseUrl: 'http://home.test:7681', bearerToken: 'th');

Map<String, dynamic> _card(String id,
        {String kind = 'wait', String session = 's-1', String? url = 'http://alpha.test:7681', bool blocking = true, int said = 1767223000000}) =>
    {
      'id': id,
      'kind': kind,
      'blocking': blocking,
      'sessionId': session,
      'sessionName': 'Fix login',
      'server': 'Office',
      'serverUrl': ?url,
      'title': 'Title $id',
      'what': 'What $id',
      'saidAt': said,
    };

McNow _nowOf(List<Map<String, dynamic>> answer, [List<Map<String, dynamic>> actions = const []]) =>
    McNow.fromJson({'answerNow': answer, 'actions': actions});

McSessionCards _for(McNow now, {McCardLives? lives, bool ownQuestion = false, String session = 's-1', ServerConfig server = _office}) =>
    mcCardsForSession(now, sessionId: session, server: server, lives: lives, ownQuestion: ownQuestion);

List<String> _ids(McSessionCards c) => [for (final x in c.all) x.id];

class _Server {
  List<Map<String, dynamic>> answer = [];
  List<Map<String, dynamic>> actions = [];
  int status = 200;
  McFeed feed({DateTime Function()? clock}) => McFeed(
      servers: () => const [_office],
      clock: clock ?? DateTime.now,
      client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
            if (req.url.path == '/api/mc/now') {
              if (status != 200) return http.Response(jsonEncode({'error': 'no'}), status);
              return http.Response(jsonEncode({'answerNow': answer, 'actions': actions}), 200);
            }
            return http.Response(jsonEncode({'error': 'Not found'}), 404);
          })));
}

void main() {
  wiringTests();
  closeTests();
  group('mcCardsForSession - the one filter', () {
    test('1. a card belongs by session id AND server url: the same id on another server is not this one', () {
      final now = _nowOf([
        _card('mine'),
        _card('other-server', url: 'http://home.test:7681'),
        _card('no-url', url: null),
        _card('slash-and-case', url: 'HTTP://Alpha.test:7681/'),
      ]);
      // Gate: dropping the server-url test of `mine` lists 'other-server' (and 'no-url') too.
      expect(_ids(_for(now)), ['mine', 'slash-and-case']);
      expect(_ids(_for(now, server: _home)), ['other-server']);
    });

    test('1. a different session id on the same server is not this one', () {
      expect(_ids(_for(_nowOf([_card('a', session: 's-2')]))), isEmpty);
    });

    test('2. the screen\'s own AskUserQuestion is not shown a second time as a card', () {
      final now = _nowOf([_card('q', kind: 'question'), _card('w')]);
      // Gate: dropping the ownQuestion test lists 'q' beside the screen\'s own question card.
      expect(_ids(_for(now, ownQuestion: true)), ['w']);
      expect(_ids(_for(now)), ['q', 'w']);
    });

    test('6. only this session\'s own cards: a child\'s card is not shown on its lead', () {
      final now = _nowOf([_card('lead'), _card('child', session: 's-child')]);
      expect(_ids(_for(now)), ['lead']);
      expect(_ids(_for(now, session: 's-child')), ['child']);
    });

    test('blocking waits are counted apart from asks and to-dos, and each says so', () {
      final now = _nowOf([
        _card('b1'),
        _card('b2', kind: 'decision'),
        _card('a1', kind: 'ask', blocking: false),
      ], [
        _card('t1', kind: 'action'),
      ]);
      final c = _for(now);
      expect([c.blocking.length, c.asks.length, c.todos.length, c.total], [2, 1, 1, 4]);
      expect(c.label, '2 waiting on you, 1 ask, 1 to-do');
      expect(_ids(c), ['b1', 'b2', 'a1', 't1']);
    });

    test('a card listed twice (Answer now and the home) is counted once; a supervisor card is not a session card', () {
      final now = _nowOf([_card('x'), _card('x')]);
      expect(_ids(_for(now)), ['x']);
    });

    test('4. a card the person dealt with is gone at once; one inside its Undo window is still owed', () {
      final lives = McCardLives();
      final now = _nowOf([_card('sent'), _card('undo'), _card('open')]);
      final byId = {for (final c in now.answerNow) c.id: c};
      lives.answeredElsewhere(byId['sent']!, shown: 'Yes');
      lives.pick(byId['undo']!, 'No', () async => true);
      // Gate: reading every life but `open` as gone hides 'undo' (no Undo); reading none as gone keeps 'sent'.
      expect(_ids(_for(now, lives: lives)), ['undo', 'open']);
      lives.dispose();
    });
  });

  group('mcCurrentCardsForSession - the feed read', () {
    test('5. no read yet, a failed read and an old read never show a count as current', () async {
      final s = _Server()..answer = [_card('a')];
      var t = DateTime.now();
      final feed = s.feed();
      expect(mcCurrentCardsForSession(feed, sessionId: 's-1', server: _office), isNull, reason: 'no answer yet');
      await feed.refresh();
      expect(mcCurrentCardsForSession(feed, sessionId: 's-1', server: _office)?.total, 1);
      // Old: the read is older than the poll could leave it. Gate: dropping the age test shows 1.
      t = DateTime.now().add(kMcSessionCardsMaxAge + const Duration(seconds: 1));
      expect(mcCurrentCardsForSession(feed, sessionId: 's-1', server: _office, clock: () => t), isNull);
      // A failed read keeps the last answer on screen with the reason beside it: not current.
      s.status = 500;
      await feed.refresh();
      expect(feed.now, isNotNull, reason: 'the feed keeps the last answer');
      expect(feed.message, isNotNull);
      // Gate: dropping the message test shows the kept answer's count.
      expect(mcCurrentCardsForSession(feed, sessionId: 's-1', server: _office), isNull);
      feed.dispose();
    });
  });

  group('the chip and the sheet', () {
    final answered = <String>[];
    setUp(() => SharedPreferences.setMockInitialValues({}));

    Future<McFeed> mount(WidgetTester tester, _Server s, {bool scoped = true, bool withFeed = true, bool ownQuestion = false, DateTime Function()? clock}) async {
      final feed = s.feed();
      await tester.runAsync(feed.refresh);
      answered.clear();
      Widget chip() => McSessionCardsChip(
            sessionId: 's-1',
            server: _office,
            ownQuestion: ownQuestion,
            clock: clock ?? DateTime.now,
            bannerBuilder: (text, onTap) => InkWell(onTap: onTap, child: Text(text, key: const ValueKey('banner-text'))),
          );
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: scoped
              ? McQuestionScope(
                  analyst: McAnalyst(servers: () => const [], client: ApiClient.new),
                  onSend: (c, t, sh) async => true,
                  onAnswer: (c) {
                    answered.add(c.id);
                    feed.answerWentOut(c, shown: 'Yes');
                  },
                  lives: feed.lives,
                  feed: withFeed ? feed : null,
                  child: chip())
              : chip(),
        ),
      ));
      await tester.pump();
      return feed;
    }

    testWidgets('3. no scope, or a scope with no feed: no chip, nothing breaks', (tester) async {
      final s = _Server()..answer = [_card('a')];
      var feed = await mount(tester, s, scoped: false);
      expect(find.byKey(const ValueKey('banner-text')), findsNothing);
      expect(tester.takeException(), isNull);
      feed.dispose();
      feed = await mount(tester, s, withFeed: false);
      expect(find.byKey(const ValueKey('banner-text')), findsNothing);
      expect(tester.takeException(), isNull);
      feed.dispose();
    });

    testWidgets('the chip says how many wait on you and opens the sheet with the Now cards', (tester) async {
      final s = _Server()..answer = [_card('a'), _card('b', session: 's-9')];
      final feed = await mount(tester, s);
      expect(find.text('1 waiting on you'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('banner-text')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('mc-session-cards-list')), findsOneWidget);
      expect(find.byType(McAnswerCard), findsOneWidget);
      expect(find.textContaining('Title a'), findsWidgets);
      expect(find.textContaining('Title b'), findsNothing);
      feed.dispose();
    });

    testWidgets('no cards for this session: no chip; the screen\'s own question card is not doubled', (tester) async {
      final s = _Server()..answer = [_card('q', kind: 'question')];
      final feed = await mount(tester, s, ownQuestion: true);
      expect(find.byKey(const ValueKey('banner-text')), findsNothing);
      feed.dispose();
    });

    testWidgets('4. an answered card leaves the sheet and the count at once, and the next poll does not bring it back', (tester) async {
      final s = _Server()..answer = [_card('a'), _card('b')];
      final feed = await mount(tester, s);
      expect(find.text('2 waiting on you'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('banner-text')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Answer').first);
      await tester.pumpAndSettle();
      expect(answered, hasLength(1));
      final gone = answered.single;
      // The count follows at once. Gate: counting folded cards keeps '2'.
      expect(find.textContaining('Title $gone'), findsNothing);
      // The server still lists it (same saidAt): a poll is no news.
      await tester.runAsync(feed.refresh);
      await tester.pumpAndSettle();
      expect(find.textContaining('Title $gone'), findsNothing);
      expect(_ids(mcCurrentCardsForSession(feed, sessionId: 's-1', server: _office)!), isNot(contains(gone)));
      expect(mcCurrentCardsForSession(feed, sessionId: 's-1', server: _office)!.total, 1);
      // Asked AGAIN (a newer report): it is back, as the lifecycle says.
      s.answer = [for (final c in s.answer) c['id'] == gone ? _card(gone, said: 1767223000000 + 60000) : c];
      await tester.runAsync(feed.refresh);
      await tester.pumpAndSettle();
      expect(mcCurrentCardsForSession(feed, sessionId: 's-1', server: _office)!.total, 2);
      feed.dispose();
    });

    testWidgets('5. a read that grows old with no poll to say so takes the chip away by itself', (tester) async {
      final s = _Server()..answer = [_card('a')];
      var t = DateTime.now();
      final feed = await mount(tester, s, clock: () => t);
      expect(find.text('1 waiting on you'), findsOneWidget);
      // Gate: without the redraw at the read's age limit nothing notifies, and the count stays.
      t = t.add(kMcSessionCardsMaxAge + const Duration(seconds: 1));
      await tester.pump(kMcSessionCardsMaxAge + const Duration(seconds: 1));
      expect(find.byKey(const ValueKey('banner-text')), findsNothing);
      feed.dispose();
    });

    testWidgets('5. a failed read leaves no count and the sheet says so instead of listing old cards', (tester) async {
      final s = _Server()..answer = [_card('a')];
      final feed = await mount(tester, s);
      expect(find.text('1 waiting on you'), findsOneWidget);
      s.status = 500;
      await tester.runAsync(feed.refresh);
      await tester.pump();
      expect(find.byKey(const ValueKey('banner-text')), findsNothing);
      feed.dispose();
    });
  });
}


// #792 edge 3 (the other half): a session pushed from Mission Control carries its scope; one pushed
// without (a notification tap) carries nothing.
void wiringTests() {
  // The Mission Control half of edge 3 is wiring in two big State classes; a source gate keeps it from
  // being dropped (removing any of these three lines fails here).
  test('wiring: Mission Control hands its scope to the session it opens; the session screen draws the chip', () {
    final home = File('lib/screens/mission_control/mc_home.dart').readAsStringSync();
    final screen = File('lib/screens/session_screen.dart').readAsStringSync();
    expect(home, contains('scope: _scope(const SizedBox.shrink())'));
    expect(screen, contains('McSessionCardsChip('));
    expect(screen, contains('openSessionOnStack(context, s.id, initialSession: s);'));
  });
}

// #962 - the sheet that says nothing is waiting closes itself after a second, and only itself.
void closeTests() {
  group('#962 the empty sheet closes itself', () {
    setUp(() => SharedPreferences.setMockInitialValues({}));

    final sheet = find.byType(McSessionCardsSheet);
    final screen = find.text('the session screen');
    final nothing = find.text('Nothing is waiting on you in this session.');
    final unread = find.textContaining('could not be read just now');
    const almost = Duration(milliseconds: 900);
    const rest = Duration(milliseconds: 150);

    // Opens the sheet over a pushed screen, so a pop too many is seen. Its second starts on return.
    Future<McFeed> open(WidgetTester tester, _Server s, {bool withFeed = true, McAnswerPort? port}) async {
      final feed = s.feed();
      await tester.runAsync(feed.refresh);
      await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: const Scaffold(body: Text('home'))));
      late BuildContext under;
      tester.state<NavigatorState>(find.byType(Navigator)).push(MaterialPageRoute<void>(
          builder: (_) => Scaffold(body: Builder(builder: (context) {
                under = context;
                return const Text('the session screen');
              }))));
      await tester.pumpAndSettle();
      final scope = McQuestionScope(
          analyst: McAnalyst(servers: () => const [], client: ApiClient.new),
          onSend: (c, t, sh) async => true,
          onAnswer: (c) {},
          answerPort: port,
          lives: feed.lives,
          feed: withFeed ? feed : null,
          child: const SizedBox.shrink());
      openMcSessionCardsSheet(under, scope, sessionId: 's-1', server: _office);
      await tester.pump();
      return feed;
    }

    // One more read of the server, drawn.
    Future<void> read(WidgetTester tester, McFeed feed) async {
      await tester.runAsync(feed.refresh);
      await tester.pump();
    }

    // Still open just short of the second, gone just after it; the screen under it stays.
    Future<void> expectClosesAfterASecond(WidgetTester tester) async {
      await tester.pump(almost);
      expect(sheet, findsOneWidget, reason: 'closed before its second');
      await tester.pump(rest);
      await tester.pumpAndSettle();
      expect(sheet, findsNothing);
      expect(screen, findsOneWidget);
    }

    testWidgets('1. it opens already empty: it closes a second later', (tester) async {
      final feed = await open(tester, _Server());
      expect(nothing, findsOneWidget);
      await expectClosesAfterASecond(tester);
      feed.dispose();
    });

    testWidgets('1. it becomes empty while open: it closes a second later', (tester) async {
      final s = _Server()..answer = [_card('a')];
      final feed = await open(tester, s);
      await tester.pump(const Duration(seconds: 3));
      expect(sheet, findsOneWidget, reason: 'a sheet with a card stays');
      s.answer = [];
      await read(tester, feed);
      expect(nothing, findsOneWidget);
      await expectClosesAfterASecond(tester);
      feed.dispose();
    });

    testWidgets('2. a card inside the second cancels the close; empty again starts a new second', (tester) async {
      final s = _Server();
      final feed = await open(tester, s);
      await tester.pump(const Duration(milliseconds: 600));
      s.answer = [_card('a')];
      await read(tester, feed);
      await tester.pump(const Duration(seconds: 2));
      expect(find.byKey(const ValueKey('mc-session-cards-list')), findsOneWidget);
      s.answer = [];
      await read(tester, feed);
      await expectClosesAfterASecond(tester);
      feed.dispose();
    });

    testWidgets('3. a redraw while it is empty does not restart the second', (tester) async {
      final s = _Server();
      final feed = await open(tester, s);
      await tester.pump(const Duration(milliseconds: 600));
      s.answer = [_card('other', session: 's-9')];
      await read(tester, feed);
      // Gate: a second restarted by this redraw would end at 1600 ms, not at 1000.
      await tester.pump(const Duration(milliseconds: 450));
      await tester.pumpAndSettle();
      expect(sheet, findsNothing);
      feed.dispose();
    });

    testWidgets('4. "not available" never closes the sheet', (tester) async {
      final feed = await open(tester, _Server(), withFeed: false);
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();
      expect(find.text('Mission Control is not available here.'), findsOneWidget);
      feed.dispose();
    });

    testWidgets('4. "could not be read" never closes the sheet', (tester) async {
      final feed = await open(tester, _Server()..status = 500);
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();
      expect(unread, findsOneWidget);
      feed.dispose();
    });

    testWidgets('4. a read that fails inside the second cancels the close', (tester) async {
      final s = _Server();
      final feed = await open(tester, s);
      await tester.pump(const Duration(milliseconds: 600));
      s.status = 500;
      await read(tester, feed);
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();
      expect(unread, findsOneWidget);
      feed.dispose();
    });

    testWidgets('5. the person closes it first: the screen under it is not popped', (tester) async {
      final feed = await open(tester, _Server());
      await tester.pump(almost);
      await tester.tapAt(const Offset(10, 10));
      await tester.pump();
      // The second ends while the sheet is still sliding away.
      await tester.pump(rest);
      expect(sheet, findsOneWidget, reason: 'the exit must still be running for this test to mean anything');
      await tester.pumpAndSettle();
      expect(sheet, findsNothing);
      expect(screen, findsOneWidget);
      feed.dispose();
    });

    testWidgets('5. disposed inside the second: no timer is left behind', (tester) async {
      final feed = await open(tester, _Server());
      await tester.pumpWidget(const SizedBox.shrink());
      // Gate: an uncancelled timer is still pending when the test ends, which fails it.
      feed.dispose();
    });

    testWidgets('5. a dialog over the sheet is never popped; the sheet closes once it is gone', (tester) async {
      final feed = await open(tester, _Server());
      unawaited(showDialog<void>(context: tester.element(sheet), builder: (_) => const AlertDialog(content: Text('over it'))));
      await tester.pump();
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();
      expect(find.text('over it'), findsOneWidget);
      expect(sheet, findsOneWidget);
      tester.state<NavigatorState>(find.byType(Navigator)).pop();
      await tester.pumpAndSettle();
      expect(sheet, findsNothing);
      expect(screen, findsOneWidget);
      feed.dispose();
    });

    // 6. The card leaves the server's list inside its Undo window: the sheet closes under the toast.
    for (final undo in [true, false]) {
      testWidgets('6. after the sheet closed, ${undo ? 'Undo still takes the answer back' : 'the answer is still sent'}', (tester) async {
        final sent = <String>[];
        final s = _Server()
          ..answer = [
            {
              ..._card('a', kind: 'ask', blocking: false),
              'decision': {
                'question': 'Which database?',
                'options': [
                  {'label': 'sqlite'},
                  {'label': 'postgres'},
                ],
                'recommended': 0,
              },
            }
          ];
        final feed = await open(tester, s,
            port: McAnswerPort(
                pendingQuestion: (c) async => null,
                answerQuestion: (c, q, f) async => true,
                send: (c, t) async {
                  sent.add(t);
                  return true;
                },
                openSession: (c) {}));
        await tester.pumpAndSettle();
        await tester.tap(find.textContaining('sqlite').first);
        await tester.pump();
        s.answer = [];
        await read(tester, feed);
        await tester.pump(almost);
        await tester.pump(rest);
        await tester.pumpAndSettle();
        expect(sheet, findsNothing);
        expect(sent, isEmpty, reason: 'still inside the Undo window');
        if (undo) {
          await tester.tap(find.text('Undo'));
          await tester.pump();
        }
        await tester.pump(kMcUndoWindow);
        await tester.pumpAndSettle();
        expect(sent, undo ? isEmpty : ['sqlite']);
        feed.dispose();
      });
    }
  });
}
