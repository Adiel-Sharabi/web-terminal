// #829 - the pop-up for a request waiting for the owner's approval. Each test is one way it could approve what
// the person did not see, lose a request, or say something untrue about one.
import 'dart:async';
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/services/mc_card_life.dart';
import 'package:ai_terminal/services/mc_feed.dart';
import 'package:ai_terminal/services/request_popup.dart';
import 'package:ai_terminal/widgets/request_popup_host.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');
const _hour = 3600000;
int get _now => DateTime.now().millisecondsSinceEpoch;

Map<String, dynamic> _request({String id = 'r1', int left = _hour ~/ 2, int skew = 0, String asker = 'Duet bridge', String does = 'Approve starts a new session on Alpha.'}) => {
      'id': id,
      'cls': 'start',
      'server': 'Alpha',
      'name': asker,
      'at': _now + skew + left - _hour,
      'does': does,
      'request': {'asker': asker, 'on': 'Beta', 'expiresAt': _now + skew + left, 'canSend': false},
    };

/// The authority: what it lists, what it was told, and how it answers.
class _Server {
  _Server(this.cards);
  List<Map<String, dynamic>> cards;
  final List<(String, Map<String, dynamic>)> posts = [];
  bool down = false;

  /// Only the home fails; Now and the supervisor still answer.
  bool homeDown = false;
  bool supervisorDown = false;

  /// The home answers 404: the supervisor is then not asked at all, and the older answer stays.
  bool homeGone = false;

  /// The supervisor's state answers 404: the app forgets what it had read.
  bool forgotten = false;
  int skew = 0;

  /// How far this device's clock has moved on since the test began.
  Duration ahead = Duration.zero;
  Future<http.Response> Function(http.Request)? decide;

  McFeed feed() => McFeed(
        servers: () => const [_a],
        clock: () => DateTime.now().add(ahead),
        client: (sv) => ApiClient(sv, httpClient: MockClient((req) async {
          final path = req.url.path;
          if (req.method == 'POST' && path.startsWith('/api/supervisor/cards/')) {
            final id = path.split('/').last;
            posts.add((id, jsonDecode(req.body) as Map<String, dynamic>));
            if (decide != null) return decide!(req);
            cards = [for (final c in cards) if (c['id'] != id) c];
            return http.Response('{"delivered":true}', 200);
          }
          if (down) return http.Response('{"error":"down"}', 500);
          if (path == '/api/mc/now') return http.Response(jsonEncode({'answerNow': const [], 'actions': const [], 'todo': const []}), 200);
          if (path == '/api/mc/home') {
            if (homeDown) return http.Response('{"error":"down"}', 500);
            if (homeGone) return http.Response('{"error":"Not found"}', 404);
            return http.Response(jsonEncode({'order': const [], 'projects': const [], 'now': {'rows': const [], 'counts': {'owed': 0}}}), 200);
          }
          if (path == '/api/supervisor/state') {
            if (supervisorDown) return http.Response('{"error":"down"}', 500);
            if (forgotten) return http.Response('{"error":"Not found"}', 404);
            // As the server sends it: UTF-8 (a name or a message may be in Hebrew).
            return http.Response.bytes(utf8.encode(jsonEncode({'role': 'authority', 'enabled': true, 'now': _now + skew, 'cards': cards, 'cases': const []})), 200,
                headers: const {'content-type': 'application/json; charset=utf-8'});
          }
          return http.Response('{"error":"Not found"}', 404);
        })),
      );
}

Finder _key(String k) => find.byKey(ValueKey(k));

VoidCallback? _action(WidgetTester tester, String key) => tester.widget<ButtonStyleButton>(_key(key)).onPressed;

String _text(WidgetTester tester, String key) =>
    tester.widgetList<Text>(find.descendant(of: _key(key), matching: find.byType(Text), matchRoot: true)).map((t) => t.data ?? '').join(' ');

