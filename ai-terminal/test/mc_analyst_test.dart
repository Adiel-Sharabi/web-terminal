// The app's side of the Analyst's model calls (#511, #510): the wire shape of an answer, and
// the client that finds the server answering Mission Control (a 409 names it), which every
// question-card call goes through. Synthetic data only.
import 'dart:async';
import 'dart:convert';
import 'dart:io' show SocketException;

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_ask_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/services/mc_analyst.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');
const _b = ServerConfig(name: 'Beta', baseUrl: 'https://beta.test', bearerToken: 'tb');

const _card = 'c1';
const _path = '/api/mc/questions/c1/followup';

final _now = DateTime.now().millisecondsSinceEpoch;

Map<String, dynamic> _answerJson({Map<String, dynamic>? cut}) => {
      'answer': 'Session one is waiting on you [S1]. <b>not html</b>',
      'sources': [
        {'id': 'S1', 'kind': 'session', 'label': 'sess-one', 'server': 'Alpha', 'sessionId': 'sid-1', 'at': _now - 120000, 'url': null},
        {'id': 'S4', 'kind': 'pr', 'label': 'PR acme/web#8', 'server': null, 'sessionId': null, 'at': null, 'url': 'https://example.test/pull/8'},
        {'kind': 'workitem', 'label': 'no id'},
        'junk',
      ],
      'dataAge': {'oldestAt': _now - 3 * 3600000, 'newestAt': _now - 120000},
      'cut': cut,
      'scope': {'kind': 'all', 'id': null},
      'model': 'sonnet',
      'generatedAt': _now,
    };

ApiClient Function(ServerConfig) _clients(Map<String, http.Response Function(http.Request)> byHost, List<String> asked) =>
    (sv) => ApiClient(sv, httpClient: MockClient((req) async {
          asked.add('${req.url.host} ${req.url.path}');
          final f = byHost[req.url.host];
          return f == null ? http.Response('x', 500) : f(req);
        }));

void main() {
  group('wire', () {
    test('an answer parses; a source without a kind or a non-map is dropped', () {
      final a = McAnswer.fromJson(_answerJson(cut: {'omitted': 2, 'total': 9, 'itemsOmitted': 0, 'itemsTotal': 3}));
      expect(a.sources.map((s) => s.id), ['S1', 'S4', '']);
      expect(a.sources.first.opensSession, isTrue);
      expect(a.sources[1].opensSession, isFalse);
      expect(a.sources.first.at, DateTime.fromMillisecondsSinceEpoch(_now - 120000));
      expect(a.model, 'sonnet');
      expect(a.cut!.text, contains('2 of 9 sessions'));
      expect(a.cut!.text, isNot(contains('work items')));
      expect(McAnswer.failureText('busy'), contains('busy'));
      expect(McAnswer.failureText('weird'), contains('could not answer'));
    });

    test('a 503 is thrown in words', () async {
      final c = ApiClient(_a,
          httpClient: MockClient((req) async => http.Response(jsonEncode({'status': 'unavailable', 'reason': 'busy'}), 503)));
      await expectLater(c.mcQuestionFollowup(_card, null, 'q'),
          throwsA(isA<ApiException>().having((e) => e.message, 'message', contains('busy')).having((e) => e.status, 'status', 503)));
    });

    test("Mission Control's own 503 (no authority) shows the server's words, not \"try again\"", () async {
      final c = ApiClient(_a, httpClient: MockClient((req) async =>
          http.Response(jsonEncode({'error': 'Mission Control has no authority: leases.authority names no server'}), 503)));
      await expectLater(c.mcQuestionFollowup(_card, null, 'q'),
          throwsA(isA<ApiException>().having((e) => e.message, 'message', contains('leases.authority'))));
    });
  });

  group('McAnalyst finds the server answering Mission Control', () {
    test('a 409 names the authority by url; it answers and is asked first next time', () async {
      final asked = <String>[];
      final an = McAnalyst(
        servers: () => const [_a, _b],
        client: _clients({
          'alpha.test': (_) => http.Response(jsonEncode({'role': 'peer', 'authority': {'name': 'beta', 'url': 'https://beta.test/'}}), 409),
          'beta.test': (_) => http.Response(jsonEncode(_answerJson()), 200),
        }, asked),
      );
      await an.followup(_card, null, 'q');
      expect(asked, ['alpha.test $_path', 'beta.test $_path']);
      expect(an.answeredBy, _b);
      asked.clear();
      await an.followup(_card, null, 'q2');
      expect(asked, ['beta.test $_path']);
    });

    test('an authority not in the list is said; a 404 naming what is unknown is final', () async {
      final asked = <String>[];
      final an = McAnalyst(
        servers: () => const [_a],
        client: _clients({
          'alpha.test': (_) => http.Response(jsonEncode({'role': 'peer', 'authority': {'name': 'gamma', 'url': 'https://gamma.test'}}), 409),
        }, asked),
      );
      await expectLater(
          an.followup(_card, null, 'q'), throwsA(isA<ApiException>().having((e) => e.message, 'm', contains('add that server'))));
      final an2 = McAnalyst(
        servers: () => const [_a, _b],
        client: _clients({'alpha.test': (_) => http.Response(jsonEncode({'error': 'that card no longer waits on you'}), 404)}, asked..clear()),
      );
      await expectLater(an2.followup(_card, null, 'q'),
          throwsA(isA<ApiException>().having((e) => e.message, 'm', 'that card no longer waits on you')));
      expect(asked, ['alpha.test $_path'], reason: 'a real 404 is an answer, not a reason to ask elsewhere');
    });

    test('a timeout is final: another server is never asked (it would start a second paid run)', () async {
      final asked = <String>[];
      final an = McAnalyst(
        servers: () => const [_a, _b],
        client: _clients({
          'alpha.test': (_) => throw TimeoutException('slow'),
          'beta.test': (_) => http.Response(jsonEncode(_answerJson()), 200),
        }, asked),
      );
      await expectLater(an.followup(_card, null, 'q'), throwsA(isA<ApiException>().having((e) => e.message, 'm', contains('too long'))));
      expect(asked, ['alpha.test $_path']);
      // An UNREACHABLE server started nothing: the next one is asked.
      final an2 = McAnalyst(
        servers: () => const [_a, _b],
        client: _clients({
          'alpha.test': (_) => throw const SocketException('refused'),
          'beta.test': (_) => http.Response(jsonEncode(_answerJson()), 200),
        }, asked..clear()),
      );
      await an2.followup(_card, null, 'q');
      expect(asked, ['alpha.test $_path', 'beta.test $_path']);
    });

    test('a server from before the route (a bare 404) and an unreachable one are skipped', () async {
      final asked = <String>[];
      final an = McAnalyst(
        servers: () => const [_a, _b],
        client: _clients({
          'alpha.test': (_) => http.Response('<pre>Cannot POST</pre>', 404),
        }, asked),
      );
      // Beta has no handler: a 500 - final, with its words.
      await expectLater(an.followup(_card, null, 'q'), throwsA(isA<ApiException>().having((e) => e.status, 's', 500)));
      expect(asked, ['alpha.test $_path', 'beta.test $_path']);
      final an2 = McAnalyst(servers: () => const [_a], client: _clients({'alpha.test': (_) => http.Response('<pre>Cannot POST</pre>', 404)}, asked));
      await expectLater(
          an2.followup(_card, null, 'q'), throwsA(isA<ApiException>().having((e) => e.message, 'm', contains('no question context yet'))));
    });
  });
}
