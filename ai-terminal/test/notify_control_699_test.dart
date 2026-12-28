// #699 - notification control: the four level names, the Finished gate on the desktop
// alerts, the ignore-quiet-hours switch and the Quiet hours screen (what it saves, where).
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/quiet_hours_screen.dart';
import 'package:ai_terminal/services/desktop_alert_service.dart';
import 'package:ai_terminal/util/notify_levels.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _a = ServerConfig(name: 'Office', baseUrl: 'http://office:7681', bearerToken: 't');
const _b = ServerConfig(name: 'Home', baseUrl: 'http://home:7681', bearerToken: 't');

/// Tall enough for the whole screen: its server lines sit under the mute row (#868) and the form.
void _tall(WidgetTester tester) {
  tester.view.physicalSize = const Size(800, 1000);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
}

void main() {
  test('the four names sit over the unchanged wire values', () {
    expect(kNotifyLevels.map((l) => l.wire), ['off', 'important', 'finished', 'all']);
    expect(kNotifyLevels.map((l) => l.name), ['Off', 'Questions', 'Finished', 'Everything']);
    expect(notifyLevelName('important'), 'Questions');
    expect(notifyLevelName('all'), 'Everything');
    expect(notifyLevelName('something-newer'), 'Questions'); // as the server reads it
  });

  test('desktop alerts: Finished passes only the task-done alert', () {
    expect(desktopAlertPasses('idle', 'finished'), isTrue);
    expect(desktopAlertPasses('approval', 'finished'), isFalse);
    expect(desktopAlertPasses('apierror', 'finished'), isFalse);
    expect(desktopAlertPasses('idle', 'important'), isFalse);
    expect(desktopAlertPasses('approval', 'important'), isTrue);
    expect(desktopAlertPasses('idle', 'all'), isTrue);
  });

  test('a session reads ignoreQuietHours, and an older server (no field) reads false', () {
    Session parse(Map<String, dynamic> extra) => Session.fromJson(
        _a, {'id': 'x', 'name': 'n', 'cwd': '', 'status': 'idle', 'notifyLevel': 'finished', ...extra});
    expect(parse({'ignoreQuietHours': true}).ignoreQuietHours, isTrue);
    expect(parse({}).ignoreQuietHours, isFalse);
    expect(parse({}).notifyLevel, 'finished');
  });

  test('QuietHours parses the server answer and the nights string', () {
    final q = QuietHours.fromJson({'enabled': true, 'nights': '22:00-08:00', 'holyDays': false, 'quiet': {'quiet': true}});
    expect(q.nights, '22:00-08:00');
    expect(q.holyDays, isFalse);
    expect(q.quietNow, isTrue);
    expect(QuietHours.parseNights('23:30-06:15'), (from: 23 * 60 + 30, to: 6 * 60 + 15));
    expect(QuietHours.parseNights(null), isNull);
    expect(QuietHours.formatNights(9 * 60, 7 * 60 + 5), '09:00-07:05');
  });

  test('ApiClient: ignore switch and quiet hours go to the right routes', () async {
    final seen = <String>[];
    final c = ApiClient(_a, httpClient: MockClient((req) async {
      seen.add('${req.method} ${req.url.path} ${req.body}');
      return http.Response(jsonEncode({'enabled': true, 'nights': null, 'holyDays': true, 'quiet': {'quiet': false}}), 200);
    }));
    await c.setIgnoreQuietHours('s1', true);
    await c.setQuietHours(const QuietHours(enabled: true, nights: null, holyDays: true));
    expect(seen[0], 'PATCH /api/sessions/s1/ignore-quiet-hours {"ignore":true}');
    expect(jsonDecode(seen[1].substring('PUT /api/quiet-hours '.length)),
        {'enabled': true, 'nights': null, 'holyDays': true});
  });

  testWidgets('Quiet hours screen saves the form on EVERY server and names one that fails', (tester) async {
    final puts = <String, Map<String, dynamic>>{};
    ApiClient fake(ServerConfig s) => ApiClient(s, httpClient: MockClient((req) async {
          if (req.method == 'GET') {
            return http.Response(jsonEncode({'enabled': true, 'nights': '22:00-08:00', 'holyDays': true, 'quiet': {'quiet': false}}), 200);
          }
          if (s.name == 'Home') return http.Response('{"error":"down"}', 500);
          puts[s.name] = jsonDecode(req.body) as Map<String, dynamic>;
          return http.Response(jsonEncode({'enabled': false, 'nights': '22:00-08:00', 'holyDays': true, 'quiet': {'quiet': false}}), 200);
        }));
    await tester.pumpWidget(MaterialApp(home: QuietHoursScreen(servers: const [_a, _b], apiFor: fake)));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('quiet-holy')));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('quiet-save')));
    await tester.pumpAndSettle();
    expect(puts['Office'], {'enabled': true, 'nights': '22:00-08:00', 'holyDays': false});
    expect(find.textContaining('Saved on 1 of 2. Not saved: Home'), findsOneWidget);
  });
  testWidgets('Quiet hours screen shows each server\'s value and flags one that differs', (tester) async {
    _tall(tester);
    ApiClient fake(ServerConfig s) => ApiClient(s, httpClient: MockClient((req) async {
          final nights = s.name == 'Home' ? '23:00-07:00' : '22:00-08:00';
          return http.Response(jsonEncode({'enabled': true, 'nights': nights, 'holyDays': true, 'quiet': {'quiet': false}}), 200);
        }));
    await tester.pumpWidget(MaterialApp(home: QuietHoursScreen(servers: const [_a, _b], apiFor: fake)));
    await tester.pumpAndSettle();
    // The form starts from the first server (Office); Home says what it holds and that it differs.
    expect(find.textContaining('22:00-08:00, Shabbat + Yom Tov'), findsOneWidget);
    expect(find.textContaining('23:00-07:00, Shabbat + Yom Tov - differs'), findsOneWidget);
  });
  testWidgets('Quiet hours screen keeps Save off while no server could be read', (tester) async {
    _tall(tester);
    ApiClient fake(ServerConfig s) => ApiClient(s, httpClient: MockClient((req) async => http.Response('{"error":"down"}', 500)));
    await tester.pumpWidget(MaterialApp(home: QuietHoursScreen(servers: const [_a, _b], apiFor: fake)));
    await tester.pumpAndSettle();
    final save = tester.widget<FilledButton>(find.byKey(const ValueKey('quiet-save')));
    expect(save.onPressed, isNull); // saving the defaults over unread servers would erase their values
    expect(find.textContaining('could not be read'), findsNWidgets(2));
  });
}
