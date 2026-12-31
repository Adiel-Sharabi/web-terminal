// #1025 - a tapped notification's session: in the split pane while the window is
// open (#76), over Mission Control while it is closed (#45).
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/mc_home.dart';
import 'package:ai_terminal/screens/session_screen.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/mc_focus.dart';
import 'package:ai_terminal/services/session_selection.dart';
import 'package:ai_terminal/theme/app_theme.dart';

const _srv = ServerConfig(name: 'Home', baseUrl: 'http://127.0.0.1:1', bearerToken: 't');

ApiClient _client(ServerConfig sv) =>
    ApiClient(sv, httpClient: MockClient((_) async => http.Response('{}', 404)));

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    SessionSelection.instance.reset();
  });
  tearDown(SessionSelection.instance.reset);

  for (final (name, size, inPane) in [
    ('open', const Size(752, 835), true),
    ('closed', const Size(360, 840), false),
  ]) {
    testWidgets('a tap with the Fold $name', (tester) async {
      tester.view.devicePixelRatio = 1.0;
      tester.view.physicalSize = size;
      addTearDown(tester.view.reset);
      final feed = McFeed(servers: () => const [_srv], client: _client);
      final focus = McFocus();
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: MissionControlHome(
          feed: feed,
          focus: focus,
          servers: () => const [_srv],
          clientFactory: _client,
          sessionsHomeBuilder: ({required bool visible}) => const SizedBox.expand(),
        ),
      ));
      await tester.pump();
      focus.request('s-1', toSession: true);
      for (var i = 0; i < 6; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
      final navigator = tester.state<NavigatorState>(find.byType(Navigator).first);
      expect(navigator.canPop(), !inPane);
      expect(find.byType(SessionScreen), inPane ? findsNothing : findsOneWidget,
          reason: 'the stand-in sessions home shows no pane');
      expect(SessionSelection.instance.selectedId, inPane ? 's-1' : null);
      await tester.pumpWidget(const SizedBox());
      await tester.pump(const Duration(seconds: 10));
      feed.dispose();
    });
  }
}
