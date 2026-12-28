// #991 - a waiting cloud session: how it is read, what the row says (and "via", and an old
// "Running"), and the card on its screen that sends the person to claude.ai.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:plugin_platform_interface/plugin_platform_interface.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher_platform_interface/link.dart';
import 'package:url_launcher_platform_interface/url_launcher_platform_interface.dart';

import 'package:ai_terminal/api/cloud_models.dart';
import 'package:ai_terminal/screens/cloud_session_screen.dart';
import 'package:ai_terminal/services/cloud_feed.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/theme/status_colors.dart';
import 'package:ai_terminal/widgets/cloud_row.dart';
import 'package:ai_terminal/widgets/compose_bar.dart';
import 'package:ai_terminal/widgets/machine_stripe.dart';
import 'package:ai_terminal/widgets/server_badge.dart';
import 'package:ai_terminal/widgets/status_dot.dart';

import 'support/cloud_server.dart';

class _RecordingLauncher extends UrlLauncherPlatform with MockPlatformInterfaceMixin {
  final List<String> launched = <String>[];

  @override
  LinkDelegate? get linkDelegate => null;

  @override
  Future<bool> canLaunch(String url) async => true;

  @override
  Future<bool> launchUrl(String url, LaunchOptions options) async {
    launched.add(url);
    return true;
  }
}

Map<String, dynamic> _question({String text = 'Which fruit?', int options = 2}) => {
      'kind': 'question',
      'id': 'q1',
      'questions': [
        {
          'question': text,
          'header': 'Fruit',
          'multiSelect': false,
          'options': [
            for (var i = 0; i < options; i++) {'label': 'Option $i', 'description': 'About option $i'},
          ],
        },
      ],
    };

const _approval = {'kind': 'approval', 'id': 'a1', 'tool': 'mcp__demo__send'};

CloudSession _parse({String state = 'waiting', Object? waiting, int? readAt}) =>
    CloudSession.fromJson(cloudJson(state: state, waiting: waiting, readAt: readAt))!;

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 5; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

