// #1028 - a card in the pane beside the list (`McAnswerCard(pane: true)`): the whole question panel, a reply
// box for a reported wait, and words instead of answers where Mission Control cannot answer. Synthetic data only.
import 'dart:async';

import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/answer_sheet.dart';
import 'package:ai_terminal/screens/mission_control/mc_cards.dart';
import 'package:ai_terminal/screens/mission_control/question_panel.dart';
import 'package:ai_terminal/services/mc_analyst.dart';
import 'package:ai_terminal/services/mc_card_life.dart';
import 'package:ai_terminal/services/mc_hold.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/question_answer_panel.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const _sid = '11111111-2222-4333-8444-555555555555';

McCard _card(String kind, {String what = 'Which branch?', List<McCardQuestion> questions = const []}) => McCard(
    id: 'Alpha|s1|$kind:1', kind: kind, server: 'Alpha', sessionId: _sid, sessionName: 'fixer', what: what, questions: questions);

PendingQuestion _pq() => PendingQuestion(toolUseId: 'tu-1', questions: [
      PendingQuestionItem(
          header: 'Color',
          question: 'Pick a color',
          multiSelect: false,
          hasPreview: false,
          options: const [QuestionOption(label: 'Red'), QuestionOption(label: 'Blue')]),
    ]);

class _Analyst extends McAnalyst {
  _Analyst() : super(servers: () => const [], client: (_) => throw UnimplementedError());
}

