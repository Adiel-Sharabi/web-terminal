// The compose box against what really reached the session (#919, #921, #925).
//
// #919: a prompt sent while the socket is down sits in that connection's buffer. Rebuilding or
// closing the connection threw the buffer away, and the compose box was already empty.
import 'dart:async';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/services/dictation_service.dart';
import 'package:ai_terminal/screens/session_screen.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/services/session_selection.dart';
import 'package:ai_terminal/util/session_draft.dart';
import 'package:ai_terminal/widgets/compose_bar.dart';

Session _session(String token, {int port = 1}) => Session(
  id: 'sess-1',
  name: 'my-project',
  cwd: r'C:\dev\my-project',
  status: 'idle',
  claudeSessionId: null,
  lastActivity: 0,
  notifyLevel: 'important',
  // A numeric-IP dead port: the socket never connects, so every send is buffered.
  server: ServerConfig(name: 'Office', baseUrl: 'http://127.0.0.1:$port', bearerToken: token),
  autoCommand: '',
);

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 3; i++) {
    await tester.pump(const Duration(milliseconds: 100));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
  }
  await tester.pump();
}

Finder _box() => find.descendant(of: find.byType(ComposeBar), matching: find.byType(TextField));

Future<void> _send(WidgetTester tester, String text) async {
  await tester.enterText(_box(), text);
  await tester.pump();
  await tester.tap(find.descendant(of: find.byType(ComposeBar), matching: find.byIcon(Icons.send)));
  await tester.pump();
}

String _boxText(WidgetTester tester) => tester.widget<TextField>(_box()).controller!.text;

List<String> _buffered(WidgetTester tester) {
  final dynamic state = tester.state(find.byType(SessionScreen));
  final connection = state.debugConnection as TerminalConnection;
  return [for (final w in connection.pendingWrites) w.data];
}

/// Every request waits for [_open], so the screen stays in its history download.
class _Held extends HttpOverrides {
  _Held(this._open);
  final Future<void> _open;
  @override
  HttpClient createHttpClient(SecurityContext? context) => _HeldClient(_open);
}

