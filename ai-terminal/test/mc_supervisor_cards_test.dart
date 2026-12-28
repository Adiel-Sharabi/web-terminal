// #729 - the supervisor's recommendation cards and escalated cases on Now: which of them wait on the
// person, the wire of every answer, a refusal's plain words, and the one card lifecycle (#718).
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/api/supervisor_models.dart';
import 'package:ai_terminal/screens/mission_control/home_view.dart';
import 'package:ai_terminal/widgets/request_facts.dart';
import 'package:ai_terminal/services/mc_card_life.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/mc_hold.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/util/supervisor_cards.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

int get _now => DateTime.now().millisecondsSinceEpoch;

Map<String, dynamic> _proposal({String id = 'k1', String cls = 'wake', Object? decision, int? laterUntil}) => {
      'id': id,
      'cls': cls,
      'sessionId': 's-1',
      'server': 'Alpha',
      'name': 'Build',
      'text': 'CI is green now',
      'why': 'Waking is set to ask first.',
      'at': _now - 60000,
      'decision': decision,
      'laterUntil': laterUntil,
      'title': 'Wake it with a fact',
      'does': 'Approve types the supervisor\'s message into "Build" on Alpha.',
      'target': {
        'headline': 'Waiting on CI',
        'items': [
          {'ref': '#9', 'title': 'Fix CI', 'state': 'in-progress'},
        ],
      },
    };

Map<String, dynamic> _case({String id = 'c1', String rule = 'R2', bool auto = false, bool checking = false, int? laterUntil, String kind = 'question'}) => {
      'id': id,
      'rule': rule,
      'sessionId': 's-2',
      'server': 'Alpha',
      'name': 'Docs',
      'line': 'idle for two hours on an external wait',
      'openedAt': _now - 7200000,
      'escalated': {'question': 'Which branch should it use?', 'at': _now - 120000, 'auto': auto},
      'resolvedAt': null,
      'laterUntil': laterUntil,
      'owner': {
        'kind': kind,
        'title': kind == 'question' ? 'The supervisor asks' : 'The session is stuck',
        'ask': kind == 'question' ? 'Which branch should it use?' : 'Open the session and decide.',
        'whyYou': 'The supervisor could not settle this within your rules, so it asks you.',
        'checking': checking,
      },
    };

Map<String, dynamic> _state({List<Map<String, dynamic>> cards = const [], List<Map<String, dynamic>> cases = const [], String role = 'authority', bool enabled = true}) => {
      'role': role,
      'enabled': enabled,
      'now': _now,
      'cards': cards,
      'cases': cases,
    };

SupervisorState _parsed(Map<String, dynamic> j) => SupervisorState.fromJson(j, receivedAt: DateTime.now())!;

class _Server {
  List<Map<String, dynamic>> cards = [_proposal()];
  List<Map<String, dynamic>> cases = [];
  int stateReads = 0;

  /// What the server was asked, `path body`.
  final posts = <(String, Map<String, dynamic>)>[];

  /// Null: every answer is taken. Else the refusal returned with a 409.
  String? refuse;

  /// The answer to a decision that went out but was not confirmed.
  bool uncertain = false;

  /// A decision or action other than `later` takes the card away, as the real server does.
  bool keepDecided = false;

  McFeed feed({McCardLives? lives}) => McFeed(
        servers: () => const [_a],
        lives: lives,
        client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
          final path = req.url.path;
          if (path == '/api/mc/now') {
            return http.Response(jsonEncode({'answerNow': const [], 'actions': const [], 'todo': const []}), 200);
          }
          if (path == '/api/mc/home') {
            return http.Response(jsonEncode({'order': const [], 'projects': const [], 'now': {'rows': const [], 'counts': {'owed': 0}}}), 200);
          }
          if (path == '/api/supervisor/state') {
            stateReads++;
            return http.Response(jsonEncode(_state(cards: cards, cases: cases)), 200);
          }
          if (path.startsWith('/api/supervisor/cards/') || path.startsWith('/api/supervisor/cases/')) {
            final body = jsonDecode(req.body) as Map<String, dynamic>;
            posts.add((path, body));
            if (refuse != null) return http.Response(jsonEncode({'refused': 'draft', 'reason': refuse}), 409);
            final id = path.split('/').last;
            final later = body['decision'] == 'later' || body['action'] == 'later';
            if (!keepDecided) {
              cards = [for (final c in cards) if (later || c['id'] != id) c];
              cases = [for (final c in cases) if (later || c['id'] != id) c];
              if (later) {
                cards = [for (final c in cards) c['id'] == id ? {...c, 'laterUntil': _now + 3600000} : c];
                cases = [for (final c in cases) c['id'] == id ? {...c, 'laterUntil': _now + 3600000} : c];
              }
            }
            return http.Response(jsonEncode(uncertain ? {'delivered': false, 'uncertain': true} : {'ok': true}), 200);
          }
          return http.Response(jsonEncode({'error': 'Not found'}), 404);
        })),
      );
}

