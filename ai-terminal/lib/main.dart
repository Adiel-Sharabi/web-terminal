// App entry point. Firebase + push bring-up mirrors where the Phase 1 spike
// (former `SpikeApp`) did it, but delegates the actual work to
// `PushService` — see `lib/services/push_service.dart`.
import 'dart:async';
import 'dart:io' show Platform;

import 'package:firebase_core/firebase_core.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';

import 'app_boot.dart';
import 'screens/home_shell.dart';
import 'screens/session_screen.dart';
import 'screens/whats_new_dialog.dart';
import 'services/desktop_alert_service.dart';
import 'services/detach_window_service.dart';
import 'services/notification_service.dart';
import 'services/prefs_file_guard.dart';
import 'services/push_service.dart';
import 'services/server_store.dart';
import 'services/cluster_discovery.dart';
import 'services/resource_monitor.dart';

// #380 - moved beside SessionScreen, which now opens sessions on the stack too.
export 'screens/session_screen.dart' show sessionRouteName, resolveNotificationStack;
import 'services/session_repository.dart';
import 'services/session_selection.dart';
import 'services/ui_events.dart';
import 'theme/app_theme.dart';
import 'util/open_inbox.dart';

/// Lets the notification-tap listener navigate without a `BuildContext`.
final navigatorKey = GlobalKey<NavigatorState>();

/// What a notification tap should DO with the navigation stack (issue #76).
///
/// On a wide window the app's normal shape is a master-detail split, where a
/// session is opened by SELECTING it — so pushing a route covers the very
/// layout the user is in and forces a Back press to get the list back. On a
/// narrow window there is no split to select into and the push is correct,
/// which is exactly what #45 specified and verified.
///
/// Pure so the rule can be tested without a navigator: the *decision* is the
/// part that was wrong, and it was wrong because nothing ever consulted the
/// breakpoint. Mirrors [_AiTerminalAppState._openSession].
enum NotificationOpen {
  /// Set the shared selection and reveal the split (no route is pushed).
  selectInSplit,

  /// Push one screen above the list, per #45.
  pushRoute,
}

NotificationOpen planNotificationOpen({required bool splitCanSelect}) =>
    splitCanSelect ? NotificationOpen.selectInSplit : NotificationOpen.pushRoute;

/// Where a notification tap goes (#492): the session it is about, or the one Needs-you
/// inbox. Only an owner-wait push opens the inbox; every other kind keeps opening its
/// session. Pure, so the decision is testable without a navigator.
enum NotificationTarget { session, inbox }

NotificationTarget planNotificationTarget(String? kind) =>
    kind == 'owner-wait' ? NotificationTarget.inbox : NotificationTarget.session;

/// How the inbox is opened: [openInbox], or a test's spy.
typedef InboxOpener = void Function(NavigatorState nav, {String? focusSessionId});

/// What a notification tap does (#492): a session kind opens its session
/// ([openSession], by id); an owner-wait pops everything a session pushed earlier
/// (back to the first route) and opens the ONE inbox with that session's item focused.
/// A seam apart from the widget, so the wiring is testable with a navigator.
void handleNotificationTap(
  NavigatorState nav,
  NotificationTap tap, {
  required void Function(String sessionId) openSession,
  InboxOpener inbox = openInbox,
}) {
  if (planNotificationTarget(tap.kind) == NotificationTarget.session) {
    openSession(tap.sessionId);
    return;
  }
  nav.popUntil((route) => route.isFirst);
  inbox(nav, focusSessionId: tap.sessionId);
}

/// FCM push + local notifications are mobile-only (firebase_messaging has no
/// desktop support). On Windows/macOS/Linux the app is a full terminal client
/// minus background push — everything else works.
bool get pushSupported => !kIsWeb && (Platform.isAndroid || Platform.isIOS);

Future<void> main(List<String> args) async {
  WidgetsFlutterBinding.ensureInitialized();
  // A `--session <baseUrl> <id>` launch is a detached single-session window
  // (issue #14); a normal launch shows the dashboard.
  final detached = DetachWindow.parseArgs(args);
  if (pushSupported) {
    // PUSH IS AN ENHANCEMENT, NEVER A STARTUP DEPENDENCY — and this block is
    // the only reason the app can fail to start at all.
    //
    // Both of these awaits sit BEFORE runApp(), so anything they throw aborts
    // main() and the process comes up with no widget tree: the activity is
    // resumed, the process is alive and drawing nothing. There is no crash
    // dialog and no error on screen, which is the worst shape a failure can
    // take — indistinguishable from a hang.
    //
    // Measured on the tablet (SM-X306B) 2026-08-30 running 1.65.0+138:
    //   Unhandled Exception: [firebase_messaging/unknown]
    //   java.io.IOException: FCM Registration failed!
    //     #3 MethodChannelFirebaseMessaging.getToken
    //     #4 PushService.init (push_service.dart:56)
    //     #5 main (main.dart:89)
    // -> black screen. The S25 on the identical build was unaffected, because
    // FCM registration happened to succeed there. That asymmetry is the point:
    // getToken() depends on Play Services state and the network at launch, so
    // it can fail on any device at any time, with no code change. This was
    // never a regression — the await has been here since the app entered the
    // repo — it was a latent trap waiting for a device to trip it.
    //
    // So: degrade to "no notifications", never to "no app".
    try {
      await Firebase.initializeApp();
      await PushService.init();
    } catch (e, st) {
      // Deliberately swallowed. Nothing here is recoverable at startup and
      // nothing here is worth a blank screen; the terminal client itself does
      // not need FCM to work.
      debugPrint('push init failed — continuing without notifications: $e\n$st');
    }
  }
  // Pre-warm the server store so the dashboard's server list is already
  // loaded on the first frame. The pinned Favorites group needs no local
  // pre-warm (#60): favorite/favoriteRank ride on Session itself, straight
  // from the server — DashboardScreen's own migrateOnce handles the old
  // per-device list, if any.
  //
  // #486: on Windows a crash can zero-fill the prefs file, and the plugin's
  // unguarded decode then threw out of ServerStore.init() before runApp - the
  // process lived on with no window at all. bootApp owns the order.
  final root = await bootApp(
    guard: guardPrefsFileForPlatform,
    store: () => ServerStore.instance,
    settingsDir: () async => (await prefsDirForPlatform())?.path,
    app: (notice) => AiTerminalApp(detached: detached, startupNotice: notice),
  );
  if (root is AiTerminalApp) {
    // #97: adopt any peer the cluster advertises that this device does not
    // have yet. Deliberately NOT awaited - it makes network calls, and a slow
    // or unreachable server must never delay the first frame. The store emits
    // when the list changes, so the dashboard picks up new servers as they
    // arrive. Safe to fire and forget: a round that reaches nothing changes
    // nothing.
    unawaited(ClusterDiscovery(store: ServerStore.instance).refresh());
  }
  // Push registration needs the loaded server list, so it follows bootApp.
  if (pushSupported) unawaited(PushService.registerCurrentToken());
  runApp(root);
}

