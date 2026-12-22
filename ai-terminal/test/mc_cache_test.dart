// #715 - Mission Control's last answer is kept for the next cold launch: the feed paints it (with its
// age) before any network read, asks the remembered authority first, and a failed read keeps it.
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/home_view.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');
const _b = ServerConfig(name: 'Beta', baseUrl: 'http://beta.test:7681', bearerToken: 'tb');

Map<String, dynamic> _now() =>
    jsonDecode(File('test/fixtures/mc_now.json').readAsStringSync()) as Map<String, dynamic>;

http.Response _json(Object body, int status) => http.Response(jsonEncode(body), status);

String _cache(String server, DateTime at) =>
    jsonEncode({'server': server, 'at': at.toIso8601String(), 'now': _now(), 'efforts': null, 'home': null});

void main() {
  late List<String> asked;
  late Map<String, int> status;

  McFeed feed(List<ServerConfig> servers) => McFeed(
        servers: () => servers,
        client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
          if (req.url.path == '/api/mc/efforts' || req.url.path == '/api/mc/home') {
            if (status[sv.baseUrl] == 0) throw const SocketException('down');
            return _json({'error': 'Not found'}, 404);
          }
          asked.add(sv.name);
          final st = status[sv.baseUrl] ?? 404;
          if (st == 0) throw const SocketException('down');
          if (st == 200) return _json(_now(), 200);
          return _json({'error': 'x'}, st);
        })),
      );

  setUp(() {
    asked = [];
    status = {};
    SharedPreferences.setMockInitialValues({});
  });

  test('a cached answer is painted with its age before any server is asked', () async {
    final at = DateTime.now().subtract(const Duration(hours: 3));
    SharedPreferences.setMockInitialValues({kMcCacheKey: _cache(_b.baseUrl, at)});
    status = {_b.baseUrl: 0, _a.baseUrl: 0};
    final f = feed([_a, _b]);
    final seen = <String>[];
    f.addListener(() => seen.add('${f.status.name}|${asked.length}|${f.now?.answerNow.length}'));
    await f.refresh();
    expect(seen.first, 'ok|0|2', reason: 'painted from the cache while no read had gone out');
    expect(f.receivedAt!.difference(at).inSeconds.abs(), lessThan(2), reason: 'the age is the cached time');
    expect(f.message, contains('No server answered'), reason: 'the failed read says why the answer is old');
    expect(f.now, isNotNull, reason: 'a failed read keeps it');
  });

  testWidgets('a cached answer with no home and a server that does not answer says why, not a spinner', (tester) async {
    SharedPreferences.setMockInitialValues({kMcCacheKey: _cache(_a.baseUrl, DateTime.now())});
    status = {_a.baseUrl: 0};
    final f = feed([_a]);
    addTearDown(f.dispose);
    await tester.pumpWidget(MaterialApp(
      home: Scaffold(
        body: McHomeView(
          feed: f,
          onAnswer: (_) {},
          onOpenSession: (_) {},
          onOpenEffort: (_) {},
          onOpenSubject: (_) {},
          onOpenLine: (_) {},
          onStartWork: (_, _) {},
        ),
      ),
    ));
    await f.refresh();
    for (var i = 0; i < 3; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
    expect(find.byType(CircularProgressIndicator), findsNothing);
    expect(find.textContaining('No server answered'), findsOneWidget);
    expect(find.byKey(const ValueKey('mc-retry')), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
  });

  test('the remembered authority is asked first, though a down server is listed before it', () async {
    SharedPreferences.setMockInitialValues({kMcCacheKey: _cache(_b.baseUrl, DateTime.now())});
    status = {_a.baseUrl: 0, _b.baseUrl: 200};
    final f = feed([_a, _b]);
    await f.refresh();
    expect(asked, ['Beta'], reason: 'Alpha (down) is never asked');
    expect(f.servedBy, _b);
    expect(f.message, isNull, reason: 'a live answer replaces the cached one');
  });

  test('a cache of a server no longer configured is dropped', () async {
    SharedPreferences.setMockInitialValues({kMcCacheKey: _cache('http://gone.test:7681', DateTime.now())});
    status = {_a.baseUrl: 0};
    final f = feed([_a]);
    await f.refresh();
    expect(f.now, isNull);
    expect(f.status, McStatus.unreachable);
  });

  test('a live answer is written; a failed read writes nothing', () async {
    status = {_a.baseUrl: 0};
    await feed([_a]).refresh();
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString(kMcCacheKey), isNull, reason: 'a failure is never cached');
    status = {_a.baseUrl: 200};
    await feed([_a]).refresh();
    await Future<void>.delayed(Duration.zero);
    final m = jsonDecode((await SharedPreferences.getInstance()).getString(kMcCacheKey)!) as Map<String, dynamic>;
    expect(m['server'], _a.baseUrl);
    expect((m['now'] as Map)['answerNow'], isNotEmpty);
  });

  test('a refresh asked while the cache is being read still runs once more (never dropped)', () async {
    SharedPreferences.setMockInitialValues({kMcCacheKey: _cache(_a.baseUrl, DateTime.now())});
    status = {_a.baseUrl: 200};
    final f = feed([_a]);
    final first = f.refresh();
    await f.refresh();
    await first;
    expect(asked, ['Alpha', 'Alpha']);
  });
}
