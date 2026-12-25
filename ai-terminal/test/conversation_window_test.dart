// #950 / #951 - the chat lens over a transcript longer than one page. The server serves the
// newest turns as a window that slides, so the held turns are joined on by the ones the two
// share; and a "Queued" echo is answered only by a turn written after it was sent.
import 'dart:async';

import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/conversation_view.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

const _server = ServerConfig(name: 'Home', baseUrl: 'http://x', bearerToken: 't');

Session _session(int lastActivity, {String id = 'sess-1'}) => Session(
      id: id,
      name: 'proj',
      cwd: '/x',
      status: 'idle',
      claudeSessionId: 'claude-1',
      lastActivity: lastActivity,
      notifyLevel: 'important',
      server: _server,
      autoCommand: '',
    );

String _ts(int i) => DateTime.utc(2026, 1, 1).add(Duration(seconds: i)).toIso8601String();

TranscriptTurn _turn(int i, {String? text, String? ts, List<ToolUse> tools = const []}) => TranscriptTurn(
      role: 'user',
      text: text ?? 'turn $i.',
      typedText: text ?? 'turn $i.',
      toolUses: tools,
      ts: ts ?? _ts(i),
    );

/// The server's paging: the newest [limit] turns before the cursor, which is a position.
class _Transcript {
  _Transcript(int count) : turns = [for (var i = 0; i < count; i++) _turn(i)];
  final List<TranscriptTurn> turns;
  final List<String> asked = [];
  Completer<void>? hold; // set = the next answers arrive late
  int failBefore = 0; // fail this many older-page fetches
  int failNewest = 0; // fail this many newest-page fetches
  int open = 0, mostOpen = 0;

  void add(int n) {
    for (var i = 0; i < n; i++) {
      turns.add(_turn(turns.length));
    }
  }

  Future<TranscriptPage> fetch(String id, {String? before, int? limit}) async {
    asked.add('${before ?? '-'}/${limit ?? 0}');
    if (before == null && failNewest > 0) {
      failNewest--;
      throw Exception('no');
    }
    if (before != null && failBefore > 0) {
      failBefore--;
      throw Exception('no');
    }
    final end = before == null ? turns.length : int.parse(before);
    final start = end - (limit ?? 50) > 0 ? end - (limit ?? 50) : 0;
    final page = TranscriptPage(
        messages: turns.sublist(start, end), cursor: start > 0 ? '$start' : null, hasMore: start > 0);
    open++;
    if (open > mostOpen) mostOpen = open;
    final wait = hold;
    if (wait != null) await wait.future;
    open--;
    return page;
  }
}

