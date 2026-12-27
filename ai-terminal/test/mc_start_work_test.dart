// #512 - Mission Control's Start work sheet against a faked authority answering synthetic
// fixtures:
//   * the wire parse tolerates junk;
//   * the sheet preselects the project it was opened for and the machine the SERVER
//     suggests (a machine that cannot take a session is listed, not selectable);
//   * Start posts the ticked subjects plus the typed refs (or a hunt with no list) to
//     `POST /api/mc/start` on the authority, then opens the new session;
//   * a refusal is shown with the server's reason and opens nothing;
//   * its button is on a project's page; the button on every tab opens New session instead (#970).
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/mc_home.dart';
import 'package:ai_terminal/screens/mission_control/project_view.dart';
import 'package:ai_terminal/screens/mission_control/start_work_sheet.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/util/session_draft.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

Map<String, dynamic> _json(String name) =>
    jsonDecode(File('test/fixtures/$name').readAsStringSync()) as Map<String, dynamic>;

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

final Map<String, dynamic> _machines = {
  'machines': [
    {'name': 'alpha', 'url': null, 'ok': true, 'why': null, 'sessions': 4, 'working': 2, 'load': 40},
    {'name': 'beta', 'url': 'https://beta.example.test', 'ok': true, 'why': null, 'sessions': 1, 'working': 0, 'load': 5.4},
    {'name': 'gamma', 'url': 'https://gamma.example.test', 'ok': false, 'why': 'restart hold: update', 'sessions': 0, 'working': 0, 'load': null},
  ],
  'suggested': 'beta',
  'generatedAt': 1,
};

/// Alpha is the authority. [start] answers `POST /api/mc/start`.
class _Authority {
  final List<http.Request> requests = [];
  (int, Object) start = (200, {'server': 'beta', 'serverUrl': 'https://beta.example.test', 'sessionId': 'new-1', 'name': 'Web Terminal #42'});

  http.Response _answer(http.Request req) {
    requests.add(req);
    final path = req.url.path;
    if (path == '/api/mc/now') return http.Response(jsonEncode(_json('mc_now.json')), 200);
    if (path == '/api/mc/subjects') return http.Response(jsonEncode(_json('mc_subjects.json')), 200);
    if (path == '/api/mc/machines') return http.Response(jsonEncode(_machines), 200);
    if (path == '/api/mc/start') return http.Response(jsonEncode(start.$2), start.$1);
    return http.Response(jsonEncode({'error': 'Not found'}), 404);
  }

  McFeed feed() => McFeed(
        servers: () => const [_a],
        client: (sv) => ApiClient(sv, httpClient: MockClient((req) async => _answer(req))),
      );

  List<Map<String, dynamic>> get startBodies => [
        for (final r in requests)
          if (r.url.path == '/api/mc/start') jsonDecode(r.body) as Map<String, dynamic>
      ];
}

Future<void> _size(WidgetTester tester, Size s) async {
  tester.view.physicalSize = s;
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

/// A page with one button that opens the sheet for [projectId].
Widget _host(McFeed feed, List<String> opened, {String? projectId}) => MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(
        body: Builder(
          builder: (context) => TextButton(
            key: const ValueKey('open'),
            onPressed: () => showStartWorkSheet(context, feed: feed, projectId: projectId, onOpenSession: (id, initial) => opened.add('$id@${initial?.server.name}@${initial?.agentReady}')),
            child: const Text('open'),
          ),
        ),
      ),
    );

