// #792 - EVERY session screen pushed from a list carries Mission Control's card scope, not only the ones
// Mission Control opens itself: a phone's Browse > Sessions is the dashboard, whose rows used to push a bare
// SessionScreen, so a session with six cards on Now showed no banner. One widget test per file (the
// session repository is a singleton bound to the first test's zone); the source gate needs no widget.
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/question_panel.dart';
import 'package:ai_terminal/screens/session_screen.dart';
import 'package:ai_terminal/services/mc_analyst.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _srv = ServerConfig(name: 'Home', baseUrl: 'http://127.0.0.1:1', bearerToken: 't');

Session _s(String id) => Session(
    id: id, name: id, cwd: '/x', status: 'idle', claudeSessionId: null, lastActivity: 0, notifyLevel: 'important', server: _srv, parentId: null, autoCommand: '');

void main() {
  test('gate: no SessionScreen( is built outside the one helper, main.dart and the embedded pane', () {
    // A new push site that builds its own screen drops the scope again (#792). The allowed places: the
    // helper's route (session_screen.dart), the app root (main.dart) and the split's pane (adaptive_home.dart).
    final allowed = {'lib/screens/session_screen.dart', 'lib/main.dart', 'lib/screens/adaptive_home.dart'};
    final offenders = <String>[];
    for (final f in Directory('lib').listSync(recursive: true).whereType<File>()) {
      final path = f.path.replaceAll('\\', '/');
      if (!path.endsWith('.dart') || allowed.contains(path)) continue;
      final src = f.readAsStringSync();
      if (RegExp(r'(?<![A-Za-z_])SessionScreen\(').hasMatch(src)) offenders.add(path);
    }
    expect(offenders, isEmpty, reason: 'push through openSessionOnStack / pushSessionScreen');
    final own = File('lib/screens/session_screen.dart').readAsStringSync();
    expect(RegExp(r'(?<![A-Za-z_])SessionScreen\(sessionId').allMatches(own).length, 1, reason: 'one route builder in the helper');
    expect(own, contains('scope.carry(screen)'));
  });

  testWidgets('a session pushed from a list row under the scope shows its cards chip', (tester) async {
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([
        {'name': _srv.name, 'baseUrl': _srv.baseUrl, 'bearerToken': _srv.bearerToken},
      ]),
    });
    await ServerStore.instance.init();
    await SessionRepository.instance.primeFromCache();
    final feed = McFeed(
        servers: () => const [_srv],
        client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
              if (req.url.path == '/api/mc/now') {
                return http.Response(
                    jsonEncode({
                      'answerNow': [
                        {
                          'id': 'c1', 'kind': 'wait', 'blocking': true, 'sessionId': 's-1', 'sessionName': 's-1', 'server': 'Home',
                          'serverUrl': _srv.baseUrl, 'title': 'T', 'what': 'W', 'saidAt': DateTime.now().millisecondsSinceEpoch,
                        }
                      ],
                      'actions': [],
                    }),
                    200);
              }
              return http.Response(jsonEncode({'error': 'Not found'}), 404);
            })));
    await tester.runAsync(feed.refresh);
    late BuildContext row;
    await tester.pumpWidget(MaterialApp(
      home: McQuestionScope(
        analyst: McAnalyst(servers: () => const [], client: ApiClient.new),
        onSend: (c, t, sh) async => true,
        onAnswer: (c) {},
        lives: feed.lives,
        feed: feed,
        child: Builder(builder: (c) {
          row = c; // what a dashboard row's context is: under the scope
          return const Scaffold(body: Text('the list'));
        }),
      ),
    ));
    pushSessionScreen(row, 's-1', initialSession: _s('s-1'));
    await tester.pumpAndSettle();
    final screen = tester.element(find.byType(SessionScreen));
    expect(McQuestionScope.maybeOf(screen)?.feed, same(feed), reason: 'the pushed route carries the scope');
    expect(find.text('1 waiting on you'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await tester.pump();
    feed.dispose();
  });
}