/// The pop-up over a screen with a text field and a button of its own, as main.dart puts it over the app.
Future<({McFeed feed, RequestPopup popup, FocusNode focus, List<String> app})> _pump(WidgetTester tester, _Server server, {RequestPopup? popup, McFeed? feed}) async {
  final f = feed ?? server.feed();
  final p = popup ?? RequestPopup();
  final focus = FocusNode();
  final app = <String>[];
  await tester.pumpWidget(MaterialApp(
    builder: (context, child) => RequestPopupHost(popup: p, child: child!),
    home: Scaffold(
      body: Align(
        alignment: Alignment.topLeft,
        child: Builder(
          builder: (context) => Column(mainAxisSize: MainAxisSize.min, children: [
            SizedBox(width: 200, child: TextField(key: const ValueKey('app-field'), focusNode: focus, onSubmitted: (_) => app.add('submit'))),
            TextButton(key: const ValueKey('app-button'), onPressed: () => app.add('button'), child: const Text('In the app')),
            TextButton(
              key: const ValueKey('app-dialog'),
              onPressed: () => showDialog<void>(
                context: context,
                builder: (d) => AlertDialog(actions: [TextButton(key: const ValueKey('dialog-ok'), onPressed: () => Navigator.of(d).pop(), child: const Text('OK'))]),
              ),
              child: const Text('Open a dialog'),
            ),
          ]),
        ),
      ),
    ),
  ));
  addTearDown(() async {
    await tester.pumpWidget(const SizedBox());
    p.dispose();
    f.dispose();
    focus.dispose();
  });
  p.attach(f);
  await f.refresh();
  await tester.pumpAndSettle();
  return (feed: f, popup: p, focus: focus, app: app);
}

Future<void> _arm(WidgetTester tester) async {
  await tester.pump(kRequestArmDelay);
  await tester.pump();
}

