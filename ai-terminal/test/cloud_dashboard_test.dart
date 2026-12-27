// #975 - the session list: no Cloud group and no Cloud choice on an older server; with the
// capability, rows that are not terminal rows, found by both filters.
// One test per file: SessionRepository/ServerStore are singletons whose init futures bind to the
// first test's FakeAsync zone (see dashboard_favorites_handle_test).
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/cloud_session_screen.dart';
import 'package:ai_terminal/screens/dashboard_screen.dart';
import 'package:ai_terminal/services/cloud_feed.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/cloud_row.dart';
import 'package:ai_terminal/widgets/session_card.dart';

import 'support/cloud_server.dart';

const _other = ServerConfig(name: 'Lab', baseUrl: 'http://lab.example:7681', bearerToken: 't');

Session _s(String id, String name, ServerConfig server) => Session(
      id: id,
      name: name,
      cwd: '/home/x',
      status: 'idle',
      claudeSessionId: null,
      lastActivity: 1000,
      notifyLevel: 'important',
      server: server,
      autoCommand: '',
    );

void main() {
  testWidgets('the Cloud group follows the capability and both filters', (tester) async {
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([
        for (final s in [cloudTestServer, _other]) {'name': s.name, 'baseUrl': s.baseUrl, 'bearerToken': 't'},
      ]),
      'wt.lastSessions': SessionRepository.encodeSessionCache([
        _s('a', 'Local work', cloudTestServer),
        _s('b', 'Lab work', _other),
      ]),
    });
    final cloud = FakeCloud()..sessions = [cloudJson(title: 'Cloud build', state: 'running')];
    CloudFeed.instance.clientBuilder = cloud.client;
    addTearDown(CloudFeed.instance.resetForTest);
    await ServerStore.instance.init();
    tester.view.physicalSize = const Size(900, 1600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: const DashboardScreen()));
    await tester.pump();
    await SessionRepository.instance.primeFromCache();
    await tester.pump();

    expect(find.text('CLOUD'), findsNothing);
    expect(find.byKey(const ValueKey('cloud-filter-chip')), findsNothing);
    expect(cloud.requests, isEmpty, reason: 'an older server is never asked');

    SessionRepository.instance.debugSetCloudSupported(cloudTestServer.baseUrl, true);
    SessionRepository.instance.debugSetSessions(SessionRepository.instance.current);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 100));

    final row = find.byType(CloudRow);
    expect(find.text('CLOUD'), findsOneWidget);
    expect(row, findsOneWidget);
    expect(find.text('Cloud build'), findsOneWidget);
    expect(find.text('demo · Default'), findsOneWidget);
    expect(find.text('Running · not read yet'), findsOneWidget);
    // Not a terminal row: no menu, no bell, no star, nothing to drag.
    expect(find.descendant(of: row, matching: find.byType(IconButton)), findsNothing);
    expect(find.descendant(of: row, matching: find.byIcon(Icons.more_vert)), findsNothing);
    expect(find.descendant(of: row, matching: find.byIcon(Icons.drag_handle)), findsNothing);

    // A tap opens its conversation, and that is all a row does.
    await tester.tap(row);
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    expect(find.byType(CloudSessionScreen), findsOneWidget);
    expect(find.byType(BottomSheet), findsNothing);
    tester.state<NavigatorState>(find.byType(Navigator)).pop();
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));

    await tester.tap(find.byKey(const ValueKey('machine-filter-chip-Lab')));
    await tester.pump();
    expect(row, findsNothing, reason: 'a machine filter shows that machine only');
    expect(find.text('Lab work'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('cloud-filter-chip')));
    await tester.pump();
    expect(row, findsOneWidget);
    expect(find.byType(SessionCard), findsNothing);

    await tester.tap(find.byKey(const ValueKey('machine-filter-chip-All')));
    await tester.enterText(find.byKey(const ValueKey('session-title-filter')), 'build');
    await tester.pump();
    expect(row, findsOneWidget);
    expect(find.byType(SessionCard), findsNothing);
    expect(find.text('No session matches'), findsNothing);
    await tester.enterText(find.byKey(const ValueKey('session-title-filter')), 'lab');
    await tester.pump();
    expect(row, findsNothing);
    expect(find.text('Lab work'), findsOneWidget);
  });
}
