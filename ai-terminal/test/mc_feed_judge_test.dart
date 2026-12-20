// #718 final review - McFeed judges a read only with the home THAT read brought. A failed home read is no
// evidence: the last home (still drawn) lists cards the server may no longer list, and judging with it
// returned a put-off card as "the Later did not hold" with no report saying so.
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/services/mc_card_life.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

Map<String, dynamic> _card(String id) =>
    {'id': id, 'kind': 'wait', 'server': 'Alpha', 'sessionId': 's-$id', 'what': 'card $id', 'askedAt': 1797500000000, 'saidAt': 1797500000000};

Map<String, dynamic> _home(List<Map<String, dynamic>> cards) => {
      'order': const ['p'],
      'projects': [
        {'id': 'p', 'name': 'P', 'missions': const [], 'cards': cards},
      ],
    };

void main() {
  // #715: McFeed reads its cold-launch cache from the store before its first ask.
  setUp(() => SharedPreferences.setMockInitialValues({}));
  late int homeStatus;
  late List<Map<String, dynamic>> homeCards;

  McFeed feed(McCardLives lives) => McFeed(
        servers: () => const [_a],
        lives: lives,
        client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
          switch (req.url.path) {
            case '/api/mc/now':
              return http.Response(jsonEncode({'answerNow': const [], 'actions': const [], 'todo': const [], 'generatedAt': 1797500000000}), 200);
            case '/api/mc/home':
              if (homeStatus != 200) return http.Response(jsonEncode({'error': 'busy'}), homeStatus);
              return http.Response(jsonEncode(_home(homeCards)), 200);
            case '/api/mc/efforts':
              return http.Response(jsonEncode({'efforts': const [], 'idle': const []}), 200);
          }
          return http.Response(jsonEncode({'error': 'Not found'}), 404);
        })),
      );

  test('a read whose home failed judges nothing: a put-off card stays put off', () async {
    final steps = <String>[];
    final lives = McCardLives(log: (c, from, to, reason) => steps.add('${c.id}:$from>$to:$reason'));
    final f = feed(lives);
    addTearDown(f.dispose);
    homeStatus = 200;
    homeCards = [_card('a')];
    await f.refresh();
    expect(f.home?.allCards.map((c) => c.id), ['a'], reason: 'the first read brings the home that lists the card');
    final card = McCard.fromJson(_card('a'))!;
    await lives.later(card, 2, () async => 'ok');
    expect(lives.of('a')!.state, McLife.later);

    // The server took the Later and dropped the card; this read's home fails. The last home still lists it.
    homeCards = const [];
    homeStatus = 500;
    await f.refresh();
    expect(lives.of('a')!.state, McLife.later, reason: 'a stale home is no report: ${steps.join(', ')}');
    expect(steps.where((s) => s.endsWith(':later-not-held')), isEmpty);

    // A read with its own home judges: dropped (the Later holds), and the card stays folded.
    homeStatus = 200;
    await f.refresh();
    expect(lives.of('a')!.state, McLife.later);
    expect(lives.of('a')!.dropped, isTrue);
  });
}
