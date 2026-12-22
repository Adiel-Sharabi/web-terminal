// #711 / #712 - a to-do folds at the tap (Done, Send back), as a card does for Later (#693); a to-do with no
// title is headed by its session and says what it asked; and the folded "Later: hidden for N hours" row
// opens its card with a way to bring it back now. From SYNTHETIC rows.
import 'dart:async';
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/mc_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/mission_control/card_decision.dart';
import 'package:ai_terminal/screens/mission_control/mc_cards.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

const _sv = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');

Map<String, dynamic> _card(String id) => {
      'id': id,
      'kind': 'ask',
      'blocking': false,
      'server': 'Alpha',
      'sessionId': 's-$id',
      'sessionName': 'Lead',
      'ref': 'acme/web#7',
      'title': 'Fix login',
      'what': 'Which database?',
      'why': {'blocks': 0, 'blockedSessions': <dynamic>[], 'subjects': <dynamic>[], 'severity': null, 'ageMin': 12},
      'rank': 2,
      'askedAt': 1000,
      'maybeAnswered': false,
      'hasQuestion': false,
    };

Map<String, dynamic> _todo(String id, {String? ref, String? title, String? what, String? sessionName, int? doneAt}) => {
      'id': id,
      'cardId': 'c-$id',
      'ref': ref,
      'title': title,
      'what': what,
      'sessionName': sessionName,
      'createdAt': 1000,
      'doneAt': doneAt,
      'park': {'state': 'none'},
    };

/// A Mission Control server whose Now lists [cards] and [todos]; a to-do action or a Later answers when [gate] completes.
class _Server {
  Set<String> cards = {};
  List<Map<String, dynamic>> todos = [];

  /// #724 - the Laters the server reports; null: an older server, which sends none (and has no Bring back route).
  List<Map<String, dynamic>>? laters = [];
  Completer<http.Response>? gate;
  final List<String> posts = [];

  McFeed feed() => McFeed(
        servers: () => const [_sv],
        client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
          if (req.method == 'POST') {
            posts.add(req.url.path);
            final g = gate;
            if (g != null) return g.future;
            return http.Response(jsonEncode({'todo': todos.isEmpty ? null : todos.first}), 200);
          }
          if (req.url.path != '/api/mc/now') return http.Response('{}', 404);
          return http.Response(jsonEncode({'answerNow': [for (final id in cards) _card(id)], 'todo': todos, if (laters != null) 'laters': laters}), 200);
        })),
      );
}

Finder _key(String k) => find.byKey(ValueKey(k));

