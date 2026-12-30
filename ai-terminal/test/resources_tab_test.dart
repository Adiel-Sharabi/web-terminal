// #1034 - the Resources tab: each account's week and forecast, the machine cards, and the layouts
// of a phone, an open Fold and a big screen. The rules are the server's (tests/account-usage.spec.js).
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/api/resource_models.dart';
import 'package:ai_terminal/screens/mission_control/resources_view.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/util/machine_sessions.dart';
import 'package:ai_terminal/widgets/account_usage_card.dart';
import 'package:ai_terminal/widgets/fleet_glance.dart';
import 'package:ai_terminal/widgets/machine_card.dart';
import 'package:ai_terminal/widgets/usage_week_chart.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _hour = 3600000;
final int _now = DateTime(2026, 12, 30, 12).millisecondsSinceEpoch;

Map<String, dynamic> _pace(int hours, double? gained, double? atReset, {int? emptyAt, String? verdict, bool week = false, bool rough = false, double? perHour}) =>
    {'hours': hours, 'gained': gained, 'perHour': perHour ?? (gained == null ? null : gained / hours), 'atReset': atReset, 'emptyAt': emptyAt, 'verdict': verdict, 'rough': rough, if (week) 'week': true};

Map<String, dynamic> _usageJson() => {
      'generatedAt': _now,
      'accounts': [
        {
          'key': 'a@x.test', 'account': 'a@x.test', 'on': ['Alpha', 'Beta'], 'last': {'used': 95, 'reset': _now - 20 * _hour},
          'used': 13, 'start': _now - 20 * _hour, 'reset': _now + 148 * _hour, 'readAt': _now - 120000, 'assumed': false,
          'series': [[_now - 19 * _hour, 1], [_now - 10 * _hour, 7], [_now - 2 * _hour, 13]], 'needPerHour': 0.588,
          'paces': [
            _pace(1, 0, 13, verdict: 'spare', rough: true), _pace(2, 1, 87, verdict: 'spare', rough: true), _pace(3, 2, 111, emptyAt: _now + 130 * _hour, verdict: 'out', rough: true),
            _pace(6, 3, 87, verdict: 'spare'), _pace(24, 13, 109, emptyAt: _now + 135 * _hour, verdict: 'out', perHour: 0.65), _pace(20, 13, 109, emptyAt: _now + 135 * _hour, verdict: 'out', week: true),
          ],
        },
        {
          'key': 'b@x.test', 'account': 'b@x.test', 'on': <String>[], 'last': null,
          'used': 43, 'start': _now - 80 * _hour, 'reset': _now + 88 * _hour, 'readAt': _now - 7200000, 'assumed': false,
          'series': [[_now - 22 * _hour, 30], [_now - 2 * _hour, 43]], 'needPerHour': 0.648,
          'paces': [
            for (final h in [1, 2, 3, 6]) _pace(h, 0, 43, verdict: 'spare', rough: true),
            _pace(24, null, null), _pace(80, 43, 90.3, verdict: 'even', week: true),
          ],
        },
        {'key': 'c@x.test', 'account': 'c@x.test', 'on': <String>[], 'used': null, 'paces': <Object>[], 'series': <Object>[]},
      ],
      'advice': {'use': 'b@x.test', 'ease': ['a@x.test'], 'spent': ['c@x.test']},
      'machines': [
        {'name': 'Alpha', 'state': 'ok', 'account': 'a@x.test'},
        {'name': 'Mac', 'state': 'down', 'account': null},
      ],
      'share': [{'machine': 'Alpha', 'sharePct': 36.1, 'sessions': 12}],
    };

