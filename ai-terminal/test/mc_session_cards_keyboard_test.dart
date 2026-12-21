// #804 - the session cards sheet lifts above the keyboard: the answer field and Send stay visible.
// Red without the fix: the sheet does not pad by viewInsets.bottom, so the keyboard covers them.
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/answer_sheet.dart';
import 'package:ai_terminal/screens/mission_control/question_panel.dart';
import 'package:ai_terminal/screens/mission_control/session_cards_chip.dart';
import 'package:ai_terminal/services/mc_analyst.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _office = ServerConfig(name: 'Office', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

const _ask = {
  'id': 'Office|s-1|ask:1.abcd1234',
  'kind': 'ask',
  'blocking': false,
  'server': 'Office',
  'serverUrl': 'http://alpha.test:7681',
  'sessionId': 's-1',
  'sessionName': 'Fix login',
  'title': 'Fix login',
  'what': 'Which database?',
  'askId': 'abcd1234',
  'replyPrefix': 'Answer to "Which database?" [ask:abcd1234]: ',
  'saidAt': 1767223000000,
  'decision': {
    'question': 'Which database?',
    'context': 'The migration runs tonight.',
    'options': [
      {'label': 'sqlite', 'consequence': 'one file'},
      {'label': 'postgres', 'consequence': 'a server'},
    ],
    'recommended': 0,
  },
};

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('#804 the answer field and Send sit above the keyboard', (tester) async {
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    addTearDown(tester.view.resetViewInsets);
    final feed = McFeed(
        servers: () => const [_office],
        client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
              if (req.url.path == '/api/mc/now') return http.Response(jsonEncode({'answerNow': [_ask], 'actions': []}), 200);
              return http.Response(jsonEncode({'error': 'Not found'}), 404);
            })));
    await tester.runAsync(feed.refresh);
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(
        body: McQuestionScope(
          analyst: McAnalyst(servers: () => const [], client: ApiClient.new),
          onSend: (c, t, sh) async => true,
          onAnswer: (c) {},
          answerPort: McAnswerPort(
              pendingQuestion: (c) async => null,
              answerQuestion: (c, q, f) async => true,
              send: (c, t) async => true,
              openSession: (c) {}),
          lives: feed.lives,
          feed: feed,
          child: Builder(
              builder: (context) => McSessionCardsChip(
                    sessionId: 's-1',
                    server: _office,
                    ownQuestion: false,
                    bannerBuilder: (text, onTap) => InkWell(onTap: onTap, child: Text(text, key: const ValueKey('banner-text'))),
                  )),
        ),
      ),
    ));
    await tester.pump();
    await tester.tap(find.byKey(const ValueKey('banner-text')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Answer'));
    await tester.pumpAndSettle();
    final field = find.byKey(const ValueKey('mc-card-reply-field'));
    expect(field, findsOneWidget, reason: 'the ask card draws its answer field');

    // The keyboard comes up: 300 of the 800 rows.
    tester.view.viewInsets = const FakeViewPadding(bottom: 300);
    await tester.pumpAndSettle();
    await tester.tap(field);
    await tester.pumpAndSettle();
    await tester.enterText(field, 'sqlite');
    await tester.pumpAndSettle();

    final keyboardTop = 800.0 - 300.0;
    final send = find.byKey(const ValueKey('mc-card-reply-send'));
    for (final f in [field, send]) {
      final r = tester.getRect(f);
      expect(r.bottom, lessThanOrEqualTo(keyboardTop), reason: 'above the keyboard');
      expect(r.top, greaterThanOrEqualTo(0));
    }
    feed.dispose();
  });
}
