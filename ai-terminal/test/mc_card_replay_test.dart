// #718 - replays sequences of `GET /api/mc/now` (+ `/api/mc/home`) answers through the card lifecycle
// ([McCardLives]) with the person acting on the cards between reads, and checks the Return Needs a Reason
// Rule against the reads themselves: a card the reads gave back is open again ONLY with a reason line, and
// only when the reads hold the evidence for that reason (a newer `saidAt`, a judged read that dropped it
// first, ...). A read that lists a card unchanged never gives it back, however many come.
//
// The synthetic sequences below are committed. Recorded ones are not (they name sessions, projects and
// people; the repo is public): set MC_REPLAY_DIR to a folder of `now-NNNN.json` (and optional
// `home-NNNN.json`) answers, read in name order, and the same checks run over them.
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/services/mc_card_life.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:flutter_test/flutter_test.dart';

/// The reason slugs a READ may give a card back with, and those the person's own taps or the server's answer
/// to them give (which never need a read).
const _readReturns = {'not-taken', 'asked-again', 'later-ended', 'later-not-held', 'todo-back', 'done-unsure'};
const _answerReturns = {'undo', 'send-failed', 'later-failed', 'brought-back', 'todo-failed', 'done-refused', 'check-failed', 'unconfirmed'};

class _Step {
  _Step(this.id, this.from, this.to, this.reason, this.read);
  final String id;
  final String from;
  final String to;
  final String reason;

  /// The read being judged when it happened (-1: not a read).
  final int read;
}

/// One card's evidence as the reads gave it: by read number, whether listed and its saidAt.
class _Seen {
  final Map<int, DateTime?> listed = {};
  final Set<int> missing = {};
}

/// Plays [reads] (each a Now answer and an optional home answer) through a lifecycle, acting on every card the
/// first time a read lists it: answer cards are answered (their send taken), every third one put off with
/// Later and every fifth sent to the to-do instead; action cards are Done (taken). Returns the steps logged
/// and the lives, after checking every return against the evidence.
Future<(List<_Step>, McCardLives)> _replay(List<(Map<String, dynamic>, Map<String, dynamic>?)> reads) async {
  final steps = <_Step>[];
  var judging = -1;
  var clock = DateTime.utc(2026, 12, 17, 9);
  final lives = McCardLives(
      clock: () => clock,
      log: (card, from, to, reason) => steps.add(_Step(card.id, from, to, reason, judging)));
  final acted = <String, ({int mark, DateTime? saidAt, String how})>{};
  final seen = <String, _Seen>{};
  var n = 0;
  for (final (nowJson, homeJson) in reads) {
    final now = McNow.fromJson(nowJson);
    final home = homeJson == null ? null : McHome.fromJson(homeJson);
    final seq = lives.readStarted();
    final listed = McFeed.listedCards(now, home);
    for (final id in {...seen.keys, ...listed.keys}) {
      final s = seen.putIfAbsent(id, _Seen.new);
      if (listed.containsKey(id)) {
        s.listed[seq] = listed[id];
      } else {
        s.missing.add(seq);
      }
    }
    judging = seq;
    lives.observeRead(seq, listed);
    judging = -1;
    // The person acts on what this read showed, before the next read starts.
    for (final c in [...now.answerNow, ...now.actions, ...?home?.allCards]) {
      if (acted.containsKey(c.id) || lives.of(c.id) != null) continue;
      final how = c.kind == 'action' ? 'done' : (n % 5 == 4 ? 'todo' : (n % 3 == 2 ? 'later' : 'answer'));
      n++;
      switch (how) {
        case 'done':
          await lives.done(c, () async => const McTodoResult(delivered: true));
        case 'todo':
          await lives.todo(c, () async => 'ok');
        case 'later':
          await lives.later(c, 2, () async => 'ok');
        default:
          await lives.deliver(c, 'option ${c.id.hashCode % 7}', () async => true);
      }
      acted[c.id] = (mark: lives.readsStarted, saidAt: c.saidAt, how: how);
    }
    clock = clock.add(const Duration(seconds: 10));
  }

  // The oracle: every return names a reason, and a read's reason is backed by the reads.
  for (final s in steps.where((s) => s.to == 'open' && s.from != 'open')) {
    if (s.read < 0) {
      expect(_answerReturns, contains(s.reason), reason: '${s.id}: a return outside a read must be an answer to a tap: ${s.reason}');
      continue;
    }
    expect(_readReturns, contains(s.reason), reason: '${s.id}: a read gave it back with no known reason: ${s.reason}');
    final a = acted[s.id]!;
    final ev = seen[s.id]!;
    expect(s.read, greaterThan(a.mark), reason: '${s.id}: judged by a read that raced the action');
    expect(ev.listed.containsKey(s.read), isTrue, reason: '${s.id}: given back by a read that does not list it');
    final droppedBefore = ev.missing.any((m) => m > a.mark && m < s.read);
    switch (s.reason) {
      case 'not-taken':
        final now = ev.listed[s.read];
        expect(a.saidAt != null && now != null && now.isAfter(a.saidAt!), isTrue,
            reason: '${s.id}: "not taken" with no newer saidAt (was ${a.saidAt}, read says $now)');
      case 'asked-again':
        expect(droppedBefore, isTrue, reason: '${s.id}: asked again with no judged read that dropped it first');
        final now = ev.listed[s.read];
        final was = acted[s.id]!.saidAt;
        expect(was != null && now != null && now.isAfter(was), isTrue,
            reason: '${s.id}: "asked again" with no newer saidAt (was $was, read says $now): a drop alone is a missed read');
      case 'later-ended':
        expect(droppedBefore, isTrue, reason: '${s.id}: ${s.reason} with no judged read that dropped it first');
      case 'later-not-held':
      case 'done-unsure':
        expect(droppedBefore, isFalse, reason: '${s.id}: ${s.reason} after a read had dropped it');
    }
    final life = lives.of(s.id);
    // A returned card keeps its reason until the person acts or a read drops it.
    if (life != null && life.state == McLife.open) expect(life.reason, isNotNull, reason: '${s.id}: returned with no reason line');
  }
  return (steps, lives);
}