const _gb = 1024 * 1024 * 1024;
Map<String, dynamic> _machineJson(String name, {int free = 24}) => {
      'name': name, 'cpu': {'pct': 12, 'cores': 20, 'level': 'ok'},
      'memory': {'availBytes': free * _gb, 'totalBytes': 64 * _gb, 'level': free < 2 ? 'hot' : 'ok'},
      'commit': {'availBytes': 5 * _gb, 'totalBytes': 80 * _gb, 'level': 'warn'},
      'disks': [{'root': 'C:', 'freeBytes': 80 * _gb, 'totalBytes': 465 * _gb, 'level': 'ok'}],
      'sessions': {'count': 4, 'working': 1, 'waiting': 1, 'max': 10, 'level': 'ok'}, 'uptimeSec': 90000,
    };

List<Map<String, dynamic>> _sessionsJson() => [
      {'id': 's1', 'name': 'one', 'cwd': '/', 'status': 'working', 'lastActivity': _now},
      {'id': 's2', 'name': 'two', 'cwd': '/', 'status': 'waiting', 'lastActivity': _now},
      {'id': 's3', 'name': 'three', 'cwd': '/', 'status': 'idle', 'lastActivity': _now - 30 * _hour},
      {'id': 's4', 'name': 'four', 'cwd': '/', 'status': 'idle', 'lastActivity': _now - _hour},
    ];

class _Fleet {
  _Fleet(this.names, {this.usageFails = const {}, this.capabilities = const ['machine-profile', 'account-usage', 'session-resources']});
  final List<String> names;
  final Set<String> usageFails;
  final List<String> capabilities;
  final List<String> asked = [];

  List<ServerConfig> get servers => [for (final n in names) ServerConfig(name: n, baseUrl: 'http://${n.toLowerCase()}.test:7681', bearerToken: 't')];

  ApiClient client(ServerConfig sv) => ApiClient(sv, httpClient: MockClient((r) async {
        asked.add('${sv.name} ${r.url.path}');
        http.Response j(Object o) => http.Response.bytes(utf8.encode(jsonEncode(o)), 200, headers: {'content-type': 'application/json'});
        switch (r.url.path) {
          case '/api/version':
            return j({'version': sv.name == 'Beta' ? '1.9.0' : '1.10.0', 'serverName': sv.name, 'capabilities': capabilities});
          case '/api/sessions':
            return j(sv.name == 'Alpha' ? _sessionsJson() : <Object>[]);
          case '/api/machine':
            return j(_machineJson(sv.name, free: sv.name == 'Beta' ? 1 : 24));
          case '/api/resources':
            return j({'sampling': {'ok': true, 'windowMs': 5000}, 'sessions': {for (final s in ['s1', 's3', 's4']) s: {'cpuPct': 0, 'rssBytes': _gb, 'procCount': 5}}});
          case '/api/account-usage':
            return usageFails.contains(sv.name) ? http.Response('{"error":"broken"}', 500) : j(_usageJson());
        }
        return http.Response('{}', 404);
      }));

  Future<SessionRepository> repo() async {
    SharedPreferences.setMockInitialValues({
      ServerStore.storageKey: jsonEncode([for (final sv in servers) {'name': sv.name, 'baseUrl': sv.baseUrl, 'bearerToken': sv.bearerToken}]),
    });
    final store = ServerStore.forTest();
    await store.init();
    return SessionRepository.forTest(store: store, clientFactory: client);
  }
}

Future<_Fleet> _pump(WidgetTester tester, Size size, {_Fleet? fleet, double textScale = 1}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.reset);
  final f = fleet ?? _Fleet(['Alpha', 'Beta', 'Gamma']);
  final repo = await f.repo();
  await tester.runAsync(() => repo.refresh());
  await tester.pumpWidget(MaterialApp(
    theme: AppTheme.dark,
    builder: (c, child) => MediaQuery(data: MediaQuery.of(c).copyWith(textScaler: TextScaler.linear(textScale)), child: child!),
    home: Scaffold(
      body: McResourcesView(
        servers: () => f.servers,
        client: f.client,
        repository: repo,
        onOpenSession: (_) {},
        now: () => DateTime.fromMillisecondsSinceEpoch(_now),
      ),
    ),
  ));
  await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 80)));
  await tester.pump();
  return f;
}

