// #1026 - a notification button answers a waiting question without opening the app. Three things
// outside Dart make that safe, and none of them fails loudly: the vendored plugin's patches (the
// unlock), the override that builds against that copy, and the manifest receiver (without it a
// press does nothing at all).
import 'dart:io';

import 'package:ai_terminal/util/notif_answer.dart';

import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';

const _root = 'third_party/flutter_local_notifications';
const _java = '$_root/android/src/main/java/com/dexterous/flutterlocalnotifications';
const _mark = 'WEB-TERMINAL PATCH (#1026)';

String _read(String path) => File(path).readAsStringSync().replaceAll('\r\n', '\n');

void main() {
  test('every patched file of the vendored plugin still carries its marker', () {
    for (final f in [
      '$_root/android/build.gradle',
      '$_java/ActionBroadcastReceiver.java',
      '$_java/FlutterLocalNotificationsPlugin.java',
      '$_java/models/NotificationAction.java',
      '$_root/lib/src/platform_flutter_local_notifications.dart',
      '$_root/lib/src/platform_specifics/android/method_channel_mappers.dart',
      '$_root/lib/src/platform_specifics/android/notification_details.dart',
    ]) {
      expect(_read(f), contains(_mark), reason: f);
    }
  });

  test('the app builds against the vendored copy', () {
    expect(_read('pubspec.yaml'), contains('  flutter_local_notifications:\n    path: third_party/flutter_local_notifications'));
  });

  test('a button that needs the unlock asks Android for it, and a locked phone drops the press', () {
    final plugin = _read('$_java/FlutterLocalNotificationsPlugin.java');
    expect(plugin, contains('actionBuilder.setAuthenticationRequired(true);'));
    // Below Android 12 there is no unlock to ask for: the button is not offered.
    expect(plugin, contains('if ((authRequired || pagesThem) && VERSION.SDK_INT < VERSION_CODES.S) {'));
    final receiver = _read('$_java/ActionBroadcastReceiver.java');
    expect(receiver, contains('intent.getBooleanExtra(AUTHENTICATION_REQUIRED, false) && isLocked(context)'));
    expect(receiver, contains('keyguard.isDeviceLocked()'));
  });

  test('a locked press is re-checked, then handed to the app under the prefix it reads', () {
    final receiver = _read('$_java/ActionBroadcastReceiver.java');
    expect(receiver, contains('LOCKED_PREFIX = "$kLockedPressPrefix";'));
    expect(receiver, contains('UNLOCK_WAIT_MS'));
    // One hold per press: a second press of a button must not release the first one's.
    expect(receiver, contains('Map<String, ArrayDeque<PendingResult>>'));
  });

  test('below Android 12 the page button goes with the answer buttons', () {
    final plugin = _read('$_java/FlutterLocalNotificationsPlugin.java');
    expect(plugin, contains('action.id.startsWith("$kAnswerPagePrefix")'));
  });

  test('the unlock request travels from Dart', () {
    const action = AndroidNotificationAction('a', 'A', authenticationRequired: true);
    expect(action.authenticationRequired, isTrue);
    expect(const AndroidNotificationAction('a', 'A').authenticationRequired, isFalse);
    expect(_read('$_root/lib/src/platform_specifics/android/method_channel_mappers.dart'),
        contains("'authenticationRequired': e.authenticationRequired"));
  });

  test('the manifest declares the receiver a button press is delivered to, to this app only', () {
    final manifest = _read('android/app/src/main/AndroidManifest.xml');
    final receiver = RegExp(r'<receiver[^>]*?ActionBroadcastReceiver"[^>]*?/>', dotAll: true).firstMatch(manifest);
    expect(receiver, isNotNull);
    expect(receiver!.group(0), contains('android:exported="false"'));
  });
}
