/// Firebase Cloud Messaging wiring: permission, token registration and the
/// data-only background handler that renders notifications with the app killed.
///
/// Push messages are content-free wake-ups. In the **foreground** an incoming
/// message just triggers an in-app refresh (no notification, except the two in
/// [PushService.onForegroundData]). In the
/// **background/killed** state, [firebaseMessagingBackgroundHandler] runs in a
/// separate isolate and must self-initialize Firebase + notifications and post
/// a visible notification — this is the app's critical delivery path.
library;

import 'dart:async';

import 'package:device_info_plus/device_info_plus.dart';
import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart' show visibleForTesting;

import '../api/api_client.dart';
import '../api/models.dart';
import '../util/device_name.dart';
import 'app_config.dart';
import 'notification_service.dart';
import 'push_forget.dart';
import 'request_popup.dart';
import 'server_store.dart';
import 'session_repository.dart';

/// Top-level FCM background handler. Runs in its own isolate when a data
/// message arrives while the app is backgrounded or killed; self-initializes
/// Firebase + [NotificationService] and renders the notification.
///
/// Register it from `main()` before `runApp` via
/// `FirebaseMessaging.onBackgroundMessage(firebaseMessagingBackgroundHandler)`,
/// or rely on [PushService.init] which registers it defensively.
@pragma('vm:entry-point')
Future<void> firebaseMessagingBackgroundHandler(RemoteMessage message) async {
  await Firebase.initializeApp();
  await NotificationService.init();
  await NotificationService.showFromPush(_stringData(message.data));
}

/// Owns FCM setup and device registration for the running app.
class PushService {
  PushService._();

  static bool _initialized = false;
  static String? _token;
  static StreamSubscription<List<ServerConfig>>? _serversSub;

  /// #930 - calls [register] when a server URL appears that was not in the list before: removing one
  /// takes this phone off it, so adding it (back) has to put the phone on again.
  @visibleForTesting
  static StreamSubscription<List<ServerConfig>> watchServers(
    Stream<List<ServerConfig>> changes,
    Iterable<ServerConfig> known,
    void Function() register,
  ) {
    var urls = {for (final s in known) s.baseUrl};
    return changes.listen((servers) {
      final now = {for (final s in servers) s.baseUrl};
      final gained = now.difference(urls).isNotEmpty;
      urls = now;
      if (gained) register();
    });
  }

  /// Registers this device's FCM token with every configured server. Call it
  /// AFTER the server store has loaded (see [init]); a no-op when push is off
  /// or no token was issued.
  static Future<void> registerCurrentToken() async {
    final token = _token;
    if (token == null) return;
    _serversSub ??= watchServers(
      ServerStore.instance.changes,
      AppConfig.servers,
      () => unawaited(registerCurrentToken()),
    );
    // #930 - in this order: a removed address may be another name of a server still configured.
    await PushForget.run(token, configured: AppConfig.servers);
    await registerOnAllServers(token);
  }

  /// #930 - takes this device off a server just removed from the app, now or at a later start.
  static Future<void> serverRemoved(ServerConfig server) async {
    if (!_initialized) return; // no push on this platform
    await PushForget.add(server);
    await registerCurrentToken();
  }

  /// Requests notification permission, registers the FCM token with every
  /// configured server, and wires token-refresh + foreground handlers.
  /// Idempotent.
  ///
  /// Assumes `Firebase.initializeApp()` has already run in `main()`.
  static Future<void> init() async {
    if (_initialized) return;
    _initialized = true;

    FirebaseMessaging.onBackgroundMessage(firebaseMessagingBackgroundHandler);
    await NotificationService.init();

    final messaging = FirebaseMessaging.instance;
    await messaging.requestPermission();

    // NOT registered here: at this point (before bootApp) ServerStore has not
    // loaded its servers, so AppConfig.servers is empty and nothing would be
    // registered. main() calls [registerCurrentToken] once the store is ready.
    _token = await messaging.getToken();

    messaging.onTokenRefresh.listen((t) {
      _token = t; // #930 - the one a removed server must be told to drop
      unawaited(registerOnAllServers(t));
    });

    FirebaseMessaging.onMessage.listen((m) {
      unawaited(onForegroundData(_stringData(m.data)));
    });
  }

  /// A message that arrived while the app is in the foreground: refresh the in-app
  /// list; the OS notification is rendered only from the background handler (avoid
  /// double-notifying). Two exceptions, since that handler does not run here:
  /// a 'clear' (another device opened/dismissed the session) must still cancel this
  /// device's OS notification (#2) - showFromPush's 'clear' branch cancels rather
  /// than posts; and the Claude-logins notice (#814) is about no session, so no
  /// screen would say it. A message about a request waiting for approval (#829) reads
  /// the requests again at once, for its pop-up.
  @visibleForTesting
  static Future<void> onForegroundData(Map<String, String> data, {void Function()? refresh, void Function()? checkRequests}) {
    final kind = data['kind'];
    if ((data['requestId'] ?? '').isNotEmpty) {
      if (checkRequests != null) {
        checkRequests();
      } else {
        unawaited(RequestPopup.instance.checkRequests());
      }
    }
    final done = kind == 'clear' || kServerKinds.contains(kind)
        ? NotificationService.showFromPush(data)
        : Future<void>.value();
    if (refresh != null) {
      refresh();
    } else {
      unawaited(SessionRepository.instance.refresh());
    }
    return done;
  }

  /// Registers [token] with `POST /api/push/devices` on every configured
  /// server, tolerating (and skipping) any server that is unreachable.
  static Future<void> registerOnAllServers(String token) async {
    final name = await _deviceName();
    await Future.wait(AppConfig.servers.map((server) async {
      final client = ApiClient(server);
      try {
        await client.registerDevice(token, deviceName: name);
      } catch (_) {
        // A server may be offline at registration time; a later call covers it.
      } finally {
        client.close();
      }
    }));
  }
}

/// This device's label for the server's push list (see [pushDeviceName]).
Future<String> _deviceName() async {
  try {
    final info = await DeviceInfoPlugin().androidInfo;
    return pushDeviceName(info.manufacturer, info.model);
  } catch (_) {
    return pushDeviceName(null, null);
  }
}

/// Coerces an FCM `data` map (values arrive as strings on the wire, but the
/// type is `Map<String, dynamic>`) to `Map<String, String>`.
Map<String, String> _stringData(Map<String, dynamic> data) =>
    data.map((k, v) => MapEntry(k, v?.toString() ?? ''));