void main() {
  // #715: McFeed reads its cold-launch cache from the store before its first ask.
  setUp(() => SharedPreferences.setMockInitialValues({}));
  late _Server server;
  late McFeed feed;

  setUp(() {
    server = _Server();
    feed = server.feed();
  });
  tearDown(() => feed.dispose());

  Future<void> pumpTodos(WidgetTester tester) async {
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(
        body: ListenableBuilder(
          listenable: feed,
          builder: (context, _) => ListView(children: [
            McTodoSection(feed: feed, todos: feed.now?.todo ?? const [], onOpenSession: (_) {}),
          ]),
        ),
      ),
    ));
    await feed.refresh();
    await tester.pump();
  }

  group('#711 a to-do follows the tap', () {
    testWidgets('Done moves it under Done before the server answers, and brings it back when refused', (tester) async {
      server.todos = [_todo('t1', ref: 'acme/web#7', title: 'Fix login')];
      server.gate = Completer();
      await pumpTodos(tester);
      expect(_key('mc-todo-done-t1'), findsOneWidget);
      await tester.tap(_key('mc-todo-done-t1'));
      await tester.pump();
      expect(_key('mc-todo-done-t1'), findsNothing, reason: 'no second tap while the server has not answered');
      expect(find.text('Done (1)'), findsOneWidget);
      server.gate!.complete(http.Response(jsonEncode({'error': 'could not change the to-do'}), 500));
      await tester.pumpAndSettle();
      expect(_key('mc-todo-done-t1'), findsOneWidget, reason: 'it did not hold: the to-do is open again');
      expect(find.textContaining('Could not do it'), findsOneWidget);
    });

    testWidgets('Send back takes it off the list at once and stays off while a read that raced it still lists it', (tester) async {
      server.todos = [_todo('t1', ref: 'acme/web#7', title: 'Fix login')];
      server.gate = Completer();
      await pumpTodos(tester);
      await tester.tap(_key('mc-todo-back-t1'));
      await tester.pump();
      expect(server.posts, ['/api/mc/todo/t1']);
      expect(_key('mc-todo-t1'), findsNothing);
      // A read that raced the action (the server has not answered it) still lists it: the row does not come back.
      await feed.refresh();
      await tester.pump();
      expect(_key('mc-todo-t1'), findsNothing);
      // The server took it and dropped it: nothing more to say, and the row stays gone.
      server.todos = [];
      server.gate!.complete(http.Response(jsonEncode({'todo': null}), 200));
      await tester.pumpAndSettle();
      await feed.refresh();
      await tester.pump();
      expect(_key('mc-todo-t1'), findsNothing);
      expect(feed.todoActedFor('t1'), isNull, reason: 'a read that shows it has done its work');
    });

    testWidgets('a to-do with no title is headed by its session and says what it asked', (tester) async {
      server.todos = [_todo('t2', what: 'Should I merge the PR now?', sessionName: 'Release lead')];
      await pumpTodos(tester);
      expect(find.text('Release lead'), findsOneWidget);
      expect(find.text('Should I merge the PR now?'), findsOneWidget);
      expect(find.text('To-do'), findsNothing);
    });
  });

  group('#713 a to-do whose session closed ends by itself', () {
    testWidgets('it is listed under Done with its reason, and has no Reopen', (tester) async {
      server.todos = [
        _todo('t1', ref: 'acme/web#7', title: 'Fix login'),
        {..._todo('t2', ref: 'acme/web#8', title: 'Old one'), 'ended': 'session-closed'},
      ];
      await pumpTodos(tester);
      expect(_key('mc-todo-t1'), findsOneWidget);
      expect(_key('mc-todo-t2'), findsNothing, reason: 'not among the open ones');
      expect(find.text('Done (1)'), findsOneWidget);
      await tester.tap(_key('mc-todo-done-toggle'));
      await tester.pump();
      expect(_key('mc-todo-t2'), findsOneWidget);
      expect(find.text('Ended: its session closed'), findsOneWidget);
      expect(_key('mc-todo-reopen-t2'), findsNothing);
    });
  });

  group('#724 Bring back only where the server has the route', () {
    testWidgets('an older server (no laters list) is not offered it', (tester) async {
      server.laters = null;
      await pumpTodos(tester);
      expect(feed.canBringBack, isFalse);
      server.laters = [];
      await feed.refresh();
      expect(feed.canBringBack, isTrue);
    });
  });

  group('#712 the folded Later row opens its card', () {
    testWidgets('a tap opens the card; Bring it back now ends the Later and the card is whole again', (tester) async {
      server.cards = {'c1'};
      // A held screen: the cards of the first read stay drawn while the server drops one.
      List<McCard>? shown;
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: Scaffold(
          body: ListenableBuilder(
            listenable: feed,
            builder: (context, _) => ListView(children: [
              for (final c in (shown ??= feed.now?.answerNow) ?? const <McCard>[])
                mcWaitCard(context, feed, c, onAnswer: (_) {}, onOpenSession: (_) {}),
            ]),
          ),
        ),
      ));
      await feed.refresh();
      await tester.pump();
      await tester.tap(_key('mc-card-later'));
      await tester.pumpAndSettle();
      await tester.tap(_key('mc-later-4'));
      // The server takes the Later and drops the card (#718: one it still listed would come back).
      server.cards = {};
      await tester.pump();
      await tester.pump(kMcCollapse);
      await tester.pumpAndSettle();
      expect(_key('mc-card-put-off'), findsOneWidget);

      await tester.tap(_key('mc-card-put-off'));
      await tester.pumpAndSettle();
      expect(_key('mc-put-off-dialog'), findsOneWidget);
      expect(find.text('Which database?'), findsOneWidget);
      await tester.tap(_key('mc-put-off-bring-back'));
      await tester.pumpAndSettle();
      expect(server.posts, ['/api/mc/later', '/api/mc/later/cancel']);
      expect(_key('mc-card-put-off'), findsNothing);
      expect(_key('mc-card-heading'), findsOneWidget);
    });
  });
}
