// #732 - Now shows what only the removed Questions page listed: a close-out the supervisor could not finish,
// an unsent draft and a background agent waiting on the person. The cards are the server's (lib/mc-needs.js);
// the companion names their kind in words and sends the person to the session, never to the answer form.
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/screens/mission_control/answer_sheet.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

Map<String, dynamic> _json(String kind, {String? sessionId = 'abc'}) => {
      'id': 'Home|$kind|$kind:1000',
      'kind': kind,
      'blocking': false,
      'server': 'Home',
      'sessionId': sessionId,
      'sessionName': 'refactor - widgets',
      'what': 'approval to delete the old table',
      'askedAt': 1000,
      'why': {'blocks': 0, 'text': 'x'},
    };

void main() {
  test('each new kind has its own tag words; a wait keeps its own kind', () {
    expect(McCard.fromJson(_json('closeout'))!.kindLabel, 'close-out');
    expect(McCard.fromJson(_json('draft'))!.kindLabel, 'unsent draft');
    expect(McCard.fromJson(_json('agent'))!.kindLabel, 'background agent');
    expect(McCard.fromJson(_json('wait'))!.kindLabel, 'wait');
    expect(McCard.fromJson(_json('closeout'))!.blocking, isFalse);
  });

  testWidgets('the answer sheet of each says where it is answered, and offers no session it does not have', (tester) async {
    Future<void> open(Map<String, dynamic> json) async {
      await tester.pumpWidget(MaterialApp(home: McAnswerSheet(card: McCard.fromJson(json)!, port: McAnswerPort(pendingQuestion: (_) async => null, answerQuestion: (_, __, ___) async => true, send: (_, __) async => true, openSession: (_) {}))));
      await tester.pump();
    }

    await open(_json('draft'));
    expect(find.textContaining('holds text nobody sent'), findsOneWidget);
    expect(find.byKey(const ValueKey('mc-answer-open-session')), findsOneWidget);
    await open(_json('closeout'));
    expect(find.textContaining('could not close this session out'), findsOneWidget);
    await open(_json('agent', sessionId: null));
    expect(find.textContaining('background agent waits on you'), findsOneWidget);
    expect(find.byKey(const ValueKey('mc-answer-open-session')), findsNothing);
  });
}
