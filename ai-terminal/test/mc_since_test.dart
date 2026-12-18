// #709 - "since you looked": the delta rule (pure), the little state machine that decides when the strip
// shows and keeps the snapshot (with its stored copy), and the strip itself.
import 'dart:convert';

import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/screens/mission_control/since_strip.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/mc_since.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

Map<String, dynamic> _card(String id) => {'id': id, 'kind': 'question', 'sessionId': 's-$id'};

Map<String, dynamic> _row(String key, String pill) => {'key': key, 'title': key, 'pill': pill};

/// A home whose owed cards are [owed] (placed loose on one project), with [rows] and [finished].
McHome _home({List<String> owed = const [], List<Map<String, dynamic>> rows = const [], int finished = 0, bool withNow = true}) =>
    McHome.fromJson({
      'projects': [
        {'id': 'p', 'name': 'P', 'cards': [for (final id in owed) _card(id)]},
      ],
      'order': owed,
      if (withNow)
        'now': {
          'rows': rows,
          'counts': {'owed': owed.length, 'rows': rows.length, 'stuck': 0},
          'rest': {'finished': finished},
        },
    });

final DateTime _t = DateTime(2026, 12, 18, 12);

McLookSnapshot _snap({Set<String> owed = const {}, Map<String, String> pills = const {}, int finished = 0, Duration ago = const Duration(hours: 3)}) =>
    McLookSnapshot(at: _t.subtract(ago), owed: owed, pills: pills, finished: finished);

