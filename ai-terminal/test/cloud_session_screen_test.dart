// #975 - the cloud chat: only /api/cloud is ever asked; a failed read keeps what is shown; a refused
// message comes back and a doubtful one does not; reading stops when the work ends or nobody looks.
import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/cloud_models.dart';
import 'package:ai_terminal/screens/cloud_session_screen.dart';
import 'package:ai_terminal/services/cloud_feed.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/cloud_start_form.dart';
import 'package:ai_terminal/widgets/compose_bar.dart';

import 'support/cloud_server.dart';

late FakeCloud cloud;
late CloudFeed feed;

final _field = find.byType(TextField);
final _send = find.byTooltip('Send');

String _boxText(WidgetTester tester) => tester.widget<TextField>(_field).controller!.text;

/// Pumps the screen. Never `pumpAndSettle`: a running session's dot pulses for ever.
Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 5; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<void> _open(WidgetTester tester, {String state = 'running'}) async {
  await tester.pumpWidget(MaterialApp(
    theme: AppTheme.dark,
    home: CloudSessionScreen(
      server: cloudTestServer,
      session: CloudSession.fromJson(cloudJson(state: state))!,
      clientBuilder: cloud.client,
      feed: feed,
    ),
  ));
  await _settle(tester);
}

Future<void> _close(WidgetTester tester) async {
  await tester.pumpWidget(const SizedBox());
  await _settle(tester);
}