class _HeldClient implements HttpClient {
  _HeldClient(this._open);
  final Future<void> _open;
  @override
  Future<HttpClientRequest> openUrl(String method, Uri url) async {
    // The error is made here, in the caller's zone: a completed error does not cross zones.
    await _open;
    throw const SocketException('no history');
  }
  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    SessionSelection.instance.reset();
  });
  tearDown(() => SessionSelection.instance.reset());

  Future<void> open(WidgetTester tester) async {
    await tester.pumpWidget(
      MaterialApp(home: SessionScreen(sessionId: 'sess-1', initialSession: _session('old'))),
    );
    await _settle(tester);
  }

  Future<void> close(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 30));
  }

  testWidgets('a rebuilt connection sends what the old one still held', (tester) async {
    await open(tester);
    await _send(tester, 'fix the build');
    expect(_boxText(tester), isEmpty);
    expect(_buffered(tester), ['fix the build\r'], reason: 'the precondition: it is only queued');
    final dynamic state = tester.state(find.byType(SessionScreen));
    final Object? first = state.debugConnection as Object?;

    SessionRepository.instance.debugSetSessions([_session('new')]);
    await _settle(tester);
    expect(identical(state.debugConnection, first), isFalse);
    expect(_buffered(tester), ['fix the build\r']);
    await close(tester);
  });

  testWidgets('backgrounding the app puts the unsent prompt back in the box', (tester) async {
    await open(tester);
    await _send(tester, 'fix the build');

    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    await _settle(tester);
    expect(_boxText(tester), 'fix the build');
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString(sessionDraftKey('sess-1')), 'fix the build', reason: 'the OS may kill the app now');
    for (final s in const [AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
      tester.binding.handleAppLifecycleStateChanged(s);
    }
    await _settle(tester);
    // This repository has no server, so the refresh on resume read the session as gone. Back it comes.
    SessionRepository.instance.debugSetSessions([_session('old')]);
    await _settle(tester);
    expect(_buffered(tester), isEmpty, reason: 'handed back, so not also sent');
    await close(tester);
  });

  testWidgets('leaving the screen keeps the unsent prompt as its draft', (tester) async {
    await open(tester);
    await _send(tester, 'fix the build');
    await tester.enterText(_box(), 'and then');
    await tester.pump();

    await close(tester);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString(sessionDraftKey('sess-1')), 'fix the build\nand then');
  });

  // #921: a '/' line is typed into the session as it is written, so box and session can disagree.
  String del(int n) => String.fromCharCode(0x7f) * n;

  TerminalConnection conn(WidgetTester tester) =>
      (tester.state(find.byType(SessionScreen)) as dynamic).debugConnection as TerminalConnection;

  for (final leave in const [true, false]) {
    testWidgets('${leave ? 'leaving the screen' : 'backgrounding'} takes the live line back out of the session',
        (tester) async {
      final before = HttpOverrides.current;
      HttpOverrides.global = null;
      addTearDown(() => HttpOverrides.global = before);
      final received = <String>[];
      late final HttpServer server;
      await tester.runAsync(() async {
        server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
        server.listen((request) async {
          if (WebSocketTransformer.isUpgradeRequest(request)) {
            final socket = await WebSocketTransformer.upgrade(request);
            socket.listen((m) {
              if (!'$m'.startsWith('{')) received.add('$m');
            });
          } else {
            request.response.statusCode = 404;
            await request.response.close();
          }
        });
      });
      addTearDown(() => server.close(force: true));

      await tester.pumpWidget(MaterialApp(
        home: SessionScreen(sessionId: 'sess-1', initialSession: _session('old', port: server.port)),
      ));
      // Real sockets: give them turns until the line arrives.
      Future<void> until(int count) async {
        for (var i = 0; i < 40 && received.length < count; i++) {
          await _settle(tester);
        }
      }

      // A line written before there is a connection is not streamed: wait for one.
      Object? connection() => (tester.state(find.byType(SessionScreen)) as dynamic).debugConnection as Object?;
      for (var i = 0; i < 40 && connection() == null; i++) {
        await _settle(tester);
      }
      await tester.enterText(_box(), '/co');
      await tester.pump();
      await until(1);
      expect(received, ['/co'], reason: 'the precondition: it streamed');

      if (leave) {
        await tester.pumpWidget(const SizedBox());
      } else {
        tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      }
      await until(2);
      expect(received, ['/co', del(3)]);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString(sessionDraftKey('sess-1')), '/co');
      if (!leave) {
        for (final state in const [AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
          tester.binding.handleAppLifecycleStateChanged(state);
        }
        await _settle(tester);
      }
      await close(tester);
      // A real socket closes a turn later and arms its own timer then: let both finish.
      await _settle(tester);
      await tester.pump(const Duration(seconds: 30));
    });
  }

  Future<void> lockAndReturn(WidgetTester tester) async {
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    await _settle(tester);
    for (final s in const [AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
      tester.binding.handleAppLifecycleStateChanged(s);
    }
    await _settle(tester);
    SessionRepository.instance.debugSetSessions([_session('old')]);
    await _settle(tester);
  }

  Future<void> tapSend(WidgetTester tester) async {
    await tester.tap(find.descendant(of: find.byType(ComposeBar), matching: find.byIcon(Icons.send)));
    await tester.pump();
  }

  testWidgets('a live line locked away while offline is erased on the next connection, then sent once',
      (tester) async {
    await open(tester);
    await tester.enterText(_box(), '/compact');
    await tester.pump();

    await lockAndReturn(tester);
    expect(_boxText(tester), '/compact');
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString(sessionDraftKey('sess-1')), '/compact');
    // The session may hold the line (it was typed before the drop): the new connection takes it back.
    expect(_buffered(tester), [del(8)]);
    await tapSend(tester);
    expect(_buffered(tester), [del(8), '/compact\r']);
    await close(tester);
  });

  testWidgets('a live line shortened while offline is erased for its longest', (tester) async {
    await open(tester);
    await tester.enterText(_box(), '/compact');
    await tester.pump();
    conn(tester).takeUnsent(); // as if it had reached the session before the drop
    await tester.enterText(_box(), '/co');
    await tester.pump();

    await lockAndReturn(tester);
    expect(_buffered(tester), [del(8)]);
    await close(tester);
  });

  testWidgets('a live command sent while offline and handed back is erased before it is sent again',
      (tester) async {
    await open(tester);
    await _send(tester, '/review');
    expect(_boxText(tester), isEmpty);

    await lockAndReturn(tester);
    expect(_boxText(tester), '/review');
    expect(_buffered(tester), [del(7)]);
    await tapSend(tester);
    expect(_buffered(tester), [del(7), '/review\r']);
    await close(tester);
  });

  testWidgets('two large prompts queued offline are both still there', (tester) async {
    await open(tester);
    final one = 'a' * 5000, two = 'b' * 5000;
    await _send(tester, one);
    await _send(tester, two);
    expect(_buffered(tester), hasLength(2));
    await close(tester);
  });

  testWidgets('a live line written while the screen is still connecting is sent whole', (tester) async {
    final history = Completer<void>();
    final before = HttpOverrides.current;
    HttpOverrides.global = _Held(history.future);
    addTearDown(() => HttpOverrides.global = before);

    await tester.pumpWidget(
      MaterialApp(home: SessionScreen(sessionId: 'sess-1', initialSession: _session('old'))),
    );
    await tester.pump();
    expect((tester.state(find.byType(SessionScreen)) as dynamic).debugConnection, isNull,
        reason: 'the precondition: nothing to type into yet');
    await tester.enterText(_box(), '/review');
    await tester.pump();
    history.complete();
    await _settle(tester);

    await tester.tap(find.descendant(of: find.byType(ComposeBar), matching: find.byIcon(Icons.send)));
    await tester.pump();
    expect(_buffered(tester), ['/review\r']);
    await close(tester);
  });

  testWidgets('a restored /status sent whole still holds the terminal for its output', (tester) async {
    SharedPreferences.setMockInitialValues({sessionDraftKey('sess-1'): '/status'});
    await open(tester);
    final dynamic state = tester.state(find.byType(SessionScreen));
    expect(state.debugCommandPinned, isFalse, reason: 'the precondition: a restored draft is not live');

    await tester.tap(find.descendant(of: find.byType(ComposeBar), matching: find.byIcon(Icons.send)));
    await tester.pump();
    expect(_buffered(tester), ['/status\r']);
    expect(state.debugCommandPinned, isTrue);
    await close(tester);
  });

  testWidgets('words dictated into a live line are sent with it', (tester) async {
    DictationService.debugSupportedOverride = true;
    addTearDown(() => DictationService.debugSupportedOverride = null);
    final messenger = tester.binding.defaultBinaryMessenger;
    messenger.setMockMethodCallHandler(const MethodChannel('wt/dictation'), (call) async => true);
    messenger.setMockStreamHandler(const EventChannel('wt/dictation/events'),
        MockStreamHandler.inline(onListen: (args, events) {}));

    await open(tester);
    await tester.enterText(_box(), '/review ');
    await tester.pump();
    final box = tester.widget<TextField>(_box()).controller!;
    await DictationService.instance.start(box);
    box.value = const TextEditingValue(text: '/review the diff');
    await tester.pump();
    expect(_buffered(tester), ['/review '], reason: '#291: the mic does not stream as it listens');

    await tester.tap(find.descendant(of: find.byType(ComposeBar), matching: find.byIcon(Icons.send)));
    await tester.pump();
    expect(_buffered(tester), ['/review ', 'the diff\r']);
    await close(tester);
  });

  testWidgets('leaving at once keeps the last characters in the draft', (tester) async {
    await open(tester);
    await tester.enterText(_box(), 'half a thought');
    await tester.pump();

    await close(tester);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString(sessionDraftKey('sess-1')), 'half a thought');
  });

  // #925
  testWidgets('Esc on a live line keeps the attached files', (tester) async {
    SharedPreferences.setMockInitialValues(
        {'wt_attach_sess-1': '[{"path":"C:/tmp/shot.png","name":"shot.png"}]'});
    await open(tester);
    await tester.enterText(_box(), '/');
    await tester.pump();
    expect(find.text('shot.png'), findsOneWidget, reason: 'the precondition: it is staged');

    tester.widget<ComposeBar>(find.byType(ComposeBar)).onEscape!();
    await _settle(tester);
    expect(_boxText(tester), isEmpty);
    expect(find.text('shot.png'), findsOneWidget);
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString('wt_attach_sess-1'), contains('shot.png'));
    await close(tester);
  });
}
