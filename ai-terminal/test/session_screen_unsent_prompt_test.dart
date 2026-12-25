// #919: a prompt sent while the socket is down sits in that connection's buffer. Rebuilding or
// closing the connection threw the buffer away, and the compose box was already empty.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/session_screen.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/services/session_selection.dart';
import 'package:ai_terminal/util/session_draft.dart';
import 'package:ai_terminal/widgets/compose_bar.dart';

Session _session(String token) => Session(
  id: 'sess-1',
  name: 'my-project',
  cwd: r'C:\dev\my-project',
  status: 'idle',
  claudeSessionId: null,
  lastActivity: 0,
  notifyLevel: 'important',
  // A numeric-IP dead port: the socket never connects, so every send is buffered.
  server: ServerConfig(name: 'Office', baseUrl: 'http://127.0.0.1:1', bearerToken: token),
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
}
