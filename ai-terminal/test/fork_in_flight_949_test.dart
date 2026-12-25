// #949 - a fork is one create call: a second tap while the server is slow started a
// second agent resuming the same conversation.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/session_action_sheet.dart';

const _server = ServerConfig(name: 'Home', baseUrl: 'http://x', bearerToken: 't');

Session _session(String id) => Session(
      id: id,
      name: 'proj',
      cwd: r'C:\dev\proj',
      status: 'idle',
      claudeSessionId: 'claude-$id',
      lastActivity: 0,
      notifyLevel: 'important',
      server: _server,
      autoCommand: 'claude',
    );

/// Holds every create open until [answer] completes it.
class _SlowServer {
  final held = <Completer<http.Response>>[];
  final renamed = <String>[];

  ApiClient client() => ApiClient(
        _server,
        httpClient: MockClient((req) {
          if (req.method == 'POST' && req.url.path == '/api/sessions') {
            final c = Completer<http.Response>();
            held.add(c);
            return c.future;
          }
          if (req.method == 'PATCH') renamed.add('${req.url.path} ${req.body}');
          return Future.value(http.Response('{}', 200));
        }),
      );

  void answer(int i, {int status = 200}) => held[i].complete(
        http.Response(jsonEncode({'id': 'forked-$i', 'name': 'proj (fork)', 'favorite': true}), status),
      );
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('the sheet: a second tap starts nothing, and the row says a fork is running', (tester) async {
    final slow = _SlowServer();
    final forked = <Session>[];
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: Builder(
            builder: (context) => ElevatedButton(
              onPressed: () => showSessionActionsSheet(
                context,
                _session('a'),
                onChanged: () {},
                onForked: forked.add,
                canClearWait: false,
                canMove: false,
                api: slow.client(),
              ),
              child: const Text('open'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();

    await tester.tap(find.text('Fork session'));
    await tester.pump();
    await tester.pump();
    expect(find.text('Forking...'), findsOneWidget);
    await tester.tap(find.text('Forking...'), warnIfMissed: false);
    await tester.pump();
    await tester.pump();

    expect(slow.held, hasLength(1));
    slow.answer(0);
    await tester.pumpAndSettle();
    expect(forked.map((s) => s.id), ['forked-0']);
    expect(find.text('Fork session'), findsNothing, reason: 'the sheet closed once');
    expect(find.text('open'), findsOneWidget, reason: 'and nothing under it was popped');
  });

  testWidgets('the sheet: a fork that answers late leaves a dialog opened meanwhile, which still works', (tester) async {
    final slow = _SlowServer();
    final forked = <Session>[];
    await tester.pumpWidget(
      MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: Builder(
            builder: (context) => ElevatedButton(
              onPressed: () => showSessionActionsSheet(
                context,
                _session('d'),
                onChanged: () {},
                onForked: forked.add,
                canClearWait: false,
                canMove: false,
                api: slow.client(),
              ),
              child: const Text('open'),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Fork session'));
    await tester.pump();
    await tester.tap(find.text('Rename'));
    await tester.pumpAndSettle();
    expect(find.byType(AlertDialog), findsOneWidget);

    slow.answer(0);
    await tester.pumpAndSettle();
    expect(forked, hasLength(1));
    expect(find.byType(AlertDialog), findsOneWidget);

    await tester.enterText(find.descendant(of: find.byType(AlertDialog), matching: find.byType(TextField)), 'new name');
    await tester.tap(find.widgetWithText(FilledButton, 'Rename'));
    await tester.pumpAndSettle();
    expect(slow.renamed, ['/api/sessions/d {"name":"new name"}']);
    expect(find.byType(AlertDialog), findsNothing);
    expect(find.text('Fork session'), findsNothing, reason: 'the rename closed the sheet');
    expect(find.text('open'), findsOneWidget);
  });

  test('createFork: one in flight per session, another session is not held, and it frees on failure', () async {
    final slow = _SlowServer();
    final api = slow.client();

    final first = createFork(api, _session('b'));
    expect(await createFork(api, _session('b')), isNull);
    expect(isForking(_session('b')), isTrue);
    final other = createFork(api, _session('c'));
    await pumpEventQueue();
    expect(slow.held, hasLength(2));

    final firstFails = expectLater(first, throwsA(anything));
    slow.answer(0, status: 500);
    slow.answer(1);
    await firstFails;
    expect(await other, isNotNull);
    expect(isForking(_session('b')), isFalse);

    final again = createFork(api, _session('b'));
    await pumpEventQueue();
    slow.answer(2);
    expect(await again, isNotNull);
  });
}
