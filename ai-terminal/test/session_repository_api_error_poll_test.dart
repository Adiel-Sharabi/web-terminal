import 'dart:async';
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

/// #910 - the API error badge used to live on `/ws/notify` frames alone, so one that
/// arrived while the app was away was never seen: a recovery left the badge on the row,
/// and a new error was not shown. The session list now says it, and every read of a
/// server applies it.
const _server = ServerConfig(name: 'A', baseUrl: 'http://a:7785', bearerToken: 'ta');

/// What the fake server answers `GET /api/sessions` with. `null` = it does not answer.
List<Map<String, dynamic>>? _rows;

/// Set to hold the next list answer until completed.
Completer<void>? _gate;

Map<String, dynamic> _row(String id, {bool? apiError, String text = ''}) => {
      'id': id,
      'name': id,
      'status': 'idle',
      'apiError': ?apiError,
      if (apiError != null) 'apiErrorText': text,
    };

ApiClient _factory(ServerConfig s) => ApiClient(s, httpClient: MockClient((req) async {
      if (req.url.path != '/api/sessions') return http.Response('', 404);
      // Read when asked, as the server builds its answer before the network carries it.
      final rows = _rows;
      final gate = _gate;
      if (gate != null) await gate.future;
      return rows == null
          ? http.Response('', 503)
          : http.Response(jsonEncode(rows), 200);
    }));

Future<SessionRepository> _repo() async {
  _rows = [];
  _gate = null;
  SharedPreferences.setMockInitialValues({
    ServerStore.storageKey: jsonEncode([
      {'name': _server.name, 'baseUrl': _server.baseUrl, 'bearerToken': _server.bearerToken},
    ]),
  });
  return _again();
}

/// The same app started again: what the last run cached is still there.
Future<SessionRepository> _again() async {
  final store = ServerStore.forTest();
  await store.init();
  return SessionRepository.forTest(store: store, clientFactory: _factory);
}

NotifyEvent _error(String id, {int autoContinue = 0, String text = 'API Error: 529'}) =>
    NotifyEvent.fromJson({
      'type': 'status',
      'sessionId': id,
      'apiError': true,
      'apiErrorText': text,
      'autoContinue': autoContinue,
    });

NotifyEvent _recovered(String id) =>
    NotifyEvent.fromJson({'type': 'status', 'sessionId': id, 'apiError': false, 'cleared': true});

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('a recovery the socket never delivered takes the badge away', () async {
    final repo = await _repo();
    repo.debugApplyNotify(_error('s1'));
    _rows = [_row('s1', apiError: false)];

    await repo.refresh();

    expect(repo.apiErrorFor('s1'), isNull);
  });

  test('an error that began while the app was away is shown', () async {
    final repo = await _repo();
    _rows = [_row('s1', apiError: true, text: 'API Error: 529'), _row('s2', apiError: false)];

    await repo.refresh();

    expect(repo.apiErrorFor('s1')?.active, isTrue);
    expect(repo.apiErrorFor('s1')?.text, 'API Error: 529');
    expect(repo.apiErrorFor('s2'), isNull);
  });

  test('re-reading one server applies it too', () async {
    final repo = await _repo();
    _rows = [_row('s1', apiError: true, text: 'API Error: 529')];

    await repo.refreshServer(_server.baseUrl);

    expect(repo.apiErrorFor('s1')?.active, isTrue);
  });

  test('an older server says nothing, so what the socket said stands', () async {
    final repo = await _repo();
    repo.debugApplyNotify(_error('s1'));
    _rows = [_row('s1')];

    await repo.refresh();

    expect(repo.apiErrorFor('s1')?.active, isTrue);
  });

  test('the same error keeps the retry detail only a live frame carries', () async {
    final repo = await _repo();
    repo.debugApplyNotify(_error('s1', autoContinue: 2));
    _rows = [_row('s1', apiError: true, text: 'API Error: 529')];

    await repo.refresh();

    expect(repo.apiErrorFor('s1')?.autoContinue, 2);
  });

  test('a different error replaces the one the socket told of', () async {
    final repo = await _repo();
    repo.debugApplyNotify(_error('s1', autoContinue: 2));
    _rows = [_row('s1', apiError: true, text: 'API Error: 400')];

    await repo.refresh();

    expect(repo.apiErrorFor('s1')?.text, 'API Error: 400');
    expect(repo.apiErrorFor('s1')?.autoContinue, 0);
  });

  test('a recovery heard while the list was on its way is not undone by it', () async {
    final repo = await _repo();
    repo.debugApplyNotify(_error('s1'));
    _rows = [_row('s1', apiError: true, text: 'API Error: 529')];
    _gate = Completer<void>();
    final reading = repo.refresh();
    await Future<void>.delayed(const Duration(milliseconds: 20));

    repo.debugApplyNotify(_recovered('s1'));
    _gate!.complete();
    await reading;

    expect(repo.apiErrorFor('s1'), isNull);
  });

  test('an error heard while the list was on its way is not undone by it', () async {
    final repo = await _repo();
    _rows = [_row('s1', apiError: false)];
    _gate = Completer<void>();
    final reading = repo.refresh();
    await Future<void>.delayed(const Duration(milliseconds: 20));

    repo.debugApplyNotify(_error('s1'));
    _gate!.complete();
    await reading;

    expect(repo.apiErrorFor('s1')?.active, isTrue);
  });

  test('the last-known rows of a server that stopped answering are not read again', () async {
    final repo = await _repo();
    _rows = [_row('s1', apiError: true, text: 'API Error: 529')];
    await repo.refresh();
    repo.debugApplyNotify(_recovered('s1'));

    _rows = null;
    await repo.refresh();

    expect(repo.apiErrorFor('s1'), isNull);
  });

  // The desktop alert takes its first list as what was already so. An error the cold
  // paint left out would arrive with the first read and toast at every launch.
  test('an error already standing at the last run is there on the cold paint', () async {
    final first = await _repo();
    _rows = [_row('s1', apiError: true, text: 'API Error: 400'), _row('s2', apiError: false)];
    await first.refresh();
    final next = await _again();

    await next.primeFromCache();

    expect(next.apiErrorFor('s1')?.text, 'API Error: 400');
    expect(next.apiErrorFor('s2'), isNull);
  });

  test('the cache does not bring back an error a live frame has cleared', () async {
    final first = await _repo();
    _rows = [_row('s1', apiError: true, text: 'API Error: 400')];
    await first.refresh();
    final next = await _again();
    next.debugApplyNotify(_recovered('s1'));

    await next.primeFromCache();

    expect(next.apiErrorFor('s1'), isNull);
  });

  test('a row keeps "not said" apart from false', () {
    expect(Session.fromJson(_server, _row('s1')).apiError, isNull);
    expect(Session.fromJson(_server, _row('s1', apiError: false)).apiError, isFalse);
  });
}
