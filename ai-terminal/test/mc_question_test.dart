// #510 - a question card's panel in the app: the wire shapes, the Analyst client finding
// Mission Control's server for the question routes, the panel (three levels, a follow-up
// answered under its option, suggestions sent only after a confirm, Compare), and the pick
// sender, which uses the existing answer path: an AskUserQuestion's `Other` row through
// buildAnswerFrames, refused for a side-by-side question. Synthetic data only.
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_ask_models.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/question_panel.dart';
import 'package:ai_terminal/services/mc_analyst.dart';
import 'package:ai_terminal/services/mc_pick_sender.dart';
import 'package:ai_terminal/services/needs_you_actions.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/question_overlay.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');
const _b = ServerConfig(name: 'Beta', baseUrl: 'https://beta.test', bearerToken: 'tb');
const _card = McCard(id: 'Alpha|s1|decision:5', kind: 'decision', server: 'Alpha', sessionId: 's1', sessionName: 'fixer', ref: 'acme/web#7', title: 'Fix login');

Map<String, dynamic> _ctxJson(String level, {bool canSuggest = true}) => {
      'level': level,
      'text': 'x',
      'sections': [
        {'title': 'The ask', 'body': 'Which fix?\n1. Patch\n2. Rewrite (recommended)'},
        {'title': 'Recommendation', 'body': 'Option 2: Rewrite'},
        if (level != 'ask') {'title': 'What the session did', 'body': 'Read the form code'},
        {'title': 'bad'},
      ],
      'sources': [
        {'id': 'S1', 'kind': 'session', 'label': 'fixer', 'sessionId': 's1'},
      ],
      'ask': {
        'kind': 'decision',
        'questions': [
          {'text': 'Which fix?'},
        ],
        'options': [
          {'index': 0, 'question': 0, 'label': 'Patch', 'detail': 'quick', 'recommended': false},
          {'index': 1, 'question': 0, 'label': 'Rewrite', 'detail': 'a day', 'recommended': true},
          {'label': 'no index'},
        ],
        'recommended': 1,
        'canSuggest': canSuggest,
      },
      'cardId': _card.id,
      'generatedAt': 1,
    };

class _FakeAnalyst extends McAnalyst {
  _FakeAnalyst({this.canSuggest = true}) : super(servers: () => const [_a], client: ApiClient.new);
  final bool canSuggest;
  final levels = <String>[];
  final followups = <(int?, String)>[];
  int suggests = 0;

  @override
  Future<McQuestionContext> questionContext(String cardId, String level) async {
    levels.add(level);
    return McQuestionContext.fromJson(_ctxJson(level, canSuggest: canSuggest));
  }

  @override
  Future<McAnswer> followup(String cardId, int? option, String question) async {
    followups.add((option, question));
    return McAnswer(answer: 'About ${option == null ? 'it' : 'option ${option + 1}'}: about a day.');
  }

  @override
  Future<McSuggestions> suggest(String cardId) async {
    suggests++;
    return McSuggestions(options: const [McSuggestion('Split it in two', 'two PRs'), McSuggestion('Ask the owner')], canSend: canSuggest);
  }
}