Finder _account(String key) => find.byKey(ValueKey('usage-account-$key'));
Finder _machine(String name) => find.byKey(ValueKey('mc-machine-http://$name.test:7681'));

void main() {
  group('what it says', () {
    final view = AccountUsageView.fromJson(_usageJson())!;
    final a = view.account('a@x.test')!, b = view.account('b@x.test')!;

    test('a forecast in one sentence, for each way a pace can end', () {
      expect(forecastWords(a, a.pace(24), _now), startsWith('Runs out '));
      expect(forecastWords(a, a.pace(24), _now), endsWith('13h before the reset.'));
      expect(forecastWords(a, a.pace(6), _now), 'Reaches 87% by the reset: about 13% would go unused.');
      expect(forecastWords(b, b.pace(0), _now), 'Lasts to the reset, with about 10% left.');
      expect(forecastWords(b, b.pace(24), _now), 'Not enough readings yet for this pace.');
    });

    test('how to change the pace', () {
      expect(paceAdvice(a, a.pace(1), _now), 'To use it all by the reset: 14.1% a day. Now: nothing used.');
      expect(paceAdvice(a, a.pace(6), _now), 'To use it all by the reset: 14.1% a day. Now: 12% a day, room for 1.2 times more.');
      expect(paceAdvice(a, a.pace(3), _now), contains('1.1 times too fast'));
      expect(paceAdvice(b, b.pace(24), _now), 'To use it all by the reset: 15.6% a day.');
      expect(paceAdvice(a, a.pace(6), a.reset! - 10 * _hour), startsWith('To use it all by the reset: 0.6% an hour.'));
      expect(paceAdvice(a, a.pace(6), a.reset! - _hour ~/ 2), isNull, reason: 'too late to steer');
    });

    test('a field missing or of the wrong type is unknown, never zero', () {
      expect(AccountUsageView.fromJson({'accounts': 'x'}), isNull);
      final v = AccountUsageView.fromJson({'accounts': [{'key': 'k', 'used': '13', 'series': [['x', 1], [1]], 'paces': [{'gained': 3}]}, {'used': 3}]})!;
      expect(v.accounts.single.used, isNull);
      expect(v.accounts.single.series, isEmpty);
      expect(v.accounts.single.paces, isEmpty);
    });

    test('the graph reads the line up to now, the forecast after it, and nothing before the first reading', () {
      final p = a.pace(6);
      expect(usageAt(a, p, _now, _now), 13);
      expect(usageAt(a, p, _now, _now - 10 * _hour), 7);
      expect(usageAt(a, p, _now, _now - 6 * _hour), 10);
      expect(usageAt(a, p, _now, _now + 10 * _hour), 18);
      expect(usageAt(a, null, _now, _now + _hour), isNull);
      expect(usageAt(a, a.pace(24), _now, _now + 147 * _hour), lessThanOrEqualTo(100));
      expect(usageAt(b, null, _now, _now - 30 * _hour), isNull, reason: 'first seen at 30%: what was before is not known');
    });

    test('sessions fall in three groups that add up; memory not measured is unknown', () {
      const sv = ServerConfig(name: 'A', baseUrl: 'http://a', bearerToken: 't');
      final list = [for (final j in _sessionsJson()) Session.fromJson(sv, j)];
      final now = DateTime.fromMillisecondsSinceEpoch(_now);
      final c = countMachineSessions(list, now: now);
      expect((c.needsYou, c.working, c.asleep, c.longAsleep, c.asleepBytes), (1, 1, 2, 1, null));
      expect(c.total, list.length);
    });
  });

  testWidgets('accounts: used, reset, forecast at the chosen pace, and where new work goes', (tester) async {
    await _pump(tester, const Size(1400, 2000));
    expect(find.descendant(of: _account('a@x.test'), matching: find.textContaining('13% used · 12% of the week gone')), findsOneWidget);
    expect(find.text("Put new work on b@x.test: it has the most to use up for the time left before its reset. At the last day's pace a@x.test runs out before its reset: slow down there. c@x.test is almost used up."), findsOneWidget);
    expect(find.descendant(of: _account('b@x.test'), matching: find.text('Put new work on this account')), findsOneWidget);
    expect(find.descendant(of: _account('a@x.test'), matching: find.text('Put new work on this account')), findsNothing);
    expect(find.textContaining('No reading yet for c@x.test'), findsOneWidget);
    expect(find.descendant(of: _account('b@x.test'), matching: find.text('Lasts to the reset, with about 10% left.')), findsOneWidget);
    expect(find.descendant(of: _account('b@x.test'), matching: find.textContaining('No readings yet for the last 24 hours')), findsOneWidget,
        reason: 'the week stands in for a pace that cannot be measured, and says so');
    expect(find.text('Not heard from: Mac'), findsOneWidget);

    Text words(String key) => tester.widget<Text>(find.byKey(ValueKey('usage-forecast-$key')));
    expect(words('a@x.test').data, startsWith('Runs out'));
    await tester.tap(find.byKey(const ValueKey('usage-pace-6')));
    await tester.pump();
    expect(words('a@x.test').data, 'Reaches 87% by the reset: about 13% would go unused.');
    expect((await SharedPreferences.getInstance()).getInt(kResourcesPacePrefsKey), 6);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('touching the graph reads that moment', (tester) async {
    await _pump(tester, const Size(400, 3000));
    final chart = find.descendant(of: _account('a@x.test'), matching: find.byType(UsageWeekChart));
    await tester.tapAt(tester.getRect(chart).centerRight - const Offset(20, 0));
    await tester.pump();
    final read = find.descendant(of: _account('a@x.test'), matching: find.byKey(const ValueKey('usage-chart-read')));
    expect(tester.widget<Text>(read).data, endsWith('forecast'));
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('a machine card: sessions, memory held by the asleep, account, share, an older server, a warning in words', (tester) async {
    await _pump(tester, const Size(1400, 2000));
    Finder on(String m, String text) => find.descendant(of: _machine(m), matching: find.textContaining(text, findRichText: true));
    expect(on('alpha', '4 of 10'), findsOneWidget);
    expect(on('alpha', '1 needs you'), findsOneWidget);
    expect(on('alpha', '2 asleep'), findsOneWidget);
    expect(on('alpha', 'Asleep sessions hold 2.0 GB · 1 asleep for over a day'), findsOneWidget);
    expect(on('alpha', 'a@x.test · up 1d 1h'), findsOneWidget);
    expect(on('alpha', "36% of the week's tokens · server 1.10.0"), findsOneWidget);
    expect(on('alpha', 'Older server'), findsNothing);
    expect(on('beta', 'Older server'), findsOneWidget, reason: '1.9.0 is older than 1.10.0');
    expect(on('beta', 'Memory, very low'), findsOneWidget);
    // The same machines at a glance: the worst reading in words, else that it has room.
    Finder glance(String m, String text) => find.descendant(of: find.byKey(ValueKey('glance-$m')), matching: find.text(text));
    expect(glance('Beta', 'Memory very low'), findsOneWidget);
    expect(glance('Alpha', 'Virtual memory low'), findsOneWidget);
    expect(glance('Alpha', '4 of 10 · 1 needs you'), findsOneWidget, reason: 'never by the colour alone');
    expect(find.text('4 of 30'), findsOneWidget, reason: 'the whole fleet against its limits together');
    await tester.pumpWidget(const SizedBox());
  });

  for (final (name, size, scale, accountCols, machineCols) in [
    ('small phone', const Size(360, 780), 1.0, 1, 1),
    ('phone, large text', const Size(412, 915), 1.4, 1, 1),
    ('smallest phone, largest text', const Size(320, 2400), 2.0, 1, 1),
    ('open Fold', const Size(884, 1104), 1.0, 2, 2),
    ('desktop', const Size(1400, 900), 1.0, 2, 3),
    ('big screen', const Size(2560, 1300), 1.0, 2, 3),
  ]) {
    testWidgets('$name: $accountCols account and $machineCols machine cards a row, nothing overflows', (tester) async {
      await _pump(tester, size, textScale: scale);
      final list = find.byType(Scrollable).first;
      int across(List<Rect> r) => r.where((x) => (x.top - r.first.top).abs() < 1).length;
      expect(across([for (final e in find.byType(AccountUsageCard, skipOffstage: false).evaluate()) tester.getRect(find.byWidget(e.widget, skipOffstage: false))]), accountCols);
      await tester.scrollUntilVisible(_machine('gamma'), 300, scrollable: list);
      await tester.pump();
      final cards = [for (final e in find.byType(MachineCard, skipOffstage: false).evaluate()) tester.getRect(find.byWidget(e.widget, skipOffstage: false))];
      if (machineCols > 1) expect(across(cards), machineCols);
      for (final r in cards) {
        expect(r.left, greaterThanOrEqualTo(0));
        expect(r.right, lessThanOrEqualTo(size.width));
      }
      expect(tester.takeException(), isNull);
      await tester.pumpWidget(const SizedBox());
    });
  }

  test('what a machine can take, in one word: the worst reading first, unknown never as fine', () {
    MachineCard card(Map<String, dynamic>? j, {String? note}) =>
        MachineCard(name: 'M', note: note, profile: j == null ? null : MachineProfile.fromJson(j));
    final fine = _machineJson('M')..['commit'] = {'availBytes': 40 * _gb, 'totalBytes': 80 * _gb, 'level': 'ok'};
    expect(machineState(card(fine)).word, 'Has room');
    expect(machineState(card(_machineJson('M'))).word, 'Virtual memory low');
    expect(machineState(card(_machineJson('M', free: 1))).word, 'Memory very low', reason: 'very low comes before low');
    for (final missing in ['memory', 'commit', 'disks']) {
      expect(machineState(card({...fine}..remove(missing))).word, 'Not everything could be read', reason: missing);
    }
    expect(machineState(card(null)).word, 'reading…');
    expect(machineState(card(fine, note: 'offline')).word, 'offline');
  });

  testWidgets('a machine that gives no limit leaves the fleet without one, never "12 of 10"', (tester) async {
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(
        body: FleetGlance(machines: [
          MachineCard(name: 'A', profile: MachineProfile.fromJson(_machineJson('A')), sessions: const MachineSessions(working: 3)),
          const MachineCard(name: 'B', note: 'needs a newer server', sessions: MachineSessions(asleep: 9)),
        ]),
      ),
    ));
    expect(find.text('12'), findsOneWidget);
    expect(find.text('3 of 10'), findsOneWidget);
  });

  testWidgets('one server that fails is passed over; when all fail it says why and the machines still show', (tester) async {
    final f = await _pump(tester, const Size(800, 2400), fleet: _Fleet(['Alpha', 'Beta'], usageFails: {'Alpha'}));
    expect(f.asked, contains('Beta /api/account-usage'));
    expect(_account('a@x.test'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    await _pump(tester, const Size(800, 2400), fleet: _Fleet(['Alpha'], usageFails: {'Alpha'}));
    expect(find.textContaining('Could not read the accounts (Alpha'), findsOneWidget);
    expect(_machine('alpha'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  testWidgets('an older server is never asked for what it cannot answer', (tester) async {
    final f = await _pump(tester, const Size(800, 2400), fleet: _Fleet(['Alpha'], capabilities: ['machine-profile']));
    expect(f.asked.where((x) => x.contains('account-usage') || x.contains('/api/resources')), isEmpty);
    expect(find.textContaining('It needs a newer server'), findsOneWidget);
    expect(_machine('alpha'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });
}
