// #706 - the ONE reason line of a Mission Control card: what the agent said (why now, what waits on it)
// when it said anything, else the server's own words. From SYNTHETIC cards; the server decides the
// words, the companion only shows them.
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/screens/mission_control/mc_cards.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

Map<String, dynamic> _card(Map<String, dynamic> why, {bool blocking = true}) => {
      'id': 'alpha|s-1|decision:100',
      'kind': 'decision',
      'server': 'alpha',
      'sessionId': 's-1',
      'sessionName': 'orch',
      'what': 'merge it?',
      'blocking': blocking,
      'why': {'blocks': 1, 'blockedSessions': <dynamic>[], 'subjects': <dynamic>[], 'severity': null, 'ageMin': 12, 'text': 'blocks this session', ...why},
      'askedAt': 100,
      'decision': {
        'question': 'Merge it?',
        'options': [
          {'label': 'Yes'},
          {'label': 'No'},
        ],
      },
    };

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('mcReasonLine', () {
    test('the agent\'s word first: why, then what waits on it as a count or as refs', () {
      expect(mcReasonLine(McCard.fromJson(_card({'said': 'the release waits', 'saidBlocks': 3}))!), 'the release waits; blocks 3');
      expect(mcReasonLine(McCard.fromJson(_card({'said': 'the release waits', 'saidBlocks': ['#703', 'ado:7']}))!), 'the release waits; blocks #703, ado:7');
      expect(mcReasonLine(McCard.fromJson(_card({'saidBlocks': ['#703']}))!), 'blocks #703');
      expect(mcReasonLine(McCard.fromJson(_card({'said': 'one line only'}))!), 'one line only');
      // The sessions that wait are the server's word: the agent's line never drops them.
      final c = McCard.fromJson(_card({'said': 'the release waits', 'saidBlocks': 3, 'blockedSessions': [{'server': 'alpha', 'id': 's-0', 'name': 'lead'}]}))!;
      expect(mcReasonLine(c), 'the release waits; blocks 3 - waiting: lead');
    });

    test('nothing said: the server\'s own reason, with the sessions that wait', () {
      expect(mcReasonLine(McCard.fromJson(_card({}))!), 'blocks this session');
      final c = McCard.fromJson(_card({'blockedSessions': [{'server': 'alpha', 'id': 's-0', 'name': 'lead'}]}))!;
      expect(mcReasonLine(c), 'blocks this session - waiting: lead');
      expect(mcReasonLine(McCard.fromJson(_card({'text': null}))!), isNull);
    });

    test('a server that sends no said fields (older) parses as nothing said; junk is dropped', () {
      final w = McCard.fromJson(_card({'said': 7, 'saidBlocks': {'a': 1}}))!.why;
      expect(w.said, isNull);
      expect(w.saidBlocks, isNull);
      expect(McCard.fromJson(_card({'saidBlocks': [1, '', ' #9 ']}))!.why.saidBlocksRefs, ['#9']);
      expect(McCard.fromJson(_card({'saidBlocks': -2}))!.why.saidBlocks, isNull);
    });
  });

  group('the card face', () {
    Future<void> pump(WidgetTester tester, Map<String, dynamic> card) async {
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: SingleChildScrollView(
            child: McAnswerCard(card: McCard.fromJson(card)!, onAnswer: () {}, onLater: (_) {}, onTodo: () {}),
          ),
        ),
      ));
    }

    testWidgets('one reason line: the agent\'s, amber when it says what waits on it', (tester) async {
      await pump(tester, _card({'said': 'the release waits', 'saidBlocks': 2}, blocking: false));
      final t = tester.widget<Text>(find.byKey(const ValueKey('mc-card-why')));
      expect(t.data, 'the release waits; blocks 2');
      expect(t.style?.color, AppColors.caution);
      expect(find.text('blocks this session'), findsNothing, reason: 'one reason line, not two');
    });

    testWidgets('nothing said: the server\'s line as before', (tester) async {
      await pump(tester, _card({}));
      expect(tester.widget<Text>(find.byKey(const ValueKey('mc-card-why'))).data, 'blocks this session');
    });
  });
}