Widget _app(Widget child) => MaterialApp(theme: AppTheme.dark, home: child);

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  group('wire', () {
    test('a context parses; a section or option without its fields is dropped', () {
      final c = McQuestionContext.fromJson(_ctxJson('context'));
      expect(c.level, 'context');
      expect(c.sections.map((s) => s.title), ['The ask', 'Recommendation', 'What the session did']);
      expect(c.ask.options.map((o) => o.label), ['Patch', 'Rewrite']);
      expect(c.ask.recommended, 1);
      expect(c.ask.canSuggest, isTrue);
      expect(c.sources.single.id, 'S1');
      final s = McSuggestions.fromJson({
        'options': [
          {'label': 'A', 'consequence': 'does A'},
          {'label': ' '},
          {'consequence': 'no label'},
          {'label': 'B'},
        ],
        'canSend': true,
      });
      expect(s.options.map((o) => o.label), ['A', 'B']);
      expect(s.options.first.consequence, 'does A');
      expect(s.canSend, isTrue);
    });

    test('the question routes go to the authority a 409 names, with the card id encoded', () async {
      final asked = <String>[];
      ApiClient client(ServerConfig sv) => ApiClient(sv, httpClient: MockClient((req) async {
            asked.add('${req.url.host} ${req.method} ${req.url.path}${req.url.query.isEmpty ? '' : '?${req.url.query}'}');
            if (req.url.host == 'alpha.test') {
              return http.Response(jsonEncode({'role': 'peer', 'authority': {'name': 'Beta', 'url': 'https://beta.test'}}), 409);
            }
            if (req.url.path.endsWith('/context')) return http.Response(jsonEncode(_ctxJson('everything')), 200);
            if (req.url.path.endsWith('/followup')) {
              expect(jsonDecode(req.body), {'option': 1, 'question': 'how long?'});
              return http.Response(jsonEncode({'answer': 'a day', 'sources': [], 'option': 1}), 200);
            }
            if (req.url.path.endsWith('/suggest')) return http.Response(jsonEncode({'status': 'failed', 'reason': 'timeout'}), 502);
            return http.Response('', 404);
          }));
      final an = McAnalyst(servers: () => const [_a, _b], client: client);
      final c = await an.questionContext(_card.id, 'everything');
      expect(c.level, 'everything');
      expect(asked.last, 'beta.test GET /api/mc/questions/Alpha%7Cs1%7Cdecision%3A5/context?level=everything');
      expect((await an.followup(_card.id, 1, 'how long?')).answer, 'a day');
      await expectLater(an.suggest(_card.id), throwsA(isA<ApiException>().having((e) => e.message, 'message', contains('took too long'))));
    });

    test('#661 a card is gone only on the server\'s 404; a read that failed is not "gone"', () async {
      var reply = http.Response(jsonEncode({'error': 'that card no longer waits on you'}), 404);
      final an = McAnalyst(servers: () => const [_a], client: (sv) => ApiClient(sv, httpClient: MockClient((req) async => reply)));
      expect(await an.currentAsk(_card.id), isNull);
      reply = http.Response(jsonEncode({'error': 'boom'}), 500);
      await expectLater(an.currentAsk(_card.id), throwsA(isA<ApiException>()));
      reply = http.Response(jsonEncode({'error': 'Not found'}), 404);
      await expectLater(an.currentAsk(_card.id), throwsA(isA<ApiException>()), reason: 'a server without the route says nothing about the card');
    });
  });

  group('panel', () {
    testWidgets('three levels; a follow-up answered under its option; Compare; nothing sent without a confirm', (tester) async {
      tester.view.physicalSize = const Size(1200, 2400);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final an = _FakeAnalyst();
      final sent = <String>[];
      await tester.pumpWidget(_app(McQuestionPanel(card: _card, analyst: an, onSend: (c, t, shown) async {
        sent.add(t);
        return true;
      })));
      await tester.pumpAndSettle();
      expect(an.levels, ['ask']);
      expect(find.byKey(const ValueKey('mcq-section-The ask')), findsOneWidget);
      expect(find.byKey(const ValueKey('mcq-section-What the session did')), findsNothing);

      await tester.tap(find.byKey(const ValueKey('mcq-level-context')));
      await tester.pumpAndSettle();
      expect(an.levels, ['ask', 'context']);
      expect(find.byKey(const ValueKey('mcq-section-What the session did')), findsOneWidget);

      // Ask about option 2: the answer shows under it.
      await tester.tap(find.byKey(const ValueKey('mcq-followup-open-1')));
      await tester.pumpAndSettle();
      await tester.enterText(find.byKey(const ValueKey('mcq-followup-field-1')), 'how long?');
      await tester.tap(find.byKey(const ValueKey('mcq-followup-send-1')));
      await tester.pumpAndSettle();
      expect(an.followups, [(1, 'how long?')]);
      expect(
          find.descendant(of: find.byKey(const ValueKey('mcq-option-1')), matching: find.text('About option 2: about a day.')),
          findsOneWidget);

      await tester.tap(find.byKey(const ValueKey('mcq-compare')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('mcq-compare-table')), findsOneWidget);
      expect(find.text('About option 2: about a day.'), findsOneWidget);

      await tester.tap(find.byKey(const ValueKey('mcq-suggest')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('mcq-suggestion-0')), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('mcq-send-0')));
      await tester.pumpAndSettle();
      // The confirm is up; nothing went out yet.
      expect(sent, isEmpty);
      await tester.tap(find.text('Cancel'));
      await tester.pumpAndSettle();
      expect(sent, isEmpty);
      await tester.tap(find.byKey(const ValueKey('mcq-send-0')));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('mcq-send-confirm')));
      await tester.pumpAndSettle();
      expect(sent, ['Split it in two']);
    });

    testWidgets('a question that takes only its own options offers no send', (tester) async {
      tester.view.physicalSize = const Size(1200, 2400);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      final an = _FakeAnalyst(canSuggest: false);
      await tester.pumpWidget(_app(McQuestionPanel(card: _card, analyst: an, onSend: (c, t, shown) async => true)));
      await tester.pumpAndSettle();
      await tester.tap(find.byKey(const ValueKey('mcq-suggest')));
      await tester.pumpAndSettle();
      expect(find.byKey(const ValueKey('mcq-suggestion-0')), findsOneWidget);
      expect(find.byKey(const ValueKey('mcq-send-0')), findsNothing);
      expect(find.byKey(const ValueKey('mcq-cannot-send')), findsOneWidget);
    });
  });

  group('pick sender', () {
    const server = ServerConfig(name: 'Home', baseUrl: 'http://h:7681', bearerToken: 'tok');
    final session = Session(
        id: 'q', name: 'Asker', cwd: '/w', status: 'waiting', claudeSessionId: null, lastActivity: null, notifyLevel: 'important', server: server);
    Map<String, dynamic> question({bool preview = false, bool multi = false}) => {
          'toolUseId': 't1',
          'questions': [
            {
              'header': 'H',
              'question': 'Pick a color',
              'multiSelect': multi,
              'hasPreview': preview,
              'options': [
                {'label': 'Red'},
                {'label': 'Blue'},
              ],
            },
          ],
        };
    late Map<String, dynamic>? pending;
    late List<String> posted;
    late List<String> said;
    late List<(String, String)> refused;
    // What the server reads the card as now (null: the card no longer waits).
    var unread = false;
    McQuestionAsk? nowAsk;
    const shownAsk = McQuestionAsk(kind: 'question', questions: ['Pick a color'], canSuggest: true);

    ApiClient client(ServerConfig s) => ApiClient(s, httpClient: MockClient((req) async {
          if (req.url.path.endsWith('/answer')) {
            for (final f in (jsonDecode(req.body)['frames'] as List)) {
              posted.add(f['keys'] as String);
            }
            pending = null;
            return http.Response(jsonEncode({'ok': true, 'frames': posted.length, 'ms': 0}), 202);
          }
          if (req.url.path.endsWith('/pending-question')) {
            return http.Response(jsonEncode(pending == null ? {'pending': false} : {'pending': true, 'question': pending}), 200);
          }
          if (req.url.path == '/api/version') {
            return http.Response(jsonEncode({'version': '1.81.0', 'serverName': 'Home', 'capabilities': <String>[]}), 200);
          }
          if (req.url.path == '/api/sessions') return http.Response('[]', 200);
          return http.Response('', 404);
        }));

    Future<McPickSender> sender() async {
      SharedPreferences.setMockInitialValues({
        ServerStore.storageKey: jsonEncode([
          {'name': server.name, 'baseUrl': server.baseUrl, 'bearerToken': server.bearerToken},
        ]),
      });
      final store = ServerStore.forTest();
      await store.init();
      final a = NeedsYouActions(
        repository: SessionRepository.forTest(store: store, clientFactory: client),
        client: client,
        input: (s, body) async {
          await body((keys) => posted.add('ws:$keys'));
          return true;
        },
        say: said.add,
        questionEvery: Duration.zero,
      );
      addTearDown(a.dispose);
      return McPickSender(
          actions: a,
          sessions: () => [session],
          currentAsk: (c) async => unread ? throw const ApiException(0, 'timed out') : nowAsk,
          onRefused: (c, slug, words) => refused.add((slug, words)));
    }

    setUp(() {
      posted = [];
      said = [];
      refused = [];
      nowAsk = shownAsk;
      unread = false;
    });

    const qCard = McCard(id: 'Home|q|question:1', kind: 'question', server: 'Home', sessionId: 'q');

    test('#780 every refusal names its check, in the words that were said, and fits the server\'s log grammar', () async {
      pending = question();
      final s = await sender();
      final shown = PendingQuestion.fromJson({'pending': true, 'question': question()})!;
      final frames = buildAnswerFrames(shown.questions, [{1}]);
      const other = McCard(id: 'x', kind: 'question', server: 'Home', sessionId: 'nope');
      await s.send(other, 'Green');
      await s.answerQuestion(other, shown, frames);
      unread = true;
      await s.send(qCard, 'Green', shown: shownAsk);
      unread = false;
      nowAsk = null;
      await s.send(qCard, 'Green', shown: shownAsk);
      nowAsk = const McQuestionAsk(kind: 'question', questions: ['Delete the old table?']);
      await s.send(qCard, 'Green', shown: shownAsk);
      nowAsk = shownAsk;
      pending = null;
      await s.send(qCard, 'Green', shown: shownAsk);
      await s.answerQuestion(qCard, shown, frames);
      expect(posted, isEmpty);
      expect([for (final (slug, _) in refused) slug],
          ['not-listed', 'not-listed', 'card-unread', 'ask-gone', 'ask-changed', 'question-gone', 'question-gone']);
      expect([for (final (_, words) in refused) words], said, reason: 'the card shows what the person was told, once each');
      // lib/usage-log.js UI_SLUG_RE: any other reason is recorded as null.
      for (final (slug, _) in refused) {
        expect('send-failed-$slug', matches(RegExp(r'^[a-z][a-z0-9-]{0,39}$')));
      }
    });

    test('#780 a second answer while the first is still being sent: refused as busy, and said', () async {
      pending = question();
      final s = await sender();
      final shown = PendingQuestion.fromJson({'pending': true, 'question': question()})!;
      final frames = buildAnswerFrames(shown.questions, [{1}]);
      final first = s.answerQuestion(qCard, shown, frames);
      expect(await s.answerQuestion(qCard, shown, frames), isFalse);
      expect(refused.single.$1, 'busy');
      expect(refused.single.$2, contains('still being sent'));
      expect(said.first, refused.single.$2);
      expect(await first, isTrue, reason: 'the first answer goes on');
    });

    test('#661 the card cannot be read: says that, not "no longer asks", and writes nothing', () async {
      pending = question();
      final s = await sender();
      unread = true;
      expect(await s.send(qCard, 'Green', shown: shownAsk), isFalse);
      expect(posted, isEmpty);
      expect(said.single, contains('Could not read'));
      expect(said.single, contains('timed out'));
    });

    test('a compact question: the pick goes out as its Other answer, the frames buildAnswerFrames makes', () async {
      pending = question();
      final s = await sender();
      expect(await s.send(qCard, 'Green', shown: shownAsk), isTrue);
      final q = PendingQuestion.fromJson({'pending': true, 'question': question()})!;
      final want = buildAnswerFrames(q.questions, [<int>{}], otherText: ['Green']).map((f) => f.keys).toList();
      expect(posted.take(want.length).toList(), want);
      // The frames scripts/rig/verify-mc-question.js sends for its two-option question.
      expect(want, ['3', '\x1b[200~Green\x1b[201~', '\r']);
      expect(posted.join(), contains('Green'));
    });

    test('a side-by-side question, or a session the app does not know: refused, nothing written', () async {
      pending = question(preview: true);
      final s = await sender();
      expect(await s.send(qCard, 'Green'), isFalse);
      expect(posted, isEmpty);
      expect(said.single, contains('nothing was sent'));
      expect(await s.send(const McCard(id: 'x', kind: 'question', server: 'Home', sessionId: 'other'), 'Green'), isFalse);
      expect(posted, isEmpty);
    });

    test('the card no longer waits, or now asks something else: refused before any key', () async {
      pending = question();
      final s = await sender();
      nowAsk = null; // the card id named an older wait: the server 404s it
      expect(await s.send(qCard, 'Green', shown: shownAsk), isFalse);
      nowAsk = const McQuestionAsk(kind: 'question', questions: ['Delete the old table?']);
      expect(await s.send(qCard, 'Green', shown: shownAsk), isFalse);
      // The card still reads the same, but the question on screen is a newer one.
      nowAsk = shownAsk;
      pending = {
        ...question(),
        'questions': [
          {...(question()['questions'] as List).first as Map<String, dynamic>, 'question': 'Delete the old table?'},
        ],
      };
      expect(await s.send(qCard, 'Green', shown: shownAsk), isFalse);
      expect(posted, isEmpty);
      expect(said, everyElement(contains('nothing was sent')));
      expect(said, hasLength(3));
    });

    test('two questions on screen: refused; a server name in another case still finds the session', () async {
      pending = {
        ...question(),
        'questions': [
          ...(question()['questions'] as List),
          {'header': 'S', 'question': 'Size?', 'multiSelect': false, 'options': [{'label': 'S'}, {'label': 'L'}]},
        ],
      };
      final s = await sender();
      const lower = McCard(id: 'home|q|question:1', kind: 'question', server: 'home', sessionId: 'q');
      expect(s.sessionOf(lower), isNotNull);
      expect(await s.send(lower, 'Green', shown: shownAsk), isFalse);
      expect(said.single, contains('takes no typed answer'));
      expect(refused.single.$1, 'no-typed-answer');
      expect(posted, isEmpty);
    });

    test('a wait reply that would run as a command (! or /) is refused', () async {
      final s = await sender();
      const wait = McCard(id: 'Home|q|wait:1', kind: 'wait', server: 'Home', sessionId: 'q');
      nowAsk = const McQuestionAsk(questions: ['try the build']);
      for (final t in ['!git push --force', '/clear']) {
        expect(await s.send(wait, t), isFalse);
      }
      expect(said, everyElement(contains('run as a command')));
      expect([for (final (slug, _) in refused) slug], ['command', 'command']);
      expect(McPickSender.runsAsCommand('Use the cache'), isFalse);
      expect(posted, isEmpty);
    });

    // #531 - the card's own AskUserQuestion answered in Mission Control: the frames the answer
    // panel built (buildAnswerFrames, never re-derived here) through the same pre-write re-check.
    test('an AskUserQuestion answered in place: the panel\'s frames go out, after the re-check', () async {
      pending = question();
      final s = await sender();
      final shown = PendingQuestion.fromJson({'pending': true, 'question': question()})!;
      final frames = buildAnswerFrames(shown.questions, [
        {1},
      ]);
      expect(await s.answerQuestion(qCard, shown, frames), isTrue);
      expect(posted.take(frames.length).toList(), frames.map((f) => f.keys).toList());
    });

    test('a side-by-side or multi-tab question is answered in place too: the keys are the panel\'s', () async {
      final two = {
        ...question(),
        'questions': [
          ...(question()['questions'] as List),
          {'header': 'S', 'question': 'Size?', 'multiSelect': true, 'options': [{'label': 'S'}, {'label': 'L'}]},
        ],
      };
      pending = two;
      final s = await sender();
      final shown = PendingQuestion.fromJson({'pending': true, 'question': two})!;
      final frames = buildAnswerFrames(shown.questions, [
        {0},
        {0, 1},
      ]);
      expect(await s.answerQuestion(qCard, shown, frames), isTrue);
      expect(posted.take(frames.length).toList(), frames.map((f) => f.keys).toList());
    });

    test('the question on screen is not the one the sheet showed: nothing is written, and it is said', () async {
      final s = await sender();
      final shown = PendingQuestion.fromJson({'pending': true, 'question': question()})!;
      pending = {
        ...question(),
        'questions': [
          {...(question()['questions'] as List).first as Map<String, dynamic>, 'question': 'Delete the old table?'},
        ],
      };
      expect(await s.answerQuestion(qCard, shown, buildAnswerFrames(shown.questions, [
        {1},
      ])), isFalse);
      expect(posted, isEmpty);
      expect(said.single, contains('nothing was sent'));
      pending = null; // answered somewhere else meanwhile
      said.clear();
      expect(await s.answerQuestion(qCard, shown, buildAnswerFrames(shown.questions, [
        {1},
      ])), isFalse);
      expect(posted, isEmpty);
      expect(said.single, contains('nothing was sent'));
    });

    test('a session the app does not know: nothing written', () async {
      pending = question();
      final s = await sender();
      final shown = PendingQuestion.fromJson({'pending': true, 'question': question()})!;
      const other = McCard(id: 'x', kind: 'question', server: 'Home', sessionId: 'nope');
      expect(await s.answerQuestion(other, shown, buildAnswerFrames(shown.questions, [
        {0},
      ])), isFalse);
      expect(posted, isEmpty);
      expect(said.single, contains('nothing was sent'));
    });

    test('pendingQuestion: the card\'s session\'s question on screen, null when none, an error when unreadable', () async {
      pending = question();
      final s = await sender();
      expect((await s.pendingQuestion(qCard))?.questions.single.question, 'Pick a color');
      pending = null;
      expect(await s.pendingQuestion(qCard), isNull);
      await expectLater(s.pendingQuestion(const McCard(id: 'x', kind: 'question', server: 'Home', sessionId: 'nope')),
          throwsA(isA<ApiException>().having((e) => e.message, 'message', contains('not in this app'))));
    });
  });
}
