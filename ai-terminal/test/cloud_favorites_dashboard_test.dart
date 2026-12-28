// #992 - starred cloud sessions in the pinned Favorites group: one group with the terminal sessions,
// starred from a row, dragged among them, each new rank saved where it belongs.
// One test per file: SessionRepository/ServerStore are singletons whose init futures bind to the
// first test's FakeAsync zone (see dashboard_favorites_handle_test).
import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/dashboard_screen.dart';
import 'package:ai_terminal/services/cloud_feed.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/cloud_row.dart';

import 'support/cloud_server.dart';

Session _fav(String id, int rank) => Session(
      id: id,
      name: id,
      cwd: '/home/x',
      status: 'idle',
      claudeSessionId: null,
      lastActivity: 1000,
      notifyLevel: 'important',
      server: cloudTestServer,
      autoCommand: '',
      favorite: true,
      favoriteRank: rank,
    );

void main() {
  testWidgets('cloud sessions among the favorites: star, drag by handle and by row, refusal', (tester) async {
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([
        {'name': cloudTestServer.name, 'baseUrl': cloudTestServer.baseUrl, 'bearerToken': 't'},
      ]),
      'wt.lastSessions': SessionRepository.encodeSessionCache([_fav('alpha', 10), _fav('bravo', 30)]),
    });
    final cloud = FakeCloud()
      ..sessions = [
        cloudJson(id: 'local-1', title: 'Cloud build', favorite: true, favoriteRank: 20, favoriteAt: 5),
        cloudJson(id: 'local-2', url: 'u2', title: 'Not starred', favorite: false),
      ];
    CloudFeed.instance.clientBuilder = cloud.client;
    addTearDown(CloudFeed.instance.resetForTest);
    tester.view.physicalSize = const Size(900, 1600);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    debugDefaultTargetPlatformOverride = TargetPlatform.android;

    Future<void> settle() async {
      for (var i = 0; i < 6; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }
    }

    Finder pinned(String key) => find.byKey(ValueKey('fav-reorder-$key'));
    List<String> order() {
      final keys = ['alpha', 'bravo', 'cloud-local-1', 'cloud-local-2'].where((k) => pinned(k).evaluate().isNotEmpty);
      return keys.toList()..sort((x, y) => tester.getTopLeft(pinned(x)).dy.compareTo(tester.getTopLeft(pinned(y)).dy));
    }

    try {
      // The terminal sessions' own client is made by the repository, so it is faked underneath.
      await http.runWithClient(() async {
        await ServerStore.instance.init();
        await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: const DashboardScreen()));
        await tester.pump();
        await SessionRepository.instance.primeFromCache();
        SessionRepository.instance.debugSetCloudSupported(cloudTestServer.baseUrl, true);
        SessionRepository.instance.debugSetSessions(SessionRepository.instance.current);
        await settle();

        expect(order(), ['alpha', 'cloud-local-1', 'bravo']);
        // The starred row stays in the Cloud group too.
        expect(find.byType(CloudRow), findsNWidgets(3));

        // Star the other one from its row in the Cloud group, then take the star off again.
        Finder star(String rowKey, String tip) =>
            find.descendant(of: find.byKey(ValueKey(rowKey)), matching: find.byTooltip(tip));
        await tester.tap(star('cloud-local-2', 'Add to favorites'));
        await settle();
        expect(cloud.patches, ['/api/cloud/sessions/local-2 {"favorite":true}']);
        expect(order().first, 'cloud-local-2');
        await tester.tap(star('fav-cloud-local-2', 'Remove from favorites'));
        await settle();
        expect(order(), ['alpha', 'cloud-local-1', 'bravo']);
        cloud.requests.clear();

        // Touch: the cloud row is dragged by its handle to the top; each rank goes to its own route.
        final handle = find.descendant(of: pinned('cloud-local-1'), matching: find.byIcon(Icons.drag_handle));
        final step = tester.getCenter(pinned('cloud-local-1')).dy - tester.getCenter(pinned('alpha')).dy;
        final drag = await tester.startGesture(tester.getCenter(handle));
        await tester.pump(const Duration(milliseconds: 100));
        for (var i = 0; i < 4; i++) {
          await drag.moveBy(Offset(0, -(step + 20) / 4));
          await tester.pump(const Duration(milliseconds: 100));
        }
        await drag.up();
        await settle();
        expect(cloud.patches, unorderedEquals([
          '/api/cloud/sessions/local-1 {"favorite":true,"rank":10,"after":5}',
          '/api/sessions/alpha/favorite {"favorite":true,"rank":20}',
        ]));
        expect(order().first, 'cloud-local-1');
        cloud.requests.clear();

        // Pointer: the whole row is dragged, and a refusal names the server and puts the order back.
        debugDefaultTargetPlatformOverride = TargetPlatform.windows;
        cloud.onPatch = (r) => r.url.path.startsWith('/api/cloud/')
            ? FakeCloud.json({'error': 'the list could not be saved'}, 503)
            : FakeCloud.json({'ok': true});
        SessionRepository.instance.debugSetSessions([_fav('alpha', 20), _fav('bravo', 30)]);
        await settle();
        expect(order(), ['cloud-local-1', 'alpha', 'bravo']);
        final row = await tester.startGesture(tester.getCenter(pinned('cloud-local-1')),
            kind: PointerDeviceKind.mouse);
        await tester.pump(const Duration(milliseconds: 100));
        for (var i = 0; i < 4; i++) {
          await row.moveBy(Offset(0, (step + 20) / 4));
          await tester.pump(const Duration(milliseconds: 100));
        }
        await row.up();
        await settle();
        expect(cloud.patches.where((p) => p.startsWith('/api/cloud/')), hasLength(1));
        expect(find.textContaining('Could not save the new order on Home'), findsOneWidget);
        expect(CloudFeed.instance.rows([cloudTestServer]).firstWhere((r) => r.session.id == 'local-1')
            .session.favoriteRank, 10);

        // Its list cannot be read: nowhere to save the cloud rank, so no rank is saved at all.
        cloud.down.add(Uri.parse(cloudTestServer.baseUrl).host);
        await CloudFeed.instance.refresh([cloudTestServer]);
        tester.state<ScaffoldMessengerState>(find.byType(ScaffoldMessenger)).removeCurrentSnackBar();
        await settle();
        // The last drag saved alpha's half; start from distinct ranks again.
        SessionRepository.instance.debugSetSessions([_fav('alpha', 20), _fav('bravo', 30)]);
        await settle();
        expect(order(), ['cloud-local-1', 'alpha', 'bravo']);
        cloud.requests.clear();
        final again = await tester.startGesture(tester.getCenter(pinned('cloud-local-1')),
            kind: PointerDeviceKind.mouse);
        await tester.pump(const Duration(milliseconds: 100));
        for (var i = 0; i < 4; i++) {
          await again.moveBy(Offset(0, (step + 20) / 4));
          await tester.pump(const Duration(milliseconds: 100));
        }
        await again.up();
        await settle();
        expect(cloud.patches, isEmpty);
        expect(find.textContaining('Could not save the new order on Home'), findsOneWidget);
        expect(order(), ['cloud-local-1', 'alpha', 'bravo']);

        // Confirmed away: the starred row leaves Favorites (#66), and stays in the Cloud group.
        for (var i = 0; i < SessionRepository.offlineAfterFailures; i++) {
          unawaited(SessionRepository.instance.refresh());
          await settle();
        }
        expect(SessionRepository.instance.serverUsable[cloudTestServer.baseUrl], isFalse);
        // The rounds above asked the unreachable server what it supports; it still has cloud sessions.
        SessionRepository.instance.debugSetCloudSupported(cloudTestServer.baseUrl, true);
        SessionRepository.instance.debugSetSessions(SessionRepository.instance.current);
        await settle();
        expect(pinned('cloud-local-1'), findsNothing);
        expect(find.byKey(const ValueKey('cloud-local-1')), findsOneWidget);
        await tester.pumpWidget(const SizedBox());
        await settle();
      }, () => MockClient(cloud.handle));
    } finally {
      debugDefaultTargetPlatformOverride = null;
    }
  });
}
