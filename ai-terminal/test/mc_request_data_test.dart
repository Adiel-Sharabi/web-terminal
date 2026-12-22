// #829 - a request waiting for the owner, as data: its words, its order on Now, what the pop-up is given,
// and what became of an answer to it.
import 'dart:async';
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/api/supervisor_models.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/supervisor_answer.dart';
import 'package:ai_terminal/util/request_words.dart';
import 'package:ai_terminal/util/supervisor_cards.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

int get _now => DateTime.now().millisecondsSinceEpoch;
const _hour = 3600000;

/// A request card as `GET /api/supervisor/state` sends it; [left] is how long it still lives, on the
/// authority's clock, which is [skew] ahead of this device's.
Map<String, dynamic> _request({String id = 'r1', String cls = 'start', int left = _hour ~/ 2, int skew = 0, String? asker = 'Duet bridge'}) => {
      'id': id,
      'cls': cls,
      'server': 'Alpha',
      'name': 'Duet bridge',
      'at': _now + skew + left - _hour,
      'does': 'Approve starts a new session on Alpha.',
      'request': {'asker': asker, 'on': 'Beta', 'expiresAt': _now + skew + left, 'canSend': false},
    };

Map<String, dynamic> _advice({String id = 'k1'}) =>
    {'id': id, 'cls': 'wake', 'sessionId': 's-1', 'server': 'Alpha', 'name': 'Build', 'title': 'Wake it with a fact', 'at': _now - _hour * 5};

Map<String, dynamic> _state(List<Map<String, dynamic>> cards, {int skew = 0}) =>
    {'role': 'authority', 'enabled': true, 'now': _now + skew, 'cards': cards, 'cases': const []};

