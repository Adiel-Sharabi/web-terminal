// #1028 - what is typed or picked on a card is the card's draft ([McCardLives.draftOf]), shared by the
// card, the sheet and the pane, and a send from the sheet is a life of the card ([McCardLives.deliver]),
// so a fold that takes the sheet away never loses words or allows a second send. Synthetic data only.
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
import 'package:ai_terminal/widgets/question_overlay.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

McCard _wait(String id, {String what = 'Which branch?'}) =>
    McCard(id: id, kind: 'wait', sessionId: '11111111-2222-4333-8444-555555555555', sessionName: 'fixer', what: what);

const _question = McCard(
    id: 'Alpha|s1|question:1', kind: 'question', server: 'Alpha', sessionId: 's1', sessionName: 'fixer', what: 'answer a question');

PendingQuestion _pq({String header = 'Color', bool preview = false}) => PendingQuestion(toolUseId: 'tu-1', questions: [
      PendingQuestionItem(
          header: header,
          question: 'Pick a color',
          multiSelect: false,
          hasPreview: preview,
          options: const [QuestionOption(label: 'Red'), QuestionOption(label: 'Blue')]),
      PendingQuestionItem(
          header: 'Size',
          question: 'How big?',
          multiSelect: false,
          hasPreview: false,
          options: const [QuestionOption(label: 'Small'), QuestionOption(label: 'Large')]),
    ]);

class _Analyst extends McAnalyst {
  _Analyst() : super(servers: () => const [], client: (_) => throw UnimplementedError());
}

