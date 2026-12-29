// #1028 - Now on the open screen: short rows on the left, the selected card in full on the right.
// Synthetic data only.
import 'dart:async';
import 'dart:convert';

import 'dart:ui' show DisplayFeature, DisplayFeatureState, DisplayFeatureType;

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/answer_sheet.dart';
import 'package:ai_terminal/screens/mission_control/home_view.dart';
import 'package:ai_terminal/screens/mission_control/now_pane.dart';
import 'package:ai_terminal/screens/mission_control/question_panel.dart';
import 'package:ai_terminal/services/mc_analyst.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/util/window_layout.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://a', bearerToken: 't');
const _sid = '11111111-2222-4333-8444-555555555555';
const _t0 = 1767225600000;

Map<String, dynamic> _wait(String n, {String? what, String kind = 'wait'}) => {
      'id': 'Alpha|s-$n|you:$n',
      'kind': kind,
      'server': 'Alpha',
      'sessionId': n == '1' ? _sid : 's-$n',
      'sessionName': 'session $n',
      'what': what ?? 'Question number $n?',
      'askedAt': _t0,
    };

Map<String, dynamic> _home(List<Map<String, dynamic>> cards, [List<Map<String, dynamic>> rows = const []]) => {
      'now': {
        'rows': rows,
        'owed': [for (final c in cards) c['id']],
        'todo': <dynamic>[],
        'rest': {'finished': 0, 'waitsTest': 0, 'notStarted': 0, 'stranded': 0, 'closedSessions': 0},
        'counts': {'owed': cards.length, 'stuck': 0},
      },
      'projects': [
        {'id': 'p', 'name': 'P', 'missions': <dynamic>[], 'cards': cards},
      ],
      'order': [for (final c in cards) c['id']],
      'rest': <dynamic>[],
      'machines': <dynamic>[],
      'generatedAt': _t0,
    };

class _Server {
  _Server(this.cards);
  List<Map<String, dynamic>> cards;
  final List<String> posts = [];
  List<Map<String, dynamic>> rows = [];

  /// Cards put off, as the server lists them until Bring back.
  final Map<String, Map<String, dynamic>> later = {};

  McFeed feed() => McFeed(
      servers: () => const [_a],
      client: (s) => ApiClient(s, httpClient: MockClient((req) async {
            if (req.method == 'POST') {
              posts.add(req.url.path);
              // A card put off leaves the server's lists (one still listed did not hold).
              if (req.url.path == '/api/mc/later') {
                final id = (jsonDecode(req.body) as Map)['cardId'];
                for (final c in cards.where((c) => c['id'] == id)) {
                  later[c['id'] as String] = c;
                }
                cards = [...cards]..removeWhere((c) => c['id'] == id);
              }
              // Done: the card leaves the server's lists.
              if (req.url.path == '/api/mc/actions/done') cards = [...cards]..removeWhere((c) => c['id'] == (jsonDecode(req.body) as Map)['cardId']);
              if (req.url.path == '/api/mc/later/cancel') {
                final back = later.remove((jsonDecode(req.body) as Map)['cardId']);
                if (back != null) cards = [...cards, back];
              }
              return http.Response('{}', 200);
            }
            final body = switch (req.url.path) {
              '/api/mc/home' => _home(cards, rows),
              '/api/mc/now' => {
                  'answerNow': cards,
                  'order': <String>[],
                  'todo': <dynamic>[],
                  'laters': [
                    for (final c in later.values) {'card': c, 'until': _t0 + 90000000, 'at': _t0}
                  ],
                  'generatedAt': _t0,
                },
              _ => null,
            };
            return body == null
                ? http.Response('{"error":"Not found"}', 404)
                : http.Response.bytes(utf8.encode(jsonEncode(body)), 200, headers: {'content-type': 'application/json'});
          })));
}

class _Analyst extends McAnalyst {
  _Analyst() : super(servers: () => const [], client: (_) => throw UnimplementedError());
}

