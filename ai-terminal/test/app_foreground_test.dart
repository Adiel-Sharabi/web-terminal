// #1009 - a start with the screen off. Android pauses the app milliseconds after creating it, long
// before main.dart listens, so no pause is ever reported to the observer: the state at start has to
// be read. Counting as on screen kept every poll running in the background, and Android killed the
// app for its CPU use.
import 'dart:io';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/services/app_foreground.dart';
import 'package:ai_terminal/services/resource_monitor.dart';
import 'package:ai_terminal/services/session_repository.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  SharedPreferences.setMockInitialValues({}); // before the repository's first use, which reads them
  final repo = SessionRepository.instance;

  tearDown(repo.stopForeground);

  for (final state in [AppLifecycleState.paused, AppLifecycleState.detached]) {
    test('a start while ${state.name} polls nothing until the app is opened', () {
      startAppForeground(state);
      expect(repo.isForeground, isFalse);
      applyAppLifecycle(AppLifecycleState.resumed);
      expect(repo.isForeground, isTrue);
    });
  }

  // Not reported yet, or a window that is starting up: the list must load.
  for (final state in [null, AppLifecycleState.resumed, AppLifecycleState.inactive, AppLifecycleState.hidden]) {
    test('a start while ${state?.name ?? 'not reported'} polls', () {
      startAppForeground(state);
      expect(repo.isForeground, isTrue);
    });
  }

  test('paused stops the polls; inactive and hidden (a minimised desktop window) leave them', () {
    startAppForeground(null);
    applyAppLifecycle(AppLifecycleState.inactive);
    applyAppLifecycle(AppLifecycleState.hidden);
    expect(repo.isForeground, isTrue);
    applyAppLifecycle(AppLifecycleState.paused);
    expect(repo.isForeground, isFalse);
  });

  test('back on view without the focus (split screen): the list loads', () {
    startAppForeground(AppLifecycleState.paused);
    applyAppLifecycle(AppLifecycleState.hidden);
    expect(repo.isForeground, isFalse);
    applyAppLifecycle(AppLifecycleState.inactive);
    expect(repo.isForeground, isTrue);
  });

  test('a start off screen stops the load readings too', () {
    var told = 0;
    void heard() => told++;
    ResourceMonitor.instance.addListener(heard); // it says so each time it stops
    addTearDown(() => ResourceMonitor.instance.removeListener(heard));
    startAppForeground(AppLifecycleState.paused);
    expect(told, 1);
  });

  test('main.dart starts from the state the app is in, and nothing there starts the polls by itself', () {
    // The real app cannot be driven by a widget test (Firebase, the window), so the gate is on the source.
    final src = File('lib/main.dart').readAsStringSync();
    expect(src.contains('startAppForeground(WidgetsBinding.instance.lifecycleState)'), isTrue);
    expect(src.contains('applyAppLifecycle(state)'), isTrue);
    expect(src.contains('.startForeground('), isFalse);
  });
}
