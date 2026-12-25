// #868 - quiet hours in the companion: the session's `alertsHeld` flag, the desktop alerts while
// it is on, and "Mute everything until" on the Quiet hours screen (also against an older server).
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/quiet_hours_screen.dart';
import 'package:ai_terminal/services/desktop_alert_service.dart';
import 'package:ai_terminal/services/notification_service.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _a = ServerConfig(name: 'Office', baseUrl: 'http://office:7681', bearerToken: 't');
const _b = ServerConfig(name: 'Home', baseUrl: 'http://home:7681', bearerToken: 't');

Session _session([Map<String, dynamic> extra = const {}]) =>
    Session.fromJson(_a, {'id': 'x', 'name': 'n', 'cwd': '', 'status': 'idle', ...extra});

SessionAlertInput _in(String id, String status, {bool held = false, String level = 'important'}) =>
    SessionAlertInput(id: id, status: status, apiError: false, notifyLevel: level, name: id, serverName: 'Home', alertsHeld: held);

List<DesktopAlert> _eval(DesktopAlertDecider d, List<SessionAlertInput> rows, {bool focused = false, Set<String> visible = const {}}) =>
    d.evaluate(rows, appFocused: focused, visible: visible);

void main() {
  group('alertsHeld on a session', () {
    test('is read from the row, and an older server (no field) reads false', () {
      expect(_session({'alertsHeld': true}).alertsHeld, isTrue);
      expect(_session().alertsHeld, isFalse);
    });

    test('survives a re-rank and the cold-launch cache', () {
      final s = _session({'alertsHeld': true});
      expect(s.withFavoriteRank(2).alertsHeld, isTrue);
      final back = SessionRepository.decodeSessionCache(SessionRepository.encodeSessionCache([s]), const [_a]);
      expect(back.single.alertsHeld, isTrue);
    });

    test('reaches the desktop decider', () {
      expect(SessionAlertInput.of(_session({'alertsHeld': true})).alertsHeld, isTrue);
    });
  });

  group('desktop alerts while held', () {
    test('nothing fires while held, and it fires once after when still true', () {
      final d = DesktopAlertDecider();
      _eval(d, [_in('a', 'working')]);
      expect(_eval(d, [_in('a', 'waiting', held: true)]), isEmpty);
      expect(_eval(d, [_in('a', 'waiting', held: true)]), isEmpty);
      expect(_eval(d, [_in('a', 'waiting')]).map((x) => x.kind), ['approval']);
      expect(_eval(d, [_in('a', 'waiting')]), isEmpty);
    });

    test('idle, working, idle all while held still fires after', () {
      final d = DesktopAlertDecider();
      _eval(d, [_in('a', 'idle', level: 'all')]);
      expect(_eval(d, [_in('a', 'working', held: true, level: 'all')]), isEmpty);
      expect(_eval(d, [_in('a', 'idle', held: true, level: 'all')]), isEmpty);
      expect(_eval(d, [_in('a', 'idle', level: 'all')]).map((x) => x.kind), ['idle']);
    });

    test('an alert already shown is not shown again because a hold passed over it', () {
      final d = DesktopAlertDecider();
      _eval(d, [_in('a', 'working')]);
      expect(_eval(d, [_in('a', 'waiting')]), hasLength(1));
      expect(_eval(d, [_in('a', 'waiting', held: true)]), isEmpty);
      expect(_eval(d, [_in('a', 'waiting')]), isEmpty);
    });

    test('what stopped being true while held never fires', () {
      final d = DesktopAlertDecider();
      _eval(d, [_in('a', 'working')]);
      _eval(d, [_in('a', 'waiting', held: true)]);
      _eval(d, [_in('a', 'working', held: true)]);
      expect(_eval(d, [_in('a', 'working')]), isEmpty);
    });

    test('seen in the focused window while held is used up', () {
      final d = DesktopAlertDecider();
      _eval(d, [_in('a', 'working')]);
      expect(_eval(d, [_in('a', 'waiting', held: true)]), isEmpty);
      _eval(d, [_in('a', 'waiting', held: true)], focused: true, visible: {'a'});
      expect(_eval(d, [_in('a', 'waiting')]), isEmpty);
    });

    test('the first evaluation only seeds, held or not', () {
      final d = DesktopAlertDecider();
      expect(_eval(d, [_in('a', 'waiting', held: true)]), isEmpty);
      expect(_eval(d, [_in('a', 'waiting')]), isEmpty);
    });

    test('several released together become one summary; a fresh one stays its own', () {
      final d = DesktopAlertDecider();
      _eval(d, [_in('a', 'working'), _in('b', 'working'), _in('c', 'working'), _in('d', 'working')]);
      _eval(d, [_in('a', 'waiting', held: true), _in('b', 'waiting', held: true), _in('c', 'waiting', held: true), _in('d', 'working')]);
      final out = _eval(d, [_in('a', 'waiting'), _in('b', 'waiting'), _in('c', 'waiting'), _in('d', 'waiting')]);
      expect(out.map((x) => (x.kind, x.count, x.sessionId)), [('approval', 1, 'd'), (kHeldSummaryKind, 3, '')]);
    });

    test('a row the level gate would silence is not counted', () {
      final d = DesktopAlertDecider();
      _eval(d, [_in('a', 'working'), _in('b', 'working')]);
      _eval(d, [_in('a', 'waiting', held: true), _in('b', 'idle', held: true)]);
      final out = _eval(d, [_in('a', 'waiting'), _in('b', 'idle')]);
      expect(out.map((x) => (x.kind, x.sessionId)), [('approval', 'a')]);
    });

    test('a tap on the summary is about no one session: it opens the app on Now', () {
      final tap = NotificationService.tapFromPayload(NotificationService.payloadFor(kHeldSummaryKind, '', '', count: 3))!;
      expect(tap.summary, isTrue);
      expect(tap.sessionId, isEmpty);
      expect(tap.requestId, isNull);
      expect(tap.pickLevel, isFalse);
    });
  });

  group('Mute everything until', () {
    final clock = DateTime(2030, 1, 1, 14, 0);
    final three = DateTime(2030, 1, 1, 15, 0).millisecondsSinceEpoch; // the picker starts an hour ahead

    Map<String, dynamic> view([Object? muteUntil]) => {
          'enabled': true,
          'nights': '22:00-08:00',
          'holyDays': true,
          'muteUntil': ?muteUntil,
          'quiet': {'quiet': muteUntil != null},
        };

    /// Servers that take a mute as the real one does, except where [put] answers for one.
    ({ApiFor api, List<(String, Map<String, dynamic>)> puts}) servers({
      http.Response? Function(String server, Map<String, dynamic> body)? put,
      int? held,
    }) {
      final puts = <(String, Map<String, dynamic>)>[];
      return (
        puts: puts,
        api: (ServerConfig s) => ApiClient(s, httpClient: MockClient((req) async {
              if (req.method == 'GET') return http.Response(jsonEncode(view(held)), 200);
              final body = jsonDecode(req.body) as Map<String, dynamic>;
              puts.add((s.name, body));
              return put?.call(s.name, body) ?? http.Response(jsonEncode(view(body['muteUntil'])), 200);
            })),
      );
    }

    Future<void> open(WidgetTester tester, ApiFor api) async {
      await tester.pumpWidget(MaterialApp(home: QuietHoursScreen(servers: const [_a, _b], apiFor: api, now: () => clock)));
      await tester.pumpAndSettle();
    }

    Future<void> mute(WidgetTester tester) async {
      await tester.tap(find.byKey(const ValueKey('quiet-mute')));
      await tester.pumpAndSettle();
      await tester.tap(find.text('OK'));
      await tester.pumpAndSettle();
    }

    test('HH:MM is its next occurrence', () {
      expect(nextOccurrence(clock, const TimeOfDay(hour: 14, minute: 1)), DateTime(2030, 1, 1, 14, 1));
      expect(nextOccurrence(clock, const TimeOfDay(hour: 14, minute: 0)), DateTime(2030, 1, 2, 14, 0));
      expect(nextOccurrence(clock, const TimeOfDay(hour: 7, minute: 30)), DateTime(2030, 1, 2, 7, 30));
    });

    testWidgets('sends the mute alone, the same instant, to every server, and unmutes the same way', (tester) async {
      final f = servers();
      await open(tester, f.api);
      expect(find.textContaining('ignore quiet hours.'), findsOneWidget);
      expect(find.byKey(const ValueKey('quiet-unmute')), findsNothing);
      await mute(tester);
      expect(f.puts.map((p) => p.$1).toSet(), {'Office', 'Home'});
      for (final p in f.puts) {
        expect(p.$2, {'muteUntil': three});
      }
      expect(find.text('Muted until 15:00'), findsOneWidget);
      expect(find.textContaining('NOT muted'), findsNothing);

      f.puts.clear();
      await tester.tap(find.byKey(const ValueKey('quiet-unmute')));
      await tester.pumpAndSettle();
      expect(f.puts, hasLength(2));
      for (final p in f.puts) {
        expect(p.$2, {'muteUntil': null});
      }
      expect(find.text('Muted until 15:00'), findsNothing);
      expect(find.byKey(const ValueKey('quiet-unmute')), findsNothing);
    });

    for (final (name, answer) in [
      ('refuses (400)', http.Response('{"error":"give at least one of enabled, nights, holyDays"}', 400)),
      ('answers without muteUntil', http.Response(jsonEncode(view()), 200)),
    ]) {
      testWidgets('a server that $name is named NOT muted', (tester) async {
        final f = servers(put: (server, _) => server == 'Home' ? answer : null);
        await open(tester, f.api);
        await mute(tester);
        expect(find.text('Home: NOT muted'), findsOneWidget);
        expect(find.text('Office: NOT muted'), findsNothing);
        expect(find.textContaining('on 1 of 2. NOT muted: Home'), findsOneWidget);
        expect(find.text('Muted: Office until 15:00'), findsOneWidget);
      });
    }

    testWidgets('a failed unmute is reported and the mute stays shown', (tester) async {
      final f = servers(held: three, put: (server, _) => server == 'Home' ? http.Response('{"error":"down"}', 500) : null);
      await open(tester, f.api);
      await tester.tap(find.byKey(const ValueKey('quiet-unmute')));
      await tester.pumpAndSettle();
      expect(find.text('Home: NOT unmuted'), findsOneWidget);
      expect(find.text('Muted: Home until 15:00'), findsOneWidget);
      expect(find.byKey(const ValueKey('quiet-unmute')), findsOneWidget);
    });

    testWidgets('shows a mute already in force, and saving the form leaves it alone', (tester) async {
      final f = servers(held: three, put: (_, _) => http.Response(jsonEncode(view(three)), 200));
      await open(tester, f.api);
      expect(find.text('Muted until 15:00'), findsOneWidget);
      await tester.ensureVisible(find.byKey(const ValueKey('quiet-save')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('quiet-save')));
      await tester.pumpAndSettle();
      expect(f.puts, hasLength(2));
      for (final p in f.puts) {
        expect(p.$2.containsKey('muteUntil'), isFalse);
      }
    });
  });
}