void main() {
  var activity = 0;
  final prompts = StreamController<String>.broadcast();
  final retracted = StreamController<String>.broadcast();

  // Tall enough that every turn is built, so what is held is what is found.
  Future<void> show(WidgetTester tester, _Transcript t, {String id = 'sess-1'}) async {
    tester.view.physicalSize = const Size(800, 60000);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(
        body: ConversationView(
          key: const ValueKey('cv'),
          session: _session(++activity, id: id),
          fetchPage: t.fetch,
          submittedPrompts: prompts.stream,
          retractedPrompts: retracted.stream,
        ),
      ),
    ));
    await tester.pump();
    await tester.pump();
  }

  Finder turn(int i) => find.text('turn $i.', findRichText: true);

  void holds(int from, int to) {
    for (var i = from; i < to; i++) {
      expect(turn(i), findsOneWidget, reason: 'turn $i');
    }
  }

  group('joinNewestTurns', () {
    List<TranscriptTurn> range(int a, int b) => [for (var i = a; i < b; i++) _turn(i)];
    List<String>? texts(List<TranscriptTurn>? l) => l?.map((t) => t.text).toList();

    test('a window that slid keeps what fell off it', () {
      expect(texts(joinNewestTurns(range(0, 5), range(2, 7))), texts(range(0, 7)));
    });
    test('no shared turn is a gap, not a join', () {
      expect(joinNewestTurns(range(0, 5), range(5, 10)), isNull);
      expect(joinNewestTurns(const [], range(0, 5)), isNull);
    });
    test('a run reaching further back is cut to start where the held turns do', () {
      expect(texts(joinNewestTurns(range(3, 6), range(0, 8))), texts(range(3, 8)));
    });
    test('identical turns with no time: the longest overlap, no duplicate', () {
      final same = [for (var i = 0; i < 3; i++) const TranscriptTurn(role: 'user', text: 'yes', toolUses: [], ts: null)];
      expect(joinNewestTurns(same, same), hasLength(3));
    });
    test('the served turn wins, but never loses a result it was served without', () {
      TranscriptTurn call(String? result, {required bool running}) => _turn(1, tools: [
            ToolUse(
                name: 'Task',
                inputPreview: 'p',
                id: 't1',
                result: result,
                subagent: SubagentTrace(agentType: 'a', description: 'd', running: running)),
          ]);
      final finished = joinNewestTurns([call(null, running: true)], [call('out', running: false)])!;
      expect(finished.single.toolUses.single.subagent!.running, isFalse);
      final cut = joinNewestTurns([call('out', running: false)], [call(null, running: false)])!;
      expect(cut.single.toolUses.single.result, 'out');
    });
  });

  testWidgets('#950: a new turn past 50 drops none', (tester) async {
    final t = _Transcript(120);
    await show(tester, t);
    holds(70, 120);
    t.add(3);
    await show(tester, t);
    holds(70, 123);
  });

  testWidgets('#950: more than a page arrived: one fetch back, no hole', (tester) async {
    final t = _Transcript(120);
    await show(tester, t);
    t.add(80);
    t.asked.clear();
    await show(tester, t);
    holds(70, 200);
    expect(t.asked, ['-/50', '150/200']);
    expect(turn(69), findsNothing, reason: 'still starts where it did');
  });

  testWidgets('#950: a gap past one fetch back replaces the held turns, with no hole', (tester) async {
    final t = _Transcript(120);
    await show(tester, t);
    t.add(300);
    await show(tester, t);
    holds(170, 420);
    expect(turn(119), findsNothing);
  });

  testWidgets('#950: a fetch back that fails once is retried', (tester) async {
    final t = _Transcript(120);
    await show(tester, t);
    t.add(80);
    t.failBefore = 1;
    await show(tester, t);
    holds(70, 200);
  });

  testWidgets('#950: a fetch back that keeps failing still shows the newest page', (tester) async {
    final t = _Transcript(120);
    await show(tester, t);
    t.add(80);
    t.failBefore = 2;
    await show(tester, t);
    holds(150, 200);
    expect(turn(119), findsNothing, reason: 'never a silent hole');
  });

  testWidgets('#950: one refresh at a time, and the change during it is still fetched', (tester) async {
    final t = _Transcript(20);
    await show(tester, t);
    t.hold = Completer<void>();
    t.add(1);
    await show(tester, t); // out, unanswered
    t.add(1);
    await show(tester, t); // asked for while that one is out
    expect(t.open, 1);
    final late = t.hold!;
    t.hold = null;
    late.complete();
    await tester.pump();
    await tester.pump();
    holds(0, 22);
    expect(t.mostOpen, 1);
  });

  testWidgets('#950: an answer for the session left behind is dropped', (tester) async {
    final t = _Transcript(20);
    await show(tester, t);
    t.hold = Completer<void>();
    t.add(1);
    await show(tester, t);
    final late = t.hold!;
    t.hold = null;
    t.turns
      ..clear()
      ..add(_turn(900));
    await show(tester, t, id: 'sess-2');
    late.complete();
    await tester.pump();
    await tester.pump();
    expect(turn(900), findsOneWidget);
    expect(turn(20), findsNothing);
  });

  // A screen short enough to scroll, so the top of the list asks for the older page.
  Future<void> toTop(WidgetTester tester) async {
    tester.view.physicalSize = const Size(800, 600);
    await tester.pump(const Duration(milliseconds: 500));
    final pos = tester.state<ScrollableState>(find.byType(Scrollable).first).position;
    pos.jumpTo(pos.maxScrollExtent);
    pos.jumpTo(0);
    await tester.pump();
    await tester.pump();
  }

  Future<void> all(WidgetTester tester) async {
    tester.view.physicalSize = const Size(800, 60000);
    await tester.pump();
    await tester.pump();
  }

  testWidgets('#950: an older page on its way when a gap replaces the turns is dropped, and paging goes on',
      (tester) async {
    final t = _Transcript(120);
    await show(tester, t);
    t.hold = Completer<void>();
    t.asked.clear();
    await toTop(tester);
    expect(t.asked, ['70/50']);
    final late = t.hold!;
    t.hold = null;
    t.add(300);
    await show(tester, t);
    late.complete();
    await all(tester);
    holds(170, 420);
    expect(turn(69), findsNothing, reason: 'that page belonged to the thrown-away turns');

    t.asked.clear();
    await toTop(tester);
    expect(t.asked, ['170/50']);
    await all(tester);
    holds(120, 420);
  });

  testWidgets('#950: a transcript that shrank to one page drops the older page on its way, and asks for no more',
      (tester) async {
    final t = _Transcript(120);
    await show(tester, t);
    t.hold = Completer<void>();
    await toTop(tester);
    final late = t.hold!;
    t.hold = null;
    t.turns.removeRange(10, t.turns.length);
    await show(tester, t);
    late.complete();
    await all(tester);
    holds(0, 10);
    expect(turn(20), findsNothing);

    t.asked.clear();
    await toTop(tester);
    expect(t.asked, isEmpty);
  });

  testWidgets('#950: a subagent left running in a turn older than the newest page is not pinned', (tester) async {
    const task = ToolUse(
        name: 'Task',
        inputPreview: 'p',
        id: 't1',
        subagent: SubagentTrace(agentType: 'Explore', description: 'do it', running: true));
    final t = _Transcript(40);
    t.turns[0] = _turn(0, tools: const [task]);
    await show(tester, t);
    expect(find.byTooltip('Explore — do it'), findsOneWidget);
    t.add(20);
    await show(tester, t);
    holds(1, 60);
    expect(find.byTooltip('Explore — do it'), findsNothing);
  });

  testWidgets('#950: a poll still out when Retry is tapped does not put an older page over it', (tester) async {
    final t = _Transcript(60)..failNewest = 1;
    await show(tester, t);
    t.hold = Completer<void>();
    await show(tester, t); // the poll goes out, unanswered
    final late = t.hold!;
    t.hold = null;
    t.add(1);
    await tester.tap(find.text('Retry'));
    await tester.pump();
    await tester.pump();
    late.complete();
    await tester.pump();
    await tester.pump();
    holds(11, 61);
  });

  group('#951', () {
    Future<void> send(WidgetTester tester, String text) async {
      prompts.add(text);
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 400));
    }

    testWidgets('a prompt said before still gets its Queued bubble, until it lands', (tester) async {
      final t = _Transcript(3)..turns.add(_turn(3, text: 'continue'));
      await show(tester, t);
      await send(tester, 'continue');
      expect(find.text('Queued'), findsOneWidget);
      t.add(1);
      await show(tester, t); // something else arrived
      expect(find.text('Queued'), findsOneWidget);
      t.turns.add(_turn(9, text: 'continue'));
      await show(tester, t);
      expect(find.text('Queued'), findsNothing);
    });

    testWidgets('a turn written before the send does not answer it, even from an older page', (tester) async {
      final t = _Transcript(60)..turns[0] = _turn(0, text: 'yes');
      await show(tester, t);
      await send(tester, 'yes');
      t.add(1);
      await show(tester, t);
      expect(find.text('Queued'), findsOneWidget);
    });

    testWidgets('the same prompt sent twice: one turn answers one bubble', (tester) async {
      final t = _Transcript(3);
      await show(tester, t);
      await send(tester, 'continue');
      await send(tester, 'continue');
      expect(find.text('Queued'), findsNWidgets(2));
      t.turns.add(_turn(10, text: 'continue'));
      await show(tester, t);
      expect(find.text('Queued'), findsOneWidget);
      t.add(1);
      await show(tester, t);
      expect(find.text('Queued'), findsOneWidget, reason: 'that turn is spent');
      t.turns.add(_turn(12, text: 'continue'));
      await show(tester, t);
      expect(find.text('Queued'), findsNothing);
    });

    testWidgets('taking back one of two identical prompts leaves the other', (tester) async {
      await show(tester, _Transcript(3));
      await send(tester, 'continue');
      await send(tester, 'continue');
      retracted.add('continue');
      await tester.pump();
      await tester.pump();
      expect(find.text('Queued'), findsOneWidget);
    });

    testWidgets('a bubble does not follow into another session', (tester) async {
      final t = _Transcript(3);
      await show(tester, t);
      await send(tester, 'continue');
      await show(tester, _Transcript(3), id: 'sess-2');
      expect(find.text('Queued'), findsNothing);
    });
  });
}
