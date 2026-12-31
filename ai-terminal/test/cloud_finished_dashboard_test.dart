// #1003 - the session list: finished sessions older than a day are folded under "Finished", and
// the ones claude.ai archived are only counted. Edge cases 22-24 of the design.
// One test per file: SessionRepository/ServerStore are singletons whose init futures bind to the
// first test's FakeAsync zone (see dashboard_favorites_handle_test).
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/screens/cloud_archived_screen.dart';
import 'package:ai_terminal/screens/dashboard_screen.dart';
import 'package:ai_terminal/services/cloud_feed.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/theme/app_theme.dart';

import 'support/cloud_server.dart';

void main() {
  testWidgets('finished ones are folded, searchable and come back; archived ones are a line', (tester) async {
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([
        {'name': cloudTestServer.name, 'baseUrl': cloudTestServer.baseUrl, 'bearerToken': 't'},
      ]),
    });
    final now = DateTime.now().millisecondsSinceEpoch;
    final old = now - const Duration(days: 3).inMilliseconds;
    Map<String, dynamic> one(String id, String title, {String state = 'finished', int? readAt, int? lastChangeAt, bool favorite = false}) =>
        cloudJson(
            lastChangeAt: lastChangeAt,
            id: id,
            url: 'u-$id',
            title: title,
            state: state,
            readAt: readAt ?? old,
            favorite: favorite,
            favoriteRank: favorite ? 1 : null);
    final cloud = FakeCloud()
      ..sessions = [
        one('local-1', 'Old done'),
        one('local-2', 'Just done', readAt: now - const Duration(hours: 1).inMilliseconds),
        one('local-3', 'Old failed', state: 'failed'),
        one('local-4', 'Old unknown', state: 'unknown'),
        one('local-5', 'Old starred', favorite: true),
        // A server's time of the last change wins over a read made just now.
        one('local-6', 'Read today, old', readAt: now, lastChangeAt: old),
      ]
      ..archived = [archivedMark('local-9')];
    CloudFeed.instance.clientBuilder = cloud.client;
    addTearDown(CloudFeed.instance.resetForTest);
    await ServerStore.instance.init();
    tester.view.physicalSize = const Size(900, 2400);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    Future<void> settle() async {
      for (var i = 0; i < 6; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
    }

    Future<void> reread() async {
      final read = CloudFeed.instance.refreshServer(cloudTestServer);
      await settle();
      await read;
      await settle();
    }

    Finder row(String id) => find.byKey(ValueKey('cloud-$id'));
    final header = find.byKey(const ValueKey('cloud-finished'));

    await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: const DashboardScreen()));
    await tester.pump();
    await SessionRepository.instance.primeFromCache();
    SessionRepository.instance.debugSetCloudSupported(cloudTestServer.baseUrl, true);
    SessionRepository.instance.debugSetSessions(SessionRepository.instance.current);
    await settle();

    // 23, 24: closed by default; only old finished ones are in it.
    expect(header, findsOneWidget);
    expect(find.descendant(of: header, matching: find.text('3')), findsOneWidget);
    expect(row('local-1'), findsNothing);
    expect(row('local-5'), findsNothing);
    expect(row('local-6'), findsNothing);
    for (final id in ['local-2', 'local-3', 'local-4']) {
      expect(row(id), findsOneWidget, reason: id);
    }
    // A starred one stays in Favorites.
    expect(find.byKey(const ValueKey('fav-cloud-local-5')), findsOneWidget);

    // 24: the search finds them.
    await tester.enterText(find.byType(TextField), 'Old done');
    await settle();
    expect(row('local-1'), findsOneWidget);
    await tester.enterText(find.byType(TextField), '');
    await settle();

    await tester.tap(header);
    await settle();
    expect(row('local-1'), findsOneWidget);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getBool('$kCollapsedKeyPrefix$kCloudFinishedKey'), isFalse);
    expect(prefs.getBool('$kCollapsedKeyPrefix$kCloudGroupKey'), isNull);
    await tester.tap(header);
    await settle();

    // Looked at again, so read again: it stays where it was.
    cloud.sessions[0] = one('local-1', 'Old done', readAt: DateTime.now().millisecondsSinceEpoch);
    await reread();
    expect(row('local-1'), findsNothing);

    // 23: a new message moves it out.
    cloud.sessions[0] = one('local-1', 'Old done', state: 'running', readAt: DateTime.now().millisecondsSinceEpoch);
    await reread();
    expect(row('local-1'), findsOneWidget);
    expect(find.descendant(of: header, matching: find.text('2')), findsOneWidget);

    // 24: all finished is not "No cloud sessions".
    cloud.sessions = [one('local-5', 'Old starred')];
    await reread();
    expect(header, findsOneWidget);
    expect(find.textContaining('No cloud sessions'), findsNothing);

    // 24: a list that cannot be read is still said.
    cloud.down.add(Uri.parse(cloudTestServer.baseUrl).host);
    await reread();
    expect(find.textContaining('Could not read the list'), findsOneWidget);
    cloud.down.clear();
    await reread();

    // 22: the way back to the archived ones.
    expect(find.text('Archived (1)'), findsOneWidget);
    await tester.tap(find.text('Archived (1)'));
    await settle();
    await settle();
    expect(find.byType(CloudArchivedScreen), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 10));
  });
}