Future<void> _type(WidgetTester tester, String text) async {
  await tester.enterText(_field, text);
  await tester.pump();
  await tester.tap(_send);
  await _settle(tester);
}

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    cloud = FakeCloud();
    feed = CloudFeed(clientBuilder: cloud.client);
  });

  testWidgets('opens with the stored read then a fresh one, and asks nothing but /api/cloud', (tester) async {
    await _open(tester);
    expect(find.text('hello back'), findsOneWidget);
    expect(cloud.requests.map((r) => r.url.query), ['', 'refresh=1']);
    expect(cloud.requests.every((r) => r.url.path.startsWith('/api/cloud/')), isTrue);
    expect(find.textContaining('Running · demo · Default'), findsOneWidget);
    expect(find.byTooltip('Open in claude.ai'), findsOneWidget);
    await _close(tester);
  });

  testWidgets('a failed refresh keeps the messages and says why', (tester) async {
    await _open(tester);
    cloud.transcriptFailure = FakeCloud.json({'error': 'logged out'}, 500);
    await tester.tap(find.byKey(const ValueKey('cloud-refresh')));
    await _settle(tester);
    expect(find.text('hello back'), findsOneWidget);
    expect(find.text('Saved messages - could not update: logged out'), findsOneWidget);

    // The server's own failed read: 200, the old messages, and why.
    cloud
      ..transcriptFailure = null
      ..session = cloudJson(state: 'unknown', stateReason: 'could not reach the cloud');
    await tester.tap(find.byKey(const ValueKey('cloud-refresh')));
    await _settle(tester);
    expect(find.textContaining('could not update: could not reach the cloud'), findsOneWidget);
    expect(find.text('hello back'), findsOneWidget);
    expect(find.textContaining('Not known yet'), findsOneWidget);
    await _close(tester);
  });

  testWidgets('a read still running: the saved messages with their time, then the new ones, even when it was over',
      (tester) async {
    final at = DateTime.now().millisecondsSinceEpoch;
    cloud
      ..revision = 'r1'
      ..session = cloudJson(state: 'finished', readAt: at, reading: true);
    await _open(tester);
    expect(find.text('hello back'), findsOneWidget);
    expect(find.textContaining('Last updated'), findsOneWidget);
    expect(find.textContaining('updating now'), findsOneWidget);
    final before = cloud.reads;
    await tester.pump(const Duration(seconds: 6));
    await _settle(tester);
    expect(cloud.reads, before + 1);
    expect(cloud.requests.last.url.queryParameters, {'have': 'r1'}, reason: 'it only asks whether the read is done');
    expect(find.text('hello back'), findsOneWidget, reason: 'an unchanged answer carries no messages');

    cloud
      ..revision = 'r2'
      ..messages = [...cloud.messages, turn('assistant', 'the newest words')]
      ..session = cloudJson(state: 'finished', readAt: at);
    await tester.pump(const Duration(seconds: 6));
    await _settle(tester);
    expect(find.text('the newest words'), findsOneWidget);
    expect(find.byKey(const ValueKey('cloud-freshness')), findsNothing);
    final done = cloud.reads;
    await tester.pump(const Duration(minutes: 5));
    expect(cloud.reads, done);
    await _close(tester);
  });

  testWidgets('a read that failed: the messages stay, with when they were read and why not since', (tester) async {
    cloud.session = cloudJson(
        state: 'unknown', readAt: DateTime.now().millisecondsSinceEpoch, stateReason: 'the read did not finish in time');
    await _open(tester);
    expect(find.text('hello back'), findsOneWidget);
    expect(find.textContaining(RegExp(r'^Last updated (\d{4}-\d\d-\d\d )?\d\d:\d\d - could not update: the read did not finish in time$')),
        findsOneWidget);
    expect(find.byKey(const ValueKey('cloud-reason')), findsNothing, reason: 'said once');
    await _close(tester);
  });

  testWidgets('the server went away while it was reading: that is an error, asked again every 60 s', (tester) async {
    cloud.session = cloudJson(state: 'finished', readAt: DateTime.now().millisecondsSinceEpoch, reading: true);
    await _open(tester);
    cloud.transcriptFailure = FakeCloud.json({'error': 'no answer'}, 500);
    await tester.pump(const Duration(seconds: 6));
    await _settle(tester);
    expect(find.textContaining('could not update: no answer'), findsOneWidget);
    expect(find.textContaining('updating now'), findsNothing);
    final reads = cloud.reads;
    await tester.pump(const Duration(seconds: 30));
    expect(cloud.reads, reads);
    cloud
      ..transcriptFailure = null
      ..session = cloudJson(state: 'finished');
    await tester.pump(const Duration(seconds: 31));
    await _settle(tester);
    expect(cloud.reads, reads + 1);
    expect(find.byKey(const ValueKey('cloud-freshness')), findsNothing);
    await _close(tester);
  });

  testWidgets('a note about a running session is not a failed read', (tester) async {
    cloud.session = cloudJson(state: 'running', stateReason: 'background reads are stopped');
    await _open(tester);
    expect(find.text('background reads are stopped'), findsOneWidget);
    expect(find.textContaining('could not update'), findsNothing);
    await _close(tester);
  });

  testWidgets('nothing saved and the first read still running is not "No messages yet"', (tester) async {
    cloud
      ..messages = []
      ..session = cloudJson(state: 'unknown', stateReason: 'not read yet', reading: true);
    await _open(tester);
    expect(find.byKey(const ValueKey('cloud-first-read')), findsOneWidget);
    expect(find.text('No messages yet'), findsNothing);
    await _close(tester);
  });

  testWidgets('a sent message shows as queued, empties the box and is read at once', (tester) async {
    await _open(tester);
    final before = cloud.reads;
    await _type(tester, 'and the tests');
    expect(cloud.bodies('/message').single['text'], 'and the tests');
    expect(_boxText(tester), isEmpty);
    expect(find.text('Queued'), findsOneWidget);
    expect(cloud.reads, before + 1);
    expect(cloud.requests.last.url.query, 'refresh=1');
    await _close(tester);
  });

  testWidgets('a refused message goes back into the empty box, and only an empty one', (tester) async {
    cloud.onMessage = (_) => FakeCloud.json({'error': 'usage freeze'}, 409);
    await _open(tester);
    await _type(tester, 'please stop');
    expect(_boxText(tester), 'please stop');
    expect(find.text('Not sent: usage freeze'), findsOneWidget);

    final answer = Completer<void>();
    cloud.onMessage = (_) async {
      await answer.future;
      return FakeCloud.json({'error': 'usage freeze'}, 409);
    };
    await _type(tester, 'one');
    await tester.enterText(_field, 'typed meanwhile');
    answer.complete();
    await _settle(tester);
    expect(_boxText(tester), 'typed meanwhile');
    expect(find.byKey(const ValueKey('cloud-copy-unsent')), findsOneWidget);
    await _close(tester);
  });

  testWidgets('maybeSent says so, does not put the words back and does not resend', (tester) async {
    cloud.onMessage = (_) => FakeCloud.json({'error': 'timed out', 'maybeSent': true}, 502);
    await _open(tester);
    await _type(tester, 'ship it');
    expect(_boxText(tester), isEmpty);
    expect(find.textContaining('It may have been sent (timed out)'), findsOneWidget);
    expect(find.text('Queued'), findsNothing);
    await tester.pump(const Duration(seconds: 61));
    expect(cloud.bodies('/message'), hasLength(1));
    await _close(tester);
  });

  testWidgets('no answer: the same words again carry the same request id', (tester) async {
    cloud.onMessage = (_) => throw Exception('reset');
    await _open(tester);
    await _type(tester, 'again');
    cloud.onMessage = null;
    await _type(tester, 'again');
    final sent = cloud.bodies('/message');
    expect(sent[1]['requestId'], sent[0]['requestId']);
    await _type(tester, 'again');
    expect(cloud.bodies('/message')[2]['requestId'], isNot(sent[0]['requestId']), reason: 'it was answered since');
    await _close(tester);
  });

  testWidgets('desktop: Enter sends, Ctrl+Enter does not', (tester) async {
    debugDefaultTargetPlatformOverride = TargetPlatform.windows;
    await _open(tester);
    expect(find.byType(ComposeBar), findsOneWidget);
    await tester.tap(_field);
    await tester.enterText(_field, 'by keyboard');
    await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await _settle(tester);
    expect(cloud.bodies('/message'), isEmpty);
    await tester.sendKeyEvent(LogicalKeyboardKey.enter);
    await _settle(tester);
    expect(cloud.bodies('/message').single['text'], 'by keyboard');
    await _close(tester);
    debugDefaultTargetPlatformOverride = null;
  });

  testWidgets('reads every 60 s until the state is finished', (tester) async {
    await _open(tester);
    expect(cloud.reads, 2);
    await tester.pump(const Duration(seconds: 61));
    expect(cloud.reads, 3);
    cloud.session = cloudJson(state: 'finished');
    await tester.pump(const Duration(seconds: 61));
    await _settle(tester);
    expect(cloud.reads, 4);
    await tester.pump(const Duration(minutes: 10));
    expect(cloud.reads, 4);
    expect(feed.listingFor(cloudTestServer.baseUrl)!.sessions.single.state, CloudState.finished);
    await _close(tester);
  });

  testWidgets('no reads while the app is hidden, and none after the screen is gone', (tester) async {
    await _open(tester);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    await tester.pump(const Duration(minutes: 5));
    expect(cloud.reads, 2);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await _settle(tester);
    expect(cloud.reads, 3, reason: 'back in view: read once at once');
    await _close(tester);
    await tester.pump(const Duration(minutes: 5));
    expect(cloud.reads, 3);
  });

  testWidgets('no reads while another page covers it', (tester) async {
    await _open(tester);
    final navigator = tester.state<NavigatorState>(find.byType(Navigator));
    unawaited(navigator.push(MaterialPageRoute<void>(builder: (_) => const Scaffold())));
    await _settle(tester);
    // Covered once the transition is over.
    await tester.pump(const Duration(seconds: 1));
    await _settle(tester);
    await tester.pump(const Duration(minutes: 5));
    expect(cloud.reads, 2);
    navigator.pop();
    await tester.pump(const Duration(seconds: 1));
    await _settle(tester);
    expect(cloud.reads, 3);
    await _close(tester);
  });

  testWidgets('a starting one is asked often, without a fresh read, and takes no message yet', (tester) async {
    cloud
      ..session = cloudJson(state: 'starting', url: null)
      ..messages = [];
    await _open(tester, state: 'starting');
    await tester.enterText(_field, 'too soon');
    await tester.pump();
    expect(find.byTooltip('Starting - you can send once it has started'), findsOneWidget);
    await tester.pump(const Duration(seconds: 6));
    expect(cloud.requests.last.url.query, '');
    expect(cloud.reads, greaterThan(2));
    await _close(tester);
  });

  testWidgets('a failed one shows its reason, has no send box and is not read again', (tester) async {
    cloud
      ..session = cloudJson(state: 'failed', stateReason: 'not starting from GitHub', url: null)
      ..messages = [];
    await _open(tester, state: 'failed');
    expect(find.text('not starting from GitHub'), findsOneWidget);
    expect(find.byType(ComposeBar), findsNothing);
    final reads = cloud.reads;
    await tester.pump(const Duration(minutes: 10));
    expect(cloud.reads, reads);
    await _close(tester);
  });

  testWidgets('a timer\'s reads say so; the person\'s are "now"', (tester) async {
    await _open(tester);
    String last() => cloud.requests.last.url.query;
    await tester.pump(const Duration(seconds: 61));
    expect(last(), 'refresh=auto');
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.hidden);
    final before = cloud.reads;
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await _settle(tester);
    expect((cloud.reads, last()), (before + 1, 'refresh=auto'));
    await tester.tap(find.byKey(const ValueKey('cloud-refresh')));
    await _settle(tester);
    expect(last(), 'refresh=1');
    await tester.pump(const Duration(seconds: 61));
    await _type(tester, 'hi');
    expect(last(), 'refresh=1');
    await _close(tester);
  });

  testWidgets('left while a send ends in doubt: the words and the warning are there next time', (tester) async {
    final answer = Completer<void>();
    cloud.onMessage = (_) async {
      await answer.future;
      throw Exception('reset');
    };
    await _open(tester);
    await _type(tester, 'ship it');
    await _close(tester);
    answer.complete();
    await _settle(tester);

    cloud.onMessage = null;
    for (var visit = 0; visit < 2; visit++) {
      await _open(tester);
      expect(_boxText(tester), 'ship it');
      expect(find.textContaining('It may have been sent. Check the conversation'), findsOneWidget);
      if (visit == 0) await _close(tester);
    }
    // Sent again from here it is still the same message to the server, and the warning goes.
    await tester.tap(_send);
    await _settle(tester);
    final sent = cloud.bodies('/message');
    expect(sent[1]['requestId'], sent[0]['requestId']);
    await _close(tester);
    await _open(tester);
    expect(find.byKey(const ValueKey('cloud-notice')), findsNothing);
    expect(_boxText(tester), isEmpty);
    await _close(tester);
  });

  testWidgets('a failed start shows its words, to copy or to try again', (tester) async {
    const words = 'line one\nline "two"';
    final failed = cloudJson(state: 'failed', stateReason: 'clone failed', url: null, environment: 'Other', prompt: words);
    cloud
      ..session = failed
      ..messages = []
      ..projects = [
        {'name': 'first', 'environment': null},
        {'name': 'demo', 'environment': 'Default'},
      ];
    String? copied;
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') copied = (call.arguments as Map)['text'] as String;
      return null;
    });
    addTearDown(() => tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(SystemChannels.platform, null));
    tester.view.physicalSize = const Size(900, 1800);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    CloudStartDraft.clear();
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: CloudSessionScreen(
          server: cloudTestServer, session: CloudSession.fromJson(failed)!, clientBuilder: cloud.client, feed: feed),
    ));
    await _settle(tester);
    expect(find.text('clone failed'), findsOneWidget);
    expect(tester.widget<SelectableText>(find.byKey(const ValueKey('cloud-failed-prompt'))).data, words);
    await tester.tap(find.byKey(const ValueKey('cloud-copy-prompt')));
    await _settle(tester);
    expect(copied, words);

    await tester.tap(find.byKey(const ValueKey('cloud-try-again')));
    await _settle(tester);
    await tester.pump(const Duration(seconds: 1));
    final prompt = find.byKey(const ValueKey('cloud-prompt'));
    expect(tester.widget<TextField>(prompt).controller!.text, words);
    expect(cloud.bodies('/sessions'), isEmpty, reason: 'never started by itself');
    await tester.ensureVisible(find.byKey(const ValueKey('cloud-start')));
    await tester.pump();
    cloud.onStart = (_) => FakeCloud.json({'error': 'no'}, 429);
    await tester.tap(find.byKey(const ValueKey('cloud-start')));
    await _settle(tester);
    final body = cloud.bodies('/sessions').single;
    expect((body['project'], body['environment'], body['prompt']), ('demo', 'Other', words));
    CloudStartDraft.clear();
    await _close(tester);
  });

  testWidgets('a failed start from an older server looks as before', (tester) async {
    cloud
      ..session = cloudJson(state: 'failed', stateReason: 'clone failed', url: null)
      ..messages = [];
    await _open(tester, state: 'failed');
    expect(find.text('Not started'), findsWidgets);
    expect(find.byKey(const ValueKey('cloud-try-again')), findsNothing);
    expect(find.byKey(const ValueKey('cloud-copy-prompt')), findsNothing);
    await _close(tester);
  });

  testWidgets('a name too long as the server counts it cannot be sent, and the words stay', (tester) async {
    cloud.sessions = [cloudJson(state: 'finished', favorite: false)];
    cloud.session = cloudJson(state: 'finished', favorite: false);
    await feed.refresh([cloudTestServer]);
    await _open(tester, state: 'finished');
    await tester.tap(find.byKey(const ValueKey('cloud-rename')));
    await _settle(tester);
    final field = find.byKey(const ValueKey('cloud-rename-field'));
    final confirm = find.byKey(const ValueKey('cloud-rename-confirm'));
    // 60 characters to the eye, 120 units to the server.
    final long = String.fromCharCode(0xD83D) + String.fromCharCode(0xDE00);
    await tester.enterText(field, long * 60);
    await tester.pump();
    expect(find.text('120/100'), findsOneWidget);
    expect(tester.widget<FilledButton>(confirm).onPressed, isNull);
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await _settle(tester);
    expect(find.text(long * 60), findsOneWidget);
    expect(cloud.patches, isEmpty);

    await tester.enterText(field, long * 50);
    await tester.pump();
    await tester.tap(confirm);
    await _settle(tester);
    expect(cloud.patches, hasLength(1));
    await _close(tester);
  });

  testWidgets('remove asks first, says it stays in claude.ai, then forgets the row', (tester) async {
    await _open(tester, state: 'finished');
    cloud.session = cloudJson(state: 'finished');
    feed.put(cloudTestServer, CloudSession.fromJson(cloudJson())!);
    await tester.tap(find.byKey(const ValueKey('cloud-remove')));
    await _settle(tester);
    expect(find.textContaining('It stays in your claude.ai list'), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('cloud-remove-confirm')));
    await _settle(tester);
    expect(cloud.requests.last.method, 'DELETE');
    expect(feed.listingFor(cloudTestServer.baseUrl)!.sessions, isEmpty);
  });
}
