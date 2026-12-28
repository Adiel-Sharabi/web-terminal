// #1009 - the session list's own 30 s reads (supervisor, cloud) stop while the app is in the
// background, and run once when it comes back.
// One test per file: SessionRepository/ServerStore are singletons whose init futures bind to the
// first test's FakeAsync zone (see dashboard_favorites_handle_test).
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/screens/dashboard_screen.dart';
import 'package:ai_terminal/services/app_foreground.dart';
import 'package:ai_terminal/services/cloud_feed.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/services/supervisor_lookup.dart';
import 'package:ai_terminal/theme/app_theme.dart';

import 'support/cloud_server.dart';

/// main.dart's observer, which the real app registers.
class _Main with WidgetsBindingObserver {
  @override
  void didChangeAppLifecycleState(AppLifecycleState state) => applyAppLifecycle(state);
}

void main() {
  testWidgets('no supervisor or cloud read in the background, one of each on return', (tester) async {
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([
        {'name': cloudTestServer.name, 'baseUrl': cloudTestServer.baseUrl, 'bearerToken': 't'},
      ]),
    });
    final cloud = FakeCloud();
    CloudFeed.instance.clientBuilder = cloud.client;
    addTearDown(CloudFeed.instance.resetForTest);
    SupervisorFeed.instance.resetForTest();
    addTearDown(SupervisorFeed.instance.resetForTest);
    var supervisorAnswers = 0;
    void heard() => supervisorAnswers++;
    SupervisorFeed.instance.addListener(heard);
    addTearDown(() => SupervisorFeed.instance.removeListener(heard));
    await ServerStore.instance.init();
    SessionRepository.instance.debugSetCloudSupported(cloudTestServer.baseUrl, true);
    // The engine's own channel: the framework then walks every state in between, as on a device.
    Future<void> engineSays(AppLifecycleState state) => tester.binding.defaultBinaryMessenger.handlePlatformMessage(
        'flutter/lifecycle', const StringCodec().encodeMessage(state.toString()), (_) {});

    final app = _Main();
    tester.binding.addObserver(app);
    addTearDown(() => tester.binding.removeObserver(app));

    await engineSays(AppLifecycleState.resumed);
    startAppForeground(AppLifecycleState.resumed);
    await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: const DashboardScreen()));
    Future<void> pass(int seconds) async {
      for (var i = 0; i < seconds; i++) {
        await tester.pump(const Duration(seconds: 1));
      }
    }

    int cloudReads() => cloud.requests.length;
    await pass(35);
    SupervisorFeed.instance.resetForTest(); // its 20 s minimum age runs on the real clock
    final cloudOn = cloudReads();
    final supervisorOn = supervisorAnswers;
    await pass(31);
    expect(cloudReads(), greaterThan(cloudOn), reason: 'on screen the cloud list is read');
    expect(supervisorAnswers, greaterThan(supervisorOn), reason: 'on screen the supervisor is asked');

    await engineSays(AppLifecycleState.paused);
    SupervisorFeed.instance.resetForTest();
    await pass(1);
    final cloudOff = cloudReads();
    final supervisorOff = supervisorAnswers;
    await pass(95);
    expect(cloudReads(), cloudOff, reason: 'in the background the cloud list is not read');
    expect(supervisorAnswers, supervisorOff, reason: 'in the background the supervisor is not asked');

    await engineSays(AppLifecycleState.resumed);
    await pass(2);
    expect(cloudReads(), greaterThan(cloudOff), reason: 'back on screen: read at once, not up to 30 s later');
    expect(supervisorAnswers, greaterThan(supervisorOff));

    SessionRepository.instance.stopForeground();
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 10));
  });
}
