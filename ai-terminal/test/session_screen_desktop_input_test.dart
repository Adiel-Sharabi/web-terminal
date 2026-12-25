// Where desktop input lands (#923): the Paste button follows the view on screen, and a Tab
// hand-over leaves the terminal able to take the next keystroke.
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/session_screen.dart';
import 'package:ai_terminal/services/session_selection.dart';
import 'package:ai_terminal/widgets/compose_bar.dart';
import 'package:ai_terminal/widgets/conversation_view.dart';

Session _session({String? agent, String url = 'http://127.0.0.1:1'}) => Session(
  id: 'sess-1',
  name: 'my-project',
  cwd: r'C:\dev\my-project',
  status: 'idle',
  agent: agent,
  claudeSessionId: null,
  lastActivity: 0,
  notifyLevel: 'important',
  // The socket never connects (a dead port, or a server that refuses it), so every send is buffered.
  server: ServerConfig(name: 'Office', baseUrl: url, bearerToken: 't'),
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

String _boxText(WidgetTester tester) => tester.widget<TextField>(_box()).controller!.text;

String _typed(WidgetTester tester) {
  final dynamic state = tester.state(find.byType(SessionScreen));
  final connection = state.debugConnection as TerminalConnection;
  return [for (final w in connection.pendingWrites) w.data].join();
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    SessionSelection.instance.reset();
  });
  tearDown(() => SessionSelection.instance.reset());

  Future<void> open(WidgetTester tester, {Session? session}) async {
    await tester.pumpWidget(
      MaterialApp(home: SessionScreen(sessionId: 'sess-1', initialSession: session ?? _session())),
    );
    await _settle(tester);
  }

  /// A session with a Chat lens: that needs a server that says it serves transcripts.
  Future<Session> chatSession(WidgetTester tester) async {
    final before = HttpOverrides.current;
    HttpOverrides.global = null; // flutter_test answers every request with 400
    addTearDown(() => HttpOverrides.global = before);
    final server = (await tester.runAsync(() => HttpServer.bind(InternetAddress.loopbackIPv4, 0)))!;
    addTearDown(() => server.close(force: true));
    server.listen((request) {
      final isVersion = request.uri.path == '/api/version';
      request.response
        ..statusCode = isVersion ? 200 : 503
        ..headers.contentType = ContentType.json
        ..write(isVersion ? '{"version":"9","capabilities":["transcript"]}' : '{}')
        ..close();
    });
    return _session(agent: 'claude', url: 'http://127.0.0.1:${server.port}');
  }

  Future<void> close(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 30));
  }

  void clipboardHolds(WidgetTester tester, String text) {
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      return call.method == 'Clipboard.getData' ? <String, dynamic>{'text': text} : null;
    });
    addTearDown(() => tester.binding.defaultBinaryMessenger
        .setMockMethodCallHandler(SystemChannels.platform, null));
  }

  testWidgets('Paste in the Chat view goes to the message box', (tester) async {
    clipboardHolds(tester, 'from the clipboard');
    await open(tester, session: await chatSession(tester));
    // Real sockets only move inside runAsync, so give the capability answer a few rounds.
    for (var i = 0; i < 10 && find.byType(ConversationView).evaluate().isEmpty; i++) {
      await _settle(tester);
    }
    expect(find.byType(ConversationView), findsOneWidget, reason: 'the precondition: Chat is on screen');

    await tester.tap(find.byTooltip('Paste'));
    await _settle(tester);
    expect(_boxText(tester), 'from the clipboard');
    expect(_typed(tester), isEmpty, reason: 'not into the terminal behind the chat');
    await close(tester);
  });

  testWidgets('Paste in the Terminal view goes to the terminal', (tester) async {
    clipboardHolds(tester, 'from the clipboard');
    await open(tester);

    await tester.tap(find.byTooltip('Paste'));
    await _settle(tester);
    expect(_typed(tester), 'from the clipboard');
    expect(_boxText(tester), isEmpty);
    await close(tester);
  });

  testWidgets('after Tab on a / line, typing carries on in the terminal', (tester) async {
    await open(tester);
    await tester.tap(_box());
    await tester.enterText(_box(), '/co');
    await tester.pump();

    await tester.sendKeyEvent(LogicalKeyboardKey.tab);
    await _settle(tester);
    expect(_boxText(tester), isEmpty, reason: 'the precondition: the line was handed over');

    await tester.sendKeyDownEvent(LogicalKeyboardKey.keyM, character: 'm');
    await tester.sendKeyUpEvent(LogicalKeyboardKey.keyM);
    await tester.pump();
    expect(_typed(tester), '/co\tm');
    await close(tester);
  });

  testWidgets('Tab after a tap on Chat mid-line brings the terminal back', (tester) async {
    await open(tester, session: await chatSession(tester));
    for (var i = 0; i < 10 && find.byType(ConversationView).evaluate().isEmpty; i++) {
      await _settle(tester);
    }
    await tester.tap(_box());
    await tester.enterText(_box(), '/co');
    await _settle(tester);
    await tester.tap(find.byTooltip('Chat'));
    await _settle(tester);
    expect(find.byType(ConversationView), findsOneWidget, reason: 'the precondition: back on Chat, line still live');
    await tester.tap(_box());
    await tester.pump();

    await tester.sendKeyEvent(LogicalKeyboardKey.tab);
    await _settle(tester);
    expect(find.byType(ConversationView), findsNothing, reason: 'the line is in the terminal, so show it');
    await tester.sendKeyDownEvent(LogicalKeyboardKey.keyM, character: 'm');
    await tester.sendKeyUpEvent(LogicalKeyboardKey.keyM);
    await tester.pump();
    expect(_typed(tester), '/co\tm');
    await close(tester);
  });
}
