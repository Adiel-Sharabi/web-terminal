// #662 - the phone face of a Now card (DESIGN.md "Card face"): the question, the reason line, the
// recommended option as ONE tap, and Later; the full context, every option and the reply box are one
// expand away (Show all), and everything tapped is at least 48 dp. The desktop's roomy card is pinned
// by mc_home_test.dart ("the roomy card"). From SYNTHETIC cards.
import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/answer_sheet.dart';
import 'package:ai_terminal/screens/mission_control/card_context_sheet.dart';
import 'package:ai_terminal/screens/mission_control/card_decision.dart';
import 'package:ai_terminal/screens/mission_control/mc_cards.dart';
import 'package:ai_terminal/screens/mission_control/question_panel.dart';
import 'package:ai_terminal/services/mc_analyst.dart';
import 'package:ai_terminal/services/mc_card_context.dart' show McContextReply;
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/question_overlay.dart' show AnswerFrame, buildAnswerFrames;
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

Map<String, dynamic> _decisionCard({int? recommended = 1}) => {
      'id': 'alpha|s-1|decision:100',
      'kind': 'decision',
      'server': 'alpha',
      'sessionId': 's-1',
      'sessionName': 'Fix the login loop',
      'subjectKey': '#41',
      'ref': '#41',
      'title': 'Login loops after a token refresh',
      'what': 'Which fix should ship?',
      'why': {'blocks': 1, 'blockedSessions': <dynamic>[], 'subjects': ['#41'], 'ageMin': 12, 'text': 'blocks the release of #703'},
      'askedAt': 100,
      'decision': {
        'question': 'Which fix should ship?',
        'context': 'L1\nL2\nL3\nL4\nL5',
        'options': [
          {'label': 'Retry once', 'consequence': 'small change'},
          {'label': 'Refresh first', 'consequence': 'touches the client'},
        ],
        'recommended': ?recommended,
      },
    };

Map<String, dynamic> _questionCard() => {
      'id': 'alpha|s-1|question:7',
      'kind': 'question',
      'server': 'alpha',
      'sessionId': 's-1',
      'sessionName': 'fixer',
      'ref': '#7',
      'title': 'Federator',
      'what': 'answer a question',
      'questions': [
        {'header': 'Color', 'text': 'Pick a color'},
      ],
    };

PendingQuestionItem _pqi({int? recommended, bool multiSelect = false, bool hasPreview = false}) =>
    PendingQuestionItem(header: 'Color', question: 'Pick a color', multiSelect: multiSelect, hasPreview: hasPreview, options: [
      for (var i = 0; i < 3; i++)
        QuestionOption(label: ['Red', 'Blue (Recommended)', 'Green'][i], description: ['warm', 'cool', 'natural'][i], recommended: i == recommended),
    ]);

PendingQuestion _pq({int? recommended}) => PendingQuestion(toolUseId: 'tu-1', questions: [_pqi(recommended: recommended)]);

class _FakeAnalyst extends McAnalyst {
  _FakeAnalyst() : super(servers: () => const [_a], client: ApiClient.new);
}

Finder _k(String k) => find.byKey(ValueKey(k));

/// Past the Undo window and the toast's exit.
Future<void> _pastUndo(WidgetTester tester) async {
  await tester.pump(const Duration(milliseconds: 500));
  await tester.pump(kMcUndoWindow + const Duration(seconds: 1));
  await tester.pumpAndSettle();
}

