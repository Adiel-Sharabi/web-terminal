// #1028 - a fold and an unfold on Mission Control's Now: the card a person is on moves between its sheet and
// the pane beside the list, with what they typed or picked, and nothing is sent by it. A real window change
// (the metrics), the real home; only the writer of answers is a fake, so what went out is counted.
import 'dart:async';
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_ask_models.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/mc_home.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/mc_focus.dart';
import 'package:ai_terminal/services/mc_pick_sender.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/question_drafts.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _closed = Size(360, 840);
const _open = Size(752, 835);
const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://a', bearerToken: 't');
const _t0 = 1767225600000;

Map<String, dynamic> _card(String n, {String kind = 'wait'}) => {
      'id': 'Alpha|s-$n|you:$n',
      'kind': kind,
      'server': 'Alpha',
      'sessionId': 's-$n',
      'sessionName': 'session $n',
      'what': 'Question number $n?',
      if (kind == 'decision')
        'decision': {
          'question': 'Question number $n?',
          'options': [
            {'label': 'Left'},
            {'label': 'Right'},
          ],
        },
      'askedAt': _t0,
    };

Map<String, dynamic> _home(List<Map<String, dynamic>> cards) => {
      'now': {
        'rows': <dynamic>[],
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

/// Every answer that would have been typed into a session.
class _Picks implements McPickSender {
  final sent = <String>[];
  Completer<bool>? gate;

  /// The options of the question a session's screen shows.
  List<Map<String, dynamic>> options = const [
    {'label': 'First'},
    {'label': 'Second'},
  ];

  Future<bool> _out(String what) {
    sent.add(what);
    return gate?.future ?? Future<bool>.value(true);
  }

  @override
  Future<PendingQuestion?> pendingQuestion(McCard card) async => PendingQuestion.fromJson({
        'pending': true,
        'question': {
        'toolUseId': 'tu-1',
        'questions': [
          {
            'header': 'Pick',
            'question': 'Which one?',
            'multiSelect': false,
            'hasPreview': options.any((o) => o['preview'] != null),
            'options': options,
          },
        ],
        },
      });

  @override
  Future<bool> answerQuestion(McCard card, PendingQuestion shown, List<AnswerFrame> frames) => _out('${card.id} keys');

  @override
  Future<bool> send(McCard card, String text, {McQuestionAsk? shown}) => _out('${card.id} $text');

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

Finder _k(String key) => find.byKey(ValueKey(key));
final _pane = _k('mc-now-pane');
final _sheet = _k('mc-answer-sheet');
String _paneHeading(WidgetTester tester) => tester
    .widgetList<Text>(find.descendant(of: find.descendant(of: _pane, matching: _k('mc-card-heading')), matching: find.byType(Text)))
    .map((t) => t.data)
    .join();
String _words(WidgetTester tester, String key) => tester.widget<TextField>(_k(key)).controller!.text;

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  late _Picks picks;
  late McFeed feed;
  late McFocus focus;

  /// Every POST the app made, in order.
  late List<String> posts;

  Future<void> pump(WidgetTester tester, List<Map<String, dynamic>> cards,
      {Size size = _closed,
      List<Map<String, dynamic>> proposals = const [],
      List<Map<String, dynamic>> cases = const []}) async {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    picks = _Picks();
    focus = McFocus();
    posts = [];
    ApiClient client(ServerConfig s) => ApiClient(s, httpClient: MockClient((req) async {
          if (req.method == 'POST') {
            posts.add(req.url.path);
            return http.Response('{"ok":true}', 200);
          }
          final body = switch (req.url.path) {
            '/api/supervisor/state' when proposals.isNotEmpty || cases.isNotEmpty => {
                'role': 'authority',
                'enabled': true,
                'now': _t0,
                'cards': proposals,
                'cases': cases,
              },
            '/api/mc/home' => _home(cards),
            '/api/mc/now' => {'answerNow': cards, 'order': <String>[], 'todo': <dynamic>[], 'generatedAt': _t0},
            _ => null,
          };
          return body == null
              ? http.Response('{"error":"Not found"}', 404)
              : http.Response.bytes(utf8.encode(jsonEncode(body)), 200, headers: {'content-type': 'application/json'});
        }));
    feed = McFeed(servers: () => const [_a], client: client);
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: MissionControlHome(
        feed: feed,
        servers: () => const [_a],
        clientFactory: client,
        repository: SessionRepository.forTest(store: ServerStore.forTest()),
        picks: picks,
        focus: focus,
      ),
    ));
    await feed.refresh();
    await tester.pumpAndSettle();
  }

  Future<void> shape(WidgetTester tester, Size size) async {
    tester.view.physicalSize = size;
    await tester.pumpAndSettle();
  }

  Future<void> end(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox());
    await tester.pump(const Duration(seconds: 30));
    feed.dispose();
  }

  /// The second card's sheet, so the pane's default pick (the first) cannot pass for it.
  Future<void> openSheet(WidgetTester tester) async {
    final box = _k('mc-home-cardbox-Alpha|s-2|you:2');
    var answer = find.descendant(of: box, matching: _k('mc-card-answer'));
    if (answer.evaluate().isEmpty) {
      final more = find.descendant(of: box, matching: _k('mc-card-more'));
      await tester.ensureVisible(more);
      await tester.pumpAndSettle();
      await tester.tap(more);
      await tester.pumpAndSettle();
      answer = _k('mc-card-answer').last;
    } else {
      await tester.ensureVisible(answer);
      await tester.pumpAndSettle();
    }
    await tester.tap(answer);
    await tester.pumpAndSettle();
  }

  testWidgets('words typed on the sheet: in the pane after an unfold, on the sheet again after a fold', (tester) async {
    await pump(tester, [_card('1'), _card('2')]);
    await openSheet(tester);
    await tester.enterText(_k('mc-answer-text'), 'half a reply');
    await shape(tester, _open);
    expect(_sheet, findsNothing);
    expect(_paneHeading(tester), 'Question number 2?');
    expect(_words(tester, 'mc-card-reply-field'), 'half a reply');
    await shape(tester, _closed);
    expect(_sheet, findsOneWidget);
    expect(_words(tester, 'mc-answer-text'), 'half a reply');
    await shape(tester, _open);
    expect(_sheet, findsNothing);
    expect(picks.sent, isEmpty);
    await end(tester);
  });

  testWidgets('a pick on the question sheet is kept through an unfold and a fold', (tester) async {
    await pump(tester, [_card('1'), _card('2', kind: 'question')]);
    await openSheet(tester);
    await tester.tap(find.descendant(of: _sheet, matching: find.text('Second')));
    await tester.pumpAndSettle();
    await shape(tester, _open);
    expect(_sheet, findsNothing);
    await shape(tester, _closed);
    expect(_sheet, findsOneWidget);
    final send = find.descendant(of: _sheet, matching: find.text('Send answer'));
    expect(send, findsOneWidget, reason: 'the pick is still made');
    expect(picks.sent, isEmpty);
    await end(tester);
  });

  testWidgets('a send in flight on the sheet, then an unfold: one send, the pane says it is going', (tester) async {
    await pump(tester, [_card('1'), _card('2')]);
    picks.gate = Completer<bool>();
    await openSheet(tester);
    await tester.enterText(_k('mc-answer-text'), 'go on');
    await tester.tap(_k('mc-answer-send'));
    await tester.pump();
    tester.view.physicalSize = _open;
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    expect(_sheet, findsNothing);
    expect(find.descendant(of: _pane, matching: find.textContaining('Sending')), findsWidgets);
    expect(find.descendant(of: _pane, matching: _k('mc-card-reply-send')), findsNothing);
    picks.gate!.complete(true);
    await tester.pumpAndSettle();
    expect(picks.sent, ['Alpha|s-2|you:2 go on']);
    expect(find.byType(MissionControlHome), findsOneWidget, reason: 'the sheet that is gone popped nothing');
    await end(tester);
  });

  testWidgets('refused after the unfold: the card is open in the pane with the words back', (tester) async {
    await pump(tester, [_card('1'), _card('2')]);
    picks.gate = Completer<bool>();
    await openSheet(tester);
    await tester.enterText(_k('mc-answer-text'), 'go on');
    await tester.tap(_k('mc-answer-send'));
    await tester.pump();
    tester.view.physicalSize = _open;
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    picks.gate!.complete(false);
    await tester.pumpAndSettle();
    expect(_words(tester, 'mc-card-reply-field'), 'go on');
    expect(picks.sent, hasLength(1));
    await end(tester);
  });

  testWidgets('a send from the pane, then a fold: no sheet opens and no second send', (tester) async {
    await pump(tester, [_card('1'), _card('2')], size: _open);
    picks.gate = Completer<bool>();
    await tester.enterText(_k('mc-card-reply-field'), 'from the pane');
    await tester.pump();
    await tester.tap(_k('mc-card-reply-send'));
    await tester.pump();
    expect(picks.sent, hasLength(1), reason: 'on its way before the fold');
    tester.view.physicalSize = _closed;
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    expect(_sheet, findsNothing);
    picks.gate!.complete(true);
    await tester.pumpAndSettle();
    expect(picks.sent, ['Alpha|s-1|you:1 from the pane']);
    await end(tester);
  });

  testWidgets('refused after a send from the pane and a fold: the card is open again with the words', (tester) async {
    await pump(tester, [_card('1'), _card('2')], size: _open);
    picks.gate = Completer<bool>();
    await tester.enterText(_k('mc-card-reply-field'), 'from the pane');
    await tester.pump();
    await tester.tap(_k('mc-card-reply-send'));
    await tester.pump();
    tester.view.physicalSize = _closed;
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
    picks.gate!.complete(false);
    await tester.pumpAndSettle();
    expect(_k('mc-card-answering'), findsNothing);
    await shape(tester, _open);
    expect(_words(tester, 'mc-card-reply-field'), 'from the pane');
    expect(picks.sent, hasLength(1));
    await end(tester);
  });

  testWidgets('a case asked again under the same id: the box starts empty', (tester) async {
    Map<String, dynamic> asks(String q) => {
          'id': 'c1',
          'rule': 'R2',
          'sessionId': 's-2',
          'server': 'Alpha',
          'name': 'Docs',
          'line': 'idle for two hours',
          'openedAt': _t0 - 7200000,
          'escalated': {'question': q, 'at': _t0 - 120000, 'auto': false},
          'resolvedAt': null,
          'laterUntil': null,
          'owner': {'kind': 'question', 'title': 'The supervisor asks', 'ask': q, 'whyYou': 'It asks you.', 'checking': false},
        };
    final cases = [asks('Merge to main?')];
    await pump(tester, [], size: _open, cases: cases);
    await tester.enterText(_k('sup-reply'), 'yes, do it');
    await tester.pump();
    cases[0] = asks('Delete the branch?');
    await feed.refresh(show: true);
    await tester.pumpAndSettle();
    expect(find.descendant(of: _pane, matching: find.textContaining('Delete the branch?')), findsWidgets);
    expect(_words(tester, 'sup-reply'), '');
    expect(posts.where((p) => p.startsWith('/api/supervisor/')), isEmpty);
    await end(tester);
  });

  testWidgets('an Undo window runs across a fold: taken back nothing is sent', (tester) async {
    await pump(tester, [_card('1', kind: 'decision')], size: _open);
    await tester.tap(find.descendant(of: _pane, matching: find.text('Left')).first);
    await tester.pump();
    tester.view.physicalSize = _closed;
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 500));
    await tester.tap(find.text('Take it back'));
    await tester.pumpAndSettle();
    await tester.pump(const Duration(seconds: 30));
    expect(picks.sent, isEmpty);
    await end(tester);
  });

  testWidgets('an Undo window runs across a fold: left alone it sends once', (tester) async {
    await pump(tester, [_card('1', kind: 'decision')], size: _open);
    await tester.tap(find.descendant(of: _pane, matching: find.text('Left')).first);
    await tester.pump();
    await shape(tester, _closed);
    await tester.pump(const Duration(seconds: 30));
    await tester.pumpAndSettle();
    expect(picks.sent, ['Alpha|s-1|you:1 Left']);
    await end(tester);
  });

  testWidgets('a fold with a chosen card and nothing typed opens it in the list; an unchosen one does nothing', (tester) async {
    await pump(tester, [_card('1'), _card('2', kind: 'decision'), _card('3', kind: 'permission')], size: _open);
    await shape(tester, _closed);
    expect(find.text('Show less'), findsNothing, reason: 'the card picked for the person is left as it was');
    await shape(tester, _open);
    await tester.tap(_k('mc-pick-Alpha|s-2|you:2'));
    await tester.pumpAndSettle();
    await shape(tester, _closed);
    expect(_sheet, findsNothing);
    expect(find.descendant(of: _k('mc-home-cardbox-Alpha|s-2|you:2'), matching: find.text('Show less')), findsOneWidget);
    await tester.pump(const Duration(seconds: 10));
    expect(picks.sent, isEmpty);
    await end(tester);
  });

  testWidgets('a permission card selected: a fold opens no sheet and writes nothing', (tester) async {
    await pump(tester, [_card('1'), _card('2', kind: 'permission')], size: _open);
    await tester.tap(_k('mc-pick-Alpha|s-2|you:2'));
    await tester.pumpAndSettle();
    await shape(tester, _closed);
    expect(_sheet, findsNothing);
    await shape(tester, _open);
    expect(_paneHeading(tester), 'Question number 2?');
    expect(picks.sent, isEmpty);
    await end(tester);
  });

  testWidgets('a card opened with Show all is the one an unfold shows', (tester) async {
    await pump(tester, [_card('1'), _card('2', kind: 'decision')]);
    final more = find.descendant(of: _k('mc-home-cardbox-Alpha|s-2|you:2'), matching: _k('mc-card-expand'));
    await tester.ensureVisible(more);
    await tester.pumpAndSettle();
    await tester.tap(more);
    await tester.pumpAndSettle();
    await shape(tester, _open);
    expect(_paneHeading(tester), 'Question number 2?');
    await end(tester);
  });

  testWidgets("a card's full-screen context becomes the pane's card", (tester) async {
    await pump(tester, [_card('1'), _card('2')]);
    final heading = find.descendant(of: _k('mc-home-cardbox-Alpha|s-2|you:2'), matching: find.textContaining('Question number 2?'));
    await tester.ensureVisible(heading.first);
    await tester.pumpAndSettle();
    await tester.tap(heading.first);
    await tester.pumpAndSettle();
    expect(_k('mc-ctx-sheet'), findsOneWidget);
    await shape(tester, _open);
    expect(_k('mc-ctx-sheet'), findsNothing);
    expect(_paneHeading(tester), 'Question number 2?');
    await end(tester);
  });

  testWidgets('words typed in the pane on the card picked for the person: a fold opens its sheet', (tester) async {
    await pump(tester, [_card('1'), _card('2')], size: _open);
    await tester.enterText(_k('mc-card-reply-field'), 'typed unasked');
    await shape(tester, _closed);
    expect(_sheet, findsOneWidget);
    expect(_words(tester, 'mc-answer-text'), 'typed unasked');
    expect(picks.sent, isEmpty);
    await end(tester);
  });

  testWidgets("a supervisor's request: approved only by a tap, never by a fold or an unfold", (tester) async {
    await pump(tester, [], size: _open, proposals: [
      {
        'id': 'k1',
        'cls': 'wake',
        'sessionId': 's-9',
        'server': 'Alpha',
        'name': 'Build',
        'text': 'CI is green now',
        'why': 'Waking is set to ask first.',
        'at': _t0 - 60000,
        'title': 'Wake it with a fact',
        'does': 'Approve types the message into the session.',
      },
    ]);
    expect(find.descendant(of: _pane, matching: _k('sup-approve')), findsOneWidget);
    await tester.tap(_k('mc-pick-sup-card:k1'));
    await tester.pumpAndSettle();
    await shape(tester, _closed);
    await shape(tester, _open);
    await tester.pump(const Duration(seconds: 30));
    expect(posts.where((p) => p.startsWith('/api/supervisor/')), isEmpty);
    await tester.tap(find.descendant(of: _pane, matching: _k('sup-approve')));
    await tester.pump(const Duration(seconds: 30));
    await tester.pumpAndSettle();
    expect(posts.where((p) => p.startsWith('/api/supervisor/')), ['/api/supervisor/cards/k1']);
    await end(tester);
  });

  testWidgets('the keyboard up: still two columns, and the box being typed in stays in view', (tester) async {
    await pump(tester, [_card('1')..['what'] = 'A long question that goes on. ' * 30, _card('2')], size: _open);
    final box = _k('mc-card-reply-field');
    await tester.ensureVisible(box);
    await tester.pumpAndSettle();
    await tester.tap(box);
    await tester.pumpAndSettle();
    tester.view.viewInsets = const FakeViewPadding(bottom: 400);
    await tester.pumpAndSettle();
    expect(_pane, findsOneWidget);
    expect(_k('mc-pick-Alpha|s-2|you:2'), findsOneWidget);
    expect(tester.getRect(box).bottom, lessThanOrEqualTo(_open.height - 400));
    expect(tester.takeException(), isNull);
    await end(tester);
  });

  testWidgets('the list closed: two previews compare in the pane; a fold and an unfold open it again', (tester) async {
    await pump(tester, [_card('1', kind: 'question')], size: _open);
    picks.options = const [
      {'label': 'First', 'preview': 'one two'},
      {'label': 'Second', 'preview': 'three four'},
    ];
    await shape(tester, _closed);
    await shape(tester, _open);
    // Read again, now with previews.
    await tester.tap(_k('mc-nav-resources'));
    await tester.pumpAndSettle();
    await tester.tap(_k('mc-nav-now'));
    await tester.pumpAndSettle();
    expect(_k('option-compare'), findsNothing, reason: 'too narrow beside the list');
    await tester.tap(_k('mc-now-list-toggle'));
    await tester.pumpAndSettle();
    expect(_k('option-compare'), findsOneWidget);
    await shape(tester, _closed);
    await shape(tester, _open);
    expect(_k('mc-pick-Alpha|s-1|you:1'), findsOneWidget, reason: 'every unfold starts with the list open');
    await end(tester);
  });

  testWidgets('a tablet with the side rail: two columns beside it', (tester) async {
    await pump(tester, [_card('1'), _card('2')], size: const Size(1280, 800));
    final rail = tester.getRect(_k('mc-rail'));
    expect(tester.getRect(_k('mc-pick-Alpha|s-1|you:1')).left, greaterThanOrEqualTo(rail.right));
    expect(tester.getRect(_pane).left, greaterThan(tester.getRect(_k('mc-pick-Alpha|s-1|you:1')).right));
    expect(tester.getRect(_pane).right, lessThanOrEqualTo(1280));
    expect(tester.takeException(), isNull);
    await end(tester);
  });

  testWidgets('a notification tap while typing on another card: its card is shown, the words are kept', (tester) async {
    await pump(tester, [_card('1'), _card('2')], size: _open);
    await tester.tap(_k('mc-pick-Alpha|s-2|you:2'));
    await tester.pumpAndSettle();
    await tester.enterText(_k('mc-card-reply-field'), 'for two');
    focus.request('s-1');
    await tester.pumpAndSettle();
    expect(_paneHeading(tester), 'Question number 1?');
    expect(_words(tester, 'mc-card-reply-field'), '');
    await tester.tap(_k('mc-pick-Alpha|s-2|you:2'));
    await tester.pumpAndSettle();
    expect(_words(tester, 'mc-card-reply-field'), 'for two');
    await end(tester);
  });

  testWidgets('away to another tab and back: the same card and words', (tester) async {
    await pump(tester, [_card('1'), _card('2')], size: _open);
    await tester.tap(_k('mc-pick-Alpha|s-2|you:2'));
    await tester.pumpAndSettle();
    await tester.enterText(_k('mc-card-reply-field'), 'for two');
    await tester.tap(_k('mc-nav-resources'));
    await tester.pumpAndSettle();
    await tester.tap(_k('mc-nav-now'));
    await tester.pumpAndSettle();
    expect(_paneHeading(tester), 'Question number 2?');
    expect(_words(tester, 'mc-card-reply-field'), 'for two');
    await end(tester);
  });

  testWidgets('a card dealt with is not what Now opens on again', (tester) async {
    await pump(tester, [_card('1'), _card('2')], size: _open);
    await tester.tap(_k('mc-pick-Alpha|s-2|you:2'));
    await tester.pumpAndSettle();
    await tester.enterText(_k('mc-card-reply-field'), 'done with it');
    await tester.pump();
    await tester.tap(_k('mc-card-reply-send'));
    await tester.pumpAndSettle();
    expect(find.descendant(of: _pane, matching: find.textContaining('Answered: done with it')), findsOneWidget, reason: 'it stays until the person moves');
    await tester.tap(_k('mc-nav-resources'));
    await tester.pumpAndSettle();
    await tester.tap(_k('mc-nav-now'));
    await tester.pumpAndSettle();
    expect(_paneHeading(tester), 'Question number 1?');
    await end(tester);
  });

  testWidgets('a dialog over the sheet stays; the card moves when it closes', (tester) async {
    await pump(tester, [_card('1'), _card('2')]);
    await openSheet(tester);
    unawaited(showDialog<void>(context: tester.element(_sheet), builder: (_) => const AlertDialog(title: Text('over'))));
    await tester.pumpAndSettle();
    await shape(tester, _open);
    expect(find.text('over'), findsOneWidget);
    expect(_sheet, findsOneWidget);
    Navigator.of(tester.element(find.text('over'))).pop();
    await tester.pumpAndSettle();
    expect(_sheet, findsNothing);
    expect(_paneHeading(tester), 'Question number 2?');
    await end(tester);
  });
}