void main() {
  // #715: McFeed reads its cold-launch cache from the store before its first ask.
  setUp(() => SharedPreferences.setMockInitialValues({}));
  group('wire', () {
    test('machines and the start answer parse, junk tolerated', () {
      final m = McMachines.fromJson(_machines);
      expect(m.suggested, 'beta');
      expect(m.machines.map((x) => [x.name, x.ok, x.load]).toList(), [
        ['alpha', true, 40],
        ['beta', true, 5],
        ['gamma', false, null],
      ]);
      expect(m.machines[2].line, 'restart hold: update - 0 sessions, 0 working');
      expect(m.machines[0].line, '4 sessions, 2 working, CPU 40%');
      expect(McMachines.fromJson({'machines': [7, null, {'name': 3}], 'suggested': 5}).machines, isEmpty);
      expect(McStartResult.fromJson({'sessionId': 'x', 'server': 'beta'})!.server, 'beta');
      expect(McStartResult.fromJson({'server': 'beta'}), isNull);
      final placed = McStartResult.fromJson({'sessionId': 'x', 'mission': 'm', 'parentId': 'p', 'parentName': 'Lead'})!;
      expect([placed.mission, placed.parentId, placed.parentName], ['m', 'p', 'Lead']);
      expect(McStartResult.fromJson({'sessionId': 'x'})!.parentId, isNull);
      // #650 - the first prompt to paste, as written (an older server sends none).
      expect(McStartResult.fromJson({'sessionId': 'x', 'firstPrompt': ' a\nb '})!.firstPrompt, ' a\nb ');
      expect(McStartResult.fromJson({'sessionId': 'x', 'firstPrompt': '  '})!.firstPrompt, isNull);
      expect(McStartResult.fromJson({'sessionId': 'x'})!.firstPrompt, isNull);
      // #593 - a mission's pre-fill: tracker items only, at most the server's cap, in order.
      expect(mcMissionPrefill(['ado:1', 'cleanup@4f1c', '#12@4f1c', 'acme/w#2']), ['ado:1', 'acme/w#2']);
      final many = [for (var i = 1; i <= 14; i++) 'ado:$i'];
      expect(mcMissionPrefill(many), many.take(kMcStartMaxSubjects).toList());
      expect(kMcStartMaxSubjects, 10);
      expect(mcTypedRefs(' #1, ado:2  owner/r#3 ,,'), ['#1', 'ado:2', 'owner/r#3']);
    });
  });

  group('sheet', () {
    testWidgets('preselects the project and the suggested machine; Start sends the choice and opens the session', (tester) async {
      await _size(tester, const Size(900, 1400));
      final auth = _Authority();
      final feed = auth.feed();
      await feed.refresh();
      final opened = <String>[];
      await tester.pumpWidget(_host(feed, opened, projectId: 'web-terminal'));
      await tester.tap(find.byKey(const ValueKey('open')));
      await tester.pumpAndSettle();

      expect(find.byKey(const ValueKey('mc-start-sheet')), findsOneWidget);
      expect(find.text('Web Terminal'), findsWidgets); // the project, preselected
      expect(find.textContaining('beta (suggested)'), findsOneWidget);
      // `other` has no folder: never offered.
      expect(find.text('Other'), findsNothing);
      // Nothing chosen yet: Start is off.
      expect(tester.widget<FilledButton>(find.byKey(const ValueKey('mc-start-go'))).onPressed, isNull);

      await tester.tap(find.byKey(const ValueKey('mc-start-subject-acme/widgets#41')));
      await tester.enterText(find.byKey(const ValueKey('mc-start-refs')), '#99, ado:7');
      await tester.enterText(find.byKey(const ValueKey('mc-start-brief')), 'Keep it small');
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('mc-start-go')));
      await tester.pumpAndSettle();

      expect(auth.startBodies, [
        {
          'project': 'web-terminal', 'paste': true,
          'subjects': ['acme/widgets#41', '#99', 'ado:7'],
          'hunt': false,
          'server': 'beta',
          'brief': 'Keep it small',
        }
      ]);
      // Started on a peer this app does not list: opened by id alone.
      expect(opened, ['new-1@null@null']);
      expect(find.byKey(const ValueKey('mc-start-sheet')), findsNothing);
    });

    testWidgets('#593 from a mission: says so, sends the mission, and says when the server could not place it', (tester) async {
      await _size(tester, const Size(900, 1400));
      for (final placed in [true, false]) {
        final auth = _Authority()
          ..start = (200, {
            'server': 'beta',
            'serverUrl': 'https://beta.example.test',
            'sessionId': 'new-3',
            if (placed) ...{'mission': 'lead-1', 'parentId': 'lead-1', 'parentName': 'Ship it'},
          });
        final feed = auth.feed();
        await feed.refresh();
        final opened = <String>[];
        final said = <String>[];
        await tester.pumpWidget(MaterialApp(
          theme: AppTheme.dark,
          home: Scaffold(
            body: Builder(
              builder: (context) => TextButton(
                key: const ValueKey('open'),
                onPressed: () => showStartWorkSheet(context,
                    feed: feed,
                    projectId: 'web-terminal',
                    subjectKeys: const ['acme/widgets#41'],
                    mission: const McStartMission(id: 'lead-1', name: 'Ai next gen'),
                    onSay: said.add,
                    onOpenSession: (id, _) => opened.add(id)),
                child: const Text('open'),
              ),
            ),
          ),
        ));
        await tester.tap(find.byKey(const ValueKey('open')));
        await tester.pumpAndSettle();
        expect(find.textContaining('In mission Ai next gen'), findsOneWidget);
        await tester.tap(find.byKey(const ValueKey('mc-start-go')));
        await tester.pumpAndSettle();
        expect(auth.startBodies.single, {
          'project': 'web-terminal', 'paste': true,
          'subjects': ['acme/widgets#41'],
          'hunt': false,
          'server': 'beta',
          'mission': 'lead-1',
        });
        expect(opened, ['new-3']);
        expect(said, placed ? isEmpty : ['Started, but this server is too old to put it under Ai next gen: it runs on its own']);
        await tester.pumpWidget(const SizedBox());
        feed.dispose();
      }
    });

    testWidgets('a hunt needs no work item and sends none', (tester) async {
      await _size(tester, const Size(900, 1400));
      final auth = _Authority()
        ..start = (200, {'server': 'alpha', 'serverUrl': null, 'sessionId': 'new-2', 'agent': 'claude', 'agentReady': false});
      final feed = auth.feed();
      await feed.refresh();
      final opened = <String>[];
      await tester.pumpWidget(_host(feed, opened));
      await tester.tap(find.byKey(const ValueKey('open')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Hunt'));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('mc-start-refs')), findsNothing);
      await tester.tap(find.byKey(const ValueKey('mc-start-go')));
      await tester.pumpAndSettle();
      expect(auth.startBodies.single, {'project': 'web-terminal', 'subjects': <String>[], 'hunt': true, 'server': 'beta', 'paste': true});
      // Started on the authority itself: opened with its session object, on the server that
      // answered, not ready yet (#147).
      expect(opened, ['new-2@Alpha@false']);
    });

    testWidgets('#650 Describe: no work item, the words are the brief; Start waits for words', (tester) async {
      SharedPreferences.setMockInitialValues({});
      await _size(tester, const Size(900, 1600));
      final auth = _Authority();
      final feed = auth.feed();
      await feed.refresh();
      final opened = <String>[];
      await tester.pumpWidget(_host(feed, opened));
      await tester.tap(find.byKey(const ValueKey('open')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Describe'));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('mc-start-refs')), findsNothing);
      expect(find.byKey(const ValueKey('mc-start-describe-note')), findsOneWidget);
      expect(tester.widget<FilledButton>(find.byKey(const ValueKey('mc-start-go'))).onPressed, isNull, reason: 'no words yet');
      await tester.enterText(find.byKey(const ValueKey('mc-start-brief')), 'Make the export faster');
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('mc-start-go')));
      await tester.pumpAndSettle();
      expect(auth.startBodies.single,
          {'project': 'web-terminal', 'subjects': <String>[], 'hunt': false, 'server': 'beta', 'brief': 'Make the export faster', 'paste': true});
      expect(opened, ['new-1@null@null']);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString(sessionDraftKey('new-1')), isNull, reason: 'it rode in the launch command: nothing to paste');
    });

    testWidgets('#650 a first prompt the server could not put in the command waits in the compose bar, said so', (tester) async {
      SharedPreferences.setMockInitialValues({});
      await _size(tester, const Size(900, 1600));
      const prompt = 'Work in project Web Terminal. ... Then do the task: line one\nuse \$HOME';
      final auth = _Authority()..start = (200, {'server': 'beta', 'serverUrl': 'https://beta.example.test', 'sessionId': 'new-3', 'firstPrompt': prompt});
      final feed = auth.feed();
      await feed.refresh();
      final opened = <String>[];
      final said = <String>[];
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: Builder(
            builder: (context) => TextButton(
              key: const ValueKey('open'),
              onPressed: () => showStartWorkSheet(context, feed: feed, onSay: said.add, onOpenSession: (id, _) => opened.add(id)),
              child: const Text('open'),
            ),
          ),
        ),
      ));
      await tester.tap(find.byKey(const ValueKey('open')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Describe'));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const ValueKey('mc-start-brief')), 'line one\nuse \$HOME');
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('mc-start-go')));
      await tester.pumpAndSettle();
      expect(opened, ['new-3']);
      final prefs = await SharedPreferences.getInstance();
      expect(prefs.getString(sessionDraftKey('new-3')), prompt);
      expect(prefs.getBool(sessionRawModeKey('new-3')), isFalse);
      expect(said.single, contains('compose bar'));
    });

    testWidgets('a refusal shows the server reason and opens nothing', (tester) async {
      await _size(tester, const Size(900, 1400));
      final auth = _Authority()..start = (400, {'error': 'Web Terminal has no folder to start in'});
      final feed = auth.feed();
      await feed.refresh();
      final opened = <String>[];
      await tester.pumpWidget(_host(feed, opened));
      await tester.tap(find.byKey(const ValueKey('open')));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const ValueKey('mc-start-refs')), '#5');
      await tester.pump();
      await tester.tap(find.byKey(const ValueKey('mc-start-go')));
      await tester.pumpAndSettle();
      expect(find.text('Web Terminal has no folder to start in'), findsOneWidget);
      expect(opened, isEmpty);
      expect(find.byKey(const ValueKey('mc-start-sheet')), findsOneWidget);
    });
  });

  testWidgets('#970 the button on Now opens New session, not Start work', (tester) async {
    await _size(tester, const Size(1400, 1000));
    final auth = _Authority();
    final feed = auth.feed();
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: MissionControlHome(feed: feed, servers: () => const [_a]),
    ));
    await feed.refresh();
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('mc-new-session')));
    await tester.pumpAndSettle();
    expect(find.byType(DropdownButtonFormField<ServerConfig>), findsOneWidget, reason: 'the New session sheet');
    expect(find.byKey(const ValueKey('mc-start-sheet')), findsNothing);
    await tester.pumpWidget(const SizedBox());
    feed.dispose();
  });

  for (final wide in [true, false]) {
    testWidgets('#707, #970 New session is reachable from every tab (${wide ? 'rail button' : 'FAB'})', (tester) async {
      await _size(tester, wide ? const Size(1400, 1000) : const Size(500, 1000));
      final auth = _Authority();
      final feed = auth.feed();
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        // Browse's Sessions is the real session list elsewhere (its spinner never settles here).
        home: MissionControlHome(
            feed: feed,
            servers: () => const [_a],
            sessionsHomeBuilder: ({required bool visible}) => const Scaffold(body: Text('the sessions list'))),
      ));
      await feed.refresh();
      await tester.pumpAndSettle();
      const tabs = McTab.tabs;
      expect(tabs.length, greaterThan(2));
      for (final t in tabs) {
        await tester.tap(find.descendant(of: find.byKey(ValueKey(wide ? 'mc-rail' : 'mc-bottom-bar')), matching: find.text(t.label)));
        await tester.pumpAndSettle();
        expect(find.byKey(const ValueKey('mc-new-session')), findsOneWidget, reason: 'on ${t.name}');
        await tester.tap(find.byKey(const ValueKey('mc-new-session')));
        await tester.pumpAndSettle();
        final sheet = find.byType(DropdownButtonFormField<ServerConfig>);
        expect(sheet, findsOneWidget, reason: 'on ${t.name}');
        expect(find.byKey(const ValueKey('mc-start-sheet')), findsNothing);
        Navigator.of(tester.element(sheet)).pop();
        await tester.pumpAndSettle();
      }
      // The phone's Browse > Sessions has the list's own button in that corner: never two.
      await tester.tap(find.descendant(of: find.byKey(ValueKey(wide ? 'mc-rail' : 'mc-bottom-bar')), matching: find.text(McTab.browse.label)));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('mc-browse-sessions')));
      await tester.pumpAndSettle();
      expect(find.text('the sessions list'), findsOneWidget);
      expect(find.byKey(const ValueKey('mc-new-session')), wide ? findsOneWidget : findsNothing);
      await tester.pumpWidget(const SizedBox());
      feed.dispose();
    });
  }

  testWidgets('#707 on the phone the button steps aside on a scroll down, returns on a scroll up and on a tab change', (tester) async {
    await _size(tester, const Size(500, 260));
    final auth = _Authority();
    final feed = auth.feed();
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: MissionControlHome(feed: feed, servers: () => const [_a]),
    ));
    await feed.refresh();
    await tester.pumpAndSettle();
    double scale() => tester.widget<AnimatedScale>(find.ancestor(of: find.byKey(const ValueKey('mc-new-session')), matching: find.byType(AnimatedScale))).scale;
    expect(scale(), 1);
    final list = find.byType(Scrollable).first;
    await tester.drag(list, const Offset(0, -150));
    await tester.pumpAndSettle();
    expect(scale(), 0, reason: 'scrolled down');
    await tester.drag(list, const Offset(0, 100));
    await tester.pumpAndSettle();
    expect(scale(), 1, reason: 'scrolled up');
    await tester.drag(list, const Offset(0, -150));
    await tester.pumpAndSettle();
    expect(scale(), 0);
    await tester.tap(find.descendant(of: find.byKey(const ValueKey('mc-bottom-bar')), matching: find.text('Machines')));
    await tester.pumpAndSettle();
    expect(scale(), 1, reason: 'a tab change brings it back');
    feed.dispose();
  });

  testWidgets('a project page has its own Start work button, for that project; none without the callback', (tester) async {
    await _size(tester, const Size(1000, 1200));
    final auth = _Authority();
    final feed = auth.feed();
    await feed.refresh();
    var asked = 0;
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: McProjectScreen(feed: feed, projectId: 'web-terminal', onOpenSubject: (_) {}, onStartWork: () => asked++),
    ));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('mc-project-start-work')));
    expect(asked, 1);
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: McProjectScreen(feed: feed, projectId: 'web-terminal', onOpenSubject: (_) {}),
    ));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('mc-project-start-work')), findsNothing);
  });
}
