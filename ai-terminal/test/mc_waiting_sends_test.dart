// #1023 - messages that only wait for their session are one small line with a count on Now, not cards.
// #1022 - a press on a request's button says at once that it was taken, and a refusal is said on the card.
import 'dart:async';
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/home_view.dart';
import 'package:ai_terminal/services/mc_card_life.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/request_popup.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/request_popup_host.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');
const _busy = 'No Approve needed, as you set it. It is sent by itself as soon as the session can take it. Now it is working.';
const _typing = 'Approved. It is sent by itself as soon as the session can take it. Now someone is typing in it.';

int get _now => DateTime.now().millisecondsSinceEpoch;
final int _at = _now - 60000;

/// A message request as served: waiting to be sent with [said], else open for an Approve. [state] overrides.
Map<String, dynamic> _message(String id, {String? said, String? state, String name = 'Build', int order = 0, String cls = 'message'}) => {
      'id': id,
      'cls': cls,
      'server': 'Alpha',
      'sessionId': 's-$id',
      'name': name,
      'text': 'message $id',
      'at': _at + order,
      'request': {
        'ask': cls == 'message' ? 'message' : 'close',
        'title': 'Duet bridge asks about "$name"',
        'facts': [
          {'label': 'Message', 'value': 'message $id'},
        ],
        'decisions': said == null ? ['approve', 'later', 'dismiss'] : ['dismiss'],
        'expiresAt': said == null || state == 'unsent' ? _now + 1800000 : null,
        'state': ?(state ?? (said == null ? null : 'sending')),
        'said': ?said,
      },
    };

class _Server {
  _Server(this.cards);
  List<Map<String, dynamic>> cards;
  List<Map<String, dynamic>> todos = const [];
  final posts = <(String, Map<String, dynamic>)>[];
  Future<http.Response> Function()? decide;

  late final McFeed feed = McFeed(
    servers: () => const [_a],
    client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
      final path = req.url.path;
      if (path == '/api/mc/now') return http.Response(jsonEncode({'answerNow': const [], 'actions': const [], 'todo': todos}), 200);
      if (path == '/api/mc/home') {
        return http.Response(jsonEncode({'order': const [], 'projects': const [], 'now': {'rows': const [], 'counts': {'owed': 0}}}), 200);
      }
      if (path == '/api/supervisor/state') {
        return http.Response(jsonEncode({'role': 'authority', 'enabled': true, 'now': _now, 'cards': cards, 'cases': const []}), 200);
      }
      if (req.method == 'POST' && path.startsWith('/api/supervisor/cards/')) {
        posts.add((path.split('/').last, jsonDecode(req.body) as Map<String, dynamic>));
        return decide != null ? decide!() : http.Response('{"ok":true}', 200);
      }
      return http.Response('{"error":"Not found"}', 404);
    })),
  );
}

Finder _k(String key) => find.byKey(ValueKey(key));
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 6; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<void> _pump(WidgetTester tester, _Server server) async {
  tester.view.physicalSize = const Size(1000, 4000);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  addTearDown(server.feed.dispose);
  await tester.pumpWidget(MaterialApp(
    theme: AppTheme.dark,
    home: Scaffold(
      body: McHomeView(
        feed: server.feed,
        onAnswer: (_) {},
        onOpenSession: (_) {},
        onOpenEffort: (_) {},
        onOpenSubject: (_) {},
        onOpenLine: (_) {},
        onStartWork: (_, _) {},
      ),
    ),
  ));
  await server.feed.refresh();
  await _settle(tester);
}

Future<void> _read(WidgetTester tester, _Server server) async {
  await server.feed.checkRequests();
  await _settle(tester);
}

Future<void> _done(WidgetTester tester) async {
  await tester.pumpWidget(const SizedBox());
  await tester.pump(const Duration(seconds: 30));
}