void main() {
  group('parsing', () {
    test('a question, with its options and descriptions', () {
      final s = _parse(waiting: _question());
      expect(s.state, CloudState.waiting);
      expect(s.state.isOver, isFalse);
      expect(s.stateLabel, 'Waiting for you');
      final q = (s.waiting! as CloudQuestionWaiting).questions.single;
      expect((q.text, q.header, q.multiSelect), ('Which fruit?', 'Fruit', false));
      expect(q.options.map((o) => (o.label, o.description)),
          [('Option 0', 'About option 0'), ('Option 1', 'About option 1')]);
    });

    test('an approval is only a "may be"', () {
      final s = _parse(waiting: _approval);
      expect((s.waiting! as CloudApprovalWaiting).tool, 'mcp__demo__send');
      expect(s.stateLabel, 'May be waiting for approval');
    });

    test('an unknown kind or unreadable content gives no card and keeps the state', () {
      for (final bad in <Object>[
        'question',
        {'kind': 'newer-kind'},
        {'kind': 'question'},
        {'kind': 'question', 'questions': <Object>[]},
        {
          'kind': 'question',
          'questions': [
            {'header': 'no words'},
          ],
        },
        {
          'kind': 'question',
          'questions': [
            {'question': 'Which?', 'options': 'none'},
          ],
        },
        {
          'kind': 'question',
          'questions': [
            {
              'question': 'Which?',
              'options': [7],
            },
          ],
        },
        {'kind': 'approval'},
      ]) {
        final s = _parse(waiting: bad);
        expect((s.state, s.waiting, s.stateLabel), (CloudState.waiting, null, 'Waiting for you'), reason: '$bad');
      }
    });

    test('an older server sends neither; a wait is read only in the waiting state', () {
      final old = _parse(state: 'running');
      expect((old.waiting, old.stateLabel), (null, 'Running'));
      expect(_parse(state: 'running', waiting: _approval).waiting, isNull);
    });
  });

  group('an old "Running"', () {
    final now = DateTime(2026, 3, 5, 18, 0);
    int ago(Duration d) => now.subtract(d).millisecondsSinceEpoch;
    List<String> words(String state, int? readAt) => cloudStateWords(_parse(state: state, readAt: readAt), now: now);

    test('after 10 minutes only the last read is said', () {
      expect(words('running', ago(const Duration(minutes: 10))), ['Running', 'as of 17:50']);
      expect(words('running', ago(const Duration(minutes: 11))), ['Last read 17:49']);
      expect(words('running', ago(const Duration(days: 1))), ['Last read 2026-03-04 18:00']);
    });

    test('other states, and one never read, are said as before', () {
      expect(words('finished', ago(const Duration(hours: 1))), ['Finished', 'as of 17:00']);
      expect(words('waiting', ago(const Duration(hours: 1))), ['Waiting for you', 'as of 17:00']);
      expect(words('running', null), ['Running', 'not read yet']);
    });
  });

  group('the row', () {
    Future<void> row(WidgetTester tester, CloudSession session, {String? via}) => tester.pumpWidget(MaterialApp(
          theme: AppTheme.dark,
          home: Scaffold(body: CloudRow(session: session, serverName: via, onTap: () {})),
        ));

    testWidgets('waiting: the label and the waiting dot', (tester) async {
      await row(tester, _parse(waiting: _question()));
      expect(find.text('Waiting for you · not read yet'), findsOneWidget);
      expect(tester.widget<StatusDot>(find.byType(StatusDot)).status, SessionStatus.waiting);
      await row(tester, _parse(waiting: _approval));
      expect(find.text('May be waiting for approval · not read yet'), findsOneWidget);
      await tester.pumpWidget(const SizedBox());
    });

    testWidgets('the server is "via", with no badge and no stripe', (tester) async {
      await row(tester, _parse(state: 'finished'), via: 'Lab');
      expect(find.text('via Lab'), findsOneWidget);
      expect(find.text('Lab'), findsNothing);
      expect(find.byType(ServerBadge), findsNothing);
      expect(find.byType(MachineStripe), findsNothing);
      await row(tester, _parse(state: 'finished'));
      expect(find.textContaining('via '), findsNothing);
    });

    testWidgets('an old "Running" reads as the last read', (tester) async {
      final old = DateTime.now().subtract(const Duration(minutes: 30)).millisecondsSinceEpoch;
      await row(tester, _parse(state: 'running', readAt: old));
      expect(find.textContaining('Last read '), findsOneWidget);
      expect(find.textContaining('Running'), findsNothing);
      final dot = tester.widget<StatusDot>(find.byType(StatusDot));
      expect((dot.status, dot.color), (SessionStatus.idle, AppColors.onSurfaceVariant));
      await tester.pumpWidget(const SizedBox());
    });
  });

  group('the screen', () {
    late FakeCloud cloud;
    late CloudFeed feed;
    late _RecordingLauncher launcher;

    setUp(() {
      SharedPreferences.setMockInitialValues({});
      cloud = FakeCloud();
      feed = CloudFeed(clientBuilder: cloud.client);
      UrlLauncherPlatform.instance = launcher = _RecordingLauncher();
    });

    Future<void> open(WidgetTester tester, Map<String, dynamic> session, {bool showServer = false}) async {
      cloud.session = session;
      // A phone.
      tester.view.physicalSize = const Size(360, 640);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: CloudSessionScreen(
          server: cloudTestServer,
          session: CloudSession.fromJson(session)!,
          showServer: showServer,
          clientBuilder: cloud.client,
          feed: feed,
        ),
      ));
      await _settle(tester);
    }

    Future<void> close(WidgetTester tester) async {
      await tester.pumpWidget(const SizedBox());
      await _settle(tester);
    }

    final card = find.byKey(const ValueKey('cloud-waiting'));
    final answer = find.byKey(const ValueKey('cloud-answer'));

    testWidgets('a question is shown with its options, answered in claude.ai, and a message can still go',
        (tester) async {
      await open(tester, cloudJson(state: 'waiting', waiting: _question()));
      expect(find.text('Which fruit?'), findsOneWidget);
      expect(find.text('Option 1'), findsOneWidget);
      expect(find.text('About option 1'), findsOneWidget);
      expect(find.text('A message sent from here does not answer it.'), findsOneWidget);
      expect(find.text('Message - not an answer'), findsOneWidget);
      // The options are words, not answers.
      expect(find.ancestor(of: find.text('Option 1'), matching: find.byType(InkWell)), findsNothing);

      await tester.tap(answer);
      await _settle(tester);
      expect(launcher.launched, ['https://claude.ai/code/session_made-up']);
      expect(cloud.bodies('/message'), isEmpty);

      await tester.enterText(find.byType(TextField), 'hello');
      await tester.pump();
      await tester.tap(find.byTooltip('Send'));
      await _settle(tester);
      expect(cloud.bodies('/message').single['text'], 'hello');
      await close(tester);
    });

    testWidgets('a long question scrolls instead of overflowing, with the button in view', (tester) async {
      final long = _question(text: List.filled(40, 'a very long question').join(' '), options: 12);
      await open(tester, cloudJson(state: 'waiting', waiting: long));
      expect(tester.takeException(), isNull);
      expect(answer.hitTestable(), findsOneWidget);
      expect(find.byType(ComposeBar).hitTestable(), findsOneWidget);
      await tester.ensureVisible(find.text('About option 11'));
      await tester.pump();
      expect(find.text('About option 11').hitTestable(), findsOneWidget);
      await close(tester);
    });

    testWidgets('an approval names the tool; the card goes once it runs on', (tester) async {
      await open(tester, cloudJson(state: 'waiting', waiting: _approval));
      expect(find.text('mcp__demo__send'), findsOneWidget);
      expect(find.textContaining('May be waiting for approval · demo'), findsOneWidget);
      expect(answer, findsOneWidget);
      // Not over: it is read again, and the answer given elsewhere shows.
      cloud.session = cloudJson(state: 'running');
      await tester.pump(const Duration(seconds: 61));
      await _settle(tester);
      expect(card, findsNothing);
      await close(tester);
    });

    testWidgets('without an address there is no button; without content no card', (tester) async {
      await open(tester, cloudJson(state: 'waiting', waiting: _approval, url: null));
      expect(card, findsOneWidget);
      expect(answer, findsNothing);
      await close(tester);
      await open(tester, cloudJson(state: 'waiting', waiting: {'kind': 'newer-kind'}));
      expect(card, findsNothing);
      expect(find.textContaining('Waiting for you · demo'), findsOneWidget);
      await close(tester);
    });

    testWidgets('the header says "via" and does not state an old "Running"', (tester) async {
      final old = DateTime.now().subtract(const Duration(minutes: 30)).millisecondsSinceEpoch;
      await open(tester, cloudJson(state: 'running', readAt: old), showServer: true);
      final header = tester.widget<Text>(find.byKey(const ValueKey('cloud-header'))).data!;
      expect(header, startsWith('Last read '));
      expect(header, endsWith('· demo · Default · via Home'));
      expect(header, isNot(contains('Running')));
      final dot = tester.widget<StatusDot>(find.byType(StatusDot));
      expect((dot.status, dot.color), (SessionStatus.idle, AppColors.onSurfaceVariant));
      await close(tester);
    });
  });
}
