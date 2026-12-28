// #1025 - the open Fold with a sheet over the split, and right-to-left text at
// large sizes: Android Back closes the sheet before anything else, and Hebrew
// names and a Hebrew draft overflow on neither screen.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/adaptive_home.dart';
import 'package:ai_terminal/screens/dashboard_screen.dart';
import 'package:ai_terminal/screens/session_screen.dart';
import 'package:ai_terminal/screens/settings_screen.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/services/session_selection.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/attach_source_sheet.dart';
import 'package:ai_terminal/widgets/new_session_sheet.dart';

const _srv = ServerConfig(name: 'Home', baseUrl: 'http://127.0.0.1:1', bearerToken: 't');

const _session = Session(
  id: 's-1',
  name: 'שלום עולם - בדיקה של שם ארוך מאוד לשיחה בעברית',
  cwd: '/x/פרויקט',
  status: 'idle',
  claudeSessionId: null,
  lastActivity: 1000,
  notifyLevel: 'important',
  server: _srv,
  autoCommand: '',
);

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 5; i++) {
    await tester.pump(const Duration(milliseconds: 100));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 10)));
  }
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([
        {'name': _srv.name, 'baseUrl': _srv.baseUrl, 'bearerToken': _srv.bearerToken},
      ]),
      'wt.lastSessions': SessionRepository.encodeSessionCache([_session]),
    });
    SessionSelection.instance.reset();
  });
  tearDown(SessionSelection.instance.reset);

  testWidgets('Back closes a sheet first; Hebrew at large text fits both screens', (tester) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(752, 835);
    addTearDown(tester.view.reset);
    tester.platformDispatcher.textScaleFactorTestValue = 1.5;
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);

    await ServerStore.instance.init();
    await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: const AdaptiveHome()));
    await tester.pump();
    await SessionRepository.instance.primeFromCache();
    await _settle(tester);
    SessionSelection.instance.select(_session.id);
    await _settle(tester);
    expect(tester.takeException(), isNull, reason: 'split, Hebrew');

    final screen = find.byType(SessionScreen);
    final list = find.byType(DashboardScreen);
    final field = find.descendant(of: screen, matching: find.byType(TextField));
    await tester.enterText(field, 'טיוטה בעברית, עם mixed English ומספרים 123');
    await _settle(tester);
    expect(tester.widget<TextField>(field).textDirection, TextDirection.rtl);
    expect(tester.takeException(), isNull, reason: 'Hebrew draft');

    await tester.tap(find.byKey(const ValueKey('split-list-toggle')));
    await _settle(tester);
    expect(list, findsNothing);

    // A sheet over the closed list: Back closes the sheet and nothing else.
    await tester.tap(find.descendant(of: screen, matching: find.byIcon(Icons.attach_file)));
    await _settle(tester);
    expect(find.byType(AttachSourceSheet), findsOneWidget);
    expect(tester.takeException(), isNull, reason: 'attach sheet');
    await tester.binding.handlePopRoute();
    await _settle(tester);
    expect(find.byType(AttachSourceSheet), findsNothing);
    expect(screen, findsOneWidget);
    expect(list, findsNothing, reason: 'the list is still closed');
    expect(SessionSelection.instance.selectedId, 's-1');

    // The next Back opens the list, the one after closes the session.
    await tester.binding.handlePopRoute();
    await _settle(tester);
    expect(list, findsOneWidget);
    await tester.binding.handlePopRoute();
    await _settle(tester);
    expect(screen, findsNothing);

    // The pages reached from the split, at the open size.
    final navigator = tester.state<NavigatorState>(find.byType(Navigator).first);
    showNewSessionSheet(tester.element(list), servers: const [_srv], initialServer: _srv, onCreated: (_) {});
    await _settle(tester);
    expect(tester.takeException(), isNull, reason: 'new session');
    navigator.pop();
    await _settle(tester);
    navigator.push(MaterialPageRoute<void>(builder: (_) => SettingsScreen()));
    await _settle(tester);
    expect(tester.takeException(), isNull, reason: 'settings');
    navigator.pop();
    await _settle(tester);

    // Folded, the same session and names.
    SessionSelection.instance.select(_session.id);
    await _settle(tester);
    tester.view.physicalSize = const Size(360, 840);
    await _settle(tester);
    expect(tester.takeException(), isNull, reason: 'folded, Hebrew at 1.5x');

    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 30));
  });
}
