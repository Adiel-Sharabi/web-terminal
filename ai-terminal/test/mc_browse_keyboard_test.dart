// #815 - Browse > Sessions on a phone, keyboard open: the filter box and its matches stay above the
// keyboard while typing. Red without the fix: the list's Scaffold sat inside Mission Control's, which had
// already made room for the keyboard, and took the keyboard's height off a second time - nothing was left.
// One test per file: SessionRepository/ServerStore are singletons (see dashboard_title_filter_test).
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/mc_home.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _server = ServerConfig(name: 'Home', baseUrl: 'http://home.example:7681', bearerToken: 't');

Session _s(String id, String name) => Session(
      id: id,
      name: name,
      cwd: '/home/x',
      status: 'idle',
      claudeSessionId: null,
      lastActivity: 1000,
      notifyLevel: 'important',
      server: _server,
      autoCommand: '',
    );

void main() {
  testWidgets('#815 the filter and its matches stay in view above the keyboard, on every letter', (tester) async {
    // The S25's logical size and the height of its keyboard.
    tester.view.physicalSize = const Size(384, 832);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([
        {'name': _server.name, 'baseUrl': _server.baseUrl, 'bearerToken': _server.bearerToken},
      ]),
      'wt.lastSessions': SessionRepository.encodeSessionCache([_s('b', 'GP10 version'), _s('c', 'bug Hunter')]),
    });
    await ServerStore.instance.init();
    ApiClient client(ServerConfig s) => ApiClient(s, httpClient: MockClient((_) async => http.Response('{}', 404)));
    final feed = McFeed(servers: () => const [_server], client: client);
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: MissionControlHome(startOnSessions: true, feed: feed, servers: () => const [_server], clientFactory: client),
    ));
    await tester.pump();
    await SessionRepository.instance.primeFromCache();
    await tester.pump();

    const keyboard = 342.0;
    final filter = find.byKey(const ValueKey('session-title-filter'));
    await tester.tap(filter);
    tester.view.viewInsets = const FakeViewPadding(bottom: keyboard);
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));

    for (final typed in ['v', 've', 'ver']) {
      await tester.enterText(filter, typed);
      await tester.pump();
      expect(filter.hitTestable(), findsOneWidget, reason: 'the box being typed in is on screen');
      expect(find.text('GP10 version').hitTestable(), findsOneWidget, reason: 'the match shows after "$typed"');
      expect(tester.getRect(find.text('GP10 version')).bottom, lessThanOrEqualTo(832 - keyboard));
      expect(find.text('bug Hunter'), findsNothing);
    }
    await tester.pumpWidget(const SizedBox());
    feed.dispose();
  });
}