Finder _k(String key) => find.byKey(ValueKey(key));

Future<void> _pump(WidgetTester tester, McFeed feed) async {
  tester.view.physicalSize = const Size(1000, 4000);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(MaterialApp(
    theme: AppTheme.dark,
    home: Scaffold(
      body: McHomeView(
        feed: feed,
        onAnswer: (_) {},
        onOpenSession: (_) {},
        onOpenEffort: (_) {},
        onOpenSubject: (_) {},
        onOpenLine: (_) {},
        onStartWork: (_, _) {},
      ),
    ),
  ));
  await feed.refresh();
  await tester.pump();
}

/// Past the Undo window and its send, then what the send's own re-read brought.
Future<void> _afterUndo(WidgetTester tester) async {
  await tester.pump(kMcUndoWindow + const Duration(milliseconds: 100));
  for (var i = 0; i < 5; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('which of them wait on the person', () {
    test('pending cards and escalated cases, oldest first', () {
      final cards = supervisorCardsOf(_parsed(_state(cards: [_proposal()], cases: [_case()])));
      expect(cards.map((c) => c.id), ['sup-case:c1', 'sup-card:k1'], reason: 'the case was escalated first');
      expect(cards.map((c) => c.kind), ['supervisor-case', 'supervisor-card']);
      expect(cards.every((c) => c.isSupervisor && isSupervisorCardId(c.id)), isTrue);
    });

    test('#784: the title ends with the session\'s name, and with nothing when the card has none', () {
      List<String> titles(Object? name) => [
            for (final c in supervisorCardsOf(_parsed(_state(
              cards: [{..._proposal(), 'sessionId': null, 'name': name}],
              cases: [{..._case(), 'name': name}],
            )))) c.title!,
          ];
      expect(titles('Build'), ['The supervisor asks · Build', 'The supervisor proposes: Wake it with a fact · Build']);
      for (final none in [null, '']) {
        expect(titles(none), ['The supervisor asks', 'The supervisor proposes: Wake it with a fact']);
      }
    });

    test('a decided, a put off, a still-checked and a not-escalated one are not', () {
      final state = _state(cards: [
        _proposal(id: 'decided', decision: 'approve'),
        _proposal(id: 'later', laterUntil: _now + 3600000),
        _proposal(id: 'back', laterUntil: _now - 1000),
      ], cases: [
        _case(id: 'checking', checking: true),
        _case(id: 'later', laterUntil: _now + 3600000),
        {..._case(id: 'open'), 'escalated': null, 'owner': null},
        {..._case(id: 'closed'), 'resolvedAt': _now},
      ]);
      expect(supervisorCardsOf(_parsed(state)).map((c) => c.id), ['sup-card:back']);
    });

    test('a case the rules raised about a session Now already waits on is that wait itself', () {
      final state = _parsed(_state(cases: [_case(rule: 'R4', auto: true)]));
      expect(supervisorCardsOf(state, home: [const McCard(id: 'x', sessionId: 's-2')]), isEmpty);
      expect(supervisorCardsOf(state, home: const []), hasLength(1));
      expect(supervisorCardsOf(_parsed(_state(cases: [_case()])), home: [const McCard(id: 'x', sessionId: 's-2')]), hasLength(1),
          reason: 'the supervisor\'s own question is another wait');
    });

    test('a server that is not the authority, or has it switched off, has none', () {
      expect(supervisorCardsOf(null), isEmpty);
      expect(supervisorCardsOf(_parsed(_state(cards: [_proposal()], role: 'peer'))), isEmpty);
      expect(supervisorCardsOf(_parsed(_state(cards: [_proposal()], enabled: false))), isEmpty);
    });
  });

  // #763 - a request (the server's `request` on the card) was drawn as one more proposal of the supervisor, and missed.
  group('a request that waits for the person', () {
    Map<String, dynamic> request({String id = 'r1', String cls = 'start', String? sessionId, List<String> decisions = const ['approve', 'later', 'dismiss']}) => {
          ..._proposal(id: id, cls: cls),
          'sessionId': sessionId,
          'name': null,
          'at': _now,
          'why': 'Asked by credential "client:duet-bridge". Nothing starts unless you approve.',
          'request': {
            'ask': 'start',
            'title': 'Claude from Duet asks to start a new session',
            'facts': [
              {'label': 'Machine', 'value': 'Alpha'},
              {'label': 'Project', 'value': 'Widgets'},
              {'label': 'Task', 'value': 'Fix the login page'},
            ],
            'note': 'It starts with claude, with no approval per command.',
            'decisions': decisions,
            'expiresAt': _now + 42 * 60000 + 30000,
          },
        };

    testWidgets('it comes before everything, says who asks for what and until when, and never "the supervisor"', (tester) async {
      final server = _Server()..cards = [_proposal(), request()];
      final feed = server.feed();
      addTearDown(feed.dispose);
      await _pump(tester, feed);
      expect(feed.home!.cardsInOrder.map((c) => c.id), ['sup-card:r1', 'sup-card:k1'], reason: 'the proposal is the older one');
      final card = _k('sup-card-sup-card:r1');
      Finder on(Finder f) => find.descendant(of: card, matching: f);
      for (final words in ['Waiting for your approval', 'Claude from Duet asks to start a new session', 'Alpha', 'Widgets', 'Fix the login page', 'Expires in 42 min']) {
        expect(on(find.text(words)), findsOneWidget, reason: words);
      }
      expect(on(find.textContaining('supervisor')), findsNothing);
      expect(on(_k('sup-edit')), findsNothing, reason: 'the server takes no edited start');
      expect(on(_k('sup-more')), findsNothing);
      expect(find.text('The supervisor proposes: Wake it with a fact'), findsOneWidget, reason: 'its own proposals stay as they were');
    });

    // #763: a start request can carry full instructions. Their start shows, and all of it opens before Approve.
    testWidgets('a long task shows its start, and a tap opens every word of it in place', (tester) async {
      final task = '1. Update the first machine.\n${'2. Check the next one and say what you saw. ' * 40}\nTHE END';
      final long = request();
      ((long['request'] as Map)['facts'] as List)[2] = {'label': 'Task', 'value': task};
      final server = _Server()..cards = [long];
      final feed = server.feed();
      addTearDown(feed.dispose);
      await _pump(tester, feed);
      final more = _k('req-fact-more-Task');
      expect(find.text('Read all of it (${task.length} characters)'), findsOneWidget);
      expect(find.textContaining('1. Update the first machine.'), findsOneWidget);
      expect(find.textContaining('THE END'), findsNothing);
      await tester.ensureVisible(more);
      await tester.tap(more);
      await tester.pump();
      expect(find.text(task), findsOneWidget);
      expect(_k('sup-approve'), findsOneWidget);
      await tester.pump(const Duration(seconds: 1)); // the card grows over a moment, clipped meanwhile
      await tester.ensureVisible(more);
      await tester.pump();
      await tester.tap(more);
      await tester.pump();
      expect(find.textContaining('THE END'), findsNothing);
    });

    test('only a long detail is folded', () {
      expect(mcFactStart('Fix the login page'), isNull);
      expect(mcFactStart('x' * 500), isNull);
      expect(mcFactStart('x' * 501), '${'x' * 280}...');
      expect(mcFactStart(List.filled(11, 'a').join('\n')), '${List.filled(6, 'a').join('\n')}...');
    });

    testWidgets('Approve and Dismiss send what they always sent; a message can be edited', (tester) async {
      final server = _Server()
        ..cards = [request(), request(id: 'r2'), request(id: 'r3', cls: 'message', sessionId: 's-1', decisions: const ['approve', 'send', 'later', 'dismiss'])];
      final feed = server.feed();
      addTearDown(feed.dispose);
      await _pump(tester, feed);
      Finder on(String id, String key) => find.descendant(of: _k('sup-card-sup-card:$id'), matching: _k(key));
      expect(on('r3', 'sup-edit'), findsOneWidget);
      await tester.tap(on('r1', 'sup-approve'));
      await _afterUndo(tester);
      await tester.tap(on('r2', 'sup-dismiss'));
      await _afterUndo(tester);
      expect({for (final p in server.posts) p.$1: p.$2}, {
        '/api/supervisor/cards/r1': {'decision': 'approve'},
        '/api/supervisor/cards/r2': {'decision': 'dismiss'},
      });
      await tester.pumpWidget(const SizedBox());
    });

    // #763 - one Approve is enough: what the server says of an approved close replaces the folded "Answered".
    testWidgets('an approved close says it is closing; one that something stops asks once more, with that reason', (tester) async {
      Map<String, dynamic> close(Map<String, dynamic> extra, {int? at}) {
        final card = request(id: 'r1', cls: 'close-request', sessionId: 's-1');
        return {...card, 'at': ?at, 'request': {...card['request'] as Map<String, dynamic>, 'title': 'Claude from Duet asks to close "Build"', ...extra}};
      }

      final first = close(const {});
      final server = _Server()
        ..keepDecided = true
        ..cards = [first];
      final feed = server.feed();
      addTearDown(feed.dispose);
      await _pump(tester, feed);
      expect(feed.home!.requests.single.isOpenRequest, isTrue);
      await tester.tap(_k('sup-approve'));
      server.cards = [
        close(const {'state': 'closing', 'said': 'Approved. It closes by itself.', 'decisions': ['dismiss'], 'expiresAt': null}, at: first['at'] as int),
      ];
      await _afterUndo(tester);
      await feed.refresh(show: true);
      await tester.pumpAndSettle();
      expect(find.text('Approved, closing'), findsOneWidget);
      expect(find.text('Approved. It closes by itself.'), findsOneWidget);
      expect(_k('sup-approve'), findsNothing);
      expect(find.text('Keep it open'), findsOneWidget);
      expect(feed.home!.requests.single.isOpenRequest, isFalse);

      final stoppedAt = (first['at'] as int) + 5000;
      server.cards = [
        close({'state': 'stopped', 'said': 'Not closed: there is unsent text in its box.', 'anyway': stoppedAt}, at: stoppedAt),
      ];
      await feed.refresh(show: true);
      await tester.pumpAndSettle();
      expect(find.text('Not closed yet'), findsOneWidget);
      expect(find.text('Not closed: there is unsent text in its box.'), findsOneWidget);
      await tester.tap(find.text('Close anyway'));
      await _afterUndo(tester);
      expect(server.posts.map((p) => p.$2), [
        {'decision': 'approve'},
        {'decision': 'approve', 'anyway': stoppedAt},
      ]);
      await tester.pumpWidget(const SizedBox());
    });

    // #763 - the same for a message: an approved one waits for its session by itself, and comes back only with a reason.
    testWidgets('an approved message leaves the cards for the waiting line; one that came back is a card again with a new try', (tester) async {
      Map<String, dynamic> message(Map<String, dynamic> extra, {int? at}) {
        final card = request(id: 'r1', cls: 'message', sessionId: 's-1');
        return {...card, 'at': ?at, 'request': {...card['request'] as Map<String, dynamic>, 'title': 'Claude from Duet asks to send a message to "Build"', ...extra}};
      }

      const waits = 'Approved. It is sent by itself as soon as the session can take it. Now it is working.';
      final first = message(const {});
      final server = _Server()
        ..keepDecided = true
        ..cards = [first];
      final feed = server.feed();
      addTearDown(feed.dispose);
      await _pump(tester, feed);
      await tester.tap(_k('sup-approve'));
      server.cards = [
        message(const {'state': 'sending', 'said': waits, 'decisions': ['dismiss'], 'expiresAt': null}, at: first['at'] as int),
      ];
      await _afterUndo(tester);
      await feed.refresh(show: true);
      await tester.pumpAndSettle();
      expect(_k('sup-approve'), findsNothing);
      expect(feed.home!.requests, isEmpty, reason: '#1023: nothing to answer, so no card and no count');
      expect(find.text('1 message waiting to be delivered'), findsOneWidget);
      await tester.tap(_k('mc-sends-line'));
      await tester.pumpAndSettle();
      expect(find.text(waits), findsOneWidget);
      expect(find.text('Do not send it'), findsOneWidget);

      final backAt = (first['at'] as int) + 5000;
      server.cards = [
        message({'state': 'unsent', 'said': 'Not sent: for an hour the session could not take it (it is working).'}, at: backAt),
      ];
      await feed.refresh(show: true);
      await tester.pumpAndSettle();
      expect(find.text('Not sent yet'), findsOneWidget);
      expect(find.text('Dismiss'), findsOneWidget);
      await tester.tap(find.text('Try again'));
      await _afterUndo(tester);
      expect(server.posts.map((p) => p.$2), [
        {'decision': 'approve'},
        {'decision': 'approve'},
      ]);
      await tester.pumpWidget(const SizedBox());
    });

    test('a tap about no session finds the request that hangs on none', () async {
      final server = _Server()..cards = [_proposal(), request(id: 'r3', sessionId: 's-1'), request()];
      final feed = server.feed();
      addTearDown(feed.dispose);
      await feed.refresh();
      expect(feed.cardForSession('')!.id, 'sup-card:r1');
      expect(feed.cardForSession('s-1')!.id, 'sup-card:r3', reason: 'the request comes before the supervisor\'s card of the same session');
      server.cards = [_proposal()];
      await feed.refresh(show: true);
      expect(feed.cardForSession(''), isNull);
    });

    test('a card an older server sends without the field is drawn as it was', () {
      final card = supervisorCardsOf(_parsed(_state(cards: [_proposal(cls: 'start')]))).single;
      expect(card.isRequest, isFalse);
      expect(card.title, startsWith('The supervisor proposes'));
    });
  });

  test('a card gone from the answer is gone, never "not heard from", even when its machine is silent', () {
    final card = supervisorCardsOf(_parsed(_state(cards: [_proposal()]))).single;
    McHome home(List<McCard> cards, {bool silent = false}) => McHome(
        servers: [McServerState('Alpha', !silent)], supervisor: cards);
    final hold = McHold<McHome>(cards: (h) => h.allCards, silent: (h) => h.silent, answered: (_) => false);
    hold.take(home([card]), 0);
    hold.take(home(const [], silent: true), 0);
    expect(hold.held(card).state, McHeldState.gone);
  });

  group('on Now', () {
    testWidgets('a card says what it proposes, what Approve does and why; the counts include it', (tester) async {
      final server = _Server();
      final feed = server.feed();
      addTearDown(feed.dispose);
      await _pump(tester, feed);
      expect(find.text('The supervisor proposes: Wake it with a fact'), findsOneWidget);
      expect(find.text('Approve types the supervisor\'s message into "Build" on Alpha.'), findsOneWidget);
      expect(find.text('Why you are asked: Waking is set to ask first.'), findsOneWidget);
      expect(find.text('1 waiting on you'), findsOneWidget);
    });

    testWidgets('Approve can be taken back; after the window it is sent, and the card is Answered', (tester) async {
      final server = _Server();
      final feed = server.feed();
      addTearDown(feed.dispose);
      await _pump(tester, feed);
      await tester.tap(_k('sup-approve'));
      await tester.pump();
      expect(find.textContaining('Answering: Approved'), findsOneWidget);
      await tester.tap(_k('mc-card-undo'));
      await tester.pump(kMcUndoWindow * 2);
      expect(server.posts, isEmpty);
      expect(_k('sup-approve'), findsOneWidget);

      await tester.tap(_k('sup-approve'));
      await _afterUndo(tester);
      expect(server.posts.single.$1, '/api/supervisor/cards/k1');
      expect(server.posts.single.$2, {'decision': 'approve'});
      expect(find.textContaining('Answered: Approved'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a refusal says the server\'s plain words and opens the card again', (tester) async {
      final server = _Server()..refuse = 'That session has unsent text in its box.';
      final feed = server.feed();
      addTearDown(feed.dispose);
      await _pump(tester, feed);
      await tester.tap(_k('sup-approve'));
      await _afterUndo(tester);
      // #763 - in passing, and on the card, which only coming back read as a button that does nothing.
      final why = find.text('Not approved: That session has unsent text in its box.');
      expect(find.descendant(of: _k('sup-card-sup-card:k1'), matching: why), findsOneWidget);
      expect(why, findsNWidgets(2));
      expect(_k('sup-approve'), findsOneWidget);
      server.refuse = null;
      await tester.tap(_k('sup-approve'));
      await _afterUndo(tester);
      expect(find.descendant(of: _k('sup-card-sup-card:k1'), matching: why), findsNothing);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('Dismiss, Later, Edit then send and Tell the supervisor each send their decision', (tester) async {
      final server = _Server();
      server.cards = [_proposal(), _proposal(id: 'k2'), _proposal(id: 'k3'), _proposal(id: 'k4')];
      final feed = server.feed();
      addTearDown(feed.dispose);
      await _pump(tester, feed);
      Finder on(String id, String key) => find.descendant(of: _k('sup-card-sup-card:$id'), matching: _k(key));

      await tester.tap(on('k1', 'sup-dismiss'));
      await _afterUndo(tester);

      await tester.tap(on('k2', 'sup-later'));
      await tester.pumpAndSettle();
      await tester.tap(_k('sup-later-2'));
      await tester.pumpAndSettle();
      expect(find.textContaining('Later: hidden for 2 hours'), findsOneWidget);

      await tester.tap(on('k3', 'sup-edit'));
      await tester.pumpAndSettle();
      await tester.enterText(_k('sup-dialog-text'), 'use main');
      await tester.pump();
      await tester.tap(_k('sup-dialog-send'));
      await tester.pumpAndSettle();

      await tester.tap(on('k4', 'sup-more'));
      await tester.pumpAndSettle();
      await tester.tap(_k('sup-tell'));
      await tester.pumpAndSettle();
      await tester.tap(_k('sup-dialog-check'));
      await tester.pump();
      await tester.tap(_k('sup-dialog-send'));
      await tester.pumpAndSettle();

      expect({for (final p in server.posts) p.$1.split('/').last: p.$2}, {
        'k1': {'decision': 'dismiss'},
        'k2': {'decision': 'later', 'hours': 2},
        'k3': {'decision': 'send', 'text': 'use main'},
        'k4': {'decision': 'tell', 'dontAsk': true},
      });
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a case shows its question and is answered there, or closed as nothing needed', (tester) async {
      final server = _Server()
        ..cards = []
        ..cases = [_case(), _case(id: 'c2', kind: 'stuck')];
      final feed = server.feed();
      addTearDown(feed.dispose);
      await _pump(tester, feed);
      expect(find.text('Which branch should it use?'), findsWidgets);
      expect(find.text('Stuck: The session is stuck'), findsOneWidget);
      expect(find.text('What it saw: idle for two hours on an external wait'), findsOneWidget);
      Finder on(String id, String key) => find.descendant(of: _k('sup-card-sup-case:$id'), matching: _k(key));

      await tester.enterText(on('c1', 'sup-reply'), 'use main');
      await tester.tap(on('c1', 'sup-reply-send'));
      await tester.pumpAndSettle();
      await tester.tap(on('c2', 'sup-resolve'));
      await _afterUndo(tester);

      expect(server.posts.map((p) => [p.$1, p.$2]).toList(), [
        ['/api/supervisor/cases/c1', {'action': 'write', 'text': 'use main'}],
        ['/api/supervisor/cases/c2', {'action': 'resolve', 'how': 'the owner: nothing needed'}],
      ]);
      expect(find.textContaining('Answered: Sent to Docs'), findsOneWidget);
      expect(find.textContaining('Answered: Nothing needed'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('a case reply box keeps its words when the list is built again (#1028)', (tester) async {
      final server = _Server()
        ..cards = []
        ..cases = [_case()];
      final feed = server.feed();
      addTearDown(feed.dispose);
      await _pump(tester, feed);
      Finder box() => find.descendant(of: _k('sup-card-sup-case:c1'), matching: _k('sup-reply'));
      await tester.enterText(box(), 'half typed');
      await tester.pumpWidget(const SizedBox());
      await _pump(tester, feed);
      expect(tester.widget<TextField>(box()).controller!.text, 'half typed');
      expect(server.posts, isEmpty);
      await tester.pumpWidget(const SizedBox());
    });
  });

  test('the session\'s "not taken" report, about words this app typed, leaves an answered supervisor card alone', () async {
    final server = _Server()..keepDecided = true;
    final lives = McCardLives(log: (_, _, _, _) {});
    final feed = server.feed(lives: lives);
    addTearDown(feed.dispose);
    await feed.refresh();
    final card = feed.home!.allCards.single;
    await lives.deliver(card, 'Dismissed', () async {
      await feed.decideSupervisorCard(card, decision: 'dismiss');
      return true;
    });
    expect(lives.of(card.id)!.state, McLife.answered);
    lives.notTakenBy(null, 's-1');
    expect(lives.of(card.id)!.state, McLife.answered);
    expect(lives.of(card.id)!.reason, isNull);
  });

  testWidgets('a refused "Edit, then send" offers the same words again', (tester) async {
    final server = _Server()..refuse = 'That session is busy.';
    final feed = server.feed();
    addTearDown(feed.dispose);
    await _pump(tester, feed);
    await tester.tap(_k('sup-edit'));
    await tester.pumpAndSettle();
    await tester.enterText(_k('sup-dialog-text'), 'use main, not the branch');
    await tester.pump();
    await tester.tap(_k('sup-dialog-send'));
    await tester.pumpAndSettle();
    expect(find.text('Not sent: That session is busy.'), findsWidgets);
    server.refuse = null;
    await tester.tap(_k('sup-edit'));
    await tester.pumpAndSettle();
    expect(tester.widget<TextField>(_k('sup-dialog-text')).controller!.text, 'use main, not the branch');
    await tester.tap(_k('sup-dialog-send'));
    await tester.pumpAndSettle();
    expect(server.posts.last.$2, {'decision': 'send', 'text': 'use main, not the branch'});
    expect(feed.supervisorDrafts, isEmpty);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('an answer that was not confirmed says so, on its row too', (tester) async {
    final server = _Server()..uncertain = true;
    final feed = server.feed();
    addTearDown(feed.dispose);
    await _pump(tester, feed);
    await tester.tap(_k('sup-approve'));
    await _afterUndo(tester);
    expect(find.textContaining('Not confirmed: no answer came back'), findsOneWidget);
    expect(find.textContaining('Answered: Approved (not confirmed)'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  test('a new authority never shows the old one\'s cards, even when its first home read failed', () async {
    const b = ServerConfig(name: 'Beta', baseUrl: 'http://beta.test:7681', bearerToken: 'tb');
    var moved = false, homeFails = false;
    final feed = McFeed(
      servers: () => const [_a, b],
      client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
        final alpha = sv.baseUrl == _a.baseUrl;
        if (alpha == moved) throw http.ClientException('down');
        final path = req.url.path;
        if (path == '/api/mc/now') return http.Response(jsonEncode({'answerNow': const [], 'actions': const [], 'todo': const []}), 200);
        if (path == '/api/mc/home') {
          if (homeFails) return http.Response('{}', 500);
          return http.Response(jsonEncode({'order': const [], 'projects': const []}), 200);
        }
        if (path == '/api/supervisor/state') return http.Response(jsonEncode(_state(cards: [_proposal(id: alpha ? 'k1' : 'k9')])), 200);
        return http.Response(jsonEncode({'error': 'Not found'}), 404);
      })),
    );
    addTearDown(feed.dispose);
    await feed.refresh();
    expect(feed.home!.allCards.map((c) => c.id), ['sup-card:k1']);
    moved = true;
    homeFails = true;
    await feed.refresh();
    homeFails = false;
    await feed.refresh();
    expect(feed.home!.allCards.map((c) => c.id), ['sup-card:k9']);
  });

  test('a round that did not read the supervisor says nothing of its cards: a returned one keeps its reason', () async {
    final server = _Server()..keepDecided = true;
    final lives = McCardLives(log: (_, _, _, _) {});
    final feed = server.feed(lives: lives);
    addTearDown(feed.dispose);
    await feed.refresh();
    final card = feed.home!.allCards.single;
    await lives.later(card, 1, () => feed.decideSupervisorCard(card, decision: 'later', hours: 1));
    await feed.refresh();
    expect(lives.of(card.id)!.reason, 'Still listed: the Later did not hold.');
    final reads = server.stateReads;
    await feed.refresh();
    expect(server.stateReads, reads, reason: 'the state is read less often than Now');
    expect(lives.of(card.id)!.reason, 'Still listed: the Later did not hold.');
    await feed.refresh(show: true);
    expect(server.stateReads, reads + 1, reason: 'asking to see the latest reads it');
  });
}
