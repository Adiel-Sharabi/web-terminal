// #975 - "Cloud" in the New session sheet: offered only for a server that has it; the start keeps
// the text and its request id across a failure, so a retry can neither lose nor double it.
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/cloud_models.dart';
import 'package:ai_terminal/services/cloud_feed.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/cloud_start_form.dart';
import 'package:ai_terminal/widgets/new_session_sheet.dart';

import 'support/cloud_server.dart';

final _serverPicker = find.byKey(const ValueKey('new-session-server'));
final _prompt = find.byKey(const ValueKey('cloud-prompt'));
final _start = find.byKey(const ValueKey('cloud-start'));

Future<void> _open(
  WidgetTester tester,
  FakeCloud cloud, {
  bool has = true,
  bool startOnCloud = true,
  List<CloudSession>? created,
}) async {
  tester.view.physicalSize = const Size(900, 1800);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(MaterialApp(
    theme: AppTheme.dark,
    home: Scaffold(
      body: Builder(
        builder: (context) => ElevatedButton(
          onPressed: () => showNewSessionSheet(
            context,
            servers: const [cloudTestServer],
            initialServer: cloudTestServer,
            onCreated: (_) {},
            clientBuilder: cloud.client,
            recordCreated: (_) {},
            supportsCloud: (_) => has,
            startOnCloud: startOnCloud,
            onCloudCreated: (_, s) => created?.add(s),
          ),
          child: const Text('open'),
        ),
      ),
    ),
  ));
  await tester.tap(find.text('open'));
  await tester.pumpAndSettle();
}

Future<void> _press(WidgetTester tester) async {
  await tester.ensureVisible(_start);
  await tester.tap(_start);
  await tester.pumpAndSettle();
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    CloudStartDraft.clear();
    CloudFeed.instance.resetForTest();
  });

  testWidgets('a server without the capability offers no Cloud entry', (tester) async {
    await _open(tester, FakeCloud(), has: false, startOnCloud: false);
    await tester.tap(_serverPicker);
    await tester.pumpAndSettle();
    expect(find.text('Cloud'), findsNothing);
  });

  testWidgets('picking Cloud swaps the form; the environment follows the project', (tester) async {
    final cloud = FakeCloud();
    await _open(tester, cloud, startOnCloud: false);
    expect(find.text('Working directory'), findsOneWidget);
    await tester.tap(_serverPicker);
    await tester.pumpAndSettle();
    await tester.tap(find.text('Cloud').last);
    await tester.pumpAndSettle();
    expect(find.text('Working directory'), findsNothing);
    expect(find.text('Default'), findsOneWidget, reason: 'preselected from the project');
    expect(find.text('Account default'), findsNothing, reason: 'it could not be honoured for this project');

    await tester.tap(find.byKey(const ValueKey('cloud-project')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('plain').last);
    await tester.pumpAndSettle();
    expect(find.text('Account default'), findsOneWidget);
    await tester.enterText(_prompt, 'go');
    await _press(tester);
    expect(cloud.bodies('/sessions').single.containsKey('environment'), isFalse);
  });

  testWidgets('an empty prompt starts nothing and says why', (tester) async {
    final cloud = FakeCloud();
    await _open(tester, cloud);
    await tester.enterText(_prompt, '   ');
    await _press(tester);
    expect(find.text('Write what it should do.'), findsOneWidget);
    expect(cloud.bodies('/sessions'), isEmpty);
  });

  testWidgets('a failure keeps the text; a retry of the same text carries the same request id', (tester) async {
    final cloud = FakeCloud()..onStart = (_) => FakeCloud.json({'error': 'two are starting already'}, 429);
    final created = <CloudSession>[];
    await _open(tester, cloud, created: created);
    const text = 'line one\nline "two" % & \\ -x';
    await tester.enterText(_prompt, text);
    await _press(tester);
    expect(find.text('Could not start: two are starting already'), findsOneWidget);
    expect(tester.widget<TextField>(_prompt).controller!.text, text);

    // Closed and opened again: nothing is lost, and it is still the same start.
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(tester.widget<TextField>(_prompt).controller!.text, text);

    cloud.onStart = null;
    await _press(tester);
    final sent = cloud.bodies('/sessions');
    expect(sent.map((b) => b['prompt']), [text, text]);
    expect(sent[0]['environment'], 'Default');
    expect(sent[1]['requestId'], sent[0]['requestId']);
    expect(created.single.state, CloudState.starting);
    expect(_prompt, findsNothing, reason: 'the sheet closed');
    expect(CloudStartDraft.prompt, isEmpty);
    expect(CloudFeed.instance.listingFor(cloudTestServer.baseUrl)!.sessions.single.id, 'local-1');
  });

  testWidgets('a changed text is a new start', (tester) async {
    final cloud = FakeCloud()..onStart = (_) => FakeCloud.json({'error': 'no'}, 429);
    await _open(tester, cloud);
    await tester.enterText(_prompt, 'first');
    await _press(tester);
    await tester.enterText(_prompt, 'second');
    await _press(tester);
    final sent = cloud.bodies('/sessions');
    expect(sent[1]['requestId'], isNot(sent[0]['requestId']));
  });

  testWidgets('an answer to an earlier start leaves newer words alone', (tester) async {
    final answer = Completer<void>();
    final cloud = FakeCloud()
      ..onStart = (_) async {
        await answer.future;
        return FakeCloud.json({'session': cloudJson(state: 'starting')}, 202);
      };
    await _open(tester, cloud);
    await tester.enterText(_prompt, 'first');
    await tester.ensureVisible(_start);
    await tester.tap(_start);
    await tester.pump();
    await tester.tap(find.text('Cancel'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    await tester.enterText(_prompt, 'second, not started');
    answer.complete();
    await tester.pumpAndSettle();
    expect(CloudStartDraft.prompt, 'second, not started');
  });

  testWidgets('Start is off only while the request is in flight', (tester) async {
    final answer = Completer<void>();
    final cloud = FakeCloud()
      ..onStart = (_) async {
        await answer.future;
        return FakeCloud.json({'error': 'frozen', 'reason': 'usage-freeze'}, 409);
      };
    await _open(tester, cloud);
    expect(tester.widget<FilledButton>(_start).onPressed, isNotNull);
    await tester.enterText(_prompt, 'go');
    await tester.ensureVisible(_start);
    await tester.tap(_start);
    await tester.pump();
    expect(tester.widget<FilledButton>(_start).onPressed, isNull);
    answer.complete();
    await tester.pumpAndSettle();
    expect(tester.widget<FilledButton>(_start).onPressed, isNotNull);
    expect(find.text('Could not start: frozen'), findsOneWidget);
  });
}