void main() {
  group('the draft', () {
    test('belongs to its question: other words under the same id start empty', () {
      final lives = McCardLives(log: (_, _, _, _) {});
      lives.type(_wait('a'), 'use main');
      expect(lives.peekDraft(_wait('a'))!.words, 'use main');
      expect(lives.peekDraft(_wait('a', what: 'Which port?')), isNull);
      expect(lives.draftOf(_wait('a', what: 'Which port?')).words, '');
      expect(lives.peekDraft(_wait('a')), isNull, reason: 'the old question is gone');
    });

    test('an empty box makes no draft', () {
      final lives = McCardLives(log: (_, _, _, _) {});
      lives.type(_wait('a'), '');
      expect(lives.peekDraft(_wait('a')), isNull);
    });

    test('a renamed card keeps its words, through the hold that sees the rename', () {
      final lives = McCardLives(log: (_, _, _, _) {});
      final hold = McHold<List<McCard>>(cards: (a) => a, silent: (_) => const [], answered: (_) => false, renamed: lives.moveDraft);
      lives.type(_wait('a|1'), 'half typed');
      hold.take([_wait('a|1')], 0);
      hold.take([_wait('a|2')], 0);
      expect(lives.peekDraft(_wait('a|2'))!.words, 'half typed');
    });

    test('a sheet still holding the old card writes to the renamed one', () {
      final lives = McCardLives(log: (_, _, _, _) {});
      lives.type(_wait('a|1'), 'half');
      lives.moveDraft('a|1', 'a|2');
      lives.moveDraft('a|2', 'a|3');
      lives.type(_wait('a|1'), 'half and the rest');
      expect(lives.peekDraft(_wait('a|3'))!.words, 'half and the rest');
      // A server that goes back to an earlier id makes no loop.
      lives.moveDraft('a|3', 'a|1');
      expect(lives.peekDraft(_wait('a|3'))!.words, 'half and the rest');
    });

    test('an old id reused by another question never takes the renamed draft', () {
      final lives = McCardLives(log: (_, _, _, _) {});
      lives.type(_wait('a|1'), 'for the first');
      lives.moveDraft('a|1', 'a|2');
      lives.type(_wait('a|1', what: 'Which port?'), 'for the second');
      expect(lives.peekDraft(_wait('a|2'))!.words, 'for the first');
      expect(lives.peekDraft(_wait('a|1', what: 'Which port?'))!.words, 'for the second');
    });

    test('is spent when the answer is taken; kept on a refusal, an Undo and a Later', () async {
      final lives = McCardLives(log: (_, _, _, _) {});
      final card = _wait('a');
      lives.type(card, 'x');
      await lives.deliver(card, 'x', () async => false);
      expect(lives.peekDraft(card)!.words, 'x', reason: 'refused');
      final seq = lives.pick(card, 'x', () async => true);
      lives.undo(card, seq);
      expect(lives.peekDraft(card)!.words, 'x', reason: 'undone');
      await lives.later(card, 1, () async => 1);
      expect(lives.peekDraft(card)!.words, 'x', reason: 'put off');
      await lives.bringBack(card, () async => 'ok');
      await lives.deliver(card, 'x', () async => true);
      expect(lives.peekDraft(card), isNull, reason: 'taken');
    });

    test('is spent when the card is answered elsewhere in the app', () {
      final lives = McCardLives(log: (_, _, _, _) {});
      final card = _wait('a');
      lives.type(card, 'x');
      lives.answeredElsewhere(card);
      expect(lives.peekDraft(card), isNull);
    });
  });

  group('the question panel', () {
    Future<void> mount(WidgetTester tester, QuestionDrafts drafts) async {
      tester.view.physicalSize = const Size(412 * 3, 915 * 3);
      tester.view.devicePixelRatio = 3.0;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pumpWidget(MaterialApp(
          theme: AppTheme.dark,
          home: Scaffold(
              body: QuestionAnswerPanel(question: _pq(), drafts: drafts, draftKey: 'k', onSend: (_) {}, onDismiss: () {}))));
      await tester.pumpAndSettle();
    }

    testWidgets('keeps the picks and the open tab only where keepPicks is set', (tester) async {
      for (final keep in [true, false]) {
        final drafts = QuestionDrafts(keepPicks: keep);
        await mount(tester, drafts);
        await tester.tap(find.text('Blue'));
        await tester.pumpAndSettle();
        await tester.tap(find.text('Size'));
        await tester.pumpAndSettle();
        await mount(tester, drafts);
        expect(find.text('How big?'), keep ? findsOneWidget : findsNothing, reason: 'the open tab, keepPicks $keep');
        if (!keep) continue;
        await tester.tap(find.text('Color ✓'));
        await tester.pumpAndSettle();
        expect(drafts.picks.first, {1});
      }
      // The session screen's rule: a pick is never restored there.
      final plain = QuestionDrafts()..key = 'k'..other = [null, null]..note = [null, null]..picks = [{1}, {0}];
      await mount(tester, plain);
      expect(find.text('Pick an option'), findsOneWidget, reason: 'no pick came back');
      expect(find.text('Send answer'), findsNothing);
    });
  });

  group('the answer sheet', () {
    late McCardLives lives;
    late List<String> sends;
    Completer<bool>? answer;

    McAnswerPort port() => McAnswerPort(
          pendingQuestion: (_) async => _pq(),
          answerQuestion: (_, _, _) async {
            sends.add('frames');
            return answer!.future;
          },
          send: (_, text) async {
            sends.add(text);
            return answer!.future;
          },
          openSession: (_) {},
          lives: lives,
        );

    setUp(() {
      lives = McCardLives(log: (_, _, _, _) {});
      sends = [];
    });

    Future<void> openSheet(WidgetTester tester, McCard card) async {
      // Made inside the test, so its callbacks run on the test clock.
      answer = Completer<bool>();
      tester.view.physicalSize = const Size(400 * 3, 900 * 3);
      tester.view.devicePixelRatio = 3.0;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(MaterialApp(
          theme: AppTheme.dark,
          home: McQuestionScope(
              analyst: _Analyst(),
              onSend: (_, _, _) async => false,
              onAnswer: (_) {},
              lives: lives,
              answerPort: port(),
              child: Builder(
                  builder: (context) => Scaffold(
                          body: Column(children: [
                        McAnswerCard(card: card, lives: lives, onAnswer: () {}, onLater: (_) {}, onTodo: () {}),
                        TextButton(
                            key: const ValueKey('open-sheet'),
                            onPressed: () => McAnswerSheet.open(context, card: card, port: port()),
                            child: const Text('open')),
                      ]))))));
      await tester.tap(find.byKey(const ValueKey('open-sheet')));
      await tester.pumpAndSettle();
    }

    testWidgets('words are the card draft: seeded, mirrored, and shown by the card when the sheet closes', (tester) async {
      final card = _wait('Alpha|s1|wait:1');
      lives.type(card, 'from the card');
      await openSheet(tester, card);
      final box = find.byKey(const ValueKey('mc-answer-text'));
      expect(tester.widget<TextField>(box).controller!.text, 'from the card');
      await tester.enterText(box, 'from the sheet');
      expect(lives.peekDraft(card)!.words, 'from the sheet');
      Navigator.of(tester.element(box)).pop();
      await tester.pumpAndSettle();
      expect(lives.peekDraft(card)!.words, 'from the sheet', reason: 'the card under the sheet never writes its older words back');
    });

    testWidgets('a send is the card life: a second sheet cannot send it again, and a refusal keeps the words', (tester) async {
      final card = _wait('Alpha|s1|wait:1');
      await openSheet(tester, card);
      await tester.enterText(find.byKey(const ValueKey('mc-answer-text')), 'ship it');
      await tester.tap(find.byKey(const ValueKey('mc-answer-send')));
      await tester.pump();
      expect(lives.of(card.id)!.state, McLife.sending);
      // The fold: the sheet is taken away while the send is in the air.
      Navigator.of(tester.element(find.byKey(const ValueKey('mc-answer-sheet')))).pop();
      await tester.pump(const Duration(seconds: 1));
      await tester.tap(find.byKey(const ValueKey('open-sheet')));
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      await tester.tap(find.byKey(const ValueKey('mc-answer-send')));
      await tester.pump();
      expect(sends, ['ship it']);
      expect(find.text('An answer to this card is already on its way.'), findsOneWidget);
      answer!.complete(false);
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      expect(lives.of(card.id)?.state ?? McLife.open, McLife.open);
      expect(lives.peekDraft(card)!.words, 'ship it');
    });

    testWidgets('a question answer is a life too, and its row says so without words', (tester) async {
      await openSheet(tester, _question);
      await tester.tap(find.text('Blue'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Size'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Large'));
      await tester.pumpAndSettle();
      expect(lives.peekDraft(_question)!.question.picks, [
        {1},
        {1}
      ]);
      await tester.tap(find.text('Send answer'));
      await tester.pump();
      expect(lives.of(_question.id)!.state, McLife.sending);
      expect(find.text('Sending your answer', findRichText: true, skipOffstage: false), findsOneWidget);
      answer!.complete(true);
      await tester.pumpAndSettle();
      expect(sends, ['frames']);
      expect(lives.peekDraft(_question), isNull);
    });
  });
}
