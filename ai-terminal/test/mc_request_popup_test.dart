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
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://alpha.test:7681', bearerToken: 'ta');
const _hour = 3600000;
int get _now => DateTime.now().millisecondsSinceEpoch;

/// When the requests of this run were filed: the server's stamp of a card does not move between reads.
final int _at = _now - _hour ~/ 2;

Map<String, dynamic> _request({String id = 'r1', int left = _hour ~/ 2, int skew = 0, String asker = 'Duet bridge', String does = 'Start on Alpha.'}) => {
      'id': id,
      'cls': 'start',
      'server': 'Alpha',
      'name': asker,
      'text': '',
      'at': _at + skew,
      'request': {
        'ask': 'start',
        'title': '$asker asks to start a new session',
        'facts': [
          {'label': 'Machine', 'value': 'Beta'},
          {'label': 'Task', 'value': does},
        ],
        'note': 'It starts with claude.',
        'decisions': ['approve', 'later', 'dismiss'],
        'expiresAt': _now + skew + left,
        'later': 15,
      },
    };

/// A close request, as filed; [more] overrides what `request` says, [at] the card's stamp.
Map<String, dynamic> _close([Map<String, dynamic> more = const {}, int? at]) {
  final card = _request();
  return {
    ...card,
    'cls': 'close-request',
    'at': at ?? card['at'],
    'request': {...card['request'] as Map<String, dynamic>, 'ask': 'close', 'title': 'Duet bridge asks to close "Build"', 'note': '', ...more},
  };
}

const _closingSaid = 'Approved. It closes by itself once it confirms that nothing is left open.';

Map<String, dynamic> _closing() => _close({'state': 'closing', 'said': _closingSaid, 'decisions': ['dismiss'], 'expiresAt': null});

/// The close came back with what keeps the session open; [anyway] false: nothing can waive it.
Map<String, dynamic> _stopped({int after = 5000, String said = 'Not closed: there is unsent text in its box.', bool anyway = true, int skew = 0}) {
  final at = _at + skew + after;
  return _close({'state': 'stopped', 'said': said, 'anyway': anyway ? at : null, 'expiresAt': at + _hour}, at);
}

Future<void> _reread(WidgetTester tester, McFeed feed) async {
  await feed.checkRequests();
  await tester.pumpAndSettle();
}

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
/// Back as main.dart answers it: registered before the app's navigator, so asked first.
class _AppBack with WidgetsBindingObserver {
  _AppBack(this.popup);
  final RequestPopup popup;
  @override
  Future<bool> didPopRoute() async => popup.closeForBack();
}

