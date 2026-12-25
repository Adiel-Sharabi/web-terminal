// #927: a session screen downloads history, then connects. An attempt that was overtaken (a newer
// one, the app going to the background, the session going away) must do neither.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:xterm/xterm.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/session_screen.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/services/session_selection.dart';

/// A server whose history download waits while [hold] is on.
class _History {
  _History(this._server) {
    _server.listen((request) async {
      final path = request.uri.path;
      if (path.endsWith('/scrollback')) {
        asked++;
        final wait = _gate;
        if (wait != null) await wait.future;
        request.response
          ..headers.contentType = ContentType.json
          ..write(jsonEncode({'data': 'HISTORY-LINE\r\n', 'total': 14, 'offset': 0, 'limit': 262144}));
      } else {
        if (path.startsWith('/ws')) sockets++; // refused, so the client keeps no live socket
        request.response.statusCode = 503;
      }
      await request.response.close();
    });
  }

  final HttpServer _server;
  Completer<void>? _gate;
  int asked = 0;
  int sockets = 0;
  String get url => 'http://127.0.0.1:${_server.port}';
  void hold() => _gate = Completer<void>();
  void release() {
    _gate?.complete();
    _gate = null;
  }
}

Session _session(String url, String token) => Session(
  id: 'sess-1',
  name: 'my-project',
  cwd: r'C:\dev\my-project',
  status: 'idle',
  claudeSessionId: null,
  lastActivity: 0,
  notifyLevel: 'important',
  server: ServerConfig(name: 'Office', baseUrl: url, bearerToken: token),
  autoCommand: '',
);

/// Real sockets only move inside runAsync.
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 8; i++) {
    await tester.pump(const Duration(milliseconds: 100));
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 20)));
  }
  await tester.pump();
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    SessionSelection.instance.reset();
  });
  tearDown(() => SessionSelection.instance.reset());

  Future<_History> serve(WidgetTester tester) async {
    final before = HttpOverrides.current;
    HttpOverrides.global = null; // flutter_test answers every request with 400
    addTearDown(() => HttpOverrides.global = before);
    final server = (await tester.runAsync(() => HttpServer.bind(InternetAddress.loopbackIPv4, 0)))!;
    addTearDown(() => server.close(force: true));
    return _History(server);
  }

  Future<void> open(WidgetTester tester, _History history) async {
    await tester.pumpWidget(
      MaterialApp(home: SessionScreen(sessionId: 'sess-1', initialSession: _session(history.url, 'a'))),
    );
    await _settle(tester);
  }

  Future<void> close(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 30));
  }

  Object? connectionOf(WidgetTester tester) {
    final dynamic state = tester.state(find.byType(SessionScreen));
    return state.debugConnection as Object?;
  }

  testWidgets('backgrounding during the history download cancels the connect', (tester) async {
    final history = await serve(tester);
    history.hold();
    await open(tester, history);
    expect(history.asked, greaterThan(0), reason: 'the precondition: the download is under way');

    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    await _settle(tester);
    history.release();
    await _settle(tester);
    expect(connectionOf(tester), isNull);
    expect(history.sockets, 0);
    // The binding keeps the lifecycle state across tests, and a paused one draws no frames.
    for (final s in const [AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
      tester.binding.handleAppLifecycleStateChanged(s);
    }
    await _settle(tester);
    await close(tester);
  });

  testWidgets('a session that goes away during the download is not connected to', (tester) async {
    final history = await serve(tester);
    history.hold();
    await open(tester, history);
    expect(history.asked, greaterThan(0), reason: 'the precondition: the download is under way');

    SessionRepository.instance.debugSetSessions(const []);
    await _settle(tester);
    history.release();
    await _settle(tester);
    expect(connectionOf(tester), isNull);
    expect(history.sockets, 0);
    await close(tester);
  });

  testWidgets('two overlapping attempts write the history once', (tester) async {
    final history = await serve(tester);
    await open(tester, history);
    for (var i = 0; i < 10 && connectionOf(tester) == null; i++) {
      await _settle(tester);
    }
    expect(connectionOf(tester), isA<TerminalConnection>(), reason: 'the precondition: attached, ${history.asked} asked');

    history.hold();
    SessionRepository.instance.debugSetSessions([_session(history.url, 'b')]);
    await _settle(tester);
    SessionRepository.instance.debugSetSessions([_session(history.url, 'c')]);
    await _settle(tester);
    history.release();
    await _settle(tester);

    final text = tester.widget<TerminalView>(find.byType(TerminalView)).terminal.buffer.getText();
    expect('HISTORY-LINE'.allMatches(text).length, 1);
    await close(tester);
  });
}
