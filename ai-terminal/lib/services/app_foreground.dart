// #1009 - what the app's own polls do as the app comes on screen and leaves it: the one place that
// decides, for the start and for every change after it.
import 'package:flutter/widgets.dart';

import 'resource_monitor.dart';
import 'session_repository.dart';
import 'ui_events.dart';

/// At start, with the state the app is in [now] (null: none reported yet).
///
/// Android can pause the app milliseconds after creating it (opened with the screen off), before
/// anything here listens. That pause is never reported again, so it is read: counting as on screen
/// kept every poll running until the app was next opened and left.
void startAppForeground(AppLifecycleState? now) => applyAppLifecycle(switch (now) {
      AppLifecycleState.paused || AppLifecycleState.detached => now!,
      _ => AppLifecycleState.resumed,
    });

/// At every change of state.
void applyAppLifecycle(AppLifecycleState state) {
  // #608 - a screen visit never spans the background.
  final onView = uiForegroundFor(state);
  if (onView != null) UiEvents.instance.setForeground(onView);
  switch (state) {
    case AppLifecycleState.resumed:
      SessionRepository.instance.startForeground();
      // #152 — the load view polls a process query out of every server; a
      // backgrounded app has no screen showing it, so it must not keep paying.
      ResourceMonitor.instance.startForeground();
    case AppLifecycleState.paused:
    case AppLifecycleState.detached:
      SessionRepository.instance.stopForeground();
      ResourceMonitor.instance.stopForeground();
    case AppLifecycleState.inactive:
    case AppLifecycleState.hidden:
      break;
  }
}
