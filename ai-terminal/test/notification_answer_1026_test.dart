// #1026 - a waiting question's notification carries its options as buttons. A press answers only
// the question the buttons were made from, once, with the phone unlocked, and says what happened.
import 'dart:async';
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/services/notification_answer.dart';
import 'package:ai_terminal/services/notification_service.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/util/notif_answer.dart';
import 'package:flutter/services.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _channel = MethodChannel('dexterous.com/flutter/local_notifications');
const _origin = 'https://office.test';

/// The body of `GET pending-question`.
Map<String, Object?> _body({
  String id = 'hook-s1-7',
  String question = 'Ship it now?',
  List<String> options = const ['Yes', 'No'],
  bool multi = false,
  bool preview = false,
  bool expect = true,
  int questions = 1,
}) =>
    {
      'pending': true,
      'answerExpect': ?(expect ? true : null),
      'question': {
        'toolUseId': id,
        'questions': [
          for (var i = 0; i < questions; i++)
            {
              'header': 'Ship',
              'question': question,
              'multiSelect': multi,
              'hasPreview': preview,
              'options': [for (final o in options) {'label': o}],
            },
        ],
      },
    };

PendingQuestion _q(Map<String, Object?> body) => PendingQuestion.fromJson(body)!;

/// The server a press talks to.
class _Server {
  /// What the next reads of the question return, then [now] for ever. Null body: nothing pending.
  Map<String, Object?>? now = _body();
  final List<Map<String, Object?>> posted = [];
  int reads = 0;

  /// The status and error of `/answer`; 202 takes it (and the question goes).
  int status = 202;
  String error = '';

  /// What the reads throw instead of answering.
  bool offline = false;
  bool postThrows = false;

  /// Whether an accepted answer makes the question go.
  bool clears = true;

  Completer<void>? holdRead;

  http.Client get client => MockClient((req) async {
        if (offline) throw http.ClientException('offline');
        if (req.method == 'GET') {
          reads++;
          await holdRead?.future;
          return http.Response(jsonEncode(now ?? {'pending': false}), 200);
        }
        posted.add(jsonDecode(req.body) as Map<String, Object?>);
        if (postThrows) throw http.ClientException('reset');
        if (status != 202) {
          return http.Response(error.isEmpty ? '' : jsonEncode({'error': error}), status);
        }
        if (clears) now = null;
        return http.Response(jsonEncode({'ok': true, 'ms': 0}), 202);
      });
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  late List<MethodCall> calls;
  late _Server server;
  final realClient = NotificationAnswer.client;
  final realWords = NotificationService.readAttention;
  final realQuestion = NotificationService.readQuestion;
  final realBudget = NotificationAnswer.budget;
  final realPoll = NotificationAnswer.pollEvery;

  List<Map<Object?, Object?>> shown() =>
      [for (final c in calls) if (c.method == 'show') c.arguments as Map<Object?, Object?>];
  Map<Object?, Object?> android(Map<Object?, Object?> n) => n['platformSpecifics'] as Map<Object?, Object?>;
  List<Map<Object?, Object?>> buttons(Map<Object?, Object?> n) =>
      [for (final a in (android(n)['actions'] as List?) ?? const []) a as Map<Object?, Object?>];
  List<String> titles(Map<Object?, Object?> n) => [for (final b in buttons(n)) b['title'] as String];
  List<String> notices() => [
        for (final n in shown())
          if (android(n)['tag'] == 'wt-answer-s1') n['body'] as String
      ];

  Map<String, String> push({String kind = 'approval', Map<String, String> more = const {}, String ts = '100'}) =>
      {'kind': kind, 'sessionId': 's1', 'serverName': 'Home', 'ts': ts, 'origin': _origin, ...more};

