// #758 - the per-session notification control from every row: the bell (wide = menu + level name,
// narrow = icon + the existing sheet), the right-click / long-press on a row, and the card sheet's row.
// From a fake backend that keeps each session's level, so "the bell keeps the OLD level" and "a good
// write shows after the refresh" are read off the screen, not assumed.
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/util/notify_levels.dart';
import 'package:ai_terminal/widgets/notify_bell.dart';
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _office = ServerConfig(name: 'Office', baseUrl: 'http://office:7681', bearerToken: 't');
const _home = ServerConfig(name: 'Home', baseUrl: 'http://home:7681', bearerToken: 't');

Session _s(String id, ServerConfig server, String level, {bool quiet = false}) => Session(
      id: id,
      name: 'session $id',
      cwd: '/w',
      status: 'idle',
      claudeSessionId: null,
      lastActivity: null,
      notifyLevel: level,
      ignoreQuietHours: quiet,
      server: server,
    );

/// A backend that holds each session's level per server and records every write.
class _Backend {
  final Map<String, Map<String, Map<String, dynamic>>> sessions = {};
  final List<String> writes = [];
  bool failWrites = false;

  void put(ServerConfig s, String id, String level, {bool quiet = false}) =>
      (sessions[s.name] ??= {})[id] = {'id': id, 'name': 'session $id', 'cwd': '/w', 'status': 'idle', 'notifyLevel': level, 'ignoreQuietHours': quiet};

  ApiClient client(ServerConfig s) => ApiClient(s, httpClient: MockClient((req) async {
        final path = req.url.path;
        if (req.method == 'PATCH') {
          writes.add('${s.name} ${req.method} $path ${req.body}');
          if (failWrites) return http.Response(jsonEncode({'error': 'nope'}), 500);
          final m = RegExp(r'/api/sessions/([^/]+)/(notify-level|ignore-quiet-hours)').firstMatch(path)!;
          final row = sessions[s.name]![m.group(1)]!;
          final body = jsonDecode(req.body) as Map<String, dynamic>;
          if (m.group(2) == 'notify-level') row['notifyLevel'] = body['level'];
          if (m.group(2) == 'ignore-quiet-hours') row['ignoreQuietHours'] = body['ignore'];
          return http.Response('{}', 200);
        }
        if (path == '/api/version') return http.Response(jsonEncode({'version': '1.0.0', 'capabilities': <String>[]}), 200);
        if (path == '/api/sessions') return http.Response(jsonEncode((sessions[s.name] ?? {}).values.toList()), 200);
        return http.Response('{}', 404);
      }));
}

Future<SessionRepository> _repo(_Backend b) async {
  SharedPreferences.setMockInitialValues({
    ServerStore.storageKey: jsonEncode([
      for (final s in [_office, _home]) {'name': s.name, 'baseUrl': s.baseUrl, 'bearerToken': s.bearerToken},
    ]),
  });
  final store = ServerStore.forTest();
  await store.init();
  return SessionRepository.forTest(store: store, clientFactory: b.client);
}

Future<void> _size(WidgetTester tester, double w) async {
  tester.view.physicalSize = Size(w, 900);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
}

/// The bell inside a tappable row, as on a Mission Control row.
Widget _app(SessionRepository repo, _Backend b, {String id = 's1', String? server, VoidCallback? onRowTap, Widget? extra}) => MaterialApp(
      home: Scaffold(
        body: Center(
          child: Column(mainAxisSize: MainAxisSize.min, children: [
            InkWell(
              key: const ValueKey('row'),
              onTap: onRowTap ?? () {},
              onLongPress: () => openNotifyControl(_ctx!, sessionId: id, serverName: server, repository: repo, apiFor: b.client),
              child: Builder(builder: (c) {
                _ctx = c;
                return Row(mainAxisSize: MainAxisSize.min, children: [
                  const Text('the row'),
                  NotifyBell(sessionId: id, serverName: server, repository: repo, apiFor: b.client),
                ]);
              }),
            ),
            ?extra,
          ]),
        ),
      ),
    );

BuildContext? _ctx;

Future<void> _io(WidgetTester tester) async {
  await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 30)));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
}

Finder _k(String key) => find.byKey(ValueKey(key));