Future<({McFeed feed, RequestPopup popup, FocusNode focus, List<String> app})> _pump(WidgetTester tester, _Server server, {RequestPopup? popup, McFeed? feed, ThemeData? theme}) async {
  final f = feed ?? server.feed();
  final p = popup ?? RequestPopup();
  final focus = FocusNode();
  final app = <String>[];
  await tester.pumpWidget(MaterialApp(
    theme: theme,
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
    expect(_text(tester, 'req-title'), 'Duet bridge asks to start a new session');
    expect(_text(tester, 'req-meta'), allOf(startsWith('Waiting for your approval'), contains('Expires in')));
    expect(_text(tester, 'req-facts'), allOf(contains('Beta'), contains('Start on Alpha.')));
    expect(_text(tester, 'req-note'), 'It starts with claude.');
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

  // #1022 - on a desktop the click that brings the window to the front says "resumed" before the press arrives.
  testWidgets('one click is enough when the window was only out of focus', (tester) async {
    final server = _Server([_request()]);
    await _pump(tester, server);
    await _arm(tester);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    await tester.pump();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.tap(_key('req-approve'));
    await tester.pump();
    expect(_text(tester, 'req-sending'), 'Answering: Approved');
    await _send(tester);
    expect(server.posts.map((p) => '${p.$1} ${p.$2['decision']}'), ['r1 approve']);
  });

  testWidgets('one that appeared while the window was out of focus takes the first click too', (tester) async {
    final server = _Server([]);
    final h = await _pump(tester, server);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    server.cards = [_request()];
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    await _arm(tester);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.tap(_key('req-approve'));
    await _send(tester);
    expect(server.posts.map((p) => p.$1), ['r1']);
  });

  // A covered window stays "inactive" on Windows: what appeared under another one was not seen.
  testWidgets('one that appeared out of focus waits the delay again when the focus comes back with no press', (tester) async {
    final server = _Server([]);
    final h = await _pump(tester, server);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    server.cards = [_request()];
    await h.feed.checkRequests();
    await tester.pumpAndSettle();
    await _arm(tester);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump(kRequestFocusPress + const Duration(milliseconds: 50));
    expect(_action(tester, 'req-approve'), isNull);
    await _arm(tester);
    expect(_action(tester, 'req-approve'), isNotNull);
  });

  testWidgets('one that was there before the focus left is never disarmed by its return', (tester) async {
    await _pump(tester, _Server([_request()]));
    await _arm(tester);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    await tester.pump();
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.pump(kRequestFocusPress + const Duration(milliseconds: 50));
    expect(_action(tester, 'req-approve'), isNotNull);
  });

  testWidgets('coming back from off the screen disarms it again', (tester) async {
    await _pump(tester, _Server([_request()]));
    await _arm(tester);
    for (final s in [AppLifecycleState.inactive, AppLifecycleState.hidden, AppLifecycleState.paused, AppLifecycleState.hidden, AppLifecycleState.inactive, AppLifecycleState.resumed]) {
      tester.binding.handleAppLifecycleStateChanged(s);
    }
    await tester.pump();
    expect(_action(tester, 'req-approve'), isNull);
    await _arm(tester);
    expect(_action(tester, 'req-approve'), isNotNull);
  });

  // A split screen on a phone can come back into view and never say resumed.
  testWidgets('back in view without the focus, its delay starts then and the tap that focuses it is taken', (tester) async {
    final server = _Server([_request()]);
    await _pump(tester, server);
    await _arm(tester);
    for (final s in [AppLifecycleState.inactive, AppLifecycleState.hidden, AppLifecycleState.inactive]) {
      tester.binding.handleAppLifecycleStateChanged(s);
    }
    await tester.pump();
    expect(_action(tester, 'req-approve'), isNull);
    await _arm(tester);
    tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await tester.tap(_key('req-approve'));
    await _send(tester);
    expect(server.posts.map((p) => p.$1), ['r1']);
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
    // Tall enough that the dialog's button is not under the pop-up.
    tester.view.physicalSize = const Size(800, 1000);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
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
    expect(_text(tester, 'req-meta'), anyOf(contains('Expires in 29 min'), contains('Expires in 30 min')));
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
    expect(stored.keys, ['sup-card:r1@$_at']);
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

  // #849 - a swipe is not handlePopRoute: a page that takes the gesture is popped instead of asking the app.
  testWidgets('a swipe Back closes the pop-up, not the page under it', (tester) async {
    final server = _Server([_request()]);
    final popup = RequestPopup();
    final back = _AppBack(popup);
    tester.binding.addObserver(back);
    addTearDown(() => tester.binding.removeObserver(back));
    await _pump(tester, server, popup: popup, theme: AppTheme.dark);
    Navigator.of(tester.element(find.byKey(const ValueKey('app-field'))))
        .push(MaterialPageRoute<void>(builder: (_) => const Scaffold(body: Text('a page'))));
    await tester.pumpAndSettle();
    await _arm(tester);
    Future<void> send(String method, [Map<String, Object>? event]) => tester.binding.defaultBinaryMessenger
        .handlePlatformMessage('flutter/backgesture', const StandardMethodCodec().encodeMethodCall(MethodCall(method, event)), (_) {});
    await send('startBackGesture', {'touchOffset': <double>[5, 300], 'progress': 0.0, 'swipeEdge': 0});
    await tester.pump();
    await send('commitBackGesture');
    await tester.pumpAndSettle();
    expect(_key('req-popup'), findsNothing);
    expect(find.text('a page'), findsOneWidget);
    expect(server.posts, isEmpty);
  }, variant: TargetPlatformVariant.only(TargetPlatform.android));

  testWidgets('a small phone at twice the text size keeps every button on screen', (tester) async {
    tester.view.physicalSize = const Size(360, 640);
    tester.view.devicePixelRatio = 1;
    tester.platformDispatcher.textScaleFactorTestValue = 2;
    addTearDown(tester.view.reset);
    addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
    final server = _Server([_request(asker: 'גשר\u202E ${'very long name ' * 12}', does: 'אישור מפעיל session.\n' * 30)]);
    await _pump(tester, server);
    expect(tester.takeException(), isNull);
    expect(_text(tester, 'req-title'), contains('very long name'));
    for (final k in ['req-approve', 'req-dismiss', 'req-later', 'req-close']) {
      final r = tester.getRect(_key(k));
      expect(r.top >= 0 && r.bottom <= 640 && r.left >= 0 && r.right <= 360, isTrue, reason: '$k at $r');
    }
  });

  // #763: a start task can be thousands of characters. The pop-up folds it as the card on Now does.
  testWidgets('a long task shows its start, opens in place, and the buttons do not move', (tester) async {
    final task = '1. Update the first machine.\n${'2. Check the next one and say what you saw. ' * 100}\nTHE END';
    final server = _Server([_request(does: task)]);
    await _pump(tester, server);
    await _arm(tester);
    expect(find.textContaining('THE END'), findsNothing);
    final approve = tester.getRect(_key('req-approve'));
    await tester.ensureVisible(_key('req-fact-more-Task'));
    await tester.tap(_key('req-fact-more-Task'));
    await tester.pumpAndSettle();
    expect(find.text(task), findsOneWidget);
    expect(tester.getRect(_key('req-approve')), approve);
    expect(server.posts, isEmpty);
  });

  testWidgets('an older server sends no request: nothing pops', (tester) async {
    final server = _Server([_request()..remove('request')]);
    await _pump(tester, server);
    expect(_key('req-popup'), findsNothing);
  });

  testWidgets('h. an Azure DevOps request has no facts: the whole change is shown', (tester) async {
    final change = {
      ..._request(),
      'cls': 'ado-change',
      'text': 'Comment, added to the history:\n  > ship it on Friday',
      'request': {..._request()['request'] as Map<String, dynamic>, 'facts': const [], 'note': 'Approve adds this comment to work item 12.'},
    };
    final server = _Server([change]);
    final h = await _pump(tester, server);
    expect(_text(tester, 'req-facts'), allOf(contains('Change'), contains('ship it on Friday')));
    await _arm(tester);
    server.cards = [{...change, 'text': 'Comment, added to the history:\n  > delete it'}];
    await h.feed.checkRequests();
    await tester.pump();
    expect(_action(tester, 'req-approve'), isNull, reason: 'changed words disarm it');
    expect(find.textContaining('Updated while you were looking'), findsOneWidget);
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

  testWidgets('#868 one whose alert is held pops up, and is announced once the hold ends', (tester) async {
    Map<String, dynamic> held() => {..._request(), 'request': {..._request()['request'] as Map<String, dynamic>, 'quietHeld': true}};
    final server = _Server([held()]);
    final popup = RequestPopup();
    final told = <String>[];
    popup.onArrived = (c) => told.add(c.id);
    final h = await _pump(tester, server, popup: popup);
    await _reread(tester, h.feed);
    expect(_key('req-popup'), findsOneWidget);
    expect(told, isEmpty);
    server.cards = [_request()];
    await _reread(tester, h.feed);
    await _reread(tester, h.feed);
    expect(told, ['sup-card:r1']);
  });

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

  testWidgets('b. a close under way never pops up, is not counted and raises no toast', (tester) async {
    final popup = RequestPopup();
    final told = <String>[];
    popup.onArrived = (c) => told.add(c.id);
    final server = _Server([_closing()]);
    final h = await _pump(tester, server, popup: popup);
    expect(_key('req-popup'), findsNothing);
    server.cards = [_closing(), _request(id: 'r2')];
    await _reread(tester, h.feed);
    expect(_text(tester, 'req-meta'), isNot(contains(' of ')));
    expect(told, ['sup-card:r2']);
  });

  testWidgets('b. one on screen that another device approved says it is closing, with only OK', (tester) async {
    final server = _Server([_close()]);
    final h = await _pump(tester, server);
    server.cards = [_closing()];
    await _reread(tester, h.feed);
    expect(_text(tester, 'req-gone'), _closingSaid);
    expect(_text(tester, 'req-meta'), 'Approved, closing');
    expect(_key('req-ok'), findsOneWidget);
    for (final k in ['req-approve', 'req-dismiss', 'req-later', 'req-close']) {
      expect(_key(k), findsNothing, reason: k);
    }
    // The session closed: what was said stays until OK.
    server.cards = [];
    await _reread(tester, h.feed);
    expect(_text(tester, 'req-gone'), _closingSaid);
  });

  testWidgets('a tap on the alert of a close under way says so', (tester) async {
    final h = await _pump(tester, _Server([_closing()]));
    h.popup.openFromTap('r1');
    await tester.pumpAndSettle();
    expect(_text(tester, 'req-gone'), _closingSaid);
  });

  for (final (name, flag, reason) in [
    ('closing', 'closing', 'Approved. It closes by itself once it confirms.'),
    ('already gone', 'ended', 'That session was already gone: nothing was closed by this card.'),
  ]) {
    testWidgets('c. Approve answered "$name" shows the server\'s reason with only OK', (tester) async {
      final server = _Server([_close()]);
      server.decide = (_) async {
        server.cards = [];
        return http.Response(jsonEncode({'closed': false, flag: true, 'reason': reason}), 200);
      };
      await _pump(tester, server);
      await _arm(tester);
      await tester.tap(_key('req-approve'));
      await _send(tester);
      expect(_text(tester, 'req-gone'), reason);
      expect(_key('req-ok'), findsOneWidget);
      expect(_key('req-refusal'), findsNothing);
      expect(_key('req-approve'), findsNothing);
    });
  }

  testWidgets('c. Approve of a message its session cannot take yet says that it goes by itself, with only OK', (tester) async {
    const said = 'Approved. It is sent by itself as soon as the session can take it. Now it is working.';
    Map<String, dynamic> message([Map<String, dynamic> more = const {}]) => {
          ..._close({'ask': 'message', 'title': 'Duet bridge asks to send a message to "Build"', ...more}),
          'cls': 'message',
        };
    final popup = RequestPopup();
    final told = <String>[];
    popup.onArrived = (c) => told.add(c.id);
    final server = _Server([message()]);
    server.decide = (_) async {
      server.cards = [
        message({'state': 'sending', 'said': said, 'decisions': ['dismiss'], 'expiresAt': null}),
      ];
      return http.Response(jsonEncode({'delivered': false, 'waiting': true, 'reason': said}), 200);
    };
    final h = await _pump(tester, server, popup: popup);
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await _send(tester);
    await _reread(tester, h.feed);
    expect(_text(tester, 'req-gone'), said);
    expect(_text(tester, 'req-meta'), 'Approved, waiting to send');
    expect(_key('req-ok'), findsOneWidget);
    expect(_key('req-approve'), findsNothing);
    expect(told, ['sup-card:r1'], reason: 'one that waits for its session is no new request');
  });

  testWidgets('d. a stopped close pops up and toasts again although it was closed here', (tester) async {
    final popup = RequestPopup();
    final told = <String>[];
    popup.onArrived = (c) => told.add(c.id);
    final server = _Server([_close()]);
    final h = await _pump(tester, server, popup: popup);
    await _arm(tester);
    await tester.tap(_key('req-close'));
    await tester.pumpAndSettle();
    server.cards = [_stopped()];
    await _reread(tester, h.feed);
    expect(_text(tester, 'req-meta'), startsWith('Not closed yet'));
    expect(_text(tester, 'req-said'), 'Not closed: there is unsent text in its box.');
    expect(_text(tester, 'req-approve'), 'Close anyway');
    expect(_text(tester, 'req-dismiss'), 'Keep it open');
    expect(told, ['sup-card:r1', 'sup-card:r1']);
  });

  testWidgets('d. and although it was approved here, saying what is left and not that the answer was not taken', (tester) async {
    final popup = RequestPopup();
    final told = <String>[];
    popup.onArrived = (c) => told.add(c.id);
    final server = _Server([_close()]);
    server.decide = (_) async {
      server.cards = [_closing()];
      return http.Response(jsonEncode({'closed': false, 'closing': true, 'reason': _closingSaid}), 200);
    };
    final h = await _pump(tester, server, popup: popup);
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await _send(tester);
    await _arm(tester);
    await tester.tap(_key('req-ok'));
    await tester.pumpAndSettle();
    server.cards = [_stopped()];
    await _reread(tester, h.feed);
    expect(_text(tester, 'req-said'), 'Not closed: there is unsent text in its box.');
    expect(find.textContaining('still asks'), findsNothing);
    expect(told, ['sup-card:r1', 'sup-card:r1']);
  });

  testWidgets('e. Close anyway names the reason read at the press, as served; a changed one re-arms', (tester) async {
    const skew = 20 * 60000;
    final server = _Server([_stopped(skew: skew)])..skew = skew;
    server.decide = (_) async => http.Response('{"closed":true}', 200);
    final h = await _pump(tester, server);
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await tester.pump();
    // Another reason arrives while the press can still be taken back.
    server.cards = [_stopped(after: 9000, said: 'Not closed: a pull request is open.', skew: skew)];
    await h.feed.checkRequests();
    await _send(tester);
    expect(server.posts.single.$2, {'decision': 'approve', 'anyway': _at + skew + 5000});
  });

  testWidgets('e. an Approve still held is not sent when the close came back stopped meanwhile', (tester) async {
    // The same card as it was before it stopped: still waiting for Approve.
    final pending = _stopped();
    pending['request'] = <String, dynamic>{...(pending['request'] as Map).cast<String, dynamic>()}
      ..remove('state')
      ..remove('said')
      ..remove('anyway');
    final server = _Server([pending]);
    final h = await _pump(tester, server);
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await tester.pump();
    server.cards = [_stopped(after: 9000, said: 'Not closed: a pull request is open.')];
    await h.feed.checkRequests();
    await _send(tester);
    expect(server.posts, isEmpty);
    expect(_text(tester, 'req-refusal'), contains('has changed'));
  });

  testWidgets('#966 on a request to close, Close is the button that closes the session, and Hide puts the pop-up away', (tester) async {
    final server = _Server([_close()]);
    await _pump(tester, server);
    await _arm(tester);
    expect(_text(tester, 'req-approve'), 'Close');
    expect(_text(tester, 'req-dismiss'), 'Keep it open');
    expect(_text(tester, 'req-close'), 'Hide');
    await tester.tap(find.widgetWithText(FilledButton, 'Close'));
    await tester.pump();
    expect(_text(tester, 'req-sending'), 'Answering: Close');
    await _send(tester);
    expect(server.posts.map((p) => '${p.$1} ${p.$2['decision']}'), ['r1 approve']);
    expect(_key('req-popup'), findsNothing);
  });

  testWidgets('#966 a close that fails under the press says why once: no second alert, and quiet once hidden', (tester) async {
    final popup = RequestPopup();
    final told = <String>[];
    popup.onArrived = (c) => told.add(c.id);
    final server = _Server([_close()]);
    server.decide = (_) async {
      server.cards = [_stopped()];
      return http.Response(jsonEncode({'closed': false, 'refused': 'draft', 'reason': 'Not closed: there is unsent text in its box.', 'stopped': true}), 409);
    };
    final h = await _pump(tester, server, popup: popup);
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await _send(tester);
    await _reread(tester, h.feed);
    expect(find.textContaining('there is unsent text in its box.'), findsOneWidget);
    expect(find.textContaining('Updated while you were looking'), findsNothing);
    expect(told, ['sup-card:r1']);
    await _arm(tester);
    await tester.tap(_key('req-close'));
    await tester.pumpAndSettle();
    for (var i = 0; i < 3; i++) {
      await _reread(tester, h.feed);
      expect(_key('req-popup'), findsNothing);
    }
    expect(told, ['sup-card:r1']);
  });

  testWidgets('#966 nothing on it changes while a finger is on it, and what is pressed is what was read', (tester) async {
    final server = _Server([_stopped()]);
    server.decide = (_) async => http.Response('{"closed":true}', 200);
    final h = await _pump(tester, server);
    await _arm(tester);
    final finger = await tester.startGesture(tester.getCenter(_key('req-approve')));
    server.cards = [_stopped(after: 9000, said: 'Not closed: a pull request is open.')];
    await _reread(tester, h.feed);
    expect(_text(tester, 'req-said'), 'Not closed: there is unsent text in its box.');
    expect(_action(tester, 'req-approve'), isNotNull);
    await finger.up();
    await _send(tester);
    expect(server.posts.single.$2, {'decision': 'approve', 'anyway': _at + 5000});
  });

  testWidgets('#966 a close approved here that comes back later, still on screen, is alerted like any other', (tester) async {
    final popup = RequestPopup();
    final told = <String>[];
    popup.onArrived = (c) => told.add(c.id);
    final server = _Server([_close()]);
    server.decide = (_) async {
      server.cards = [_closing()];
      return http.Response(jsonEncode({'closed': false, 'closing': true, 'reason': _closingSaid}), 200);
    };
    final h = await _pump(tester, server, popup: popup);
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await _send(tester);
    await _reread(tester, h.feed);
    expect(_text(tester, 'req-gone'), _closingSaid);
    // Nobody pressed OK; minutes later the session says something is open.
    server.cards = [_stopped()];
    await _reread(tester, h.feed);
    expect(_text(tester, 'req-said'), 'Not closed: there is unsent text in its box.');
    expect(told, ['sup-card:r1', 'sup-card:r1']);
  });

  testWidgets('#966 an alert tapped with a finger on the pop-up: the card under it stays, and the tapped one shows when it lifts', (tester) async {
    final server = _Server([_close()]);
    final h = await _pump(tester, server);
    await _arm(tester);
    final finger = await tester.startGesture(tester.getCenter(_key('req-title')));
    server.cards = [_close(), _request(id: 'r2', asker: 'Other')];
    h.popup.openFromTap('r2');
    await tester.pumpAndSettle();
    expect(h.popup.gone, isNull);
    expect(h.popup.card?.id, 'sup-card:r1');
    await finger.up();
    await tester.pumpAndSettle();
    expect(h.popup.gone, isNull);
    expect(h.popup.card?.id, 'sup-card:r2');
  });

  testWidgets('#966 a finger that only rested on it, or slid away, lets the change through', (tester) async {
    final server = _Server([_stopped()]);
    final h = await _pump(tester, server);
    await _arm(tester);
    final finger = await tester.startGesture(tester.getCenter(_key('req-title')));
    server.cards = [_stopped(after: 9000, said: 'Not closed: a pull request is open.')];
    await _reread(tester, h.feed);
    expect(_text(tester, 'req-said'), 'Not closed: there is unsent text in its box.');
    await finger.cancel();
    await tester.pumpAndSettle();
    expect(_text(tester, 'req-said'), 'Not closed: a pull request is open.');
    expect(_action(tester, 'req-approve'), isNull, reason: 'new words: the buttons are dead for a second');
    expect(server.posts, isEmpty);
  });

  testWidgets('e. a changed reason disarms the buttons', (tester) async {
    final server = _Server([_stopped()]);
    final h = await _pump(tester, server);
    await _arm(tester);
    // The words alone, under the same stamp.
    server.cards = [_stopped(said: 'Not closed: a pull request is open.')];
    await h.feed.checkRequests();
    await tester.pump();
    expect(_action(tester, 'req-approve'), isNull);
    expect(_text(tester, 'req-said'), 'Not closed: a pull request is open.');
  });

  testWidgets('e. Try again waives nothing', (tester) async {
    final server = _Server([_stopped(anyway: false)]);
    await _pump(tester, server);
    expect(_text(tester, 'req-approve'), 'Try again');
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await _send(tester);
    expect(server.posts.single.$2, {'decision': 'approve'});
  });

  testWidgets('f. a stopped close that expires says the session stays open', (tester) async {
    final server = _Server([_stopped()]);
    final h = await _pump(tester, server);
    server.ahead = const Duration(hours: 2);
    h.popup.recheck();
    await tester.pumpAndSettle();
    expect(_text(tester, 'req-gone'), 'Expired. The session stays open.');
  });

  testWidgets('g. a server that says no Later gets no Later here', (tester) async {
    final card = _request();
    (card['request'] as Map).remove('later');
    await _pump(tester, _Server([card]));
    expect(_key('req-later'), findsNothing);
    expect(_key('req-approve'), findsOneWidget);
  });

  testWidgets('only the served decisions are offered', (tester) async {
    await _pump(tester, _Server([_close({'decisions': ['dismiss']})]));
    expect(_key('req-approve'), findsNothing);
    expect(_key('req-later'), findsNothing);
    expect(_key('req-dismiss'), findsOneWidget);
  });

  testWidgets('i. a refusal that retired the card says why, with only OK, and it does not come back', (tester) async {
    final server = _Server([_request()])
      ..decide = (_) async => http.Response('{"started":false,"refused":"start","reason":"That project is gone.","retired":true}', 409);
    final h = await _pump(tester, server);
    await _arm(tester);
    await tester.tap(_key('req-approve'));
    await _send(tester);
    expect(_text(tester, 'req-gone'), 'Not approved: That project is gone.');
    expect(_key('req-approve'), findsNothing);
    await _arm(tester);
    await tester.tap(_key('req-ok'));
    await tester.pumpAndSettle();
    // Still listed by a read that is behind.
    await _reread(tester, h.feed);
    expect(_key('req-popup'), findsNothing);
  });
}
