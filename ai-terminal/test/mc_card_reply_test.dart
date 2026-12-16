// #541 - an ask / decision card is answered where it is: an option chip answers at once through
// the existing reply path after a short Undo window, the card expands in place (context, every
// option with its consequence, a one-line reply, Send), and its question is printed once.
// The card sends nothing itself: [McAnswerCard.onReply] (or the scope's answer port's send) is the home's reply path (the same one
// the reply dialog used, [McPickSender.send]). From SYNTHETIC rows.
import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/screens/mission_control/answer_sheet.dart';
import 'package:ai_terminal/screens/mission_control/card_decision.dart';
import 'package:ai_terminal/screens/mission_control/now_view.dart';
import 'package:ai_terminal/screens/mission_control/question_panel.dart';
import 'package:ai_terminal/services/mc_analyst.dart';
import 'package:ai_terminal/services/mc_hold.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/timed_snack_bar.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const _decision = {
  'question': 'Which database?',
  'context': 'The migration runs tonight.',
  'options': [
    {'label': 'sqlite', 'consequence': 'one file, no server'},
    {'label': 'postgres', 'consequence': 'a server to run'},
  ],
  'recommended': 0,
};

Map<String, dynamic> _askJson() => {
      'id': 'Home|q|ask:1000.abcd1234',
      'kind': 'ask',
      'blocking': false,
      'server': 'Home',
      'sessionId': 'q',
      'sessionName': 'Lead',
      'ref': 'acme/web#7',
      'title': 'Fix login',
      'what': 'Which database?',
      'why': {
        'blocks': 0,
        'blockedSessions': <dynamic>[],
        'subjects': <dynamic>[],
        'severity': null,
        'ageMin': 12,
        'text': 'the session is still working: this does not hold it up',
      },
      'rank': 2,
      'askedAt': 1000,
      'askId': 'abcd1234',
      'replyPrefix': 'Answer to "Which database?" [ask:abcd1234]: ',
      'maybeAnswered': false,
      'decision': _decision,
      'hasQuestion': false,
    };

/// A reported wait that carries a decision: its own line says something else than the question.
Map<String, dynamic> _decisionJson({String what = 'Waiting on a storage choice'}) => {
      ..._askJson(),
      'id': 'Home|q|decision:5',
      'kind': 'decision',
      'blocking': true,
      'what': what,
      'askId': null,
      'replyPrefix': null,
    };

Map<String, dynamic> _possibleJson() => {
      ..._askJson(),
      'id': 'Home|q|possible:2000',
      'kind': 'possible-ask',
      'what': 'Should it skip the check, or run it once more first?',
      'askId': null,
      'replyPrefix': null,
      'decision': null,
    };

/// Past the Undo window and the toast's exit.
Future<void> _pastUndo(WidgetTester tester) async {
  // The toast's timer starts when its entry animation has finished, then its exit has to run.
  await tester.pump(const Duration(milliseconds: 500));
  await tester.pump(kMcUndoWindow + const Duration(seconds: 1));
  await tester.pumpAndSettle();
}