void main() {
  late McCardLives lives;
  late List<String> sends;
  late List<String> reads;
  Completer<bool>? answer;
  var failReads = 0;
  var emptyReads = 0;

  setUp(() {
    lives = McCardLives(log: (_, _, _, _) {});
    sends = [];
    reads = [];
    answer = null;
    failReads = emptyReads = 0;
  });

  McAnswerPort port() => McAnswerPort(
        pendingQuestion: (c) async {
          reads.add(c.id);
          if (failReads > 0) {
            failReads--;
            throw StateError('no network');
          }
          if (emptyReads > 0) {
            emptyReads--;
            return null;
          }
          return _pq();
        },
        answerQuestion: (_, _, _) async {
          sends.add('frames');
          return (answer ??= Completer<bool>()).future;
        },
        send: (_, text) async {
          sends.add(text);
          return true;
        },
        openSession: (_) {},
        lives: lives,
      );

  Future<void> mount(WidgetTester tester, McCard card, {McHeldState state = McHeldState.live}) async {
    tester.view.physicalSize = const Size(600 * 2, 900 * 2);
    tester.view.devicePixelRatio = 2.0;
    addTearDown(tester.view.reset);
    await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: McQuestionScope(
            analyst: _Analyst(),
            onSend: (_, _, _) async => false,
            onAnswer: (_) {},
            lives: lives,
            answerPort: port(),
            child: Scaffold(
                body: SingleChildScrollView(
                    child: McAnswerCard(
                        card: card,
                        pane: true,
                        paneHeight: 700,
                        state: state,
                        lives: lives,
                        holdAnswered: true,
                        onAnswer: () {},
                        onOpenSession: () {},
                        onLater: (_) {},
                        onTodo: () {}))))));
    await tester.pumpAndSettle();
  }

  Finder key(String k) => find.byKey(ValueKey(k));

  testWidgets('a simple question shows the whole panel, sends once, and folds with no second Send', (tester) async {
    final card = _card('question', what: 'answer a question', questions: const [McCardQuestion(text: 'Pick a color')]);
    await mount(tester, card);
    expect(find.byType(QuestionAnswerPanel), findsOneWidget);
    expect(key('mc-card-qoptions'), findsNothing, reason: 'the panel, not the face options');
    expect(key('mc-card-answer'), findsNothing);
    await tester.tap(find.text('Blue'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Send answer'));
    await tester.pumpAndSettle();
    expect(sends, ['frames']);
    expect(lives.of(card.id)!.state, McLife.sending);
    expect(find.byType(QuestionAnswerPanel), findsNothing);
    answer!.complete(true);
    await tester.pumpAndSettle();
    expect(key('mc-card-answered'), findsOneWidget);
    expect(lives.peekDraft(card), isNull, reason: 'no new draft made after the answer was taken');
  });

  testWidgets('a read that failed, or found nothing, can be asked again', (tester) async {
    failReads = 1;
    emptyReads = 1;
    await mount(tester, _card('question', what: 'answer a question', questions: const [McCardQuestion(text: 'Pick a color')]));
    expect(key('mc-card-q-error'), findsOneWidget);
    await tester.tap(key('mc-card-q-retry'));
    await tester.pumpAndSettle();
    expect(key('mc-card-q-gone'), findsOneWidget);
    await tester.tap(key('mc-card-q-retry'));
    await tester.pumpAndSettle();
    expect(find.byType(QuestionAnswerPanel), findsOneWidget);
    expect(sends, isEmpty);
  });

  testWidgets('a refused answer reads the screen again', (tester) async {
    await mount(tester, _card('question', what: 'answer a question', questions: const [McCardQuestion(text: 'Pick a color')]));
    await tester.tap(find.text('Blue'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Send answer'));
    await tester.pumpAndSettle();
    expect(reads, hasLength(1));
    answer!.complete(false);
    await tester.pumpAndSettle();
    expect(reads, hasLength(2));
    expect(find.byType(QuestionAnswerPanel), findsOneWidget);
    expect(sends, ['frames']);
  });

  testWidgets('a permission card offers no answer, only why and Open session', (tester) async {
    await mount(tester, _card('permission', what: 'Allow the command?'));
    expect(key('mc-card-elsewhere'), findsOneWidget);
    expect(key('mc-card-reply-field'), findsNothing);
    expect(key('mc-card-answer'), findsNothing);
    expect(key('mc-card-open'), findsOneWidget);
    expect(find.text('Approve'), findsNothing);
    expect(sends, isEmpty);
    expect(reads, isEmpty);
  });

  testWidgets('a reported wait is replied to on the card: Enter is a newline, Send sends', (tester) async {
    final card = _card('wait');
    await mount(tester, card);
    final box = key('mc-card-reply-field');
    final field = tester.widget<TextField>(box);
    expect(field.textInputAction, TextInputAction.newline);
    expect(field.maxLines, 5);
    expect(field.onSubmitted, isNull);
    await tester.enterText(box, 'go on');
    await tester.pump();
    expect(sends, isEmpty);
    await tester.tap(key('mc-card-reply-send'));
    await tester.pumpAndSettle();
    expect(sends, ['go on']);
  });

  testWidgets('a gone wait keeps the words to read and select, and takes no answer', (tester) async {
    final card = _card('wait');
    lives.type(card, 'half typed');
    await mount(tester, card, state: McHeldState.gone);
    final field = tester.widget<TextField>(key('mc-card-reply-field'));
    expect(field.readOnly, isTrue);
    expect(field.enabled, isTrue, reason: 'still selectable');
    expect(field.controller!.text, 'half typed');
    expect(tester.widget<FilledButton>(key('mc-card-reply-send')).onPressed, isNull);
  });

  testWidgets('a gone question reads no screen and shows what was typed', (tester) async {
    final card = _card('question', what: 'answer a question', questions: const [McCardQuestion(text: 'Pick a color')]);
    lives.draftOf(card).question.other = ['my own words'];
    await mount(tester, card, state: McHeldState.gone);
    expect(find.byType(QuestionAnswerPanel), findsNothing);
    expect(reads, isEmpty);
    expect(tester.widget<SelectableText>(key('mc-card-typed')).data, 'my own words');
    expect(find.text('Pick a color'), findsOneWidget);
  });

  testWidgets('another question under the same card is read again and starts empty', (tester) async {
    final first = _card('question', what: 'answer a question', questions: const [McCardQuestion(text: 'Pick a color')]);
    await mount(tester, first);
    final second = _card('question', what: 'answer a question', questions: const [McCardQuestion(text: 'Pick a size')]);
    await mount(tester, second);
    expect(reads, [first.id, second.id]);
  });

  testWidgets('Hebrew in the pane reads from the right', (tester) async {
    const words = 'להמשיך עם הענף הראשי?';
    await mount(tester, _card('wait', what: words));
    expect(tester.widget<Text>(find.text(words)).textDirection, TextDirection.rtl);
  });
}