void main() {
  group('the delta', () {
    test('counts new questions, cleared ones, newly stuck rows, finished items and merges', () {
      final before = _snap(owed: {'a', 'b'}, pills: {'r1': 'working', 'r2': 'stuck', 'r5': 'merged'}, finished: 1);
      final home = _home(
        owed: ['b', 'c'],
        rows: [_row('r1', 'stuck'), _row('r2', 'stuck'), _row('r3', 'merged'), _row('r4', 'stuck'), _row('r5', 'merged')],
        finished: 3,
      );
      final d = mcSinceDelta(before, home);
      expect(d.newQuestions, 1, reason: 'c is new; b was already owed');
      expect(d.cleared, 1, reason: 'a no longer waits on the person');
      expect(d.newlyStuck, 2, reason: 'r1 turned stuck, r4 is a new stuck row; r2 was stuck already');
      expect(d.merged, 1, reason: 'r3 reached merged; r5 had');
      expect(d.finished, 2);
      expect(d.parts, ['1 new question', '2 newly stuck', '1 cleared', '2 finished', '1 merged']);
    });

    test('nothing changed is empty; a smaller finished count is not a negative', () {
      final home = _home(owed: ['a'], rows: [_row('r1', 'working')], finished: 1);
      expect(mcSinceDelta(_snap(owed: {'a'}, pills: {'r1': 'working'}, finished: 5), home).isEmpty, isTrue);
    });

    test('a home without `now` has no delta and no snapshot (an older server)', () {
      final home = _home(withNow: false);
      expect(mcSinceDelta(_snap(owed: {'a'}), home).isEmpty, isTrue);
      expect(McLookSnapshot.of(home, _t), isNull);
    });

    test('the snapshot survives its JSON; a damaged one is none', () {
      final s = McLookSnapshot.of(_home(owed: ['a', 'b'], rows: [_row('r1', 'stuck')], finished: 2), _t)!;
      final back = McLookSnapshot.fromJson(jsonDecode(jsonEncode(s.toJson())))!;
      expect(back.at, s.at);
      expect(back.owed, {'a', 'b'});
      expect(back.pills, {'r1': 'stuck'});
      expect(back.finished, 2);
      expect(McLookSnapshot.fromJson('x'), isNull);
      expect(McLookSnapshot.fromJson({'at': 'soon'}), isNull);
    });
  });

  group('when the strip shows', () {
    late DateTime clock;
    McSince make() => McSince(clock: () => clock);

    Future<Map<String, dynamic>?> stored() async {
      final raw = (await SharedPreferences.getInstance()).getString(kMcSinceKey);
      return raw == null ? null : jsonDecode(raw) as Map<String, dynamic>;
    }

    void keep(McLookSnapshot s) => SharedPreferences.setMockInitialValues({kMcSinceKey: jsonEncode(s.toJson())});

    setUp(() {
      clock = _t;
      SharedPreferences.setMockInitialValues({});
    });

    test('away for hours and something changed: the strip, and the snapshot is not moved while it shows', () async {
      keep(_snap(owed: {'a'}));
      final s = make();
      await s.load();
      clock = _t.add(const Duration(seconds: 5));
      s.observe(_home(owed: ['a', 'b']), clock);
      expect(s.delta!.newQuestions, 1);
      expect(s.since, _t.subtract(const Duration(hours: 3)));
      s.leave();
      await pumpEventQueue();
      expect((await stored())!['owed'], ['a'], reason: 'closed unread: the change is still there at the next open');
    });

    test('dismissing it stores what the person saw, and it does not come back', () async {
      keep(_snap(owed: {'a'}));
      final s = make();
      await s.load();
      clock = _t.add(const Duration(seconds: 5));
      final home = _home(owed: ['a', 'b']);
      s.observe(home, clock);
      s.dismiss();
      expect(s.delta, isNull);
      await pumpEventQueue();
      expect((await stored())!['owed'], ['a', 'b']);
      s.observe(home, clock.add(const Duration(minutes: 5)));
      expect(s.delta, isNull);
    });

    test('away only a few minutes: no strip, and the snapshot follows what is seen', () async {
      keep(_snap(owed: {'a'}, ago: const Duration(minutes: 5)));
      final s = make();
      await s.load();
      clock = _t.add(const Duration(seconds: 5));
      s.observe(_home(owed: ['a', 'b']), clock);
      expect(s.delta, isNull);
      await pumpEventQueue();
      expect((await stored())!['owed'], ['a', 'b']);
    });

    test('away for hours but nothing changed: no strip', () async {
      keep(_snap(owed: {'a'}));
      final s = make();
      await s.load();
      s.observe(_home(owed: ['a']), _t.add(const Duration(seconds: 5)));
      expect(s.delta, isNull);
    });

    test('the first ever open stores a snapshot and says nothing', () async {
      final s = make();
      await s.load();
      s.observe(_home(owed: ['a']), _t.add(const Duration(seconds: 5)));
      expect(s.delta, isNull);
      await pumpEventQueue();
      expect((await stored())!['owed'], ['a']);
    });

    test('a read older than the app coming back to the front says nothing', () async {
      keep(_snap(owed: {'a'}));
      final s = make();
      await s.load();
      s.arrive();
      s.observe(_home(owed: ['a', 'b']), _t.subtract(const Duration(minutes: 1)));
      expect(s.delta, isNull);
      expect(await stored(), containsPair('owed', ['a']), reason: 'and it is not stored as what was seen');
      s.observe(_home(owed: ['a', 'b']), _t.add(const Duration(seconds: 1)));
      expect(s.delta!.newQuestions, 1, reason: 'the live read that follows is judged');
    });

    test('reads while the app is hidden do not move the snapshot (Windows keeps polling)', () async {
      keep(_snap(owed: {'a'}, ago: const Duration(minutes: 1)));
      final s = make();
      await s.load();
      s.observe(_home(owed: ['a']), _t.add(const Duration(seconds: 1)));
      clock = _t.add(const Duration(seconds: 2));
      s.leave();
      await pumpEventQueue();
      clock = _t.add(const Duration(hours: 3));
      s.observe(_home(owed: ['a', 'b', 'c']), clock);
      await pumpEventQueue();
      expect((await stored())!['owed'], ['a'], reason: 'what the person last saw');
      s.arrive();
      s.observe(_home(owed: ['a', 'b', 'c']), clock.add(const Duration(seconds: 1)));
      expect(s.delta!.newQuestions, 2);
    });

    test('a strip left unread, judged anew with nothing left to say, goes away', () async {
      keep(_snap(owed: {'a'}));
      final s = make();
      await s.load();
      s.observe(_home(owed: ['a', 'b']), _t.add(const Duration(seconds: 1)));
      expect(s.delta, isNotNull);
      s.arrive();
      s.observe(_home(owed: ['a']), clock.add(const Duration(seconds: 2)));
      expect(s.delta, isNull);
    });

    test('back to the front after a while: judged anew against what was seen on leaving', () async {
      keep(_snap(owed: {'a'}, ago: const Duration(minutes: 1)));
      final s = make();
      await s.load();
      s.observe(_home(owed: ['a']), _t.add(const Duration(seconds: 1)));
      clock = _t.add(const Duration(seconds: 2));
      s.leave();
      await pumpEventQueue();
      clock = _t.add(const Duration(hours: 2));
      s.arrive();
      s.observe(_home(owed: ['a', 'b', 'c']), clock.add(const Duration(seconds: 1)));
      expect(s.delta!.newQuestions, 2);
    });
  });

  group('the strip', () {
    testWidgets('says what changed and how long ago, and goes away when dismissed', (tester) async {
      SharedPreferences.setMockInitialValues({kMcSinceKey: jsonEncode(_snap(owed: {'a'}, ago: const Duration(hours: 3)).toJson())});
      final since = McSince(clock: () => _t);
      final feed = McFeed(servers: () => const [], client: (sv) => throw StateError('no server'));
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(body: McSinceStrip(feed: feed, since: since, now: _t)),
      ));
      await since.load();
      expect(find.byKey(const ValueKey('mc-since-strip')), findsNothing);
      since.observe(_home(owed: ['a', 'b'], rows: [_row('r1', 'stuck')]), _t.add(const Duration(seconds: 1)));
      await tester.pump();
      expect(find.byKey(const ValueKey('mc-since-strip')), findsOneWidget);
      final text = tester.widget<Text>(find.byKey(const ValueKey('mc-since-text'))).textSpan!.toPlainText();
      expect(text, 'Since you looked, 3h ago: 1 new question · 1 newly stuck');
      await tester.tap(find.byKey(const ValueKey('mc-since-dismiss')));
      await tester.pump();
      expect(find.byKey(const ValueKey('mc-since-strip')), findsNothing);
      await tester.pumpWidget(const SizedBox());
      feed.dispose();
    });
  });
}
