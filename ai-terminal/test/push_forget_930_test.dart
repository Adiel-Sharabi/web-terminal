// #930: a server removed from the app is told to drop this phone, now or at a later start.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/settings_screen.dart';
import 'package:ai_terminal/services/push_forget.dart';
import 'package:ai_terminal/services/push_service.dart';
import 'package:ai_terminal/services/server_store.dart';

const _home = ServerConfig(name: 'Home', baseUrl: 'http://100.1.1.1:7681', bearerToken: 't1');

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  /// What a run asked to be taken off, as `url token fcmToken`.
  Future<List<String>> run({List<ServerConfig> configured = const [], Object? error, DateTime? now}) async {
    final asked = <String>[];
    await PushForget.run('fcm:1', configured: configured, now: now, unregister: (server, fcmToken) async {
      asked.add('${server.baseUrl} ${server.bearerToken} $fcmToken');
      if (error != null) throw error;
    });
    return asked;
  }

  test('a removed server is told once', () async {
    await PushForget.add(_home);
    expect(await run(), ['http://100.1.1.1:7681 t1 fcm:1']);
    expect(await run(), isEmpty);
  });

  test('a server that does not answer is told at a later run', () async {
    await PushForget.add(_home);
    await run(error: const ApiException(0, 'unreachable'));
    await run(error: const SocketException('down'));
    await run(error: const ApiException(500, 'broken'));
    expect(await run(), hasLength(1));
    expect(await run(), isEmpty);
  });

  test('a server that no longer knows the device, or the token, is not asked again', () async {
    for (final status in [404, 401]) {
      await PushForget.add(_home);
      await run(error: ApiException(status, 'no'));
      expect(await run(), isEmpty, reason: '$status');
    }
  });

  test('a server that is configured again stays registered', () async {
    await PushForget.add(_home);
    expect(await run(configured: const [_home]), isEmpty);
    expect(await run(), isEmpty);
  });

  test('a removal older than a token can live is given up', () async {
    await PushForget.add(_home, now: DateTime(2026, 1, 1));
    expect(await run(now: DateTime(2026, 6, 1)), isEmpty);
    expect((await SharedPreferences.getInstance()).getString(PushForget.storageKey), isNull);
  });

  test('the server is asked with DELETE, the FCM token as one path segment', () async {
    final before = HttpOverrides.current;
    HttpOverrides.global = null;
    addTearDown(() => HttpOverrides.global = before);
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    final asked = <String>[];
    server.listen((request) async {
      asked.add('${request.method} ${request.uri.pathSegments.join('|')}');
      request.response.write(jsonEncode({'ok': true}));
      await request.response.close();
    });
    final client = ApiClient(ServerConfig(name: 'x', baseUrl: 'http://127.0.0.1:${server.port}', bearerToken: 't'));
    addTearDown(client.close);
    await client.unregisterDevice('abc:APA91/x');
    expect(asked, ['DELETE api|push|devices|abc:APA91/x']);
  });

  testWidgets('removing a server in Settings asks it to drop this phone', (tester) async {
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([
        {'name': _home.name, 'baseUrl': _home.baseUrl, 'bearerToken': _home.bearerToken},
      ]),
    });
    final store = ServerStore.forTest();
    await store.init();
    final removed = <String>[];
    await tester.pumpWidget(MaterialApp(
      home: SettingsScreen(store: store, onRemoved: (s) async => removed.add(s.baseUrl)),
    ));
    await tester.ensureVisible(find.byIcon(Icons.delete_outline));
    await tester.pumpAndSettle();
    await tester.tap(find.byIcon(Icons.delete_outline));
    await tester.pumpAndSettle();
    await tester.tap(find.widgetWithText(FilledButton, 'Remove'));
    await tester.pumpAndSettle();
    expect(store.servers, isEmpty);
    expect(removed, [_home.baseUrl]);
  });

  test('a server removed and added back registers this phone again', () async {
    const office = ServerConfig(name: 'Office', baseUrl: 'http://100.1.1.2:7681', bearerToken: 't2');
    final changes = StreamController<List<ServerConfig>>(sync: true);
    var registered = 0;
    final sub = PushService.watchServers(changes.stream, const [_home, office], () => registered++);
    addTearDown(() async {
      await sub.cancel();
      await changes.close();
    });
    changes.add(const [_home, office]);
    changes.add(const [office]);
    expect(registered, 0, reason: 'nothing gained: the first emission and a removal');
    changes.add(const [office, _home]);
    expect(registered, 1);
  });
}
