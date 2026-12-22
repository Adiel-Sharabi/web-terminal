// #830 - a phone notification says what is asked. The push is content-free: the words are read from the
// server that sent it, and only from a server this app is configured with. No answer: it says so. What
// ended meanwhile is not shown. A batch has one sound. A tap opens the session.
import 'dart:async';
import 'dart:convert';

import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/services/notification_service.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _channel = MethodChannel('dexterous.com/flutter/local_notifications');
const _origin = 'https://office.test';

AttentionInfo _info(String kind, {String reason = '', String name = 'fix-login', bool cleared = false, String? summary, String? asked, String last = ''}) =>
    AttentionInfo.fromJson({
      'kind': kind, 'reason': reason, 'name': name, 'cleared': cleared, 'serverName': 'Office', 'at': 1,
      'lastMessage': last, 'summary': summary, 'asked': asked,
    });

Map<String, String> _push(String kind, {String id = 's1', String ts = '100', Map<String, String> more = const {}}) =>
    {'kind': kind, 'sessionId': id, 'serverName': 'Home', 'ts': ts, 'origin': _origin, ...more};

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late List<MethodCall> calls;
  late List<String> asked;
  final realReader = NotificationService.readAttention;

  Iterable<Map<Object?, Object?>> shown() => calls.where((c) => c.method == 'show').map((c) => c.arguments as Map<Object?, Object?>);
  void answer(FutureOr<AttentionInfo?> Function(String id) f) => NotificationService.readAttention = (o, id) async {
        asked.add('$o|$id');
        return f(id);
      };

  setUp(() {
    calls = [];
    asked = [];
    AndroidFlutterLocalNotificationsPlugin.registerWith();
    SharedPreferences.setMockInitialValues({});
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(_channel, (c) async {
      calls.add(c);
      return c.method == 'initialize' ? true : null;
    });
  });
  tearDown(() => NotificationService.readAttention = realReader);

  test('a session this phone never listed is named, and its question shown', () async {
    answer((_) => _info('owner-wait', reason: 'Waiting on you: Ship it?\n- Yes (recommended)\n- No'));
    await NotificationService.showFromPush(_push('owner-wait'));
    expect(asked, ['$_origin|s1']);
    final n = shown().single;
    expect(n['title'], 'fix-login · Home');
    expect(n['body'], 'Waiting on you: Ship it?\n- Yes (recommended)\n- No');
  });

  test('no answer: shown all the same, and says the details could not be read', () async {
    answer((_) => throw Exception('offline'));
    await NotificationService.showFromPush(_push('owner-wait'));
    expect(shown().single['body'], 'A session waits on you. Could not read the details from its server.');
  });

  test('a push from an older server (no origin) asks nobody and reads as before', () async {
    answer((_) => fail('not asked'));
    await NotificationService.showFromPush({..._push('owner-wait')}..remove('origin'));
    expect(asked, isEmpty);
    expect(shown().single['body'], 'A session waits on you');
  });

  test('what ended before it was shown is not shown; a summary always is', () async {
    answer((_) => _info('owner-wait', reason: 'x', cleared: true));
    await NotificationService.showFromPush(_push('owner-wait'));
    expect(shown(), isEmpty);
    await NotificationService.showFromPush(_push('owner-wait', more: {'count': '3'}));
    expect(shown(), hasLength(1));
  });

  test('a batch has one sound', () async {
    answer((id) => _info('owner-wait', reason: 'q $id'));
    await Future.wait([
      NotificationService.showFromPush(_push('owner-wait')),
      NotificationService.showFromPush(_push('owner-wait', id: 's2', more: {'silent': '1'})),
    ]);
    expect([for (final n in shown()) (n['platformSpecifics'] as Map)['silent']], [false, true]);
  });

  group('wordsFor', () {
    ({String title, String body}) w(String kind, AttentionInfo? i, {int? count}) =>
        NotificationService.wordsFor(kind, name: 'n', serverName: 'Home', info: i, count: count, asked: true);
    test('approval: the question or the tool; the reason when neither is known', () {
      expect(w('approval', _info('approval', reason: 'needs approval', asked: 'Which?\n- A')).body, 'Which?\n- A');
      expect(w('approval', _info('approval', reason: 'needs approval')).body, 'needs approval');
    });
    test('finished: the TL;DR, else the last message, cut', () {
      expect(w('idle', _info('idle', summary: 'All green.', last: 'long')).body, 'Finished: All green.');
      expect(w('idle', _info('idle', last: 'x' * 900)).body.length, lessThan(320));
      expect(w('idle', _info('idle')).body, 'n finished');
    });
    test('words about another kind are not used', () {
      expect(w('owner-wait', _info('approval', reason: 'other')).body, 'n waits on you');
    });
    test('a summary lists what waits', () {
      final s = w('owner-wait', _info('owner-wait', reason: '3 things wait on you\n- a: x\n- b: y'), count: 3);
      expect(s, (title: '3 things wait on you', body: '- a: x\n- b: y'));
      expect(w('idle', _info('idle', reason: 'a\nb'), count: 2), (title: 'Home', body: '2 sessions while it was quiet'));
    });
  });

  test('only a configured server is asked: its token goes nowhere else', () async {
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([{'name': 'Office', 'baseUrl': _origin, 'bearerToken': 't'}]),
    });
    expect((await ServerStore.storedServer('$_origin/'))?.bearerToken, 't');
    expect(await ServerStore.storedServer('https://evil.test'), isNull);
    expect(await ServerStore.storedServer(''), isNull);
  });

  test('a summary\'s payload reads back as one', () {
    expect(NotificationService.tapFromPayload(NotificationService.payloadFor('owner-wait', 's', 'Home', count: 3)),
        const NotificationTap('s', 'owner-wait', summary: true));
    expect(NotificationService.tapFromPayload(NotificationService.payloadFor('owner-wait', 's', 'Home', count: 1)),
        const NotificationTap('s', 'owner-wait'));
  });
}