void main() {
  late _Backend b;
  late SessionRepository repo;
  setUp(() async {
    b = _Backend()..put(_office, 's1', 'important');
    repo = await _repo(b);
  });

  testWidgets('a session the app does not know shows NO bell, never a guessed level', (tester) async {
    await _size(tester, 1200);
    await tester.pumpWidget(_app(repo, b)); // repository empty
    expect(tester.takeException(), isNull);
    expect(_k('notify-bell-s1'), findsNothing);
    expect(find.byIcon(Icons.notifications_outlined), findsNothing);
    expect(find.text('Questions'), findsNothing);
    // narrow too, and a card with no session id at all
    await _size(tester, 400);
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: NotifyLevelRow(sessionId: null, repository: repo))));
    expect(_k('notify-level-row'), findsNothing);
  });

  testWidgets('the same session id on two servers: the bell is the one on the row\'s server', (tester) async {
    await _size(tester, 1200);
    repo.debugSetSessions([_s('s1', _office, 'off'), _s('s1', _home, 'all')]);
    await tester.pumpWidget(_app(repo, b, server: 'Home'));
    expect(find.text('Everything'), findsOneWidget);
    expect(find.text('Off'), findsNothing);
    await tester.pumpWidget(_app(repo, b, server: 'office')); // a name differing in case still matches
    expect(find.text('Off'), findsOneWidget);
    // no server named and two matches: ambiguous, so no bell rather than a guess
    await tester.pumpWidget(_app(repo, b));
    expect(_k('notify-bell-s1'), findsNothing);
  });

  testWidgets('a tap on the bell never also opens the row (wide and narrow)', (tester) async {
    for (final w in [1200.0, 400.0]) {
      await _size(tester, w);
      repo.debugSetSessions([_s('s1', _office, 'important')]);
      var rowTaps = 0;
      await tester.pumpWidget(_app(repo, b, onRowTap: () => rowTaps++));
      await tester.tap(_k('notify-bell-s1'));
      await tester.pumpAndSettle();
      expect(rowTaps, 0, reason: 'width $w');
      await tester.tapAt(const Offset(2, 2)); // dismiss whatever opened
      await tester.pumpAndSettle();
      await tester.tap(find.text('the row'));
      await tester.pump();
      expect(rowTaps, 1, reason: 'the row itself still taps, width $w');
    }
  });

  testWidgets('an unknown wire level from a newer server reads as Questions', (tester) async {
    await _size(tester, 1200);
    repo.debugSetSessions([_s('s1', _office, 'loud-new-level')]);
    await tester.pumpWidget(_app(repo, b));
    expect(find.text('Questions'), findsOneWidget);
    expect(find.byIcon(Icons.notifications_outlined), findsOneWidget);
  });

  testWidgets('wide: the level NAME beside the bell, a click opens the menu (not a sheet) with the current one ticked', (tester) async {
    await _size(tester, 1200);
    repo.debugSetSessions([_s('s1', _office, 'finished')]);
    await tester.pumpWidget(_app(repo, b));
    expect(_k('notify-bell-label-s1'), findsOneWidget);
    expect(find.text('Finished'), findsOneWidget);
    await tester.tap(_k('notify-bell-s1'));
    await tester.pumpAndSettle();
    expect(find.text('Notify me on this session'), findsNothing, reason: 'no bottom sheet on a wide window');
    for (final l in kNotifyLevels) {
      expect(_k('notify-menu-${l.wire}'), findsOneWidget);
      expect(find.text(l.blurb), findsOneWidget);
    }
    final ticked = [
      for (final l in kNotifyLevels)
        if (tester.widget<CheckedPopupMenuItem<String>>(_k('notify-menu-${l.wire}')).checked) l.wire,
    ];
    expect(ticked, ['finished']);
    expect(_k('notify-menu-quiet'), findsOneWidget);
  });

  testWidgets('narrow: icon only, 48 dp, and a tap opens the existing bottom sheet', (tester) async {
    await _size(tester, 400);
    repo.debugSetSessions([_s('s1', _office, 'finished')]);
    await tester.pumpWidget(_app(repo, b));
    expect(_k('notify-bell-label-s1'), findsNothing);
    expect(find.text('Finished'), findsNothing);
    final size = tester.getSize(_k('notify-bell-s1'));
    expect(size.width >= 48 && size.height >= 48, isTrue, reason: '$size');
    await tester.tap(_k('notify-bell-s1'));
    await tester.pumpAndSettle();
    expect(find.text('Notify me on this session'), findsOneWidget);
    expect(_k('notify-menu-all'), findsNothing);
  });

  testWidgets('picking a level writes it, closes the menu, and the refreshed level shows', (tester) async {
    await _size(tester, 1200);
    repo.debugSetSessions([_s('s1', _office, 'important')]);
    await tester.pumpWidget(_app(repo, b));
    await tester.tap(_k('notify-bell-s1'));
    await tester.pumpAndSettle();
    await tester.tap(_k('notify-menu-all'));
    await _io(tester);
    expect(b.writes, ['Office PATCH /api/sessions/s1/notify-level {"level":"all"}']);
    expect(_k('notify-menu-all'), findsNothing, reason: 'one click, menu closed');
    expect(find.text('Everything'), findsOneWidget, reason: 'the refresh brought the new level');
  });

  testWidgets('the "notify at night too" switch writes ignore-quiet-hours', (tester) async {
    await _size(tester, 1200);
    repo.debugSetSessions([_s('s1', _office, 'important')]);
    await tester.pumpWidget(_app(repo, b));
    await tester.tap(_k('notify-bell-s1'));
    await tester.pumpAndSettle();
    await tester.tap(_k('notify-menu-quiet'));
    await _io(tester);
    expect(b.writes, ['Office PATCH /api/sessions/s1/ignore-quiet-hours {"ignore":true}']);
  });

  testWidgets('a failed PATCH says so and the bell keeps the OLD level', (tester) async {
    await _size(tester, 1200);
    b.failWrites = true;
    repo.debugSetSessions([_s('s1', _office, 'important')]);
    await tester.pumpWidget(_app(repo, b));
    await tester.tap(_k('notify-bell-s1'));
    await tester.pumpAndSettle();
    await tester.tap(_k('notify-menu-off'));
    await _io(tester);
    expect(b.writes, hasLength(1));
    expect(find.textContaining('Failed'), findsOneWidget, reason: 'the existing error path');
    expect(find.text('Questions'), findsOneWidget);
    expect(find.text('Off'), findsNothing);
  });

  testWidgets('a menu dismissed without a choice, or the level already set, sends nothing', (tester) async {
    await _size(tester, 1200);
    repo.debugSetSessions([_s('s1', _office, 'important')]);
    await tester.pumpWidget(_app(repo, b));
    await tester.tap(_k('notify-bell-s1'));
    await tester.pumpAndSettle();
    await tester.tapAt(const Offset(3, 3)); // the barrier
    await _io(tester);
    expect(_k('notify-menu-all'), findsNothing);
    await tester.tap(_k('notify-bell-s1'));
    await tester.pumpAndSettle();
    await tester.tap(_k('notify-menu-important')); // already Questions
    await _io(tester);
    expect(b.writes, isEmpty);
  });

  testWidgets('long-press on a row opens the sheet; a right-click opens the menu where it is wide', (tester) async {
    await _size(tester, 400);
    repo.debugSetSessions([_s('s1', _office, 'important')]);
    await tester.pumpWidget(_app(repo, b));
    await tester.longPress(find.text('the row'));
    await tester.pumpAndSettle();
    expect(find.text('Notify me on this session'), findsOneWidget);
    await tester.tapAt(const Offset(3, 3));
    await tester.pumpAndSettle();

    await _size(tester, 1200);
    await tester.pumpWidget(_app(repo, b));
    // a secondary-button press, as the rows' onSecondaryTapDown reads it
    final ctx = _ctx!;
    final open = openNotifyControl(ctx, sessionId: 's1', repository: repo, apiFor: b.client, at: const Offset(300, 300));
    await tester.pumpAndSettle();
    expect(_k('notify-menu-all'), findsOneWidget);
    expect(find.text('Notify me on this session'), findsNothing);
    await tester.tapAt(const Offset(3, 3));
    await tester.pumpAndSettle();
    await open;
    // and a session not known opens nothing
    await openNotifyControl(ctx, sessionId: 'ghost', repository: repo, apiFor: b.client, at: const Offset(300, 300));
    await tester.pumpAndSettle();
    expect(_k('notify-menu-all'), findsNothing);
  });

  testWidgets('a real right-click on an InkWell row reaches onSecondaryTapDown', (tester) async {
    await _size(tester, 1200);
    repo.debugSetSessions([_s('s1', _office, 'important')]);
    Offset? at;
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(body: Center(child: InkWell(key: const ValueKey('r'), onTap: () {}, onSecondaryTapDown: (d) => at = d.globalPosition, child: const SizedBox(width: 200, height: 50)))),
    ));
    final g = await tester.startGesture(tester.getCenter(_k('r')), kind: PointerDeviceKind.mouse, buttons: kSecondaryMouseButton);
    await g.up();
    await tester.pump();
    expect(at, isNotNull);
  });

  testWidgets('the card sheet row names the level and opens the same control', (tester) async {
    await _size(tester, 1200);
    repo.debugSetSessions([_s('s1', _office, 'finished')]);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(body: NotifyLevelRow(sessionId: 's1', serverName: 'Office', repository: repo, apiFor: b.client)),
    ));
    expect(find.text('Notifications: Finished'), findsOneWidget);
    await tester.tap(_k('notify-level-row'));
    await tester.pumpAndSettle();
    expect(_k('notify-menu-all'), findsOneWidget);
    await tester.tap(_k('notify-menu-all'));
    await _io(tester);
    expect(b.writes, ['Office PATCH /api/sessions/s1/notify-level {"level":"all"}']);
    expect(find.text('Notifications: Everything'), findsOneWidget);
  });
}
