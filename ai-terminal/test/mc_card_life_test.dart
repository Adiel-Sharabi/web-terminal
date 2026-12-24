// #718 - the one card lifecycle (lib/services/mc_card_life.dart): every row of the table, and the model's
// timers, marks and logging. A card comes back only on a report, and always says why.
import 'package:ai_terminal/api/api_client.dart' show ApiException;
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/services/mc_card_life.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:flutter_test/flutter_test.dart';

final _t0 = DateTime.utc(2026, 12, 17, 10);
final _t1 = _t0.add(const Duration(minutes: 1));

McCardLife _l(McLife s, {String? shown, int? mark, bool dropped = false, DateTime? saidAt, int pick = 0}) =>
    McCardLife(s, shown: shown, mark: mark, dropped: dropped, saidAt: saidAt, pick: pick);

void main() {
  group('mcCardStep - the table', () {
    // (name, from, event, expected state after (null: no move), reason slug, reason line contains)
    final rows = <(String, McCardLife?, McCardEvent, McLife?, String?, String?)>[
      ('pick folds an open card', null, const McPicked('pg', 1), McLife.answering, 'pick', null),
      ('pick on a returned card', const McCardLife(McLife.open, reason: 'x'), const McPicked('pg', 1), McLife.answering, 'pick', null),
      ('no pick while answering', _l(McLife.answering, pick: 1), const McPicked('pg', 2), null, null, null),
      ('undo its own pick opens it', _l(McLife.answering, pick: 3), const McUndone(3), McLife.open, 'undo', null),
      ('a late undo of another pick is nothing', _l(McLife.answering, pick: 3), const McUndone(2), null, null, null),
      ('undo once sending is nothing', _l(McLife.sending), const McUndone(0), null, null, null),
      ('the window ends: sending', _l(McLife.answering, shown: 'pg'), const McSending(null), McLife.sending, 'send', null),
      ('typed words send from open', null, const McSending('mine'), McLife.sending, 'send', null),
      ('the server took it: answered', _l(McLife.sending, shown: 'pg'), McSentOk(mark: 4, at: _t0), McLife.answered, 'sent', null),
      ('a refused send opens it', _l(McLife.sending), const McSendFailed(), McLife.open, 'send-failed', null),
      ('#780 a refusal that names its check: open, saying it', _l(McLife.sending), const McSendFailed((slug: 'ask-gone', words: 'No longer asked')),
          McLife.open, 'send-failed-ask-gone', 'No longer asked'),
      ('#780 refused from the sheet: the open card says it too', null, const McSendFailed((slug: 'busy', words: 'Still being sent')),
          McLife.open, 'send-failed-busy', 'Still being sent'),
      ('#780 a sheet refusal never ends a pick in its Undo window', _l(McLife.answering, pick: 1),
          const McSendFailed((slug: 'busy', words: 'x')), null, null, null),
      ('#780 nor an answer that went out', _l(McLife.answered, mark: 1), const McSendFailed((slug: 'busy', words: 'x')), null, null, null),
      ('answered from the sheet folds an open card', null, McAnsweredElsewhere(mark: 1, at: _t0), McLife.answered, 'answered-elsewhere', null),
      ('the sheet never folds a card whose own answer is on its way', _l(McLife.sending), McAnsweredElsewhere(mark: 1, at: _t0), null, null, null),
      ('Later folds', null, McLaterAsked(2, _t0), McLife.later, 'later', null),
      ('Later taken sets the mark', _l(McLife.later), McLaterTaken(5, _t0), McLife.later, 'later-taken', null),
      ('Later refused opens it', _l(McLife.later), const McLaterFailed(), McLife.open, 'later-failed', null),
      ('Bring back opens it', _l(McLife.later, mark: 1), const McBroughtBack(), McLife.open, 'brought-back', null),
      ('To my to-do', null, McTodoAsked(_t0), McLife.todo, 'todo', null),
      ('ticking the to-do Done is remembered', _l(McLife.todo, mark: 1), const McTodoTicked(true), McLife.todo, 'todo-ticked', null),
      ('ticking it again moves nothing', const McCardLife(McLife.todo, ticked: true), const McTodoTicked(true), null, null, null),
      ('reopening the to-do forgets the tick', const McCardLife(McLife.todo, ticked: true), const McTodoTicked(false), McLife.todo,
          'todo-reopened', null),
      ('a to-do ticked Done whose card is listed again: the session still asks (#724)',
          const McCardLife(McLife.todo, mark: 1, ticked: true), const McRead(2, listed: true), McLife.open, 'todo-ticked-still-asks',
          'Still waiting: you ticked the to-do done'),
      ('the server reports a Later this app has no row for (#724)', null, McLaterReported(hours: 2, at: _t0, mark: 7), McLife.later,
          'later-reported', null),
      ('a reported Later never replaces a card that is folded another way', _l(McLife.answered), McLaterReported(hours: 2, at: _t0, mark: 7),
          null, null, null),
      ('a reported Later does not replace this app\'s own pending one', _l(McLife.later), McLaterReported(hours: 2, at: _t0, mark: 7), null,
          null, null),
      ('a reported Later whose card is listed: it ended, not "did not hold"', const McCardLife(McLife.later, mark: 7, reported: true),
          const McRead(8, listed: true), McLife.open, 'later-ended', 'Later ended'),
      ('the read that reported the Later does not judge it', const McCardLife(McLife.later, mark: 7, reported: true),
          const McRead(7, listed: true), null, null, null),
      ('to-do refused opens it', _l(McLife.todo), const McTodoFailed(), McLife.open, 'todo-failed', null),
      ('Done', null, McDoneAsked(checking: true, at: _t0), McLife.donePending, 'done', null),
      ('Done taken', _l(McLife.donePending), const McDoneTaken(2), McLife.donePending, 'done-taken', null),
      ('a PR still open returns it with the reason', _l(McLife.donePending), const McDoneRefused('Still open: PR #703'), McLife.open,
          'check-failed', 'Still open: PR #703'),
      ('a refused Done opens it (the sender said why)', _l(McLife.donePending), const McDoneRefused(), McLife.open, 'done-refused', null),
      ('the worker: not taken', _l(McLife.answered, shown: 'pg', mark: 1), const McNotTaken(), McLife.open, 'unconfirmed',
          'did not take "pg"'),
      ('the worker says nothing of an open card', null, const McNotTaken(), null, null, null),
      // Reads: only one started after the mark judges.
      ('a read that raced the answer says nothing', _l(McLife.answered, mark: 4), const McRead(4, listed: true), null, null, null),
      ('a read with no mark (on its way) says nothing', _l(McLife.later), const McRead(9, listed: true), null, null, null),
      ('answered and still listed, same saidAt: stays answered', _l(McLife.answered, mark: 1, saidAt: _t0),
          McRead(2, listed: true, saidAt: _t0), null, null, null),
      ('answered, listed with a NEWER saidAt: not taken', _l(McLife.answered, shown: 'pg', mark: 1, saidAt: _t0),
          McRead(2, listed: true, saidAt: _t1), McLife.open, 'not-taken', 'Not taken: "pg" was sent'),
      ('answered with no saidAt: no verdict, never a clock', _l(McLife.answered, mark: 1), McRead(2, listed: true, saidAt: _t1), null, null,
          null),
      ('answered and dropped: marked, still answered', _l(McLife.answered, mark: 1), const McRead(2, listed: false), McLife.answered,
          'dropped', null),
      ('answered, dropped, listed again with a NEWER saidAt: asked again', _l(McLife.answered, mark: 1, dropped: true, saidAt: _t0),
          McRead(3, listed: true, saidAt: _t1), McLife.open, 'asked-again', 'Asked again'),
      ('answered, dropped, listed again with the same saidAt: a read missed it, still answered',
          _l(McLife.answered, mark: 1, dropped: true, saidAt: _t0), McRead(3, listed: true, saidAt: _t0), McLife.answered, 'relisted', null),
      ('answered, dropped, listed again with no saidAt (older server): still answered', _l(McLife.answered, mark: 1, dropped: true),
          const McRead(3, listed: true), McLife.answered, 'relisted', null),
      ('an answer from the sheet inside the Undo window takes the pick\'s place', _l(McLife.answering, shown: 'pg', pick: 2),
          McAnsweredElsewhere(shown: 'mine', mark: 1, at: _t0), McLife.answered, 'answered-elsewhere', null),
      ('Later dropped, then listed: Later ended', _l(McLife.later, mark: 1, dropped: true), const McRead(3, listed: true), McLife.open,
          'later-ended', 'Later ended'),
      ('Later never dropped and listed: it did not hold', _l(McLife.later, mark: 1), const McRead(2, listed: true), McLife.open,
          'later-not-held', 'did not hold'),
      ('a to-do card listed again: back from the to-do', _l(McLife.todo, mark: 1), const McRead(2, listed: true), McLife.open, 'todo-back',
          'Back from your to-do'),
      ('Done taken and still listed: not told for sure', _l(McLife.donePending, mark: 1), const McRead(2, listed: true), McLife.open,
          'done-unsure', 'Done may not have reached'),
      ('Done taken and dropped: stays (gone)', _l(McLife.donePending, mark: 1), const McRead(2, listed: false), McLife.donePending,
          'dropped', null),
      ('Done dropped, listed again with a NEWER saidAt: asked again', _l(McLife.donePending, mark: 1, dropped: true, saidAt: _t0),
          McRead(3, listed: true, saidAt: _t1), McLife.open, 'asked-again', 'Asked again'),
      ('Done dropped, listed again with the same saidAt: only not told for sure', _l(McLife.donePending, mark: 1, dropped: true, saidAt: _t0),
          McRead(3, listed: true, saidAt: _t0), McLife.open, 'done-unsure', 'Done may not have reached'),
      ('a read says nothing of an open card', null, const McRead(9, listed: true), null, null, null),
    ];
    for (final (name, from, ev, to, slug, words) in rows) {
      test(name, () {
        final s = mcCardStep(from, ev);
        if (to == null) {
          expect(s, isNull);
          return;
        }
        expect(s, isNotNull);
        expect(s!.life?.state ?? McLife.open, to);
        expect(s.reason, slug);
        if (words != null) {
          expect(s.life?.reason, contains(words));
        } else if (to == McLife.open) {
          expect(s.life?.reason, isNull, reason: 'only a report returns a card with a reason line');
        }
      });
    }

    test('every return to open from a fold carries a reason line, or was the person or a refusal they were told of', () {
      const told = {'undo', 'send-failed', 'later-failed', 'brought-back', 'todo-failed', 'done-refused'};
      for (final (_, from, ev, to, slug, _) in rows) {
        final s = mcCardStep(from, ev);
        if (s == null || to != McLife.open || (from?.state ?? McLife.open) == McLife.open) continue;
        expect(s.life?.reason != null || told.contains(slug), isTrue, reason: '$slug returned a card with no reason');
      }
    });
  });

  group('McCardLives', () {
    const card = McCard(id: 'alpha|s1|decision:1', kind: 'decision', sessionId: '11111111-2222-4333-8444-555555555555');
    McCard said(DateTime at) => McCard(id: card.id, kind: card.kind, sessionId: card.sessionId, saidAt: at);

    testWidgets('a pick goes after the Undo window, from the model: a rebuilt or scrolled card loses nothing', (tester) async {
      final logs = <String>[];
      final lives = McCardLives(clock: () => _t0, log: (c, f, t, r) => logs.add('$f>$t:$r'));
      var sent = 0;
      lives.pick(card, 'pg', () async {
        sent++;
        return true;
      });
      expect(lives.of(card.id)!.state, McLife.answering);
      await tester.pump(kMcUndoWindow - const Duration(milliseconds: 1));
      expect(sent, 0);
      await tester.pump(const Duration(milliseconds: 2));
      await tester.pump();
      expect(sent, 1);
      expect(lives.of(card.id)!.state, McLife.answered);
      expect(logs, ['open>answering:pick', 'answering>sending:send', 'sending>answered:sent']);
    });

    test('#780 every refused answer is logged with its check, the same one again too; a thrown error is one', () async {
      final logs = <String>[];
      final lives = McCardLives(log: (c, f, t, r) => logs.add('$f>$t:$r'));
      // On the card: the sender names the check while the card is sending.
      expect(
          await lives.deliver(card, 'pg', () async {
            lives.sendRefused(card, 'not-listed', 'Not in the list');
            return false;
          }),
          isFalse);
      expect(lives.of(card.id)!.reason, 'Not in the list');
      // On the sheet: the card is open the whole time.
      lives.sendRefused(card, 'not-listed', 'Not in the list');
      final told = <String>[];
      await lives.deliver(card, 'pg', () async => throw const ApiException(0, 'timed out'), say: told.add);
      expect(lives.of(card.id)!.reason, told.single);
      expect(told.single, contains('timed out'));
      expect(logs, [
        'open>sending:send',
        'sending>open:send-failed-not-listed',
        'open>open:send-failed-not-listed',
        'open>sending:send',
        'sending>open:send-failed-error',
      ]);
      // Refused from the sheet while the card is folded for another answer: it stays, and the log still names the check.
      logs.clear();
      await lives.deliver(card, 'pg', () async => true);
      lives.sendRefused(card, 'ask-gone', 'No longer asked');
      expect(lives.of(card.id)!.state, McLife.answered);
      expect(logs.last, 'answered>answered:send-failed-ask-gone');
    });

    testWidgets('Undo inside the window sends nothing; a late Undo of an older pick takes nothing back', (tester) async {
      final lives = McCardLives(log: (_, _, _, _) {});
      var sent = 0;
      final first = lives.pick(card, 'pg', () async => ++sent > 0);
      lives.undo(card, first);
      await tester.pump(kMcUndoWindow * 2);
      expect(sent, 0);
      expect(lives.of(card.id), isNull);
      lives.pick(card, 'sqlite', () async => ++sent > 0);
      lives.undo(card, first);
      await tester.pump(kMcUndoWindow);
      await tester.pump();
      expect(sent, 1);
    });

    test('only a read STARTED after the send judges it: a newer saidAt returns it with its reason, logged', () async {
      final logs = <String>[];
      final lives = McCardLives(clock: () => _t0, log: (c, f, t, r) => logs.add('$f>$t:$r'));
      final raced = lives.readStarted();
      await lives.deliver(said(_t0), 'pg', () async => true);
      lives.observeRead(raced, {card.id: _t1});
      expect(lives.of(card.id)!.state, McLife.answered, reason: 'that read began before the answer went out');
      lives.observeRead(lives.readStarted(), {card.id: _t0});
      expect(lives.of(card.id)!.state, McLife.answered, reason: 'the same report is no proof');
      lives.observeRead(lives.readStarted(), {card.id: _t1});
      expect(lives.of(card.id)!.returned, isTrue);
      expect(lives.of(card.id)!.reason, contains('Not taken: "pg"'));
      expect(logs.last, 'answered>open:not-taken');
    });

    test('Later: folded at the tap, back only when a later read lists it again after dropping it', () async {
      final lives = McCardLives(log: (_, _, _, _) {});
      await lives.later(card, 2, () async => 'ok');
      lives.observeRead(lives.readStarted(), const {});
      expect(lives.of(card.id)!.state, McLife.later);
      lives.observeRead(lives.readStarted(), {card.id: null});
      expect(lives.of(card.id)!.reason, contains('Later ended'));
      // A failed Later opens the card again and the error goes on.
      final other = McCard(id: 'b', sessionId: card.sessionId);
      await expectLater(lives.later(other, 1, () async => throw Exception('no')), throwsException);
      expect(lives.of('b'), isNull);
    });

    test('Done: a PR still open comes back with the server reason; a delivered Done stays folded', () async {
      final lives = McCardLives(log: (_, _, _, _) {});
      const action = McCard(id: 'a', kind: 'action', checks: ['PR #703']);
      await lives.done(action, () async => const McTodoResult(notDone: 'Still open: PR #703'));
      expect(lives.of('a')!.reason, 'Still open: PR #703');
      await lives.done(action, () async => const McTodoResult(delivered: true));
      expect(lives.of('a')!.state, McLife.donePending);
      expect(lives.of('a')!.checking, isTrue);
    });

    test('#882 a held Done stays folded saying when it is told; one the server gives up comes back', () async {
      final lives = McCardLives(log: (_, _, _, _) {});
      const action = McCard(id: 'a', kind: 'action');
      await lives.done(action, () async => const McTodoResult(delivered: true, held: true, heldWords: 'told when its turn ends'));
      expect(lives.of('a')!.state, McLife.donePending);
      expect(lives.of('a')!.shown, 'Done: told when its turn ends');
      // Not listed while held: it stays folded.
      lives.observeRead(lives.readStarted(), const {});
      expect(lives.of('a')!.state, McLife.donePending);
      // Listed again saying it was not delivered: back, saying so.
      lives.observeRead(lives.readStarted(), const {'a': null}, notTold: {'a'});
      expect(lives.of('a')!.returned, isTrue);
      expect(lives.of('a')!.reason, 'Back: your Done was not delivered.');
    });

    test('#882 a list that still carries a card with a held Done says nothing; a given-up one is named', () {
      final now = McNow.fromJson({
        'actions': [
          {'id': 'held', 'kind': 'action', 'done': {'state': 'delivered', 'held': true}},
          {'id': 'lost', 'kind': 'action', 'done': {'state': 'refused', 'refused': 'draft'}},
        ]
      });
      expect(McFeed.listedCards(now, null).keys, ['lost']);
      expect(McFeed.notToldCards(now), {'lost'});
    });

    test('the worker report returns only the answered cards of that session', () async {
      final lives = McCardLives(log: (_, _, _, _) {});
      await lives.deliver(card, 'pg', () async => true);
      lives.notTakenBy(null, 'someone-else');
      expect(lives.of(card.id)!.state, McLife.answered);
      lives.notTakenBy(null, card.sessionId!);
      expect(lives.of(card.id)!.reason, contains('did not take "pg"'));
    });

    test('the worker report never returns an answer older than its window, or one a read already dropped', () async {
      var clock = _t0;
      final lives = McCardLives(clock: () => clock, log: (_, _, _, _) {});
      const other = McCard(id: 'beta|s1|wait', kind: 'wait', sessionId: '11111111-2222-4333-8444-555555555555');
      await lives.deliver(card, 'old', () async => true);
      clock = _t0.add(kMcNotTakenWindow + const Duration(seconds: 1));
      await lives.deliver(other, 'new', () async => true);
      lives.observeRead(lives.readStarted(), const {'beta|s1|wait': null});
      expect(lives.of(card.id)!.dropped, isTrue);
      lives.notTakenBy(null, card.sessionId!);
      expect(lives.of(card.id)!.state, McLife.answered, reason: 'an hours-old answer is not what the worker means');
      expect(lives.of(other.id)!.reason, contains('did not take "new"'));
    });

    test('the baseline saidAt is the newest a read showed, never older than the card the tap held', () async {
      final lives = McCardLives(log: (_, _, _, _) {});
      lives.observeRead(lives.readStarted(), {card.id: _t1});
      await lives.deliver(said(_t0), 'pg', () async => true);
      expect(lives.of(card.id)!.saidAt, _t1);
      // The next read lists it with that same saidAt: no verdict (it was not re-asked after the answer).
      lives.observeRead(lives.readStarted(), {card.id: _t1});
      expect(lives.of(card.id)!.state, McLife.answered);
    });

    testWidgets('an answer from elsewhere inside the Undo window cancels the pick: one answer reaches the session',
        (tester) async {
      final lives = McCardLives(log: (_, _, _, _) {});
      var sent = 0;
      lives.pick(card, 'pg', () async {
        sent++;
        return true;
      });
      lives.answeredElsewhere(card, shown: 'typed');
      await tester.pump(kMcUndoWindow + const Duration(seconds: 1));
      expect(sent, 0);
      expect(lives.of(card.id)!.state, McLife.answered);
      expect(lives.of(card.id)!.shown, 'typed');
    });

    test('#724 - a Later the server reports is drawn on a device that did not start it, once, and ends with a reason', () {
      final logs = <String>[];
      final lives = McCardLives(clock: () => _t0, log: (c, f, t, r) => logs.add('$f>$t:$r'));
      final later = McLater(card: card, until: _t0.add(const Duration(hours: 2)), at: _t0);
      expect(later.hours, 2);
      final first = lives.readStarted();
      lives.observeRead(first, const {}, laters: [later]);
      expect(lives.of(card.id)!.state, McLife.later);
      expect(lives.of(card.id)!.hours, 2);
      expect(lives.of(card.id)!.pending, isFalse, reason: 'the server holds it: Bring back is reachable');
      // Still reported, still hidden: nothing moves, nothing is logged twice.
      lives.observeRead(lives.readStarted(), const {}, laters: [later]);
      expect(logs, ['open>later:later-reported']);
      // The Later ran out: the card is listed again.
      lives.observeRead(lives.readStarted(), {card.id: _t1});
      expect(lives.of(card.id)!.reason, contains('Later ended'));
    });

    test('#724 - a read already under way when the person brought a Later back does not put the row back', () async {
      final lives = McCardLives(clock: () => _t0, log: (_, _, _, _) {});
      final later = McLater(card: card, until: _t0.add(const Duration(hours: 2)), at: _t0);
      lives.observeRead(lives.readStarted(), const {}, laters: [later]);
      final inFlight = lives.readStarted();
      await lives.bringBack(card, () async => 1);
      expect(lives.of(card.id), isNull);
      lives.observeRead(inFlight, const {}, laters: [later]);
      expect(lives.of(card.id), isNull, reason: 'that read started before the person brought it back');
      // A read started after the server took the cancel says where the Later stands.
      lives.observeRead(lives.readStarted(), const {}, laters: [later]);
      expect(lives.of(card.id)!.state, McLife.later);
    });

    test('#724 - a to-do and a Done-pending entry carry a time, so they are let go once the server dropped the card', () async {
      var now = _t0;
      final lives = McCardLives(clock: () => now, log: (_, _, _, _) {});
      final other = const McCard(id: 'alpha|s2|action:1', kind: 'action', sessionId: '22222222-2222-4333-8444-555555555555');
      await lives.todo(card, () async => 1);
      await lives.done(other, () async => const McTodoResult(delivered: true));
      expect(lives.of(card.id)!.at, _t0);
      expect(lives.of(other.id)!.at, _t0);
      lives.observeRead(lives.readStarted(), const {});
      expect(lives.ids, hasLength(2), reason: 'kept while fresh');
      now = _t0.add(kMcLifeKeep + const Duration(minutes: 1));
      lives.observeRead(lives.readStarted(), const {});
      expect(lives.ids, isEmpty);
    });

    test('#724 - a card of a to-do ticked Done that comes back says the session still asks', () async {
      final lives = McCardLives(log: (_, _, _, _) {});
      await lives.todo(card, () async => 1);
      lives.todoTicked(card.id, true);
      lives.observeRead(lives.readStarted(), {card.id: _t1});
      expect(lives.of(card.id)!.reason, contains('Still waiting'));
      expect(lives.of(card.id)!.reason, isNot(contains('Back from your to-do')));
    });
  });
}
