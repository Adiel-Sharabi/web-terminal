// #781 - the two token routes the app asks, as the server answers them (lib/peer-tokens.js).
//
// Shapes under test are the server's: `GET /api/cluster/token` -> {label, created, expires|null},
// `POST /api/cluster/token/renew` -> {ok, token, expires}. And the rule that matters most for the
// lock-out this fixes: both go to the server that MINTED the token, directly - the cluster proxy
// refuses these routes on purpose (`isProxiedTokenRoute`), so a renewal sent through it can never
// work.
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';

const _server = ServerConfig(name: 'Office', baseUrl: 'http://office:7681', bearerToken: 'held-tok');
final _hex = 'ab' * 32;

ApiClient _client(Future<http.Response> Function(http.Request) h, [List<http.Request>? seen]) =>
    ApiClient(_server, httpClient: MockClient((r) async {
      seen?.add(r);
      return h(r);
    }));

http.Response _json(Object body, [int status = 200]) =>
    http.Response(jsonEncode(body), status, headers: {'content-type': 'application/json'});

void main() {
  group('tokenInfo', () {
    test('asks the minting server directly, with the token itself as the bearer', () async {
      final seen = <http.Request>[];
      final info = await _client((r) async => _json({'label': 'client:companion', 'created': 1, 'expires': 1800000000000}), seen).tokenInfo();

      expect(seen.single.method, 'GET');
      expect(seen.single.url.toString(), 'http://office:7681/api/cluster/token');
      expect(seen.single.headers['Authorization'], 'Bearer held-tok');
      expect(seen.single.url.queryParameters, isEmpty, reason: 'never ?token=: the server rejects that as "not the holder asking"');
      expect(info.expires, DateTime.fromMillisecondsSinceEpoch(1800000000000));
      expect(info.neverExpires, isFalse);
    });

    test('expires:null is "never" - a token minted before expiry existed', () async {
      final info = await _client((r) async => _json({'label': 'x', 'created': null, 'expires': null})).tokenInfo();
      expect(info.neverExpires, isTrue);
      expect(info.expires, isNull);
    });

    test('an answer with no expiry field, or a junk one, says nothing', () async {
      for (final body in <Object>[{'label': 'x'}, {'expires': 'soon'}, <String, Object>{}, ['x']]) {
        final info = await _client((r) async => _json(body)).tokenInfo();
        expect(info.neverExpires, isFalse, reason: '$body');
        expect(info.expires, isNull, reason: '$body');
      }
    });

    test('401 and 404 reach the caller as their status', () async {
      for (final status in [401, 404, 503]) {
        await expectLater(
          _client((r) async => _json({'error': 'x'}, status)).tokenInfo(),
          throwsA(isA<ApiException>().having((e) => e.status, 'status', status)),
        );
      }
    });
  });

  group('renewToken', () {
    test('posts to the minting server and returns the fresh token and its expiry', () async {
      final seen = <http.Request>[];
      final fresh = await _client((r) async => _json({'ok': true, 'token': _hex, 'expires': 1900000000000}), seen).renewToken();

      expect(seen.single.method, 'POST');
      expect(seen.single.url.toString(), 'http://office:7681/api/cluster/token/renew');
      expect(seen.single.headers['Authorization'], 'Bearer held-tok');
      expect(fresh.token, _hex);
      expect(fresh.expires, DateTime.fromMillisecondsSinceEpoch(1900000000000));
    });

    test('a token that does not look like one the server mints is refused, never trimmed into shape', () async {
      for (final bad in ['', 'short', 'ZZ' * 32, '${'ab' * 32}\r\nX-Evil: 1', 'ab' * 200, ' ${'ab' * 32}']) {
        await expectLater(
          _client((r) async => _json({'ok': true, 'token': bad, 'expires': 1900000000000})).renewToken(),
          throwsA(isA<ApiException>().having((e) => e.status, 'status', 0)),
          reason: 'token ${jsonEncode(bad)}',
        );
      }
    });

    test('an answer without an expiry, or without a token, is not a renewal', () async {
      for (final body in <Object>[{'ok': true, 'token': _hex}, {'ok': true, 'expires': 1900000000000}, <String, Object>{}]) {
        await expectLater(_client((r) async => _json(body)).renewToken(), throwsA(isA<ApiException>()));
      }
    });

    test('401 reaches the caller as its status', () async {
      await expectLater(
        _client((r) async => _json({'error': 'Unauthorized'}, 401)).renewToken(),
        throwsA(isA<ApiException>().having((e) => e.status, 'status', 401)),
      );
    });

    test('the renewed token never appears in a log line', () {
      final fresh = RenewedToken(token: _hex, expires: DateTime.fromMillisecondsSinceEpoch(1));
      expect(fresh.toString(), isNot(contains(_hex)));
    });
  });
}
