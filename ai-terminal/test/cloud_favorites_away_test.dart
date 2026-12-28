// #992 - a starred cloud session whose every server is away leaves Favorites, as a terminal one does (#66).
// A second server stays up: with all of them away the dashboard shows no list at all.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/screens/dashboard_screen.dart';
import 'package:ai_terminal/services/cloud_feed.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/theme/app_theme.dart';

import 'support/cloud_server.dart';

void main() {
  testWidgets('a starred cloud session leaves Favorites when its only server is away', (tester) async {
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([
        for (final s in [cloudTestServer, cloudTestPeer]) {'name': s.name, 'baseUrl': s.baseUrl, 'bearerToken': 't'},
      ]),
    });
    final cloud = FakeCloud()..sessions = [cloudJson(favorite: true, favoriteRank: 20, favoriteAt: 5)];
    CloudFeed.instance.clientBuilder = cloud.client;
    addTearDown(CloudFeed.instance.resetForTest);
    tester.view.physicalSize = const Size(900, 1600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);

    Future<void> settle() async {
      for (var i = 0; i < 6; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
    }

    Future<http.Response> answer(http.Request r) async =>
        r.url.host == Uri.parse(cloudTestPeer.baseUrl).host && r.url.path == '/api/sessions'
            ? FakeCloud.json(<Object>[])
            : await cloud.handle(r);
    final pinned = find.byKey(const ValueKey('fav-reorder-cloud-local-1'));

    await http.runWithClient(() async {
      await ServerStore.instance.init();
      await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: const DashboardScreen()));
      await tester.pump();
      SessionRepository.instance.debugSetCloudSupported(cloudTestServer.baseUrl, true);
      SessionRepository.instance.debugSetSessions(const []);
      await settle();
      expect(pinned, findsOneWidget);

      cloud.down.add(Uri.parse(cloudTestServer.baseUrl).host);
      for (var i = 0; i < SessionRepository.offlineAfterFailures; i++) {
        unawaited(SessionRepository.instance.refresh());
        await settle();
      }
      expect(SessionRepository.instance.serverUsable[cloudTestServer.baseUrl], isFalse);
      // The rounds above asked the unreachable server what it supports; it still has cloud sessions.
      SessionRepository.instance.debugSetCloudSupported(cloudTestServer.baseUrl, true);
      SessionRepository.instance.debugSetSessions(SessionRepository.instance.current);
      await settle();
      expect(pinned, findsNothing);
      expect(find.byKey(const ValueKey('cloud-local-1')), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
      await settle();
    }, () => MockClient(answer));
  });
}
