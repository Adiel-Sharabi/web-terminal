// #829 - a request waiting for approval on Now: first in Needs you and never held behind "show the latest",
// headed by who asks for what, with only the actions a request has, and nothing takes a tap for a moment
// when the cards move under it.
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/home_view.dart';
import 'package:ai_terminal/services/mc_card_life.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

int get _now => DateTime.now().millisecondsSinceEpoch;
const _min = 60000;

Map<String, dynamic> _request({String id = 'r1', int left = 30 * _min, bool canSend = false}) => {
      'id': id,
      'cls': 'message',
      'server': 'Alpha',
      'sessionId': 's-9',
      'name': 'target',
      'text': 'run the tests',
      'at': _now + left - 60 * _min,
      'does': 'Approve types the message.',
      'request': {'asker': 'Duet bridge', 'on': 'Alpha', 'expiresAt': _now + left, 'canSend': canSend},
    };

Map<String, dynamic> _advice() => {
      'id': 'k1',
      'cls': 'wake',
      'sessionId': 's-1',
      'server': 'Alpha',
      'name': 'Build',
      'title': 'Wake it with a fact',
      'text': 'CI is green',
      'at': _now - 300 * _min,
      'does': 'Approve types it.',
    };

class _Server {
  List<Map<String, dynamic>> cards = [];
  final posts = <(String, Map<String, dynamic>)>[];

  late final McFeed feed = McFeed(
    servers: () => const [_a],
    client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
      final path = req.url.path;
      if (path == '/api/mc/now') return http.Response(jsonEncode({'answerNow': const [], 'actions': const [], 'todo': const []}), 200);
      if (path == '/api/mc/home') {
        return http.Response(jsonEncode({'order': const [], 'projects': const [], 'now': {'rows': const [], 'counts': {'owed': 0}}}), 200);
      }
      if (path == '/api/supervisor/state') {
        return http.Response(jsonEncode({'role': 'authority', 'enabled': true, 'now': _now, 'cards': cards, 'cases': const []}), 200);
      }
      if (path.startsWith('/api/supervisor/cards/')) {
        posts.add((path, jsonDecode(req.body) as Map<String, dynamic>));
        return http.Response('{"ok":true}', 200);
      }
      return http.Response('{"error":"Not found"}', 404);
    })),
  );
}

Finder _k(String key) => find.byKey(ValueKey(key));
Finder _on(String id, String key) => find.descendant(of: _k('sup-card-sup-card:$id'), matching: _k(key));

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

Future<void> _wake(WidgetTester tester) => tester.pump(const Duration(seconds: 2));

Future<void> _sent(WidgetTester tester) async {
  await tester.pump(kMcUndoWindow + const Duration(milliseconds: 100));
  await _settle(tester);
}

Future<void> _done(WidgetTester tester) async {
  await tester.pumpWidget(const SizedBox());
  await tester.pump(const Duration(seconds: 30));
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('it says who asks for what and how long is left, with only a request\'s actions', (tester) async {
    final server = _Server()..cards = [_request()];
    await _pump(tester, server);
    expect(find.text('Duet bridge asks to send a message'), findsOneWidget);
    expect(find.textContaining('The supervisor proposes'), findsNothing);
    expect(find.text('needs approval'), findsOneWidget);
    expect(find.textContaining('min left'), findsOneWidget);
    expect(_k('sup-approve'), findsOneWidget);
    expect(_k('sup-dismiss'), findsOneWidget);
    expect(_k('sup-edit'), findsNothing);
    expect(_k('sup-more'), findsNothing);
    await _done(tester);
  });

  testWidgets('your own words are offered only where the server takes them', (tester) async {
    final server = _Server()..cards = [_request(canSend: true)];
    await _pump(tester, server);
    expect(find.text('Edit, then send'), findsOneWidget);
    await _done(tester);
  });

  testWidgets('one that arrives shows at once above the cards being held, and none takes a tap for a moment', (tester) async {
    final server = _Server()..cards = [_advice()];
    await _pump(tester, server);
    server.cards = [_advice(), _request()];
    await _read(tester, server);
    expect(_k('sup-card-sup-card:r1'), findsOneWidget);
    expect(tester.getTopLeft(_k('sup-card-sup-card:r1')).dy, lessThan(tester.getTopLeft(_k('sup-card-sup-card:k1')).dy));
    // A tap already on its way lands on a card that just moved: nothing.
    await tester.tap(_on('k1', 'sup-approve'), warnIfMissed: false);
    await tester.tap(_on('r1', 'sup-approve'), warnIfMissed: false);
    await _sent(tester);
    await tester.tap(_on('r1', 'sup-dismiss'), warnIfMissed: false);
    await _sent(tester);
    expect(server.posts.map((p) => p.$2['decision']), ['dismiss']);
    await _done(tester);
  });

  testWidgets('approving one does not let a second tap approve the one that moved up', (tester) async {
    final server = _Server()..cards = [_request(), _request(id: 'r2', left: 40 * _min)];
    await _pump(tester, server);
    await _wake(tester);
    await tester.tap(_on('r1', 'sup-approve'));
    await _settle(tester);
    await tester.tap(_on('r2', 'sup-approve'), warnIfMissed: false);
    await _sent(tester);
    expect(server.posts.map((p) => p.$1), ['/api/supervisor/cards/r1']);
    await _done(tester);
  });

  testWidgets('a list with no request is live at once', (tester) async {
    final server = _Server()..cards = [_advice()];
    await _pump(tester, server);
    await tester.tap(_k('sup-approve'));
    await _sent(tester);
    expect(server.posts, hasLength(1));
    await _done(tester);
  });

  testWidgets('an answered one keeps its row when the server drops it, until the latest is asked for', (tester) async {
    final server = _Server()..cards = [_request()];
    await _pump(tester, server);
    await _wake(tester);
    await tester.tap(_k('sup-approve'));
    server.cards = [];
    await _sent(tester);
    expect(server.posts.single.$2, {'decision': 'approve'});
    expect(find.textContaining('Answered: Approved'), findsOneWidget);
    server.feed.showLatest();
    await _settle(tester);
    expect(find.textContaining('Answered: Approved'), findsNothing);
    await _done(tester);
  });

  testWidgets('Later asks for no hours, says when it is back, and returns as a Later that ended', (tester) async {
    final server = _Server()..cards = [_request()];
    await _pump(tester, server);
    await _wake(tester);
    await tester.tap(_k('sup-later'));
    await _settle(tester);
    expect(server.posts.single.$2, {'decision': 'later'});
    // The server still lists it on the next read: the app slept through the whole Later.
    await _read(tester, server);
    expect(find.text('Later ended: it still waits on you.'), findsOneWidget);
    server.cards = [];
    await _done(tester);
  });

  testWidgets('a Later in force says when it is back', (tester) async {
    final server = _Server()..cards = [_request()];
    await _pump(tester, server);
    await _wake(tester);
    await tester.tap(_k('sup-later'));
    server.cards = [];
    await _settle(tester);
    expect(find.textContaining('Later: back within 15 minutes'), findsOneWidget);
    await _done(tester);
  });
}