  /// Shows the push and returns the session's notification.
  Future<Map<Object?, Object?>> alert({String kind = 'approval', Map<String, String> more = const {}, String ts = '100'}) async {
    await NotificationService.showFromPush(push(kind: kind, more: more, ts: ts));
    return shown().lastWhere((n) => android(n)['tag'] == 'wt-s1');
  }

  NotificationResponse pressOf(Map<Object?, Object?> n, String actionId) => NotificationResponse(
        notificationResponseType: NotificationResponseType.selectedNotificationAction,
        id: n['id'] as int,
        actionId: actionId,
        payload: n['payload'] as String,
      );

  setUp(() {
    calls = [];
    server = _Server();
    AndroidFlutterLocalNotificationsPlugin.registerWith();
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([{'name': 'Office', 'baseUrl': _origin, 'bearerToken': 't'}]),
    });
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger.setMockMethodCallHandler(_channel, (c) async {
      calls.add(c);
      return c.method == 'initialize' ? true : null;
    });
    NotificationAnswer.client = (s) => ApiClient(s, httpClient: server.client);
    NotificationAnswer.budget = const Duration(milliseconds: 400);
    NotificationAnswer.pollEvery = const Duration(milliseconds: 20);
    NotificationService.readAttention = (o, id) async => null;
    NotificationService.readQuestion = (o, id) async => server.now == null ? null : _q(server.now!);
  });
  tearDown(() {
    NotificationAnswer.client = realClient;
    NotificationAnswer.budget = realBudget;
    NotificationAnswer.pollEvery = realPoll;
    NotificationService.readAttention = realWords;
    NotificationService.readQuestion = realQuestion;
  });

  group('which notification gets buttons', () {
    test('a live single question: its options, numbered, in the body and on the buttons', () async {
      final n = await alert();
      expect(n['body'], 'Ship it now?\n1. Yes\n2. No');
      expect(titles(n), ['1. Yes', '2. No', 'Notify level']);
      expect([for (final b in buttons(n)) b['authenticationRequired']], [true, true, false]);
      // A press answers without opening the app, and leaves the notification to the handler.
      expect([for (final b in buttons(n).take(2)) b['showsUserInterface']], [false, false]);
      expect([for (final b in buttons(n).take(2)) b['cancelNotification']], [false, false]);
    });

    test('three options fill the buttons; "Notify level" has no room', () async {
      server.now = _body(options: ['A', 'B', 'C']);
      expect(titles(await alert()), ['1. A', '2. B', '3. C']);
    });

    test('four options: two and "More"', () async {
      server.now = _body(options: ['A', 'B', 'C', 'D']);
      final n = await alert();
      expect(titles(n), ['1. A', '2. B', 'More']);
      expect(buttons(n)[2]['authenticationRequired'], isFalse);
    });

    test('an owner-wait push of a session with a live question has them too', () async {
      expect(titles(await alert(kind: 'owner-wait')), ['1. Yes', '2. No', 'Notify level']);
    });

    for (final (why, body) in [
      ('several parts', _body(questions: 2)),
      ('multi-select', _body(multi: true)),
      ('a preview layout', _body(preview: true)),
      ('five options', _body(options: ['A', 'B', 'C', 'D', 'E'])),
      ('one option', _body(options: ['A'])),
      ('a server that would not check the press', _body(expect: false)),
      ('a question read from the transcript', _body(id: 'toolu_01ABC')),
    ]) {
      test('$why: no answer buttons, a tap opens the app', () async {
        server.now = body;
        final n = await alert();
        expect(titles(n), ['Notify level']);
        expect(n['body'], 'A session needs your approval. Could not read the details from its server.');
        expect(jsonDecode(n['payload'] as String), isNot(contains('answer')));
      });
    }

    for (final (why, kind, more) in [
      ('a summary', 'owner-wait', {'count': '3'}),
      ('a request waiting for Approve', 'owner-wait', {'ask': 'message'}),
      ('a finished session', 'idle', <String, String>{}),
    ]) {
      test('$why asks no question', () async {
        NotificationService.readQuestion = (o, id) async => fail('not asked');
        final n = await alert(kind: kind, more: more);
        expect(titles(n).where((t) => t != 'Notify level'), isEmpty);
      });
    }

    test('a question read that fails or hangs does not hold the notification back', () async {
      NotificationService.readQuestion = (o, id) async => throw Exception('offline');
      expect(titles(await alert()), ['Notify level']);
    });

    test('the payload and the marks carry neither the question nor the token', () async {
      final n = await alert();
      final payload = n['payload'] as String;
      for (final secret in ['Ship', 'Yes', 'bearer', '"t"']) {
        expect(payload, isNot(contains(secret)), reason: secret);
      }
      await NotificationAnswer.press(pressOf(n, 'answer-0'));
      final marks = (await SharedPreferences.getInstance()).getString(NotificationAnswer.marksPrefKey)!;
      expect(marks, isNot(contains('Ship')));
      expect(marks, isNot(contains('Yes')));
    });

    test('a tap on the notification still opens the session', () async {
      final n = await alert();
      expect(NotificationService.tapFromPayload(n['payload'] as String), const NotificationTap('s1', 'approval'));
    });
  });

  group('a press', () {
    test('answers that question once, names it, and says it went in', () async {
      final n = await alert();
      await NotificationAnswer.press(pressOf(n, 'answer-1'));
      expect(server.posted, hasLength(1));
      expect(server.posted.single['expect'], {'toolUseId': 'hook-s1-7'});
      expect((server.posted.single['frames'] as List).first, containsPair('keys', '2'));
      expect(notices().first, startsWith('Sending your answer.'));
      expect(notices().last, 'Your answer (option 2) was sent.');
      expect(calls.where((c) => c.method == 'cancel'), hasLength(1), reason: 'the buttons go at the press');
      // The result has its own slot, silent, and its tap opens the session.
      final result = shown().last;
      expect(android(result)['silent'], isTrue);
      expect(android(result)['timeoutAfter'], 60000);
      expect(NotificationService.tapFromPayload(result['payload'] as String)!.sessionId, 's1');
    });

    test('a second press of the same notification sends nothing more', () async {
      final n = await alert();
      server.clears = false;
      await NotificationAnswer.press(pressOf(n, 'answer-0'));
      await NotificationAnswer.press(pressOf(n, 'answer-1'));
      expect(server.posted, hasLength(1));
    });

    test('two presses at the same time send once', () async {
      final n = await alert();
      server.holdRead = Completer<void>();
      final a = NotificationAnswer.press(pressOf(n, 'answer-0'));
      final b = NotificationAnswer.press(pressOf(n, 'answer-1'));
      await Future<void>.delayed(const Duration(milliseconds: 30));
      server.holdRead!.complete();
      await Future.wait([a, b]);
      expect(server.posted, hasLength(1));
    });

    test('a repeat push for an answered question has no buttons', () async {
      final n = await alert();
      server.clears = false;
      await NotificationAnswer.press(pressOf(n, 'answer-0'));
      expect(titles(await alert(ts: '200')), ['Notify level']);
    });

    for (final (why, now, words) in [
      ('gone', null, 'Not sent: this question is no longer being asked.'),
      ('another one', _body(question: 'Delete it?'), 'Not sent: the question has changed. Open the session.'),
      ('the same words under a new id', _body(id: 'hook-s1-9'), 'Not sent: the question has changed. Open the session.'),
      ('no longer answerable', _body(expect: false), 'Not sent: it cannot be answered from here now. Open the session.'),
    ]) {
      test('the question is $why: nothing is sent, and the phone says so', () async {
        final n = await alert();
        server.now = now;
        await NotificationAnswer.press(pressOf(n, 'answer-0'));
        expect(server.posted, isEmpty);
        expect(notices().last, words);
      });
    }

    test('the server cannot be reached: not sent, and a later alert offers the buttons again', () async {
      final n = await alert();
      server.offline = true;
      await NotificationAnswer.press(pressOf(n, 'answer-0'));
      expect(server.posted, isEmpty);
      expect(notices().last, 'Not sent: the server could not be reached.');
      expect(titles(await alert(ts: '200')), ['1. Yes', '2. No', 'Notify level']);
    });

    test('the server was removed from the app: not sent', () async {
      final n = await alert();
      await (await SharedPreferences.getInstance()).setString(ServerStore.storageKey, '[]');
      await NotificationAnswer.press(pressOf(n, 'answer-0'));
      expect(server.posted, isEmpty);
      expect(notices().last, 'Not sent: this server is no longer set up in the app.');
    });

    for (final (status, error, words) in [
      (409, 'question-changed', 'Not sent: that question is no longer on screen.'),
      (409, 'question-already-answered', 'Not sent: that question was already answered.'),
      (409, 'permission-pending', 'Not sent: a permission request is waiting on screen. Open the session.'),
      (409, 'an answer is already being typed into this session', 'Not sent: another answer is being typed into the session.'),
      (401, 'unauthorized', 'Not sent: the server no longer accepts this phone.'),
      (404, 'session not found', 'Not sent: the session is no longer there.'),
      (400, 'bad frames', 'Not sent: the server refused it. Open the session to answer.'),
      (404, '', 'Not sent: this server is too old to take an answer from here.'),
    ]) {
      test('refused $status $error: says nothing was sent, and the question is free again', () async {
        final n = await alert();
        server
          ..status = status
          ..error = error;
        await NotificationAnswer.press(pressOf(n, 'answer-0'));
        expect(notices().last, words);
        expect(titles(await alert(ts: '200')), ['1. Yes', '2. No', 'Notify level']);
      });
    }

    for (final (why, set) in <(String, void Function(_Server))>[
      ('the connection drops during the send', (s) => s.postThrows = true),
      ('the server fails', (s) => s.status = 502),
    ]) {
      test('$why: "may not have been sent", and it is never sent again', () async {
        final n = await alert();
        set(server);
        await NotificationAnswer.press(pressOf(n, 'answer-0'));
        await NotificationAnswer.press(pressOf(n, 'answer-0'));
        expect(server.posted, hasLength(1));
        expect(notices().last, 'Your answer may not have been sent. Open the session to check.');
        // Kept as sent, not as a check in progress: it must outlast the minute a check lapses in.
        final marks = (await SharedPreferences.getInstance()).getString(NotificationAnswer.marksPrefKey)!;
        expect((jsonDecode(marks) as Map).values.single, containsPair('posted', true));
        expect(titles(await alert(ts: '200')), ['Notify level']);
      });
    }

    test('accepted but the question stays: it does not claim success', () async {
      final n = await alert();
      server.clears = false;
      await NotificationAnswer.press(pressOf(n, 'answer-0'));
      expect(notices().last, 'Sent, but the question still shows. Open the session to check.');
    });

    test('accepted, then the same question read from the transcript: still not a success', () async {
      final n = await alert();
      server.clears = false;
      server.holdRead = Completer<void>()..complete();
      final real = server.client;
      NotificationAnswer.client = (s) => ApiClient(s, httpClient: MockClient((req) async {
            final res = await http.Response.fromStream(await real.send(http.Request(req.method, req.url)..body = req.body));
            if (req.method == 'POST') server.now = _body(id: 'toolu_01ABC', expect: false);
            return res;
          }));
      await NotificationAnswer.press(pressOf(n, 'answer-0'));
      expect(notices().last, 'Sent, but the question still shows. Open the session to check.');
    });

    test('a press the phone dropped as locked says so, sends nothing and leaves the buttons', () async {
      final n = await alert();
      await NotificationAnswer.press(pressOf(n, '${kLockedPressPrefix}answer-0'));
      expect(server.reads, 0);
      expect(server.posted, isEmpty);
      expect(notices(), ['Not sent: the phone was locked. Unlock it and press again.']);
      expect([for (final c in calls) if (c.method == 'cancel') c], isEmpty);
      // Nothing was claimed: the next press goes through.
      await NotificationAnswer.press(pressOf(n, 'answer-0'));
      expect(server.posted, hasLength(1));
    });

    test('asking whether a question was answered writes nothing', () async {
      final prefs = await SharedPreferences.getInstance();
      expect(await NotificationAnswer.isTaken('k'), isFalse);
      expect(prefs.getString(NotificationAnswer.marksPrefKey), isNull);
    });

    test('a button that is not an answer is left alone', () async {
      final n = await alert();
      await NotificationAnswer.press(pressOf(n, kNotifyLevelActionId));
      expect(server.reads, 0);
      expect(notices(), isEmpty);
    });
  });

  group('More and Back', () {
    setUp(() => server.now = _body(options: ['A', 'B', 'C', 'D']));

    test('show the other two, and answer the one pressed', () async {
      final first = await alert();
      await NotificationAnswer.press(pressOf(first, 'answer-page-1'));
      final second = shown().last;
      expect(android(second)['tag'], 'wt-s1');
      expect(android(second)['silent'], isTrue);
      expect(titles(second), ['3. C', '4. D', 'Back']);
      expect(server.posted, isEmpty);
      await NotificationAnswer.press(pressOf(second, 'answer-page-0'));
      expect(titles(shown().last), ['1. A', '2. B', 'More']);
      await NotificationAnswer.press(pressOf(second, 'answer-3'));
      expect((server.posted.single['frames'] as List).first, containsPair('keys', '4'));
    });

    test('an ended question is never given buttons again', () async {
      final first = await alert();
      server.now = null;
      await NotificationAnswer.press(pressOf(first, 'answer-page-1'));
      expect(shown().last['body'], 'This question is no longer being asked.');
      expect(titles(shown().last), ['Notify level']);
    });

    test('a changed question is said, not shown under the old buttons', () async {
      final first = await alert();
      server.now = _body(question: 'Another?', options: ['X', 'Y']);
      await NotificationAnswer.press(pressOf(first, 'answer-page-1'));
      expect(shown().last['body'], 'The question has changed. Open the session to answer.');
      expect(titles(shown().last), ['Notify level']);
    });

    test('an unreachable server leaves the buttons where they are', () async {
      final first = await alert();
      final before = shown().length;
      server.offline = true;
      await NotificationAnswer.press(pressOf(first, 'answer-page-1'));
      expect(shown().length, before + 1);
      expect(notices().last, 'Could not reach the server. Open the session to answer.');
    });
  });

  group('marks', () {
    test('a check that never finished lapses; a sent answer is kept a day', () {
      final m = AnswerMarks.empty();
      expect(m.claim('k', 0), isTrue);
      expect(m.claim('k', 1000), isFalse);
      expect(m.claim('k', AnswerMarks.checkingMs + 1), isTrue);
      m.posted('k', 100000);
      expect(m.taken('k', 100000 + AnswerMarks.postedMs - 1), isTrue);
      expect(m.taken('k', 100000 + AnswerMarks.postedMs + 1), isFalse);
      final back = AnswerMarks.fromJson(jsonDecode(jsonEncode(m.toJson(100001))));
      expect(back.taken('k', 100002), isTrue);
    });
  });

  group('the background handler', () {
    test('tells Android it is done, so the send is not cut off early', () async {
      final n = await alert();
      await notificationTapBackground(pressOf(n, 'answer-0'));
      final done = calls.where((c) => c.method == 'actionHandled').single;
      expect(done.arguments, {'id': n['id'], 'actionId': 'answer-0'});
      expect(calls.indexOf(done), greaterThan(calls.lastIndexWhere((c) => c.method == 'show')),
          reason: 'after the result is up');
    });
  });
}
