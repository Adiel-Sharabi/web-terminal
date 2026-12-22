// #781: a token renewed or healed while a session screen is open. The screen's client and its
// terminal socket are built with one token and reconnect with it for as long as they live, so a
// renewal (old token dies a week later) or a heal (old token already dead) has to rebuild both.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/session_screen.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/services/session_selection.dart';

Session _session(String token) => Session(
  id: 'sess-1',
  name: 'my-project',
  cwd: r'C:\dev\my-project',
  status: 'idle',
  claudeSessionId: null,
  lastActivity: 0,
  notifyLevel: 'important',
  // A numeric-IP dead port, as in session_gone_exit_test: no DNS timer left pending.
  server: ServerConfig(name: 'Office', baseUrl: 'http://127.0.0.1:1', bearerToken: token),
  autoCommand: '',
);

/// An attach awaits subscription cancels, which only finish on a real-async turn.
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 3; i++) {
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

  testWidgets('a new token rebuilds the client and the socket; the same token does not', (
    tester,
  ) async {
    await tester.pumpWidget(
      MaterialApp(
        home: SessionScreen(sessionId: 'sess-1', initialSession: _session('old')),
      ),
    );
    await _settle(tester);

    final dynamic state = tester.state(find.byType(SessionScreen));
    expect(state.debugApiToken, 'old');
    final Object? first = state.debugConnection as Object?;
    expect(first, isNotNull, reason: 'the screen has attached');
    final int checks = state.debugTranscriptChecks as int;

    SessionRepository.instance.debugSetSessions([_session('old')]);
    await _settle(tester);
    expect(identical(state.debugConnection, first), isTrue,
        reason: 'an ordinary refresh must not drop the terminal');

    SessionRepository.instance.debugSetSessions([_session('new')]);
    await _settle(tester);
    expect(state.debugApiToken, 'new');
    expect(identical(state.debugConnection, first), isFalse,
        reason: 'the socket holds the old token for life, so it is replaced');
    expect(state.debugTranscriptChecks, checks + 1,
        reason: 'a dead token was answered "no Chat view": ask again');

    // Backgrounded: the socket is closed on purpose and must stay closed.
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
    await _settle(tester);
    expect(state.debugConnection, isNull);
    SessionRepository.instance.debugSetSessions([_session('newer')]);
    await _settle(tester);
    expect(state.debugApiToken, 'newer');
    expect(state.debugConnection, isNull, reason: 'resume attaches, a refresh must not');
    for (final state in const [AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
      tester.binding.handleAppLifecycleStateChanged(state);
    }
    await _settle(tester);

    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 30));
  });
}