String _title(WidgetTester tester) => tester.widget<Text>(_k('mc-sends-title')).data!;

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('waiting ones are one closed line with a count: no card, nothing that waits on the person', (tester) async {
    final server = _Server([_message('a', said: _busy), _message('b', said: _typing, order: 1)]);
    await _pump(tester, server);
    expect(_title(tester), '2 messages waiting to be delivered');
    expect(_k('sup-card-sup-card:a'), findsNothing);
    expect(_k('mc-home-needs-title'), findsNothing);
    expect(tester.widget<Text>(_k('mc-home-counts')).data, 'Nothing waits on you');
    expect(_k('mc-sends-row-sup-card:a'), findsNothing, reason: 'closed by default');
    expect(server.feed.requests, isEmpty, reason: 'no pop-up and no alert');
    await _done(tester);
  });

  testWidgets('opened, each says to whom, what, why it waits, and can be cancelled', (tester) async {
    final server = _Server([_message('a', said: _busy), _message('b', said: _typing, order: 1, name: 'Docs')]);
    await _pump(tester, server);
    await tester.tap(_k('mc-sends-line'));
    await _settle(tester);
    expect(find.text('To Docs · Alpha'), findsOneWidget);
    expect(find.text('message b'), findsOneWidget);
    expect(find.text(_typing), findsOneWidget);
    await tester.tap(_k('mc-sends-cancel-sup-card:b'));
    await _settle(tester);
    expect(server.posts.map((p) => '${p.$1} ${p.$2['decision']}'), ['b dismiss']);
    await _done(tester);
  });

  testWidgets('a cancel shows at once that it was taken, and a second press sends nothing', (tester) async {
    final answer = Completer<http.Response>();
    final server = _Server([_message('a', said: _busy)])..decide = () => answer.future;
    await _pump(tester, server);
    await tester.tap(_k('mc-sends-line'));
    await _settle(tester);
    await tester.tap(_k('mc-sends-cancel-sup-card:a'));
    await tester.pump();
    expect(find.text('Cancelling…'), findsOneWidget);
    await tester.tap(_k('mc-sends-cancel-sup-card:a'));
    await tester.pump();
    expect(server.posts, hasLength(1));
    answer.complete(http.Response('{"ok":true}', 200));
    await _settle(tester);
    // Taken: the button stays shut until the read that drops the card.
    expect(tester.widget<TextButton>(_k('mc-sends-cancel-sup-card:a')).onPressed, isNull);
    expect(server.posts, hasLength(1));
    await _done(tester);
  });

  testWidgets('a refused cancel says why on its row and can be pressed again', (tester) async {
    final server = _Server([_message('a', said: _busy)])
      ..decide = () async => http.Response('{"reason":"This card is already being acted on."}', 409);
    await _pump(tester, server);
    await tester.tap(_k('mc-sends-line'));
    await _settle(tester);
    await tester.tap(_k('mc-sends-cancel-sup-card:a'));
    await _settle(tester);
    expect(tester.widget<Text>(find.descendant(of: _k('mc-sends-refused-sup-card:a'), matching: find.byType(Text), matchRoot: true)).data,
        contains('This card is already being acted on.'));
    expect(tester.widget<TextButton>(_k('mc-sends-cancel-sup-card:a')).onPressed, isNotNull);
    await _done(tester);
  });

  testWidgets('one delivered while the line is open keeps its place, so no button moves under a finger', (tester) async {
    final server = _Server([_message('a', said: _busy), _message('b', said: _typing, order: 1)]);
    await _pump(tester, server);
    await tester.tap(_k('mc-sends-line'));
    await _settle(tester);
    final before = tester.getTopLeft(_k('mc-sends-cancel-sup-card:b'));
    server.cards = [_message('b', said: _typing, order: 1)];
    await _read(tester, server);
    expect(_title(tester), '1 message waiting to be delivered');
    expect(find.text('No longer waiting'), findsOneWidget);
    expect(tester.widget<TextButton>(_k('mc-sends-cancel-sup-card:a')).onPressed, isNull);
    expect(tester.getTopLeft(_k('mc-sends-cancel-sup-card:b')), before);
    // Closed and opened again: only what still waits.
    await tester.tap(_k('mc-sends-line'));
    await tester.tap(_k('mc-sends-line'));
    await _settle(tester);
    expect(_k('mc-sends-row-sup-card:a'), findsNothing);
    await _done(tester);
  });

  testWidgets('one that needs an Approve, and one that could not be sent, stay cards', (tester) async {
    final server = _Server([
      _message('a'),
      _message('b', said: 'Not sent: for an hour the session could not take it (it is working).', state: 'unsent', order: 1),
    ]);
    await _pump(tester, server);
    expect(_k('sup-card-sup-card:a'), findsOneWidget);
    expect(_k('sup-card-sup-card:b'), findsOneWidget);
    expect(_k('mc-sends'), findsNothing);
    expect(tester.widget<Text>(_k('mc-home-counts')).data, '2 waiting on you');
    await _done(tester);
  });

  // It pins behaviour the pop-up already had (a request under way never pops up), so it passes without #1023 too.
  testWidgets('a waiting one raises no pop-up and no toast', (tester) async {
    final server = _Server([_message('a', said: _busy)]);
    final popup = RequestPopup();
    final told = <String>[];
    popup.onArrived = (c) => told.add(c.id);
    addTearDown(server.feed.dispose);
    addTearDown(popup.dispose);
    await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, builder: (context, child) => RequestPopupHost(popup: popup, child: child!), home: const Scaffold()));
    popup.attach(server.feed);
    await server.feed.refresh();
    await _settle(tester);
    expect(_k('req-popup'), findsNothing);
    expect(told, isEmpty);
    await _done(tester);
  });

  // The card of an approved close that is under way: Keep it open is pressed once.
  testWidgets('taking back says at once that the press was taken, and a refusal is said on the card', (tester) async {
    const said = 'Approved. It closes by itself once it confirms that nothing is left open.';
    final answer = Completer<http.Response>();
    final server = _Server([_message('c', said: said, state: 'closing', cls: 'close-request')])..decide = () => answer.future;
    await _pump(tester, server);
    await tester.tap(_k('sup-dismiss'));
    await tester.pump();
    expect(find.text('Taking it back…'), findsOneWidget);
    await tester.tap(_k('sup-dismiss'));
    await tester.pump();
    expect(server.posts, hasLength(1));
    answer.complete(http.Response('{"reason":"This card is already being acted on."}', 409));
    await _settle(tester);
    expect(find.descendant(of: _k('mc-card-status'), matching: find.textContaining('already being acted on'), matchRoot: true), findsOneWidget);
    expect(tester.widget<OutlinedButton>(_k('sup-dismiss')).onPressed, isNotNull);
    await _done(tester);
  });

  // #1022 - a card that came back carries the server's own words: a refused press is said as well, not under them.
  testWidgets('a refused press on a card that came back is said beside what the server said of it', (tester) async {
    const said = 'Not closed: there is unsent text in its box.';
    final server = _Server([_message('c', said: said, state: 'stopped', cls: 'close-request')])
      ..decide = () async => http.Response('{"reason":"This card is already being acted on."}', 409);
    await _pump(tester, server);
    await tester.tap(_k('sup-dismiss'));
    await tester.pump(kMcUndoWindow + const Duration(milliseconds: 100));
    await _settle(tester);
    expect(find.text(said), findsOneWidget);
    expect(find.descendant(of: _k('mc-card-refused'), matching: find.textContaining('already being acted on'), matchRoot: true), findsOneWidget);
    // A read that says something newer of the card: the old refusal goes.
    server.cards = [_message('c', said: 'Not closed: it is working.', state: 'stopped', cls: 'close-request', order: 5)];
    await _read(tester, server);
    expect(find.text('Not closed: it is working.'), findsOneWidget);
    expect(find.textContaining('already being acted on'), findsNothing);
    await _done(tester);
  });

  testWidgets('the line coming and going moves no to-do button', (tester) async {
    final server = _Server([])..todos = [{'id': 't1', 'cardId': 'c-t1', 'title': 'Fix login', 'createdAt': 1000, 'park': {'state': 'none'}}];
    await _pump(tester, server);
    final before = tester.getTopLeft(_k('mc-todo-done-t1'));
    server.cards = [_message('a', said: _busy)];
    await _read(tester, server);
    expect(_k('mc-sends-line'), findsOneWidget);
    expect(tester.getTopLeft(_k('mc-todo-done-t1')), before);
    server.cards = [];
    await _read(tester, server);
    expect(tester.getTopLeft(_k('mc-todo-done-t1')), before);
    await _done(tester);
  });
}