void main() {
  late List<(String, String)> sent;
  late bool result;

  setUp(() {
    sent = [];
    result = true;
  });

  Future<void> pump(WidgetTester tester, Map<String, dynamic> json,
      {bool withReply = true, McHeldState state = McHeldState.live, McCard? old, bool holdAnswered = false, int? reads = 0}) async {
    tester.view.physicalSize = const Size(900, 1800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final card = McCard.fromJson(json)!;
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(
        body: SingleChildScrollView(
          child: McAnswerCard(
            card: card,
            state: state,
            old: old,
            reads: reads,
            holdAnswered: holdAnswered,
            onAnswer: () {},
            onOpenSession: () {},
            onLater: (_) {},
            onTodo: () {},
            onReply: withReply
                ? (c, text) async {
                    sent.add((c.id, text));
                    return result;
                  }
                : null,
          ),
        ),
      ),
    ));
  }

  Finder key(String k) => find.byKey(ValueKey(k));

  group('#649 on a held screen', () {
    testWidgets('the "Answered" row stays: no fade, no collapse, nothing below moves', (tester) async {
      await pump(tester, _askJson(), holdAnswered: true);
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      expect(key('mc-card-answered'), findsOneWidget);
      final h = tester.getSize(key('mc-card-answered')).height;
      await tester.pump(kMcAnsweredShow + kMcAnsweredFade + const Duration(seconds: 1));
      await tester.pumpAndSettle();
      expect(key('mc-card-answered'), findsOneWidget);
      expect(tester.getSize(key('mc-card-answered')).height, h);
      expect(tester.widget<AnimatedOpacity>(find.ancestor(of: key('mc-card-answered'), matching: find.byType(AnimatedOpacity)).first).opacity, 1);
    });

    testWidgets('an answered card the server dropped meanwhile was taken: never "Not taken"', (tester) async {
      await pump(tester, _askJson(), holdAnswered: true);
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      await tester.pump(kMcSentGrace + const Duration(seconds: 1));
      await pump(tester, _askJson(), holdAnswered: true, state: McHeldState.gone, reads: 1);
      await tester.pumpAndSettle();
      expect(find.textContaining('Not taken'), findsNothing);
      expect(key('mc-card-answered'), findsOneWidget);
    });

    testWidgets('one a read after the grace still lists is "Not taken"', (tester) async {
      await pump(tester, _askJson(), holdAnswered: true);
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      await tester.pump(kMcSentGrace + const Duration(seconds: 1));
      await pump(tester, _askJson(), holdAnswered: true, reads: 1);
      await tester.pumpAndSettle();
      expect(find.textContaining('Not taken'), findsOneWidget);
    });

    // The phone saw "Not taken" for an answer the session had taken: every read since the answer
    // timed out, and the card judged the list read before it.
    testWidgets('no read since the grace (they failed or timed out): the answer stands, never "Not taken"', (tester) async {
      await pump(tester, _askJson(), holdAnswered: true);
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      await tester.pump(kMcSentGrace * 3);
      await tester.pumpAndSettle();
      expect(find.textContaining('Not taken'), findsNothing);
      expect(key('mc-card-answered'), findsOneWidget);
      // The first read that does come in and still lists it decides.
      await pump(tester, _askJson(), holdAnswered: true, reads: 1);
      await tester.pumpAndSettle();
      expect(find.textContaining('Not taken'), findsOneWidget);
    });

    testWidgets('a read inside the grace decides nothing: the session may not have reported yet', (tester) async {
      await pump(tester, _askJson(), holdAnswered: true);
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      await pump(tester, _askJson(), holdAnswered: true, reads: 1);
      await tester.pump(kMcSentGrace + const Duration(seconds: 1));
      await tester.pumpAndSettle();
      expect(find.textContaining('Not taken'), findsNothing);
    });

    testWidgets('a card that cannot count its reads never says "Not taken"', (tester) async {
      await pump(tester, _askJson(), holdAnswered: true, reads: null);
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      await tester.pump(kMcSentGrace + const Duration(seconds: 1));
      await pump(tester, _askJson(), holdAnswered: true, reads: null);
      await tester.pumpAndSettle();
      expect(find.textContaining('Not taken'), findsNothing);
    });

    testWidgets('a card the server dropped without an answer from here is dimmed, at the same height', (tester) async {
      await pump(tester, _askJson(), holdAnswered: true);
      final h = tester.getSize(find.byType(McAnswerCard)).height;
      expect(tester.widget<Opacity>(key('mc-card-dim')).opacity, 1);
      await pump(tester, _askJson(), state: McHeldState.gone, holdAnswered: true);
      expect(tester.widget<Opacity>(key('mc-card-dim')).opacity, 0.5);
      expect(tester.getSize(find.byType(McAnswerCard)).height, h);
    });

    // #661 - the card says which of the three it is, and takes no answer only when it is gone.
    testWidgets('#661 a gone card says why, takes no answer from anywhere on it, and Open session stays', (tester) async {
      await pump(tester, _askJson(), holdAnswered: true);
      expect(key('mc-card-gone'), findsNothing);
      await pump(tester, _askJson(), state: McHeldState.gone, holdAnswered: true);
      expect(find.descendant(of: key('mc-card-gone'), matching: find.text(kMcGoneTag)), findsOneWidget);
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      expect(sent, isEmpty, reason: 'a chip of a gone card answers nothing');
      for (final k in ['mc-card-answer', 'mc-card-todo']) {
        expect(tester.widget<ButtonStyleButton>(key(k)).onPressed, isNull, reason: '$k is off');
      }
      expect(tester.widget<PopupMenuButton<int>>(key('mc-card-later')).enabled, isFalse);
      expect(tester.widget<ButtonStyleButton>(key('mc-card-open')).onPressed, isNotNull);
      // Unfolded too: the rows, the field and Send are off.
      await tester.tap(key('mc-card-expand'));
      await tester.pumpAndSettle();
      await tester.tap(key('mc-card-opt-1'));
      await tester.pump();
      await _pastUndo(tester);
      expect(sent, isEmpty);
      expect(tester.widget<TextField>(key('mc-card-reply-field')).enabled, isFalse);
    });

    testWidgets('#661 a card whose server did not answer says so, is not dimmed, and still answers', (tester) async {
      await pump(tester, _askJson(), state: McHeldState.unread, holdAnswered: true);
      expect(find.descendant(of: key('mc-card-unread'), matching: find.text('not heard from Home')), findsOneWidget);
      expect(key('mc-card-gone'), findsNothing);
      expect(tester.widget<Opacity>(key('mc-card-dim')).opacity, 1);
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      expect(sent.map((s) => s.$2), ['sqlite']);
    });

    testWidgets('#661 a changed question shows the new words with the old ones struck out, and answers the NEW id', (tester) async {
      final was = McCard.fromJson(_decisionJson())!;
      final json = {
        ..._decisionJson(what: 'Waiting on a queue choice'),
        'id': 'Home|q|decision:9',
        'decision': {..._decision, 'question': 'Which queue?'},
      };
      await pump(tester, json, state: McHeldState.changed, old: was, holdAnswered: true);
      expect(find.descendant(of: key('mc-card-changed'), matching: find.text('the question changed')), findsOneWidget);
      expect(tester.widget<Text>(key('mc-card-old')).data, 'Which database?');
      expect(tester.widget<Text>(key('mc-card-old')).style!.decoration, TextDecoration.lineThrough);
      expect(tester.widget<Text>(key('mc-card-decision-question')).data, 'Which queue?');
      expect(tester.widget<Opacity>(key('mc-card-dim')).opacity, 1);
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      expect(sent, [('Home|q|decision:9', 'sqlite')]);
    });
  });

  group('#661 an action card on a held screen', () {
    Future<void> pumpAction(WidgetTester tester, McHeldState state) async {
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: SingleChildScrollView(
            child: McActionCard(
              card: McCard.fromJson({
                'id': 'Home|q|action:1',
                'kind': 'action',
                'server': 'Home',
                'sessionId': 'q',
                'what': 'Flash the board',
                'action': {
                  'steps': ['Plug it in'],
                  'where': 'bench',
                },
              })!,
              state: state,
              onDone: () {},
              onLater: (_) {},
              onOpenSession: () {},
            ),
          ),
        ),
      ));
    }

    testWidgets('gone: says why, Done and Not now are off, the height is the same', (tester) async {
      await pumpAction(tester, McHeldState.live);
      final h = tester.getSize(find.byType(McActionCard)).height;
      expect(key('mc-card-gone'), findsNothing);
      await pumpAction(tester, McHeldState.gone);
      expect(key('mc-card-gone'), findsOneWidget);
      expect(tester.widget<ButtonStyleButton>(key('mc-action-done')).onPressed, isNull);
      expect(tester.widget<PopupMenuButton<int>>(key('mc-action-later')).enabled, isFalse);
      expect(tester.getSize(find.byType(McActionCard)).height, h);
    });
  });

  group('an option chip on the face answers', () {
    testWidgets('a tap sends exactly that option\'s text, once the Undo window has run out', (tester) async {
      await pump(tester, _askJson());
      await tester.tap(key('mc-card-option-1'));
      await tester.pump();
      expect(find.text('Undo'), findsOneWidget, reason: 'the person can still take it back');
      await tester.pump(const Duration(seconds: 2));
      expect(sent, isEmpty, reason: 'nothing is sent inside the window');
      await _pastUndo(tester);
      expect(sent, [('Home|q|ask:1000.abcd1234', 'postgres')]);
      expect(key('mc-card-heading'), findsNothing, reason: 'the card folded away once the answer went out');
    });

    testWidgets('Undo sends nothing, and the chips answer again afterwards', (tester) async {
      await pump(tester, _askJson());
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500)); // the toast has come up
      await tester.tap(find.text('Undo'));
      await _pastUndo(tester);
      expect(sent, isEmpty);
      expect(key('mc-card-heading'), findsOneWidget, reason: 'taken back: the card stays whole, it does not fold');
      await tester.tap(key('mc-card-option-1'));
      await tester.pump();
      await _pastUndo(tester);
      expect(sent.map((s) => s.$2), ['postgres'], reason: 'the undone pick left nothing behind');
    });

    testWidgets('inside the window there is no second chip: one pick, one send', (tester) async {
      await pump(tester, _askJson());
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await tester.pump(kMcCollapse);
      expect(key('mc-card-option-1'), findsNothing, reason: 'the card folded at the pick: nothing else to press');
      await _pastUndo(tester);
      expect(sent.map((s) => s.$2), ['sqlite']);
    });

    testWidgets('a refused send leaves the card as it was and answers again', (tester) async {
      result = false; // the sender said why through its own toast; nothing was typed
      await pump(tester, _askJson());
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      expect(sent.map((s) => s.$2), ['sqlite']);
      expect(key('mc-card-answered'), findsNothing, reason: 'it did not go, so it is not said to');
      await tester.tap(key('mc-card-option-1'));
      await tester.pump();
      await _pastUndo(tester);
      expect(sent.map((s) => s.$2), ['sqlite', 'postgres']);
    });

    testWidgets('leaving the card inside the window does not lose the pick', (tester) async {
      await pump(tester, _askJson());
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: const Scaffold(body: SizedBox())));
      await _pastUndo(tester);
      expect(sent.map((s) => s.$2), ['sqlite']);
    });

    testWidgets('with no reply path the chips stay as they were: plain, no Undo, nothing sent', (tester) async {
      await pump(tester, _askJson(), withReply: false);
      await tester.tap(key('mc-card-option-0'), warnIfMissed: false);
      await tester.pump();
      expect(find.text('Undo'), findsNothing);
      expect(find.byType(ActionChip), findsNothing);
      expect(find.text('sqlite'), findsOneWidget);
    });

    testWidgets('another toast hiding this one does not send the pick early: the window is the card\'s own, and the card can take it back', (tester) async {
      await pump(tester, _askJson());
      await tester.tap(key('mc-card-option-1'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      // A refusal said by the sender, or a pick on a second card, replaces the toast with its own.
      showTimedSnackBar(tester.element(find.byType(Scaffold)), 'something else');
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      expect(sent, isEmpty, reason: 'a hidden toast does not end the window');
      expect(key('mc-card-undo'), findsOneWidget, reason: 'the Undo is on the card too');
      await tester.tap(key('mc-card-undo'));
      await _pastUndo(tester);
      expect(sent, isEmpty);
      expect(key('mc-card-heading'), findsOneWidget, reason: 'taken back: the card stays whole, it does not fold');
    });

    testWidgets('a pick whose toast was hidden still goes when its own window has run out - once', (tester) async {
      await pump(tester, _askJson());
      await tester.tap(key('mc-card-option-1'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      showTimedSnackBar(tester.element(find.byType(Scaffold)), 'something else');
      await tester.pump(const Duration(seconds: 2));
      expect(sent, isEmpty);
      await _pastUndo(tester);
      expect(sent.map((s) => s.$2), ['postgres']);
    });

    testWidgets('a card still here after a send is not locked for good: it answers again once the grace has run out', (tester) async {
      await pump(tester, _askJson());
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      expect(sent.map((s) => s.$2), ['sqlite']);
      expect(key('mc-card-answered'), findsOneWidget);
      expect(key('mc-card-option-1'), findsNothing, reason: 'inside the grace the card is folded: nothing to press');
      await tester.pump(kMcSentGrace + const Duration(seconds: 1));
      await pump(tester, _askJson(), reads: 1);
      await tester.pumpAndSettle();
      expect(key('mc-card-answered'), findsNothing);
      expect(find.textContaining('Not taken'), findsOneWidget);
      expect(tester.widget<ActionChip>(key('mc-card-option-1')).onPressed, isNotNull, reason: 'the card answers again');
      await tester.tap(key('mc-card-option-1'));
      await tester.pump();
      await _pastUndo(tester);
      expect(sent.map((s) => s.$2), ['sqlite', 'postgres']);
    });

    testWidgets('a late tap on the Undo of an earlier pick does not take back a later one', (tester) async {
      await pump(tester, _askJson());
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      final earlierUndo = tester.widget<SnackBarAction>(find.byType(SnackBarAction)).onPressed;
      await _pastUndo(tester);
      await tester.pump(kMcSentGrace + const Duration(seconds: 1));
      await pump(tester, _askJson(), reads: 1);
      await tester.pumpAndSettle();
      await tester.tap(key('mc-card-option-1'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 500));
      earlierUndo();
      await tester.pump();
      await _pastUndo(tester);
      expect(sent.map((s) => s.$2), ['sqlite', 'postgres'], reason: 'the later pick was not the earlier one\'s to take back');
    });

    testWidgets('a decision card\'s chips answer too', (tester) async {
      await pump(tester, _decisionJson());
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      expect(sent, [('Home|q|decision:5', 'sqlite')]);
    });
  });

  group('the card expands in place', () {
    testWidgets('a tap on the card shows the context and every option with its consequence; a second tap folds it', (tester) async {
      await pump(tester, _askJson());
      expect(key('mc-card-detail'), findsNothing);
      // #548: folded, the face carries the first line of the context (once); the options and the rest wait for the tap.
      expect(find.text('The migration runs tonight.'), findsOneWidget);
      expect(key('mc-card-context-line'), findsOneWidget);
      expect(find.text('one file, no server'), findsNothing, reason: 'folded: the face stays short');
      await tester.tap(key('mc-card-heading'));
      await tester.pump();
      expect(key('mc-card-detail'), findsOneWidget);
      expect(find.text('The migration runs tonight.'), findsOneWidget, reason: 'opened: the whole context, not also the face line');
      expect(key('mc-card-context-line'), findsNothing);
      expect(find.text('one file, no server'), findsOneWidget);
      expect(find.text('a server to run'), findsOneWidget);
      expect(key('mc-card-opt-star-0'), findsOneWidget, reason: 'the recommended one is marked');
      expect(key('mc-card-opt-star-1'), findsNothing);
      expect(key('mc-card-reply-field'), findsOneWidget);
      expect(key('mc-card-reply-send'), findsOneWidget);
      await tester.tap(key('mc-card-heading'));
      await tester.pump();
      expect(key('mc-card-detail'), findsNothing);
      expect(find.text('one file, no server'), findsNothing);
    });

    testWidgets('the chevron does the same', (tester) async {
      await pump(tester, _askJson());
      await tester.tap(key('mc-card-expand'));
      await tester.pump();
      expect(key('mc-card-detail'), findsOneWidget);
      await tester.tap(key('mc-card-expand'));
      await tester.pump();
      expect(key('mc-card-detail'), findsNothing);
    });

    testWidgets('an option row in the expanded card answers like its chip', (tester) async {
      await pump(tester, _askJson());
      await tester.tap(key('mc-card-expand'));
      await tester.pump();
      await tester.tap(key('mc-card-opt-1'));
      await tester.pump();
      expect(sent, isEmpty);
      await _pastUndo(tester);
      expect(sent.map((s) => s.$2), ['postgres']);
    });

    testWidgets('Send is off until there are words; the words go at once, without the Undo window', (tester) async {
      await pump(tester, _askJson());
      await tester.tap(key('mc-card-expand'));
      await tester.pumpAndSettle();
      expect(tester.widget<FilledButton>(key('mc-card-reply-send')).onPressed, isNull);
      await tester.enterText(key('mc-card-reply-field'), '  neither - keep the file  ');
      await tester.pump();
      await tester.tap(key('mc-card-reply-send'));
      await tester.pump();
      expect(sent, [('Home|q|ask:1000.abcd1234', 'neither - keep the file')]);
      expect(find.text('Undo'), findsNothing);
    });

    testWidgets('a refused typed reply keeps what was typed', (tester) async {
      result = false;
      await pump(tester, _askJson());
      await tester.tap(key('mc-card-expand'));
      await tester.pump();
      await tester.enterText(key('mc-card-reply-field'), 'keep the file');
      await tester.pump();
      await tester.tap(key('mc-card-reply-send'));
      await tester.pump();
      expect(tester.widget<TextField>(key('mc-card-reply-field')).controller?.text, 'keep the file');
      expect(key('mc-card-answered'), findsNothing);
    });

    testWidgets('with no reply path it still explains itself, and offers no box', (tester) async {
      await pump(tester, _askJson(), withReply: false);
      await tester.tap(key('mc-card-heading'));
      await tester.pump();
      expect(find.text('The migration runs tonight.'), findsOneWidget);
      expect(find.text('one file, no server'), findsOneWidget);
      expect(key('mc-card-reply-field'), findsNothing);
    });

    testWidgets('a possible unreported question expands to its whole sentence and a reply box', (tester) async {
      await pump(tester, _possibleJson());
      expect(find.byType(ActionChip), findsNothing, reason: 'it has no options');
      await tester.tap(key('mc-card-expand'));
      await tester.pump();
      await tester.enterText(key('mc-card-reply-field'), 'run it once more');
      await tester.pump();
      await tester.tap(key('mc-card-reply-send'));
      await tester.pump();
      expect(sent, [('Home|q|possible:2000', 'run it once more')]);
    });
  });

  group('the question is on the face once', () {
    testWidgets('an ask: its line is its question; folded and expanded', (tester) async {
      await pump(tester, _askJson());
      expect(find.text('Which database?'), findsOneWidget);
      await tester.tap(key('mc-card-expand'));
      await tester.pump();
      expect(find.text('Which database?'), findsOneWidget);
    });

    testWidgets('a decision whose wait line already says the question is not printed twice', (tester) async {
      await pump(tester, _decisionJson(what: 'Decide: which database? (the migration runs tonight)'));
      expect(find.textContaining('which database?', findRichText: true), findsOneWidget);
      expect(find.text('Which database?'), findsNothing);
    });

    testWidgets('a decision whose wait line says something else keeps both', (tester) async {
      await pump(tester, _decisionJson());
      expect(find.text('Waiting on a storage choice'), findsOneWidget);
      expect(find.text('Which database?'), findsOneWidget);
    });

    testWidgets('a long question, clipped on the wait line (it ends in an ellipsis), is not printed again beneath it', (tester) async {
      const q = 'Should the nightly migration move the session store from sqlite to postgres before the release on Thursday?';
      final clipped = '${q.substring(0, 76)}…';
      final j = _decisionJson(what: clipped);
      j['decision'] = {..._decision, 'question': q};
      await pump(tester, j);
      expect(find.text(clipped), findsOneWidget);
      expect(key('mc-card-decision-question'), findsNothing);
    });

    test('the rule: the same words, or one inside the other, are one question', () {
      expect(mcSameQuestion('Should the nightly migration move…', 'Should the nightly migration move the store?'), isTrue);
      expect(mcSameQuestion('Should the nightly migration move...', 'Should the nightly migration move the store?'), isTrue);
      expect(mcSameQuestion('Should the nightly cache move…', 'Should the nightly migration move the store?'), isFalse);
      expect(mcSameQuestion('Which database?', 'which  database?'), isTrue);
      expect(mcSameQuestion('Decide: which database? now', 'Which database?'), isTrue);
      expect(mcSameQuestion('Which database?', 'Which cache?'), isFalse);
      expect(mcSameQuestion('', 'Which database?'), isFalse);
    });
  });

  // The server says which item a card is about, or none (lib/mc-needs.js subjectFor). With none the
  // card shows the question itself, never a title borrowed from another item, and the session's
  // name stands beneath.
  group('a card about no item', () {
    Map<String, dynamic> noItem(Map<String, dynamic> j) => {...j, 'ref': null, 'title': null, 'subjectKey': null, 'project': null};

    testWidgets('the question is the heading, printed once, with the session beneath', (tester) async {
      await pump(tester, noItem(_askJson()));
      expect(tester.widget<Text>(key('mc-card-heading')).data, 'Which database?');
      expect(key('mc-card-what'), findsNothing, reason: 'the heading already says it');
      expect(find.text('Which database?'), findsOneWidget);
      expect(find.text('Lead · Home'), findsOneWidget);
      await tester.tap(key('mc-card-expand'));
      await tester.pump();
      expect(find.text('Which database?'), findsOneWidget, reason: 'expanded, still once');
      expect(key('mc-card-what'), findsNothing);
    });

    testWidgets('a wait with no item says what it waits on as its heading, once', (tester) async {
      await pump(tester, noItem({..._decisionJson(what: 'Ship the cap change?'), 'decision': null, 'kind': 'wait'}));
      expect(tester.widget<Text>(key('mc-card-heading')).data, 'Ship the cap change?');
      expect(find.text('Ship the cap change?'), findsOneWidget);
    });

    testWidgets('a decision with no item keeps its own question when the wait line says something else', (tester) async {
      await pump(tester, noItem(_decisionJson()));
      expect(tester.widget<Text>(key('mc-card-heading')).data, 'Waiting on a storage choice');
      expect(find.text('Which database?'), findsOneWidget);
    });

    testWidgets('a card about an item still shows that item as its heading and the question beneath it', (tester) async {
      await pump(tester, _askJson());
      expect(tester.widget<Text>(key('mc-card-heading')).data, 'acme/web#7  Fix login');
      expect(tester.widget<Text>(key('mc-card-what')).data, 'Which database?');
    });

    testWidgets('a card with no item and no words falls back to the session\'s name', (tester) async {
      await pump(tester, {...noItem(_askJson()), 'what': null, 'decision': null});
      expect(tester.widget<Text>(key('mc-card-heading')).data, 'Lead');
    });
  });

  group('inside Mission Control\'s scope', () {
    testWidgets('a card with no reply of its own answers through the scope\'s', (tester) async {
      final viaScope = <String>[];
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: McQuestionScope(
          analyst: McAnalyst(servers: () => const [], client: ApiClient.new),
          onSend: (c, t, shown) async => false,
          onAnswer: (c) {},
          answerPort: McAnswerPort(
            pendingQuestion: (c) async => null,
            answerQuestion: (c, shown, frames) async => false,
            send: (c, text) async {
              viaScope.add(text);
              return true;
            },
            openSession: (c) {},
          ),
          child: Scaffold(
            body: SingleChildScrollView(
              child: McAnswerCard(card: McCard.fromJson(_askJson())!, onAnswer: () {}, onLater: (_) {}, onTodo: () {}),
            ),
          ),
        ),
      ));
      await tester.tap(key('mc-card-option-0'));
      await tester.pump();
      await _pastUndo(tester);
      expect(viaScope, ['sqlite']);
    });
  });

  group('McSentWatch - the one "not taken" rule', () {
    test('only a read after the grace that still lists the card', () {
      final w = McSentWatch()..sent();
      expect(w.notTaken(reads: 5, listed: true), isFalse, reason: 'the grace has not run out');
      w.graceOver(3);
      expect(w.notTaken(reads: 3, listed: true), isFalse, reason: 'the read the grace ran out on is from before');
      expect(w.notTaken(reads: 4, listed: false), isFalse, reason: 'a later read without it: taken');
      expect(w.notTaken(reads: 4, listed: true), isTrue);
      expect(w.notTaken(reads: null, listed: true), isFalse, reason: 'no count: no verdict');
      w.sent();
      expect(w.notTaken(reads: 9, listed: true), isFalse, reason: 'a new answer waits for its own grace');
    });

    test('a grace that ran out on no count gives no verdict', () {
      final w = McSentWatch()
        ..sent()
        ..graceOver(null);
      expect(w.notTaken(reads: 1, listed: true), isFalse);
    });
  });
}
