// #763 - the push that says an access key which renews by itself has not. It names no session and carries no
// words, so the app says what it is; sent as an `owner-wait` it would read "a request waits for your Approve".
import 'package:ai_terminal/services/notification_service.dart';
import 'package:ai_terminal/services/push_service.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// What FCM delivers (lib/fcm.js buildFcmMessage): no session.
const _push = {'kind': 'access-key', 'serverName': 'Office', 'sessionId': '', 'ts': '1000', 'deepLink': ''};
const _channel = MethodChannel('dexterous.com/flutter/local_notifications');

List<Map<Object?, Object?>> _mockPlugin() {
  final shown = <Map<Object?, Object?>>[];
  AndroidFlutterLocalNotificationsPlugin.registerWith();
  SharedPreferences.setMockInitialValues({});
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(_channel, (c) async {
    if (c.method == 'show') shown.add(c.arguments as Map<Object?, Object?>);
    return c.method == 'initialize' ? true : null;
  });
  return shown;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('is shown, in the background and with the app open, and says which server', () async {
    final shown = _mockPlugin();
    await NotificationService.showFromPush(_push);
    await PushService.onForegroundData(_push, refresh: () {});
    expect(shown, hasLength(2));
    for (final n in shown) {
      expect(n['title'], 'An access key needs your attention');
      expect(n['body'], 'A key that something uses to reach Office did not renew itself. It ends soon, or has ended');
      expect((n['platformSpecifics'] as Map<Object?, Object?>)['channelId'], NotificationService.channelOwnerWait);
      expect(NotificationService.tapFromPayload(n['payload'] as String?), isNull, reason: 'the tap opens the app and nothing else');
    }
    expect(shown.map((n) => n['id']).toSet(), hasLength(1));
  });

  test('two servers have a notice each', () async {
    final shown = _mockPlugin();
    await NotificationService.showFromPush(_push);
    await NotificationService.showFromPush({..._push, 'serverName': 'Home'});
    expect(shown.map((n) => n['id']).toSet(), hasLength(2));
  });
}