/// Past the Take it back window, and the reads that follow.
Future<void> _send(WidgetTester tester) async {
  await tester.pump(kMcUndoWindow);
  await tester.pumpAndSettle();
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('it says who asks for what, and approving sends one approve for that request', (tester) async {
    final server = _Server([_request()]);
    await _pump(tester, server);
    expect(_text(tester, 'req-title'), 'Duet bridge asks to start a session · Beta');
    expect(_text(tester, 'req-meta'), contains('min left'));
    expect(_text(tester, 'req-what'), 'Approve starts a new session on Alpha.');
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await tester.pump();
    expect(_text(tester, 'req-sending'), 'Answering: Approved');
    expect(server.posts, isEmpty, reason: 'it can still be taken back');
    await _send(tester);
    expect(server.posts.map((p) => '${p.$1} ${p.$2['decision']}'), ['r1 approve']);
    expect(_key('req-popup'), findsNothing);
  });

  testWidgets('nothing can be answered the moment it appears: not a tap, not a screen reader', (tester) async {
    final server = _Server([_request()]);
    final h = await _pump(tester, server);
    for (final k in ['req-approve', 'req-dismiss', 'req-later', 'req-close']) {
      expect(_action(tester, k), isNull, reason: k);
    }
    await tester.tap(_key('req-approve'), warnIfMissed: false);
    await tester.pump(const Duration(milliseconds: 300));
    await tester.tap(_key('req-approve'), warnIfMissed: false);
    await _send(tester);
    expect(server.posts, isEmpty);
    expect(h.popup.visible, isTrue);
  });

  testWidgets('a press that began before the buttons woke approves nothing', (tester) async {
    final server = _Server([_request()]);
    await _pump(tester, server);
    final finger = await tester.startGesture(tester.getCenter(_key('req-approve')));
    await tester.pump(const Duration(milliseconds: 1200));
    await finger.up();
    await _send(tester);
    expect(server.posts, isEmpty);
  });

  testWidgets('two fast taps with two waiting send one approve, for the one that was on screen', (tester) async {
    final server = _Server([_request(id: 'first', left: 600000), _request(id: 'second', left: 900000, asker: 'Other')]);
    await _pump(tester, server);
    expect(_text(tester, 'req-meta'), contains('1 of 2'));
    await _arm(tester);
    final approve = _action(tester, 'req-approve')!;
    approve();
    approve();
    await _send(tester);
    expect(server.posts.map((p) => p.$1), ['first']);
    expect(_text(tester, 'req-title'), startsWith('Other asks'));
    expect(_action(tester, 'req-approve'), isNull, reason: 'the next one is dead for a moment too');
  });

  testWidgets('the one on screen stays when a sooner one arrives, and changed words disarm it', (tester) async {
    final server = _Server([_request()]);
    final h = await _pump(tester, server);
    await _arm(tester);
    server.cards = [_request(), _request(id: 'sooner', left: 60000, asker: 'Other')];
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    expect(_text(tester, 'req-title'), startsWith('Duet bridge'));
    server.cards = [_request(does: 'Approve starts it with --dangerously-skip-permissions.')];
    await h.feed.checkRequests();
    await tester.pump();
    expect(_action(tester, 'req-approve'), isNull);
    expect(find.textContaining('Updated while you were looking'), findsOneWidget);
    await _arm(tester);
    expect(_action(tester, 'req-approve'), isNotNull);
  });

  testWidgets('coming back to the app disarms it again', (tester) async {
    await _pump(tester, _Server([_request()]));
    await _arm(tester);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump();
    expect(_action(tester, 'req-approve'), isNull);
  });

  testWidgets('it takes no key: typing goes on, and Enter, Space or Esc decide nothing', (tester) async {
    final server = _Server([]);
    final h = await _pump(tester, server);
    await tester.tap(_key('app-field'));
    await tester.pump();
    server.cards = [_request()];
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    await _arm(tester);
    expect(h.focus.hasPrimaryFocus, isTrue);
    await tester.sendKeyEvent(LogicalKeyboardKey.tab);
    await tester.sendKeyEvent(LogicalKeyboardKey.space);
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.testTextInput.receiveAction(TextInputAction.done);
    await _send(tester);
    expect(server.posts, isEmpty);
    expect(h.popup.visible, isTrue);
  });

  testWidgets('keyboard focus never moves onto it', (tester) async {
    final server = _Server([_request()]);
    await _pump(tester, server);
    await _arm(tester);
    final popup = tester.element(_key('req-popup'));
    for (var i = 0; i < 12; i++) {
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pump();
      var inside = false;
      FocusManager.instance.primaryFocus?.context?.visitAncestorElements((e) {
        inside = inside || e == popup;
        return !inside;
      });
      expect(inside, isFalse, reason: 'after ${i + 1} tabs');
    }
    expect(server.posts, isEmpty);
  });

  testWidgets('a touch outside it goes to the app, and another dialog closes by itself', (tester) async {
    final server = _Server([_request()]);
    final h = await _pump(tester, server);
    await tester.tap(_key('app-button'));
    expect(h.app, ['button']);
    await tester.tap(_key('app-dialog'));
    await tester.pumpAndSettle();
    await tester.tap(_key('dialog-ok'));
    await tester.pumpAndSettle();
    expect(find.byType(AlertDialog), findsNothing);
    expect(_key('req-popup'), findsOneWidget);
    expect(server.posts, isEmpty);
  });

  testWidgets('no answer at all says it may have gone through, and is not sent again', (tester) async {
    final server = _Server([_request()])..decide = (_) async => throw TimeoutException('slow');
    await _pump(tester, server);
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await _send(tester);
    expect(_text(tester, 'req-refusal'), contains('it may have gone through'));
    await tester.pump(const Duration(minutes: 1));
    expect(server.posts, hasLength(1));
  });

  testWidgets('an unconfirmed one says so and waits for OK', (tester) async {
    final server = _Server([_request()]);
    server.decide = (_) async {
      server.cards = [];
      return http.Response('{"started":false,"uncertain":true,"reason":"It may have started there."}', 409);
    };
    await _pump(tester, server);
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await _send(tester);
    expect(_text(tester, 'req-gone'), 'Not confirmed: It may have started there.');
    expect(_key('req-approve'), findsNothing);
    await _arm(tester);
    await tester.tap(_key('req-ok'));
    await tester.pumpAndSettle();
    expect(_key('req-popup'), findsNothing);
  });

  testWidgets('a refusal keeps the request with the reason, and only a new press tries again', (tester) async {
    final server = _Server([_request()])
      ..decide = (_) async => http.Response('{"started":false,"refused":"busy","reason":"Beta is frozen."}', 409);
    await _pump(tester, server);
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await _send(tester);
    expect(_text(tester, 'req-refusal'), 'Not approved: Beta is frozen.');
    expect(server.posts, hasLength(1));
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await _send(tester);
    expect(server.posts, hasLength(2));
  });

  testWidgets('decided elsewhere while open: it says so, never a silent swap', (tester) async {
    final server = _Server([_request(), _request(id: 'r2', left: _hour - 1000, asker: 'Other')]);
    final h = await _pump(tester, server);
    server.cards = [_request(id: 'r2', left: _hour - 1000, asker: 'Other')];
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    expect(_text(tester, 'req-gone'), kRequestGoneWords);
    expect(_text(tester, 'req-title'), startsWith('Duet bridge'));
    expect(_key('req-approve'), findsNothing);
    await _arm(tester);
    await tester.tap(_key('req-ok'));
    await tester.pumpAndSettle();
    expect(_text(tester, 'req-title'), startsWith('Other'));
    expect(server.posts, isEmpty);
  });

  testWidgets('a failed read keeps it and says the server cannot be read', (tester) async {
    final server = _Server([_request()]);
    final h = await _pump(tester, server);
    server.down = true;
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    expect(_key('req-gone'), findsNothing);
    expect(_key('req-unreachable'), findsOneWidget);
    await _arm(tester);
    expect(_action(tester, 'req-approve'), isNotNull);
  });

  testWidgets('a request that can not be read any more is never called gone', (tester) async {
    final server = _Server([_request()]);
    final h = await _pump(tester, server);
    server.forgotten = true;
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    expect(h.feed.requestsKnown, isFalse);
    expect(_key('req-gone'), findsNothing);
    expect(_key('req-unreachable'), findsOneWidget);
  });

  testWidgets('one that expired says nothing was done; one that expires inside the Take it back window is not sent', (tester) async {
    final server = _Server([_request(left: 60000)]);
    final h = await _pump(tester, server);
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await tester.pump();
    // It dies while the answer can still be taken back.
    server.ahead = const Duration(minutes: 2);
    await _send(tester);
    expect(server.posts, isEmpty);
    expect(_text(tester, 'req-gone'), contains('nothing was done'));
    expect(h.popup.visible, isTrue);
  });

  testWidgets('an authority 20 minutes ahead shows the same time left', (tester) async {
    const skew = 20 * 60000;
    final server = _Server([_request(skew: skew)])..skew = skew;
    await _pump(tester, server);
    expect(_text(tester, 'req-meta'), anyOf(contains('29 min left'), contains('30 min left')));
  });

  testWidgets('Close sends nothing, stays closed after a restart, and a tap on its alert opens it', (tester) async {
    final server = _Server([_request()]);
    final h = await _pump(tester, server);
    await _arm(tester);
    await tester.tap(_key('req-close'));
    await tester.pumpAndSettle();
    expect(_key('req-popup'), findsNothing);
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    expect(_key('req-popup'), findsNothing);
    expect(server.posts, isEmpty);

    // A restart: a new popup over the same stored list.
    final again = RequestPopup();
    addTearDown(again.dispose);
    final feed = server.feed();
    addTearDown(feed.dispose);
    again.attach(feed);
    await feed.refresh();
    await tester.pumpAndSettle();
    expect(again.visible, isFalse);
    again.openFromTap('r1');
    await tester.pumpAndSettle();
    expect(again.card?.id, 'sup-card:r1');
    again.detach(feed);
    await tester.pump();
  });

  testWidgets('a new request pops up even after another was closed, and an expired entry is forgotten', (tester) async {
    SharedPreferences.setMockInitialValues({kRequestsClosedPrefKey: jsonEncode({'sup-card:old': _now - 1000})});
    final server = _Server([_request()]);
    final h = await _pump(tester, server);
    await _arm(tester);
    await tester.tap(_key('req-close'));
    await tester.pumpAndSettle();
    final stored = jsonDecode((await SharedPreferences.getInstance()).getString(kRequestsClosedPrefKey)!) as Map;
    expect(stored.keys, ['sup-card:r1']);
    server.cards = [_request(), _request(id: 'r2', asker: 'Other')];
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    expect(_text(tester, 'req-title'), startsWith('Other'));
  });

  testWidgets('a tap on the alert of a request that is gone says so', (tester) async {
    final h = await _pump(tester, _Server([]));
    h.popup.openFromTap('nope');
    await tester.pumpAndSettle();
    expect(_text(tester, 'req-gone'), kRequestGoneWords);
  });

  testWidgets('Later puts it off without asking for hours, and it pops again when it returns', (tester) async {
    final server = _Server([_request()]);
    server.decide = (_) async {
      server.cards = [{...server.cards.single, 'laterUntil': _now + 900000}];
      return http.Response('{"delivered":true}', 200);
    };
    final h = await _pump(tester, server);
    await _arm(tester);
    await tester.tap(_key('req-later'));
    await tester.pumpAndSettle();
    expect(server.posts.single.$2, {'decision': 'later'});
    expect(_key('req-popup'), findsNothing);
    server.cards = [_request()];
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    expect(_key('req-popup'), findsOneWidget);
  });

  testWidgets('a refused Later keeps the request and says why', (tester) async {
    final server = _Server([_request()])..decide = (_) async => http.Response('{"reason":"Too close to its end."}', 409);
    await _pump(tester, server);
    await _arm(tester);
    await tester.tap(_key('req-later'));
    await tester.pumpAndSettle();
    expect(_text(tester, 'req-refusal'), 'Not put off: Too close to its end.');
  });

  testWidgets('approved on Now while the pop-up shows it: one POST', (tester) async {
    final server = _Server([_request()]);
    final h = await _pump(tester, server);
    await _arm(tester);
    final card = h.feed.requests.single;
    // The card on Now picks through the same lifecycle.
    h.feed.lives.pick(card, 'Approved', () async {
      await h.feed.decideSupervisorCard(card, decision: 'approve');
      return true;
    });
    h.popup.approve();
    await tester.pump();
    expect(_key('req-approve'), findsNothing);
    await _send(tester);
    expect(server.posts, hasLength(1));
    expect(_key('req-popup'), findsNothing);
  });

  testWidgets('Back closes it without a decision, and there is nothing to close without one', (tester) async {
    final server = _Server([_request()]);
    final h = await _pump(tester, server);
    // One already on its way when it appeared was meant for the screen underneath.
    expect(h.popup.closeForBack(), isFalse);
    expect(_key('req-popup'), findsOneWidget);
    await _arm(tester);
    expect(h.popup.closeForBack(), isTrue);
    await tester.pumpAndSettle();
    expect(_key('req-popup'), findsNothing);
    expect(h.popup.closeForBack(), isFalse);
    expect(server.posts, isEmpty);
  });

  testWidgets('a small phone at twice the text size keeps every button on screen', (tester) async {
    tester.view.physicalSize = const Size(360, 640);
    tester.view.devicePixelRatio = 1;
    tester.platformDispatcher.textScaleFactorTestValue = 2;
    addTearDown(tester.view.reset);
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    final server = _Server([_request(asker: 'גשר\u202E ${'very long name ' * 12}', does: 'אישור מפעיל session.\n' * 30)]);
    await _pump(tester, server);
    expect(tester.takeException(), isNull);
    expect(_text(tester, 'req-title'), allOf(contains('very long name'), isNot(contains('\u202E'))));
    for (final k in ['req-approve', 'req-dismiss', 'req-later', 'req-close']) {
      final r = tester.getRect(_key(k));
      expect(r.top >= 0 && r.bottom <= 640 && r.left >= 0 && r.right <= 360, isTrue, reason: '$k at $r');
    }
  });

  testWidgets('an older server sends no request: nothing pops', (tester) async {
    final server = _Server([_request()..remove('request')]);
    await _pump(tester, server);
    expect(_key('req-popup'), findsNothing);
  });

  testWidgets('an Azure DevOps request shows the change itself, not only that there is one', (tester) async {
    final change = {
      ..._request(does: 'Approve adds this comment to work item 12.'),
      'cls': 'ado-change',
      'text': 'Comment, added to the history:\n  > ship it on Friday',
    };
    final server = _Server([change]);
    final h = await _pump(tester, server);
    expect(_text(tester, 'req-text'), contains('ship it on Friday'));
    await _arm(tester);
    server.cards = [{...change, 'text': 'Comment, added to the history:\n  > delete it'}];
    await h.feed.checkRequests();
    await tester.pump();
    expect(_action(tester, 'req-approve'), isNull, reason: 'changed words disarm it');
    expect(find.textContaining('Updated while you were looking'), findsOneWidget);
  });

  testWidgets('words the sentence already holds are not said twice', (tester) async {
    await _pump(tester, _Server([{..._request(does: 'Approve types this: run the tests'), 'text': 'run the tests'}]));
    expect(_key('req-text'), findsNothing);
  });

  testWidgets('a double-click on Approve does not take it back', (tester) async {
    final server = _Server([_request()]);
    await _pump(tester, server);
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await tester.pump();
    expect(_action(tester, 'req-undo'), isNull);
    await tester.tap(_key('req-undo'), warnIfMissed: false);
    await _send(tester);
    expect(server.posts.map((p) => p.$2['decision']), ['approve']);
  });

  testWidgets('a tapped request is found when the home cannot be read', (tester) async {
    final server = _Server([]);
    final h = await _pump(tester, server);
    server
      ..homeDown = true
      ..cards = [_request()];
    h.popup.openFromTap('r1');
    await tester.pumpAndSettle();
    expect(_key('req-gone'), findsNothing);
    expect(_text(tester, 'req-title'), startsWith('Duet bridge'));
  });

  testWidgets('a tapped request that cannot be read is never called gone, and shows once it can', (tester) async {
    final server = _Server([]);
    final h = await _pump(tester, server);
    server
      ..supervisorDown = true
      ..cards = [_request()];
    h.popup.openFromTap('r1');
    await tester.pumpAndSettle();
    expect(_text(tester, 'req-gone'), startsWith(kRequestUnreadWords));
    server.supervisorDown = false;
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    expect(_key('req-gone'), findsNothing);
    expect(_text(tester, 'req-title'), startsWith('Duet bridge'));
  });

  testWidgets('a tapped request is never called gone on an answer from before the tap', (tester) async {
    final server = _Server([]);
    final h = await _pump(tester, server);
    server.homeGone = true;
    // The read that learns of the 404: from the next one on the supervisor is not asked at all.
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    server.cards = [_request()];
    h.popup.openFromTap('r1');
    await tester.pumpAndSettle();
    expect(_text(tester, 'req-gone'), startsWith(kRequestUnreadWords));
  });

  testWidgets('back from Later it is announced again', (tester) async {
    final server = _Server([_request()]);
    final popup = RequestPopup();
    final told = <String>[];
    popup.onArrived = (c) => told.add(c.id);
    final h = await _pump(tester, server, popup: popup);
    server.cards = [{..._request(), 'laterUntil': _now + 900000}];
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    server.cards = [_request()];
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    expect(told, ['sup-card:r1', 'sup-card:r1']);
  });

  for (final (name, answer) in [
    ('a 502', http.Response('<html>Bad gateway</html>', 502)),
    ('a 504', http.Response('{"error":"gateway timeout"}', 504)),
    ('an unreadable answer', http.Response('<html>', 200)),
  ]) {
    testWidgets('$name does not say "Not approved": it may have gone through', (tester) async {
      final server = _Server([_request()])..decide = (_) async => answer;
      await _pump(tester, server);
      await _arm(tester);
      await tester.tap(_key('req-approve'));
      await _send(tester);
      expect(_text(tester, 'req-refusal'), contains('it may have gone through'));
      expect(_text(tester, 'req-refusal'), isNot(contains('Not approved')));
      expect(server.posts, hasLength(1));
    });
  }

  testWidgets('each request is announced once', (tester) async {
    final server = _Server([_request()]);
    final popup = RequestPopup();
    final told = <String>[];
    popup.onArrived = (c) => told.add(c.id);
    final h = await _pump(tester, server, popup: popup);
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    expect(told, ['sup-card:r1']);
  });
}