Map<String, dynamic> _card(String id, {String kind = 'wait', int? saidAt, int askedAt = 1797500000000}) => {
      'id': id,
      'kind': kind,
      'server': 'Office',
      'sessionId': 's-$id',
      'what': 'card $id',
      'askedAt': askedAt,
      'saidAt': ?saidAt,
    };

Map<String, dynamic> _now(List<Map<String, dynamic>> answerNow, [List<Map<String, dynamic>> actions = const []]) =>
    {'answerNow': answerNow, 'actions': actions, 'todo': const [], 'generatedAt': 1797500000000};

List<(Map<String, dynamic>, Map<String, dynamic>?)> _seq(List<Map<String, dynamic>> nows) => [for (final n in nows) (n, null)];

int _returns(List<_Step> steps, [String? reason]) =>
    steps.where((s) => s.to == 'open' && s.from != 'open' && (reason == null || s.reason == reason)).length;

void main() {
  test('a card listed unchanged for many reads after its answer never comes back (the 20 s grace is gone)', () async {
    final a = _card('a', saidAt: 1797500000000);
    final (steps, lives) = await _replay(_seq([for (var i = 0; i < 40; i++) _now([a])]));
    expect(_returns(steps), 0);
    expect(lives.of('a')?.state, McLife.answered);
  });

  test('a newer saidAt after the answer gives it back, saying not taken', () async {
    final (steps, lives) = await _replay(_seq([
      _now([_card('a', saidAt: 1797500000000)]),
      _now([_card('a', saidAt: 1797500000000)]),
      _now([_card('a', saidAt: 1797500060000)]),
    ]));
    expect(_returns(steps, 'not-taken'), 1);
    expect(lives.of('a')?.reason, contains('Not taken'));
  });

  test('a card dropped then listed again with a newer saidAt comes back as asked again; never on the drop alone', () async {
    final a = _card('a', saidAt: 1797500000000);
    final (steps, lives) = await _replay(_seq([_now([a]), _now([]), _now([]), _now([_card('a', saidAt: 1797500090000)])]));
    expect(_returns(steps), 1);
    expect(_returns(steps, 'asked-again'), 1);
    expect(lives.of('a')?.reason, contains('Asked again'));
  });

  test('a card a read missed (a peer that did not answer) and listed again unchanged stays answered', () async {
    final a = _card('a', saidAt: 1797500000000);
    final (steps, lives) = await _replay(_seq([_now([a]), _now([a]), _now([]), _now([a]), _now([]), _now([a])]));
    expect(_returns(steps), 0);
    expect(lives.of('a')?.state, McLife.answered);
  });

  test('a card without saidAt (an older server) is never judged not taken', () async {
    final a = _card('a');
    final (steps, _) = await _replay(_seq([for (var i = 0; i < 10; i++) _now([a])]));
    expect(_returns(steps), 0);
  });

  test('Later: listed on the next judged read says it did not hold; dropped then listed says Later ended', () async {
    // The third card acted on is put off with Later (see _replay).
    final cs = [for (final id in ['a', 'b', 'c']) _card(id, saidAt: 1797500000000)];
    final (steps, _) = await _replay(_seq([_now(cs), _now(cs.sublist(0, 2)), _now(cs)]));
    expect(steps.where((s) => s.id == 'c' && s.reason == 'later-ended'), hasLength(1));

    final (held, _) = await _replay(_seq([_now(cs), _now(cs)]));
    expect(held.where((s) => s.id == 'c' && s.reason == 'later-not-held'), hasLength(1));
  });

  test('Done on an action card: dropped is the end; listed on after it says not told for sure', () async {
    final act = _card('x', kind: 'action');
    final (gone, l1) = await _replay(_seq([_now([], [act]), _now([]), _now([])]));
    expect(_returns(gone), 0);
    final (kept, l2) = await _replay(_seq([_now([], [act]), _now([], [act])]));
    expect(_returns(kept, 'done-unsure'), 1);
    expect(l2.of('x')?.reason, contains('Not told for sure'));
    expect(l1.of('x')?.state, McLife.donePending);
  });

  test('a busy mixed sequence: every return has its evidence', () async {
    final reads = <Map<String, dynamic>>[];
    for (var i = 0; i < 60; i++) {
      reads.add(_now([
        for (var k = 0; k < 8; k++)
          if ((i + k) % 7 != 0) _card('c$k', saidAt: 1797500000000 + ((i ~/ (k + 3)) * 60000)),
      ], [
        if (i % 4 != 0) _card('act', kind: 'action'),
      ]));
    }
    final (steps, _) = await _replay(_seq(reads));
    expect(_returns(steps), greaterThan(0), reason: 'the sequence should give some cards back, each checked above');
  });

  final dir = Platform.environment['MC_REPLAY_DIR'];
  test('recorded sequences (MC_REPLAY_DIR)', () async {
    final files = Directory(dir!).listSync().whereType<File>().where((f) => RegExp(r'now-\d+\.json$').hasMatch(f.path)).toList()
      ..sort((a, b) => a.path.compareTo(b.path));
    final reads = <(Map<String, dynamic>, Map<String, dynamic>?)>[];
    for (final f in files) {
      final Map<String, dynamic> now;
      try {
        now = jsonDecode(f.readAsStringSync()) as Map<String, dynamic>;
      } catch (_) {
        continue; // a failed read is a read that never came in
      }
      if (now['answerNow'] is! List) continue;
      final h = File('${f.parent.path}${Platform.pathSeparator}${f.uri.pathSegments.last.replaceFirst('now-', 'home-')}');
      Map<String, dynamic>? home;
      try {
        final j = jsonDecode(h.readAsStringSync());
        if (j is Map<String, dynamic> && j['projects'] is List) home = j;
      } catch (_) {}
      reads.add((now, home));
    }
    final (steps, _) = await _replay(reads);
    // ignore: avoid_print
    print('replayed ${reads.length} reads: ${steps.length} steps, ${_returns(steps)} returns '
        '(${{for (final s in steps.where((s) => s.to == 'open' && s.from != 'open')) s.reason}.join(', ')})');
  }, skip: dir == null ? 'set MC_REPLAY_DIR to replay recorded answers' : false);
}