Finder _k(String key) => find.byKey(ValueKey(key));
Finder _row(String n) => _k('mc-pick-Alpha|s-$n|you:$n');
Finder _inPane(String text) => find.descendant(of: _k('mc-now-pane'), matching: find.textContaining(text));
String _heading(WidgetTester tester) => tester
    .widgetList<Text>(find.descendant(of: find.descendant(of: _k('mc-now-pane'), matching: _k('mc-card-heading')), matching: find.byType(Text)))
    .map((t) => t.data)
    .join();

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('splitsNow: an open touch screen only', () {
    bool splits(double w, double h, TargetPlatform p) => splitsNow(window: Size(w, h), width: w, platform: p);
    expect(splits(752, 835, TargetPlatform.android), isTrue);
    expect(splits(600, 480, TargetPlatform.iOS), isTrue);
    expect(splits(360, 800, TargetPlatform.android), isFalse);
    expect(splits(840, 360, TargetPlatform.android), isFalse, reason: 'a phone on its side');
    expect(splits(1200, 800, TargetPlatform.windows), isFalse, reason: 'the desktop keeps its Now');
  });

  late _Server server;
  late McFeed feed;
  late McNowSelection selection;
  late List<String> opened;
  late List<String> sent;
  Completer<bool>? sending;
  PendingQuestion? pending;
  setUp(() {
    pending = null;
    sending = null;
    sent = [];
  });

  Future<void> pump(WidgetTester tester, List<Map<String, dynamic>> cards, {Size size = const Size(752, 835), double scale = 1}) async {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    server = _Server(cards);
    feed = server.feed();
    selection = McNowSelection();
    opened = [];
    addTearDown(feed.dispose);
    addTearDown(selection.dispose);
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      builder: (context, child) => MediaQuery(data: MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(scale)), child: child!),
      home: McQuestionScope(
        analyst: _Analyst(),
        onSend: (_, _, _) async => false,
        onAnswer: (_) {},
        lives: feed.lives,
        answerPort: McAnswerPort(
          pendingQuestion: (_) async => pending,
          answerQuestion: (_, _, _) async => false,
          send: (_, text) async {
            sent.add(text);
            return sending?.future ?? Future.value(true);
          },
          openSession: (_) {},
          lives: feed.lives,
        ),
        child: Scaffold(
          body: McHomeView(
            feed: feed,
            selection: selection,
            onAnswer: (_) {},
            onOpenSession: opened.add,
            onOpenEffort: (_) {},
            onOpenSubject: (_) {},
            onOpenLine: (_) {},
            onStartWork: (_, _) {},
            now: DateTime.fromMillisecondsSinceEpoch(_t0 + 60000),
          ),
        ),
      ),
    ));
    await feed.refresh();
    await tester.pumpAndSettle();
  }

  Future<void> read(WidgetTester tester, {bool show = false}) async {
    await feed.refresh(show: show);
    await tester.pumpAndSettle();
  }

  testWidgets('two columns: rows on the left, the first card in full on the right', (tester) async {
    await pump(tester, [_wait('1'), _wait('2')]);
    expect(_k('mc-now-pane'), findsOneWidget);
    expect(_row('1'), findsOneWidget);
    expect(_row('2'), findsOneWidget);
    expect(_heading(tester), 'Question number 1?');
    expect(_inPane('Question number 2?'), findsNothing);
    expect(tester.getSemantics(_row('1')), isNotNull);
    expect(tester.getRect(_row('1')).right, lessThanOrEqualTo(340));
    expect(tester.getRect(_k('mc-now-pane')).left, 348);
    expect(tester.getSize(_row('1')).height, greaterThanOrEqualTo(56));
    await tester.tap(_row('2'));
    await tester.pumpAndSettle();
    expect(_heading(tester), 'Question number 2?');
  });

  testWidgets('words typed on a card are its own, and stay while you switch', (tester) async {
    await pump(tester, [_wait('1'), _wait('2')]);
    final box = _k('mc-card-reply-field');
    String words() => tester.widget<TextField>(box).controller!.text;
    await tester.enterText(box, 'for one');
    await tester.tap(_row('2'));
    await tester.pumpAndSettle();
    expect(words(), '');
    await tester.enterText(box, 'for two');
    await tester.tap(_row('1'));
    await tester.pumpAndSettle();
    expect(words(), 'for one');
    expect(server.posts, isEmpty);
  });

  testWidgets('no card: one column; the first one to arrive splits and is shown', (tester) async {
    await pump(tester, []);
    expect(_k('mc-now-pane'), findsNothing);
    server.cards = [_wait('1')];
    await read(tester);
    expect(_heading(tester), 'Question number 1?');
  });

  testWidgets('a new card or another order never moves the selection, the words or the rows', (tester) async {
    await pump(tester, [_wait('1'), _wait('2')]);
    await tester.tap(_row('2'));
    await tester.pumpAndSettle();
    await tester.enterText(_k('mc-card-reply-field'), 'half');
    final before = [tester.getTopLeft(_row('1')), tester.getTopLeft(_row('2'))];
    server.cards = [_wait('3'), _wait('2'), _wait('1')];
    await read(tester);
    expect(_heading(tester), 'Question number 2?');
    expect(tester.widget<TextField>(_k('mc-card-reply-field')).controller!.text, 'half');
    expect([tester.getTopLeft(_row('1')), tester.getTopLeft(_row('2'))], before);
    expect(_row('3'), findsNothing);
    expect(_k('mc-home-latest'), findsOneWidget);
  });

  testWidgets('answered elsewhere: the pane keeps it, takes no answer, and offers the next one without moving', (tester) async {
    await pump(tester, [_wait('1'), _wait('2')]);
    await tester.enterText(_k('mc-card-reply-field'), 'mine');
    server.cards = [_wait('2')];
    await read(tester);
    final field = tester.widget<TextField>(_k('mc-card-reply-field'));
    expect(field.readOnly, isTrue);
    expect(field.controller!.text, 'mine');
    expect(find.descendant(of: _row('1'), matching: find.text('no longer asked')), findsOneWidget);
    expect(_heading(tester), 'Question number 1?');
    // Refresh drops it from the list: the pane still keeps it, and no other card jumps in.
    await read(tester, show: true);
    expect(_row('1'), findsNothing);
    expect(_heading(tester), 'Question number 1?');
    await tester.tap(_k('mc-now-next'));
    await tester.pumpAndSettle();
    expect(_heading(tester), 'Question number 2?');
  });

  testWidgets('the question changed under the card: the new one shows with an empty box', (tester) async {
    await pump(tester, [_wait('1')]);
    await tester.enterText(_k('mc-card-reply-field'), 'old words');
    server.cards = [_wait('1', what: 'Something else?')..['id'] = 'Alpha|s-1|you:other'];
    await read(tester);
    expect(_heading(tester), 'Something else?');
    expect(tester.widget<TextField>(_k('mc-card-reply-field')).controller!.text, '');
    expect(find.descendant(of: _k('mc-now-pane'), matching: _k('mc-card-old')), findsOneWidget);
  });

  testWidgets('the same question under a new id keeps the words', (tester) async {
    await pump(tester, [_wait('1')]);
    await tester.enterText(_k('mc-card-reply-field'), 'kept');
    server.cards = [_wait('1')..['id'] = 'Alpha|s-1|you:again'];
    await read(tester);
    expect(tester.widget<TextField>(_k('mc-card-reply-field')).controller!.text, 'kept');
    await read(tester, show: true);
    expect(tester.widget<TextField>(_k('mc-card-reply-field')).controller!.text, 'kept');
  });

  testWidgets('Later: the row keeps its height and says so, Next is offered, and nothing else is left after it', (tester) async {
    await pump(tester, [_wait('1'), _wait('2')]);
    final high = tester.getSize(_row('1')).height;
    Future<void> later() async {
      await tester.tap(find.descendant(of: _k('mc-now-pane'), matching: _k('mc-card-later')));
      await tester.pumpAndSettle();
      await tester.tap(_k('mc-later-1'));
      await tester.pumpAndSettle();
    }

    await later();
    expect(find.descendant(of: _row('1'), matching: find.text('Later: hidden for an hour')), findsOneWidget);
    expect(tester.getSize(_row('1')).height, high);
    expect(_inPane('Question number 2?'), findsOneWidget, reason: 'named on the Next button');
    await tester.tap(_k('mc-now-next'));
    await tester.pumpAndSettle();
    await later();
    expect(_k('mc-now-none'), findsOneWidget);
    expect(_k('mc-now-pane'), findsOneWidget);
  });

  testWidgets('a permission card: no approve and no option in the pane, only Open session', (tester) async {
    await pump(tester, [_wait('1', kind: 'permission', what: 'Allow the command?')]);
    expect(find.descendant(of: _k('mc-now-pane'), matching: _k('mc-card-elsewhere')), findsOneWidget);
    expect(_k('mc-card-reply-field'), findsNothing);
    expect(find.text('Approve'), findsNothing);
    await tester.tap(find.descendant(of: _k('mc-now-pane'), matching: _k('mc-card-open')));
    expect(opened, [_sid]);
    expect(server.posts, isEmpty);
  });

  testWidgets('a search that hides the selected row leaves the pane as it is', (tester) async {
    await pump(tester, [_wait('1'), _wait('2')]);
    await tester.tap(_k('mc-home-search-toggle'));
    await tester.pumpAndSettle();
    await tester.enterText(_k('mc-home-search'), 'number 2');
    await tester.pumpAndSettle();
    expect(_row('1'), findsNothing);
    expect(_heading(tester), 'Question number 1?');
  });

  testWidgets('the list closes on a tap, Back opens it again, and its place is kept', (tester) async {
    await pump(tester, [for (var i = 1; i <= 20; i++) _wait('$i')]);
    await tester.drag(_k('mc-home-list'), const Offset(0, -300));
    await tester.pumpAndSettle();
    final at = tester.getTopLeft(_row('8'));
    await tester.tap(_k('mc-now-list-toggle'));
    await tester.pumpAndSettle();
    expect(_row('8'), findsNothing, reason: 'off stage');
    expect(tester.getRect(_k('mc-now-pane')).left, 0);
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(tester.getTopLeft(_row('8')), at);
  });

  testWidgets('a half-open crease takes the divider', (tester) async {
    tester.view.displayFeatures = const [
      DisplayFeature(
          bounds: Rect.fromLTWH(376, 0, 0, 835), type: DisplayFeatureType.fold, state: DisplayFeatureState.postureHalfOpened),
    ];
    addTearDown(tester.view.resetDisplayFeatures);
    await pump(tester, [_wait('1')]);
    expect(tester.getRect(_k('mc-now-pane')).left, 380);
  });

  testWidgets('a card renamed while its answer travels takes no second one', (tester) async {
    await pump(tester, [_wait('1')]);
    sending = Completer<bool>();
    await tester.enterText(_k('mc-card-reply-field'), 'go on');
    await tester.pump();
    await tester.tap(_k('mc-card-reply-send'));
    await tester.pump();
    server.cards = [_wait('1')..['id'] = 'Alpha|s-1|you:again'];
    await feed.refresh();
    await tester.pumpAndSettle();
    expect(find.descendant(of: _k('mc-now-pane'), matching: _k('mc-card-answering')), findsOneWidget);
    expect(_k('mc-card-reply-send'), findsNothing);
    sending!.complete(true);
    await tester.pumpAndSettle();
    expect(sent, ['go on']);
  });

  testWidgets('a work row in the narrow list with large text does not overflow', (tester) async {
    await pump(tester, [_wait('1')], size: const Size(600, 480), scale: 2);
    server.rows = [
      {
        'key': 'acme/widgets#41',
        'ref': '#41',
        'title': 'Login loops after a token refresh',
        'doing': 'Waiting for the fix choice',
        'stage': 'fixing',
        'session': {'id': 's-9', 'name': 'Session nine', 'server': 'Alpha', 'status': 'idle', 'waitOn': 'you'},
        'pill': 'you',
      },
    ];
    await read(tester, show: true);
    final row = _k('mc-home-row-acme/widgets#41', );
    await tester.scrollUntilVisible(row, 120, scrollable: find.byType(Scrollable).first);
    await tester.pumpAndSettle();
    expect(row, findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('large text, Hebrew and the smallest split window: no overflow, Send reachable', (tester) async {
    for (final size in const [Size(752, 835), Size(600, 480)]) {
      await pump(tester, [_wait('1', what: 'האם להמשיך עם הענף הזה ולדחוף אותו עכשיו לשרת?'), _wait('2')], size: size, scale: 2);
      expect(tester.takeException(), isNull, reason: '$size');
      final send = _k('mc-card-reply-send');
      await tester.ensureVisible(send);
      await tester.pumpAndSettle();
      expect(send.hitTestable(), findsOneWidget, reason: '$size');
      expect(tester.takeException(), isNull, reason: '$size');
      await tester.pumpWidget(const SizedBox());
    }
  });

  testWidgets('picks and the open tab are the card\'s own, and stay while you switch', (tester) async {
    pending = PendingQuestion(toolUseId: 'tu-1', questions: [
      for (final (header, question, options) in const [
        ('Color', 'Pick a color', ['Red', 'Blue']),
        ('Size', 'How big?', ['Small', 'Large']),
      ])
        PendingQuestionItem(
            header: header,
            question: question,
            multiSelect: false,
            hasPreview: false,
            options: [for (final o in options) QuestionOption(label: o)]),
    ]);
    await pump(tester, [_wait('1', kind: 'question'), _wait('2', kind: 'question')]);
    Future<void> tap(Finder f) async {
      await tester.ensureVisible(f);
      await tester.pumpAndSettle();
      await tester.tap(f);
      await tester.pumpAndSettle();
    }

    await tap(_inPane('Blue'));
    await tap(_inPane('Size'));
    await tap(_row('2'));
    expect(_inPane('Pick a color'), findsOneWidget, reason: 'the other card starts on its first tab');
    expect(_inPane('Color ✓'), findsNothing, reason: 'and with nothing picked');
    await tap(_row('1'));
    expect(_inPane('How big?'), findsOneWidget, reason: 'the open tab');
    expect(_inPane('Color ✓'), findsOneWidget, reason: 'the pick');
    expect(server.posts, isEmpty);
  });

  testWidgets('an action card in the pane: Done and Not now there, and the row says Done', (tester) async {
    await pump(tester, [
      _wait('1', kind: 'action', what: 'Plug the cable in')..['action'] = {'steps': ['Open the box'], 'where': 'at the rack'},
      _wait('2'),
    ]);
    expect(find.descendant(of: _k('mc-now-pane'), matching: _k('mc-action-later')), findsOneWidget);
    final high = tester.getSize(_row('1')).height;
    await tester.tap(find.descendant(of: _k('mc-now-pane'), matching: _k('mc-action-done')));
    await tester.pumpAndSettle();
    expect(server.posts, ['/api/mc/actions/done']);
    expect(find.descendant(of: _row('1'), matching: find.textContaining('Done')), findsOneWidget);
    expect(tester.getSize(_row('1')).height, high);
    expect(_heading(tester), isNot('Question number 2?'), reason: 'nothing moved by itself');
    expect(_k('mc-now-next'), findsOneWidget);
  });

  testWidgets('Later, then Bring back: the card is open in the pane again', (tester) async {
    await pump(tester, [_wait('1'), _wait('2')]);
    await read(tester);
    await tester.tap(find.descendant(of: _k('mc-now-pane'), matching: _k('mc-card-later')));
    await tester.pumpAndSettle();
    await tester.tap(_k('mc-later-1'));
    await tester.pumpAndSettle();
    expect(_k('mc-card-reply-field'), findsNothing);
    await tester.tap(find.descendant(of: _k('mc-now-pane'), matching: find.textContaining('Later')).first);
    await tester.pumpAndSettle();
    await tester.tap(_k('mc-put-off-bring-back'));
    await tester.pumpAndSettle();
    expect(server.posts, ['/api/mc/later', '/api/mc/later/cancel']);
    expect(_k('mc-card-reply-field'), findsOneWidget);
    expect(_k('mc-now-next'), findsNothing);
    await tester.pump(const Duration(seconds: 5));
  });

  testWidgets('Back closes what is over the pane first, then opens a closed list', (tester) async {
    await pump(tester, [_wait('1')]);
    await tester.tap(_k('mc-now-list-toggle'));
    await tester.pumpAndSettle();
    unawaited(showDialog<void>(context: tester.element(_k('mc-now-pane')), builder: (_) => const AlertDialog(title: Text('over'))));
    await tester.pumpAndSettle();
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(find.text('over'), findsNothing);
    expect(_row('1'), findsNothing, reason: 'the list is still closed');
    await tester.binding.handlePopRoute();
    await tester.pumpAndSettle();
    expect(_row('1'), findsOneWidget);
  });

  testWidgets('a desktop window keeps the one-column Now', (tester) async {
    await pump(tester, [_wait('1')], size: const Size(1200, 900));
    expect(_k('mc-now-pane'), findsNothing);
    expect(_row('1'), findsNothing);
  }, variant: TargetPlatformVariant.only(TargetPlatform.windows));
}
