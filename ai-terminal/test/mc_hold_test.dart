// #649 - the one rule a Mission Control home holds its answer by ([McHold]), and #661 - a held card follows
// its successor in the latest answer (same question: same slot; new words: shown with the old; gone: said).
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/services/mc_hold.dart';
import 'package:flutter_test/flutter_test.dart';

/// An answer is its cards and the servers that did not answer.
typedef _Answer = ({List<McCard> cards, List<String> silent});

McHold<_Answer> _hold({bool Function(String id)? answered}) =>
    McHold(cards: (a) => a.cards, silent: (a) => a.silent, answered: answered ?? (_) => false);

McCard _card(String id, {String kind = 'wait', String? session, String server = 'Alpha', String? what, String? question}) =>
    McCard.fromJson({
      'id': id,
      'kind': kind,
      'server': server,
      'sessionId': session ?? id,
      'what': what ?? 'what of $id',
      if (question != null)
        'decision': {
          'question': question,
          'options': [
            {'label': 'a'},
            {'label': 'b'},
          ],
        },
    })!;

_Answer _a(List<McCard> cards, {List<String> silent = const []}) => (cards: cards, silent: silent);

List<String> _ids(Iterable<String> ids) => ids.toList()..sort();

void main() {
  test('the first answer is taken; later ones are held while a card is on screen', () {
    final h = _hold();
    final a = _a([_card('c1'), _card('c2')]);
    expect(h.take(a, 0), same(a));
    final b = _a([_card('c2'), _card('c3')]);
    expect(h.take(b, 0), same(a), reason: 'a poll: held');
    expect(h.fresh(b), 1);
    expect(h.done(b), 1);
  });

  test('a new epoch (the person asked to see the latest) takes it', () {
    final h = _hold();
    h.take(_a([_card('c1')]), 0);
    final b = _a([_card('c2')]);
    expect(h.take(b, 1), same(b));
    expect(h.fresh(b), 0);
    expect(h.done(b), 0);
    expect(h.held(_card('c2')).state, McHeldState.live);
  });

  test('with no card on screen nothing can move: every answer is taken', () {
    final h = _hold();
    h.take(_a([]), 0);
    final b = _a([_card('c1')]);
    expect(h.take(b, 0), same(b));
  });

  test('no answer keeps what is shown; nothing shown yet is null', () {
    final h = _hold();
    expect(h.take(null, 0), isNull);
    final a = _a([_card('c1')]);
    h.take(a, 0);
    expect(h.take(null, 0), same(a));
    expect(h.fresh(null), 0);
    expect(h.done(null), 0);
    expect(h.held(_card('c1')).state, McHeldState.live, reason: 'nothing is known to have changed');
  });

  test('reads counts the answers taken in; one the feed kept through a failed read is not counted', () {
    final h = _hold();
    final a = _a([_card('c1')]);
    h.take(a, 0);
    expect(h.reads, 1);
    expect(h.held(_card('c1')).reads, 1);
    h.take(a, 0);
    h.take(null, 0);
    expect(h.reads, 1, reason: 'the same answer again is no new read');
    h.take(_a([_card('c1')]), 0);
    expect(h.reads, 2);
    expect(h.held(_card('c1')).reads, 2, reason: 'every held card carries the count its state is as of');
    expect(h.held(_card('c1')).state, McHeldState.live);
  });

  test('the pill says what changed, or nothing', () {
    expect(mcHoldPillLabel(0, 0), isNull);
    expect(mcHoldPillLabel(2, 0), '2 new');
    expect(mcHoldPillLabel(0, 1), '1 done');
    expect(mcHoldPillLabel(1, 3), '1 new · 3 done');
  });

  group('#661 a held card follows its successor', () {
    final old = _card('Alpha|s|wait:1', session: 's', what: 'Ready for the test?');

    test('the same question under a new id takes the same slot, key unchanged; not new, not done', () {
      final h = _hold();
      h.take(_a([old]), 0);
      final renamed = _card('Alpha|s|wait:2', session: 's', what: 'Ready for the test?');
      final b = _a([renamed]);
      h.take(b, 0);
      final held = h.held(old);
      expect(held.state, McHeldState.live);
      expect(held.card.id, 'Alpha|s|wait:2', reason: 'the answer goes to the id the server knows now');
      expect(held.key, old.id, reason: 'the widget keeps its state');
      expect(held.old, isNull);
      expect(h.fresh(b), 0);
      expect(h.done(b), 0);
    });

    test('a changed question shows the new words and keeps the old, under a new key', () {
      final h = _hold();
      h.take(_a([old]), 0);
      final next = _card('Alpha|s|wait:3', session: 's', what: 'Which branch?');
      final b = _a([next]);
      h.take(b, 0);
      final held = h.held(old);
      expect(held.state, McHeldState.changed);
      expect(held.card.id, next.id);
      expect(held.old!.what, 'Ready for the test?');
      expect(held.key, isNot(old.id), reason: 'typed words never go to another question');
      expect(h.fresh(b), 0);
      expect(h.done(b), 0);
      // The next poll is the same answer: no second change.
      final key = held.key;
      h.take(_a([next]), 0);
      expect(h.held(old).key, key);
      expect(h.held(old).old!.what, 'Ready for the test?');
      // And another change replaces the old words with the ones just shown.
      final third = _card('Alpha|s|wait:4', session: 's', what: 'Merge it?');
      h.take(_a([third]), 0);
      expect(h.held(old).old!.what, 'Which branch?');
      expect(h.held(old).key, isNot(key));
    });

    test('a reported wait that becomes a decision is one slot that changed', () {
      final h = _hold();
      h.take(_a([old]), 0);
      final decision = _card('Alpha|s|decision:5', kind: 'decision', session: 's', what: 'Pick one', question: 'Which?');
      h.take(_a([decision]), 0);
      expect(h.held(old).state, McHeldState.changed);
      expect(h.held(old).card.kind, 'decision');
    });

    test('a card no longer listed is gone; the same question coming back is live again', () {
      final h = _hold();
      h.take(_a([old, _card('other')]), 0);
      final b = _a([_card('other')]);
      h.take(b, 0);
      expect(h.held(old).state, McHeldState.gone);
      expect(h.held(old).card.id, old.id);
      expect(h.done(b), 1);
      expect(h.fresh(b), 0);
      final back = _card('Alpha|s|wait:9', session: 's', what: 'Ready for the test?');
      final c = _a([back, _card('other')]);
      h.take(c, 0);
      expect(h.held(old).state, McHeldState.live);
      expect(h.held(old).card.id, back.id);
      expect(h.done(c), 0);
    });

    test('a card whose server did not answer is unread, not gone', () {
      final h = _hold();
      final mine = _card('Beta|s|wait:1', session: 's', server: 'Beta');
      h.take(_a([mine, _card('other')]), 0);
      final b = _a([_card('other')], silent: ['beta']);
      h.take(b, 0);
      expect(h.held(mine).state, McHeldState.unread, reason: 'server names differ in case');
      expect(h.done(b), 0);
    });

    test('the same question of another session is new, not a successor', () {
      final h = _hold();
      h.take(_a([old]), 0);
      final b = _a([_card('Alpha|t|wait:1', session: 't', what: 'Ready for the test?')]);
      h.take(b, 0);
      expect(h.held(old).state, McHeldState.gone);
      expect(h.fresh(b), 1);
      expect(h.done(b), 1);
    });

    test('two asks of one session: each follows its own; one vanished and one appeared is a change', () {
      final h = _hold();
      final db = _card('Alpha|s|ask:1.a', kind: 'ask', session: 's', what: 'db', question: 'Which database?');
      final ci = _card('Alpha|s|ask:2.b', kind: 'ask', session: 's', what: 'ci', question: 'Which CI?');
      h.take(_a([db, ci]), 0);
      // ci is re-reported under another id; db is reworded.
      final ci2 = _card('Alpha|s|ask:3.b', kind: 'ask', session: 's', what: 'ci', question: 'Which CI?');
      final db2 = _card('Alpha|s|ask:4.c', kind: 'ask', session: 's', what: 'db', question: 'Which database engine?');
      final b = _a([ci2, db2]);
      h.take(b, 0);
      expect(h.held(ci).state, McHeldState.live);
      expect(h.held(ci).card.id, ci2.id);
      expect(h.held(db).state, McHeldState.changed);
      expect(h.held(db).card.id, db2.id);
      expect(h.fresh(b), 0);
      expect(h.done(b), 0);
    });

    test('#661 a slot answered here has no successor: what the session asks next waits behind the pill', () {
      for (final next in [
        _card('Alpha|s|decision:2', kind: 'decision', session: 's', what: 'queue', question: 'Which queue?'),
        _card('Alpha|s|decision:3', kind: 'decision', session: 's', what: 'db', question: 'Which database?'),
      ]) {
        final answered = <String>{};
        final h = _hold(answered: answered.contains);
        final db = _card('Alpha|s|decision:1', kind: 'decision', session: 's', what: 'db', question: 'Which database?');
        h.take(_a([db]), 0);
        answered.add(db.id);
        // Still listed: followed as before ("not taken" is read off it).
        h.take(_a([db]), 0);
        expect(h.held(db).state, McHeldState.live);
        final b = _a([next]);
        h.take(b, 0);
        expect(h.held(db).state, McHeldState.gone, reason: next.what);
        expect(h.held(db).card, same(db));
        expect(h.held(db).key, db.id, reason: 'the same widget: its "Answered" row stays');
        expect(h.fresh(b), 1);
        expect(h.done(b), 1);
      }
    });

    test('two asks replaced by two others are not guessed: gone and new', () {
      final h = _hold();
      final a1 = _card('Alpha|s|ask:1.a', kind: 'ask', session: 's', what: 'one', question: 'One?');
      final a2 = _card('Alpha|s|ask:2.b', kind: 'ask', session: 's', what: 'two', question: 'Two?');
      h.take(_a([a1, a2]), 0);
      final b = _a([
        _card('Alpha|s|ask:3.c', kind: 'ask', session: 's', what: 'three', question: 'Three?'),
        _card('Alpha|s|ask:4.d', kind: 'ask', session: 's', what: 'four', question: 'Four?'),
      ]);
      h.take(b, 0);
      expect([h.held(a1).state, h.held(a2).state], [McHeldState.gone, McHeldState.gone]);
      expect(h.fresh(b), 2);
      expect(h.done(b), 2);
    });

    test('an ask is never taken for the successor of a wait', () {
      final h = _hold();
      h.take(_a([old]), 0);
      final ask = _card('Alpha|s|ask:1.a', kind: 'ask', session: 's', what: 'db', question: 'Which database?');
      final b = _a([ask]);
      h.take(b, 0);
      expect(h.held(old).state, McHeldState.gone);
      expect(h.fresh(b), 1);
    });

    test('held() of a card never taken is that card, live', () {
      final h = _hold();
      final x = _card('x');
      expect(h.held(x).card, same(x));
      expect(h.held(x).state, McHeldState.live);
      expect(_ids([h.held(x).key]), ['x']);
    });
  });
}
