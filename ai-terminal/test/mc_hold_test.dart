// #649 - the one rule a Mission Control home holds its answer by ([McHold]).
import 'package:ai_terminal/services/mc_hold.dart';
import 'package:flutter_test/flutter_test.dart';

/// An answer is just its card ids here.
McHold<List<String>> _hold() => McHold((a) => a.toSet());

void main() {
  test('the first answer is taken; later ones are held while a card is on screen', () {
    final h = _hold();
    final a = ['c1', 'c2'];
    expect(h.take(a, 0), same(a));
    expect(h.take(['c2', 'c3'], 0), same(a), reason: 'a poll: held');
    expect(h.fresh(['c2', 'c3']), 1);
    expect(h.done(['c2', 'c3']), 1);
    expect(h.listedIn(['c2', 'c3']), {'c2', 'c3'});
  });

  test('a new epoch (the person asked to see the latest) takes it', () {
    final h = _hold();
    h.take(['c1'], 0);
    final b = ['c2'];
    expect(h.take(b, 1), same(b));
    expect(h.fresh(b), 0);
    expect(h.done(b), 0);
  });

  test('with no card on screen nothing can move: every answer is taken', () {
    final h = _hold();
    h.take(<String>[], 0);
    final b = ['c1'];
    expect(h.take(b, 0), same(b));
  });

  test('no answer keeps what is shown; nothing shown yet is null', () {
    final h = _hold();
    expect(h.take(null, 0), isNull);
    final a = ['c1'];
    h.take(a, 0);
    expect(h.take(null, 0), same(a));
    expect(h.fresh(null), 0);
    expect(h.listedIn(null), isNull);
  });

  test('the pill says what changed, or nothing', () {
    expect(mcHoldPillLabel(0, 0), isNull);
    expect(mcHoldPillLabel(2, 0), '2 new');
    expect(mcHoldPillLabel(0, 1), '1 done');
    expect(mcHoldPillLabel(1, 3), '1 new · 3 done');
    expect(mcHoldPillLabel(0, 0, older: true), 'Updated', reason: 'held long enough to be old: said, though no card changed');
    expect(mcHoldPillLabel(2, 0, older: true), '2 new');
  });
}