McFeed _feed(List<Map<String, dynamic>> Function() cards, {int skew = 0, bool Function()? fails, void Function()? onState, Future<http.Response> Function(http.Request)? decide}) => McFeed(
      servers: () => const [_a],
      client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
        final path = req.url.path;
        if (path == '/api/mc/now') return http.Response(jsonEncode({'answerNow': const [], 'actions': const [], 'todo': const []}), 200);
        if (path == '/api/mc/home') {
          return http.Response(jsonEncode({'order': const [], 'projects': const [], 'now': {'rows': const [], 'counts': {'owed': 0}}}), 200);
        }
        if (path == '/api/supervisor/state') {
          onState?.call();
          if (fails?.call() ?? false) return http.Response('{"error":"boom"}', 500);
          return http.Response(jsonEncode(_state(cards(), skew: skew)), 200);
        }
        if (path.startsWith('/api/supervisor/cards/') && decide != null) return decide(req);
        return http.Response('{"error":"Not found"}', 404);
      })),
    );

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('each request class is said in plain words, and an unknown one still asks for approval', () {
    expect(requestSentence('Duet bridge', 'start'), 'Duet bridge asks to start a session');
    expect(requestPhrase('message'), 'asks to send a message');
    expect(requestPhrase('close-request'), 'asks to close a session');
    expect(requestPhrase('ado-change'), 'asks to change Azure DevOps');
    expect(requestSentence(null, 'something-new'), 'A session asks for your approval');
  });

  test('the time left is rounded down and says when it is over', () {
    final now = DateTime(2026, 12, 22, 12);
    expect(requestTimeLeft(now.add(const Duration(minutes: 53, seconds: 59)), now), '53 min left');
    expect(requestTimeLeft(now.add(const Duration(seconds: 40)), now), 'less than a minute left');
    expect(requestTimeLeft(now, now), 'expired');
  });

  test('a request is headed by who asks and what, on the machine it acts on; advice is not', () {
    final state = SupervisorState.fromJson(_state([_request(), _advice()]), receivedAt: DateTime.now())!;
    final cards = supervisorCardsOf(state);
    final request = cards.firstWhere((c) => c.isRequest);
    expect(request.title, 'Duet bridge asks to start a session · Beta');
    expect(request.expiresAt, isNotNull);
    final advice = cards.firstWhere((c) => !c.isRequest);
    expect(advice.title, 'The supervisor proposes: Wake it with a fact · Build');
    expect(advice.expiresAt, isNull);
  });

  test('an older server sends no request field: nothing is a request, whatever the class says', () {
    final old = _request()..remove('request');
    final state = SupervisorState.fromJson(_state([old]), receivedAt: DateTime.now())!;
    final card = supervisorCardsOf(state).single;
    expect(card.isRequest, isFalse);
    expect(card.title, startsWith('The supervisor proposes'));
  });

  test('Now shows requests first, the soonest to expire on top', () {
    final state = SupervisorState.fromJson(
        _state([_advice(), _request(id: 'late', left: _hour - 1000), _request(id: 'soon', left: 60000)]),
        receivedAt: DateTime.now())!;
    const owed = McCard(id: 'owed|1');
    final home = McHome(
      order: const ['owed|1'],
      projects: const [McHomeProject(id: 'p', name: 'P', owed: 1, running: 0, missions: [], cards: [owed], todo: [], notRunning: [])],
      supervisor: supervisorCardsOf(state),
    );
    expect(home.cardsInOrder.map((c) => c.id), ['sup-card:soon', 'sup-card:late', 'owed|1', 'sup-card:k1']);
  });

  test('the pop-up is given only live requests, on this device\'s clock whatever the authority\'s says', () async {
    const skew = 20 * 60000;
    var cards = [_advice(), _request(id: 'gone', left: -1000, skew: skew), _request(id: 'live', left: 600000, skew: skew)];
    final feed = _feed(() => cards, skew: skew);
    addTearDown(feed.dispose);
    expect(feed.requestsKnown, isFalse);
    await feed.refresh();
    expect(feed.requestsKnown, isTrue);
    expect(feed.requests.map((c) => c.id), ['sup-card:live']);
    final left = feed.requests.single.expiresAt!.difference(DateTime.now());
    expect(left.inSeconds, closeTo(600, 5), reason: 'the authority is 20 minutes ahead; the time left is the same');
  });

  test('a push reads the requests again at once, without moving what Now holds still', () async {
    var cards = <Map<String, dynamic>>[];
    var reads = 0;
    final feed = _feed(() => cards, onState: () => reads++);
    addTearDown(feed.dispose);
    await feed.refresh();
    cards = [_request()];
    await feed.refresh();
    expect(feed.requests, isEmpty, reason: 'the supervisor is read less often than Now');
    final epoch = feed.seenEpoch;
    await feed.checkRequests();
    expect(feed.requests, hasLength(1));
    expect(reads, 2);
    expect(feed.seenEpoch, epoch);
  });

  test('a failed read keeps the requests it had', () async {
    var fails = false;
    final feed = _feed(() => [_request()], fails: () => fails);
    addTearDown(feed.dispose);
    await feed.refresh();
    fails = true;
    await feed.checkRequests();
    expect(feed.requestsKnown, isTrue);
    expect(feed.requests, hasLength(1));
    expect(feed.supervisorMessage, contains('could not be read'));
  });

  group('what became of an answer', () {
    Future<(SupervisorAnswer, McFeed)> answer(Future<http.Response> Function(http.Request) decide) async {
      final feed = _feed(() => [_request()], decide: decide);
      addTearDown(feed.dispose);
      await feed.refresh();
      final card = feed.requests.single;
      final r = await sendSupervisorAnswer(feed, card.id, 'Not approved', () => feed.decideSupervisorCard(card, decision: 'approve'));
      return (r, feed);
    }

    test('taken', () async {
      final (r, _) = await answer((_) async => http.Response('{"delivered":true}', 200));
      expect(r.ok, isTrue);
      expect(r.say, isNull);
    });

    test('refused: the server\'s reason', () async {
      final (r, _) = await answer((_) async => http.Response('{"started":false,"refused":"busy","reason":"This card is already being acted on."}', 409));
      expect(r.ok, isFalse);
      expect(r.say, 'Not approved: This card is already being acted on.');
    });

    test('refused to the credential that asked (403): its reason, not a bare status', () async {
      final (r, _) = await answer((_) async => http.Response('{"refused":"asker","reason":"The caller that asked cannot approve it."}', 403));
      expect(r.ok, isFalse);
      expect(r.say, 'Not approved: The caller that asked cannot approve it.');
    });

    test('a 409 that says uncertain is not "not approved": it may have happened', () async {
      final (r, feed) = await answer((_) async => http.Response('{"started":false,"uncertain":true,"reason":"The machine did not answer. The session may have started there."}', 409));
      expect(r.ok, isTrue);
      expect(r.say, 'Not confirmed: The machine did not answer. The session may have started there.');
      expect(feed.supervisorUnconfirmed, hasLength(1));
    });

    test('no answer at all: it may have gone through', () async {
      final (r, _) = await answer((_) async => throw TimeoutException('slow'));
      expect(r.ok, isFalse);
      expect(r.say, contains('it may have gone through'));
      expect(r.say, isNot(contains('Not approved')));
    });
  });
}
