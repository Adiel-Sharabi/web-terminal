// #763 - the owner's switch for answers Duet relays: it shows what the server holds, asks only the server that runs Mission
// Control, says plainly what turning it on means, and never shows a change the server refused.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/relay_answers_screen.dart';

const _servers = [
  ServerConfig(name: 'alpha', baseUrl: 'http://alpha', bearerToken: 'a'),
  ServerConfig(name: 'beta', baseUrl: 'http://beta', bearerToken: 'b'),
];

void main() {
  final sw = find.byKey(const ValueKey('relay-answers-switch'));
  bool value(WidgetTester t) => t.widget<SwitchListTile>(sw).value;

  Future<List<String>> open(WidgetTester t, {bool on = false, int postStatus = 200, int getStatus = 200, bool authority = true}) async {
    var held = on;
    final calls = <String>[];
    http.Response json(Object o, [int status = 200]) => http.Response(jsonEncode(o), status);
    final client = MockClient((r) async {
      if (r.url.path == '/api/supervisor/state') {
        if (!authority) return json({'role': 'none', 'enabled': false});
        return json(r.url.host == 'beta' ? {'role': 'authority', 'enabled': true} : {'role': 'peer', 'authority': {'name': 'beta'}, 'enabled': true});
      }
      calls.add('${r.method} ${r.url.host}${r.url.path} ${r.body}'.trim());
      if (r.method == 'GET') return json(getStatus == 200 ? {'on': held} : {'error': 'nope'}, getStatus);
      if (postStatus != 200) return json({'error': 'the setting could not be saved'}, postStatus);
      held = (jsonDecode(r.body) as Map)['on'] == true;
      return json({'on': held});
    });
    await t.pumpWidget(MaterialApp(home: RelayAnswersScreen(servers: _servers, apiFor: (s) => ApiClient(s, httpClient: client))));
    await t.pumpAndSettle();
    return calls;
  }

  testWidgets('off as the server says; turning it on and off asks the Mission Control server alone', (t) async {
    final calls = await open(t);
    expect(value(t), isFalse);
    await t.tap(sw);
    await t.pumpAndSettle();
    expect(value(t), isTrue);
    await t.tap(sw);
    await t.pumpAndSettle();
    expect(value(t), isFalse);
    expect(calls, ['GET beta/api/mc/relay-answers', 'POST beta/api/mc/relay-answers {"on":true}', 'POST beta/api/mc/relay-answers {"on":false}']);
  });

  testWidgets('on as the server says, and the text says who is trusted and where the recent ones are', (t) async {
    await open(t, on: true);
    expect(value(t), isTrue);
    expect(find.textContaining('you trust Duet to pass your answers on correctly'), findsOneWidget);
    expect(find.textContaining('Recent decisions'), findsOneWidget);
  });

  testWidgets('a refused change leaves the switch where it was, and says why', (t) async {
    await open(t, postStatus: 500);
    await t.tap(sw);
    await t.pumpAndSettle();
    expect(value(t), isFalse);
    expect(find.textContaining('could not be saved'), findsOneWidget);
  });

  testWidgets('a server too old for it, or none that runs Mission Control: said, and the switch cannot be moved', (t) async {
    await open(t, getStatus: 404);
    expect(find.textContaining('needs server 1.208.0'), findsOneWidget);
    expect(t.widget<SwitchListTile>(sw).onChanged, isNull);
    await t.pumpWidget(const SizedBox());
    final calls = await open(t, authority: false);
    expect(find.byKey(const ValueKey('relay-answers-error')), findsOneWidget);
    expect(t.widget<SwitchListTile>(sw).onChanged, isNull);
    expect(calls, isEmpty);
  });
}
