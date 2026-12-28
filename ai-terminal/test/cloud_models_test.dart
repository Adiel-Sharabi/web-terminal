// #975 - the cloud wire contract as the app reads it: tolerant parsing, what a send failure means,
// which address may be opened, and the capability that turns the whole feature on.
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/cloud_models.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/widgets/cloud_row.dart' show cloudAsOf;

import 'support/cloud_server.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('a listing parses; an unknown state reads as Not known yet; a row without an id is left out', () {
    final listing = CloudListing.fromJson({
      'projects': [
        {'name': 'demo', 'environment': null},
      ],
      'environments': ['Default'],
      'sessions': [cloudJson(state: 'paused-by-a-newer-server', environment: null), {'title': 'no id'}, 7],
    })!;
    expect(listing.projects.single.environment, isNull);
    expect(listing.sessions.single.state, CloudState.unknown);
    expect(listing.sessions.single.state.label, 'Not known yet');
    expect(CloudState.parse('failed').label, 'Not started');
  });

  test('a body that is no listing is a failure, never an empty list', () async {
    expect(CloudListing.fromJson({'error': 'x'}), isNull);
    final api = ApiClient(cloudTestServer, httpClient: MockClient((_) async => http.Response('{}', 200)));
    await expectLater(api.cloud(), throwsA(isA<ApiException>()));
    await expectLater(api.cloudTranscript('local-1'), throwsA(isA<ApiException>()));
  });

  Future<CloudSendResult> send(http.Response Function() answer) =>
      ApiClient(cloudTestServer, httpClient: MockClient((_) async => answer()))
          .cloudSend('local-1', text: 't', requestId: 'r');

  test('a send says whether it may have gone', () async {
    final refused = await send(() => FakeCloud.json({'error': 'usage freeze'}, 409));
    expect((refused.ok, refused.maybeSent, refused.answered, refused.error), (false, false, true, 'usage freeze'));
    final sure = await send(() => FakeCloud.json({'error': 'logged out', 'maybeSent': false}, 502));
    expect((sure.maybeSent, sure.error), (false, 'logged out'));
    final maybe = await send(() => FakeCloud.json({'error': 'timed out', 'maybeSent': true}, 502));
    expect(maybe.maybeSent, isTrue);
    final bare = await send(() => http.Response('<html>bad gateway</html>', 502));
    expect(bare.maybeSent, isTrue);
    final silent = await send(() => throw Exception('connection reset'));
    expect((silent.maybeSent, silent.answered), (true, false));
    final sent = await send(() => FakeCloud.json({'ok': true, 'session': cloudJson(state: 'running')}));
    expect((sent.ok, sent.session!.state), (true, CloudState.running));
  });

  test('only a claude.ai https page may be opened', () {
    expect(isClaudeAiUrl('https://claude.ai/code/session_x'), isTrue);
    for (final bad in [
      null,
      'http://claude.ai/code/x',
      'https://claude.ai.example.com/x',
      'https://claude.ai@example.com/x',
      'https://example.com/?u=https://claude.ai/',
      'javascript:alert(1)',
    ]) {
      expect(isClaudeAiUrl(bad), isFalse, reason: '$bad');
    }
  });

  test('"as of" is a clock reading, with the date once it is not today', () {
    final now = DateTime(2026, 3, 5, 18, 0);
    expect(cloudAsOf(DateTime(2026, 3, 5, 9, 7).millisecondsSinceEpoch, now: now), 'as of 09:07');
    expect(cloudAsOf(DateTime(2026, 3, 4, 23, 0).millisecondsSinceEpoch, now: now), 'as of 2026-03-04 23:00');
    expect(cloudAsOf(null), 'not read yet');
  });

  test('marks of the very same time are settled as the servers settle them (#992)', () {
    CloudSession of(String title, {required bool favorite, int? rank}) => CloudSession.fromJson(
        cloudJson(title: title, titleAt: 5, favorite: favorite, favoriteRank: rank, favoriteAt: 7))!;
    // The greater name; a star over none; of two stars the lower rank - whichever list is read first.
    final none = of('b', favorite: false), high = of('a', favorite: true, rank: 9), low = of('a', favorite: true, rank: 3);
    for (final (mine, theirs, rank) in [(none, high, 9), (high, none, 9), (high, low, 3), (low, high, 3)]) {
      final marked = mine.withMarksOf([theirs]);
      expect((marked.favorite, marked.favoriteRank), (true, rank));
      expect(marked.title, mine.title == 'b' || theirs.title == 'b' ? 'b' : 'a');
    }
  });

  for (final has in [true, false]) {
    test('supportsCloud follows the cloud-sessions capability ($has)', () async {
      SharedPreferences.setMockInitialValues({
        ServerStore.storageKey: jsonEncode([
          {'name': 'Home', 'baseUrl': cloudTestServer.baseUrl, 'bearerToken': 't'},
        ]),
      });
      final store = ServerStore.forTest();
      await store.init();
      final repo = SessionRepository.forTest(
        store: store,
        clientFactory: (s) => ApiClient(s, httpClient: MockClient((req) async {
          if (req.url.path == '/api/version') {
            return FakeCloud.json({
              'serverName': 'Home',
              'version': '1',
              'capabilities': [if (has) 'cloud-sessions'],
            });
          }
          return http.Response('[]', 200);
        })),
      );
      expect(repo.supportsCloud(cloudTestServer.baseUrl), isFalse);
      await repo.refresh();
      expect(repo.supportsCloud(cloudTestServer.baseUrl), has);
    });
  }
}