void main() {
  late List<String> sent;
  late List<(PendingQuestion, List<AnswerFrame>)> answered;
  late PendingQuestion? onScreen;

  setUp(() {
    sent = [];
    answered = [];
    onScreen = _pq(recommended: 1);
  });

  Future<void> pump(WidgetTester tester, McCard card, {bool phone = true, bool roomy = true}) async {
    tester.view.physicalSize = const Size(412 * 3, 915 * 3);
    tester.view.devicePixelRatio = 3.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: McQuestionScope(
        analyst: _FakeAnalyst(),
        onSend: (c, t, s) async => false,
        onAnswer: (c) {},
        answerPort: McAnswerPort(
          pendingQuestion: (c) async => onScreen,
          answerQuestion: (c, shown, frames) async {
            answered.add((shown, frames));
            return true;
          },
          send: (c, text) async {
            sent.add(text);
            return true;
          },
          openSession: (c) {},
        ),
        // As Mission Control places it: off the phone face a tap on the card opens this sheet (#571).
        contextPort: McCardContextPort(
          reply: (_) async => const McContextReply(),
          items: (_) async => const [],
          openSubject: (_) {},
          answer: (_) {},
          openSession: (_) {},
        ),
        child: Scaffold(
          body: SingleChildScrollView(
            child: McAnswerCard(
              card: card,
              roomy: roomy,
              phone: phone,
              onAnswer: () {},
              onOpenSession: () {},
              onLater: (_) {},
              onTodo: () {},
            ),
          ),
        ),
      ),
    ));
    await tester.pumpAndSettle();
  }

  group('a decision on the phone face', () {
    testWidgets('the question, the reason line, the recommended option and Later; the rest is one expand away', (tester) async {
      await pump(tester, McCard.fromJson(_decisionCard())!);
      expect(tester.widget<Text>(_k('mc-card-heading')).data, 'Which fix should ship?');
      expect(tester.widget<Text>(_k('mc-card-why')).data, contains('blocks the release of #703'));
      expect(find.descendant(of: _k('mc-card-recommended'), matching: find.text('Refresh first')), findsOneWidget);
      expect(tester.widget<Text>(_k('mc-card-recommended-consequence')).data, 'touches the client');
      expect(_k('mc-card-later'), findsOneWidget);
      // Folded: no context, no option rows or chips, no reply box.
      expect(_k('mc-card-decision-context'), findsNothing);
      expect(_k('mc-card-context-line'), findsNothing);
      expect(_k('mc-card-opt-0'), findsNothing);
      expect(_k('mc-card-option-0'), findsNothing);
      expect(_k('mc-card-reply-field'), findsNothing);
      // Show all: the whole context, every option with its consequence, and the reply box.
      await tester.tap(_k('mc-card-expand'));
      await tester.pumpAndSettle();
      expect(tester.widget<Text>(_k('mc-card-decision-context')).maxLines, isNull, reason: 'the full context, one expand away');
      expect(_k('mc-card-opt-0'), findsOneWidget);
      expect(_k('mc-card-opt-consequence-0'), findsOneWidget);
      expect(_k('mc-card-reply-field'), findsOneWidget);
      expect(_k('mc-card-recommended'), findsNothing, reason: 'opened, the recommended option is the starred row');
      await tester.tap(_k('mc-card-expand'));
      await tester.pumpAndSettle();
      expect(_k('mc-card-opt-0'), findsNothing, reason: 'Show less folds it again');
      expect(_k('mc-card-recommended'), findsOneWidget);
    });

    testWidgets('one tap answers with the recommended option, after the Undo window', (tester) async {
      await pump(tester, McCard.fromJson(_decisionCard())!);
      await tester.tap(_k('mc-card-recommended'));
      await tester.pump();
      expect(sent, isEmpty, reason: 'still inside its Undo window');
      await _pastUndo(tester);
      expect(sent, ['Refresh first']);
    });

    testWidgets('no recommended option: no one-tap answer, only Show all', (tester) async {
      await pump(tester, McCard.fromJson(_decisionCard(recommended: null))!);
      expect(_k('mc-card-recommended'), findsNothing);
      expect(_k('mc-card-expand'), findsOneWidget);
    });

    testWidgets('every target is 48 dp: the one tap, Show all, Later, the option rows', (tester) async {
      await pump(tester, McCard.fromJson(_decisionCard())!);
      for (final k in ['mc-card-recommended', 'mc-card-expand', 'mc-card-later', 'mc-card-more']) {
        expect(tester.getSize(_k(k)).height, greaterThanOrEqualTo(48), reason: k);
      }
      await tester.tap(_k('mc-card-expand'));
      await tester.pumpAndSettle();
      expect(tester.getSize(_k('mc-card-opt-0')).height, greaterThanOrEqualTo(48));
    });

    testWidgets('Open session and Answer are under More, so the row keeps its 48 dp targets', (tester) async {
      await pump(tester, McCard.fromJson(_decisionCard())!);
      expect(_k('mc-card-open'), findsNothing);
      expect(_k('mc-card-answer'), findsNothing, reason: 'Show all opens its options and reply box: Answer (the sheet) is under More');
      await tester.tap(_k('mc-card-more'));
      await tester.pumpAndSettle();
      expect(_k('mc-card-open'), findsOneWidget);
      expect(_k('mc-card-answer'), findsOneWidget);
    });

    testWidgets('Later keeps its own width: beside the one tap on the phone, and on a card that is not roomy', (tester) async {
      await pump(tester, McCard.fromJson(_decisionCard())!);
      expect(tester.getSize(_k('mc-card-later')).width, lessThan(150));
      expect(tester.getTopLeft(_k('mc-card-later')).dy, tester.getTopLeft(_k('mc-card-expand')).dy, reason: 'on the Show all row');
      await pump(tester, McCard.fromJson(_decisionCard())!, phone: false, roomy: false);
      expect(tester.getSize(_k('mc-card-later')).width, lessThan(150), reason: 'never a bar across the card');
    });

    testWidgets('a tap on the card opens it in place, the same one expand as Show all', (tester) async {
      await pump(tester, McCard.fromJson(_decisionCard())!);
      await tester.tap(_k('mc-card-heading'));
      await tester.pumpAndSettle();
      expect(find.byType(McCardContextSheet), findsNothing, reason: 'in place, not the context sheet');
      expect(find.text('Show less'), findsOneWidget);
      expect(_k('mc-card-opt-0'), findsOneWidget);
      expect(tester.widget<Text>(_k('mc-card-decision-context')).maxLines, isNull);
    });

    testWidgets('folded on the phone, then the window widens: the roomy card opens (it has no Show all there)', (tester) async {
      await pump(tester, McCard.fromJson(_decisionCard())!);
      expect(_k('mc-card-opt-0'), findsNothing);
      await pump(tester, McCard.fromJson(_decisionCard())!, phone: false);
      expect(_k('mc-card-opt-0'), findsOneWidget);
    });

    testWidgets('not the phone: the roomy card opens on its first build, as on the desktop', (tester) async {
      await pump(tester, McCard.fromJson(_decisionCard())!, phone: false);
      expect(_k('mc-card-opt-0'), findsOneWidget);
      expect(_k('mc-card-recommended'), findsNothing);
      expect(tester.widget<Text>(_k('mc-card-decision-context')).maxLines, 3);
    });
  });

  group('a question on the phone face', () {
    testWidgets('the option the server marked recommended is one tap, answered by its index', (tester) async {
      await pump(tester, McCard.fromJson(_questionCard())!);
      expect(find.descendant(of: _k('mc-card-recommended'), matching: find.text('Blue')), findsOneWidget,
          reason: 'the star says it: the label\'s "(Recommended)" is not repeated');
      expect(_k('mc-card-qopt-0'), findsNothing, reason: 'the other options are one expand away');
      await tester.tap(_k('mc-card-recommended'));
      await _pastUndo(tester);
      expect(answered, hasLength(1));
      final (shown, frames) = answered.single;
      final want = buildAnswerFrames(shown.questions, [
        {1}
      ]);
      expect([for (final f in frames) (f.keys, f.delayMs, f.text, f.other, f.chat)], [for (final f in want) (f.keys, f.delayMs, f.text, f.other, f.chat)]);
    });

    for (final (name, q) in [
      ('side-by-side (a preview)', PendingQuestion(toolUseId: 'tu-1', questions: [_pqi(recommended: 1, hasPreview: true)])),
      ('multi-select', PendingQuestion(toolUseId: 'tu-1', questions: [_pqi(recommended: 1, multiSelect: true)])),
      ('two questions', PendingQuestion(toolUseId: 'tu-1', questions: [_pqi(recommended: 1), _pqi(recommended: 0)])),
    ]) {
      testWidgets('$name: no one-tap answer, though an option is marked (one tap is for a simple question)', (tester) async {
        onScreen = q;
        await pump(tester, McCard.fromJson(_questionCard())!);
        expect(_k('mc-card-recommended'), findsNothing);
        expect(_k('mc-card-expand'), findsOneWidget);
      });
    }

    testWidgets('nothing marked recommended: no one-tap answer; Show all lists the options', (tester) async {
      onScreen = _pq();
      await pump(tester, McCard.fromJson(_questionCard())!);
      expect(_k('mc-card-recommended'), findsNothing, reason: 'the label alone is not the mark: the server sets it');
      await tester.tap(_k('mc-card-expand'));
      await tester.pumpAndSettle();
      expect(_k('mc-card-qopt-2'), findsOneWidget);
      expect(tester.getSize(_k('mc-card-qopt-0')).height, greaterThanOrEqualTo(48));
    });
  });

  test('QuestionOption reads the server\'s mark; an older server\'s option is not recommended', () {
    expect(QuestionOption.fromJson({'label': 'A (Recommended)', 'recommended': true}).recommended, isTrue);
    expect(QuestionOption.fromJson({'label': 'A (Recommended)'}).recommended, isFalse);
  });
}