class AiTerminalApp extends StatefulWidget {
  const AiTerminalApp({super.key, this.detached, this.startupNotice});

  /// Non-null when this instance was launched as a detached window for one
  /// session (issue #14) — the app opens straight into that [SessionScreen]
  /// instead of the dashboard.
  final DetachedTarget? detached;

  /// Shown once in a dialog after the first frame — today only #486's "the
  /// settings file was damaged and was repaired" sentence.
  final String? startupNotice;

  @override
  State<AiTerminalApp> createState() => _AiTerminalAppState();
}

class _AiTerminalAppState extends State<AiTerminalApp>
    with WidgetsBindingObserver {
  StreamSubscription<NotificationTap>? _tapSub;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    final notice = widget.startupNotice;
    if (notice != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        final ctx = navigatorKey.currentContext;
        if (ctx == null) return;
        showDialog<void>(
          context: ctx,
          builder: (c) => AlertDialog(
            title: const Text('Settings repaired'),
            content: SelectableText(notice),
            actions: [
              TextButton(onPressed: () => Navigator.of(c).pop(), child: const Text('OK')),
            ],
          ),
        );
      });
    }
    // After an update, open "What's new" once (the main window only).
    if (widget.detached == null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        final ctx = navigatorKey.currentContext;
        if (ctx != null) unawaited(maybeShowWhatsNew(ctx));
      });
    }
    SessionRepository.instance.startForeground();
    unawaited(UiEvents.instance.start()); // #608 - screen visits and push opens, sent every minute
    if (pushSupported) {
      _tapSub = NotificationService.onNotificationTap.listen(_openTap);
      // Foreground/background taps arrive on the stream above; a tap that
      // cold-started the app (process was killed) is only recoverable via this
      // one-shot launch-details check.
      NotificationService.initialTap().then((tap) {
        if (tap != null) _openTap(tap);
      });
    } else if (DesktopAlertService.supported && widget.detached == null) {
      // Desktop has no FCM (issue #16): raise OS toasts locally from the live
      // session stream, and route a toast tap to open that session. A detached
      // single-session window (issue #14) skips this — only the main window
      // owns alerting, so events aren't toasted once per open window.
      unawaited(DesktopAlertService.instance.start());
      _tapSub = NotificationService.onNotificationTap.listen(_openTap);
      // Issue #20: a toast clicked while the app was CLOSED cold-launches it.
      // The foreground stream above only covers taps while running; the
      // cold-launch payload is recoverable only via this one-shot launch-details
      // check — the desktop branch was missing it, so a closed-app toast click
      // opened the app but routed nowhere.
      NotificationService.initialTap().then((tap) {
        if (tap != null) _openTap(tap);
      });
    }
  }

  void _openTap(NotificationTap tap) {
    // #608 - a push opened (FCM on a phone, a desktop toast): counted by kind, nothing else.
    UiEvents.instance.pushOpened(tap.kind, via: pushSupported ? 'push' : 'toast');
    final nav = navigatorKey.currentState;
    if (nav == null) return;
    handleNotificationTap(nav, tap, openSession: _openSession);
  }

  void _openSession(String sessionId) {
    final nav = navigatorKey.currentState;
    if (nav == null) return;

    // #76: on a wide window, open the session the way the app normally does —
    // by selecting it in the split — instead of pushing a full-screen route
    // over the layout. Both paths now agree on one answer to "which session is
    // showing" (SessionSelection), rather than each having its own.
    if (planNotificationOpen(splitCanSelect: SessionSelection.instance.splitMounted) ==
        NotificationOpen.selectInSplit) {
      // Reveal the split: a route pushed while the window was narrow, or by
      // Fork / the list, would otherwise still be covering it.
      nav.popUntil((route) => route.isFirst);
      SessionSelection.instance.select(sessionId);
      return;
    }

    // Exactly one session screen above the list (#45); see openSessionOnStack.
    openSessionOnStack(nav, sessionId);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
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

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _tapSub?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'AiTerminal',
      debugShowCheckedModeBanner: false,
      navigatorKey: navigatorKey,
      theme: AppTheme.dark,
      darkTheme: AppTheme.dark,
      themeMode: ThemeMode.dark,
      home: widget.detached == null
          ? const HomeShell()
          : SessionScreen(
              sessionId: widget.detached!.sessionId,
              standalone: true,
            ),
    );
  }
}
