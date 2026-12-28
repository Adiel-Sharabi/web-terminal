// #988 - the same cloud sessions on two servers: one row each, opened through one that answers; an open
// chat moves to the other when its server goes away; nothing is sent or started twice because of it.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/cloud_models.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/cloud_session_screen.dart';
import 'package:ai_terminal/services/cloud_feed.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/cloud_start_form.dart';

import 'support/cloud_server.dart';

const _a = cloudTestServer, _b = cloudTestPeer;
const _both = [_a, _b];

CloudSession _s(Map<String, dynamic> json) => CloudSession.fromJson(json)!;

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 5; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

void main() {
  late Map<String, FakeCloud> clouds;
  late CloudFeed feed;

  setUp(() {
    SharedPreferences.setMockInitialValues({});
    CloudStartDraft.clear();
    clouds = {_a.baseUrl: FakeCloud(), _b.baseUrl: FakeCloud()};
    feed = CloudFeed(clientBuilder: (s) => clouds[s.baseUrl]!.client(s));
  });
  FakeCloud a() => clouds[_a.baseUrl]!;
  FakeCloud b() => clouds[_b.baseUrl]!;
  void stop(ServerConfig s) => clouds[s.baseUrl]!.down.add(Uri.parse(s.baseUrl).host);

  List<String> rows() =>
      [for (final r in feed.rows(_both)) '${r.server.name} ${r.session.id}${r.alone ? ' alone' : ''}'];

  group('one row per session', () {
    test('opened through the one that started it, newest first; alone when only one has it', () async {
      a().sessions = [cloudJson(id: 'local-1', copy: true), cloudJson(id: 'local-2', url: 'u2', createdAt: 9000)];
      b().sessions = [cloudJson(id: 'local-1')];
      await feed.refresh(_both);
      expect(rows(), ['Home local-2 alone', 'Lab local-1']);
    });

    test('one that does not answer is passed over, and used when it is the only one', () async {
      a().sessions = [cloudJson(id: 'local-1'), cloudJson(id: 'local-2', url: 'u2')];
      b().sessions = [cloudJson(id: 'local-1', copy: true)];
      await feed.refresh(_both);
      expect(rows().first, 'Home local-1');
      stop(_a);
      await feed.refresh(_both);
      expect(rows(), containsAll(['Lab local-1', 'Home local-2 alone']));
    });

    test('one whose own read fails is passed over too', () async {
      a().sessions = [cloudJson(id: 'local-1', readError: 'another account')];
      b().sessions = [cloudJson(id: 'local-1', copy: true)];
      await feed.refresh(_both);
      expect(rows(), ['Lab local-1']);
    });

    test('the same cloud session under two ids is one row; two without an address are two', () async {
      a().sessions = [cloudJson(id: 'local-1'), cloudJson(id: 'local-3', url: null)];
      b().sessions = [cloudJson(id: 'local-2'), cloudJson(id: 'local-4', url: null)];
      await feed.refresh(_both);
      expect(rows(), hasLength(3));
    });

    test('removed on one: the list the other had before it went down does not bring it back', () async {
      a().sessions = [cloudJson(id: 'local-1')];
      b().sessions = [cloudJson(id: 'local-1', copy: true)];
      await feed.refresh(_both);
      stop(_a);
      b()
        ..sessions = []
        ..removed = ['local-1'];
      await feed.refresh(_both);
      expect(rows(), isEmpty);
    });

    test('removing takes it off every list here at once', () async {
      a().sessions = [cloudJson(id: 'local-1')];
      b().sessions = [cloudJson(id: 'local-1', copy: true)];
      await feed.refresh(_both);
      feed.remove(_s(cloudJson(id: 'local-1')));
      expect(rows(), isEmpty);
      // The other server answers first, and has not heard yet.
      await feed.refresh([_b]);
      expect(rows(), isEmpty);
    });
  });

  group('a star and a name (#992)', () {
    CloudSession row() => feed.rows(_both).single.session;

    test('only the server not opened through has them: one row, starred and named', () async {
      a().sessions = [cloudJson(favorite: false)];
      b().sessions = [
        cloudJson(copy: true, title: 'My name', titleAt: 50, favorite: true, favoriteRank: -7, favoriteAt: 60),
      ];
      await feed.refresh(_both);
      expect(feed.rows(_both).single.server.name, 'Home');
      expect([row().title, row().favorite, row().favoriteRank], ['My name', true, -7]);
    });

    test('a newer unstar wins over a star another server still holds', () async {
      a().sessions = [cloudJson(favorite: true, favoriteRank: -7, favoriteAt: 60)];
      b().sessions = [cloudJson(copy: true, favorite: false, favoriteAt: 90)];
      await feed.refresh(_both);
      expect(row().favorite, isFalse);
    });

    test('older servers: neither starred nor writable', () async {
      a().sessions = [cloudJson()];
      b().sessions = [cloudJson(copy: true)];
      await feed.refresh(_both);
      expect(row().favorite, isNull);
      expect(feed.writeTo(_both, row()), isNull);
    });

    test('written to a server that can save it and answers, after the time shown', () async {
      a().sessions = [cloudJson()];
      b().sessions = [cloudJson(copy: true, title: 'Old name', titleAt: 50, favorite: true, favoriteRank: -7, favoriteAt: 60)];
      await feed.refresh(_both);
      expect(await feed.mark(_both, row(), title: 'New name'), isNull);
      expect(a().patches, isEmpty, reason: 'an older server has no such route');
      // No `favorite`: that would move a starred session to the top.
      expect(b().patches, ['/api/cloud/sessions/local-1 {"title":"New name","after":50}']);
      expect(row().title, 'New name');
    });

    test('a refused move is taken back and names the server', () async {
      a().sessions = [cloudJson(favorite: true, favoriteRank: -7, favoriteAt: 60)];
      a().onPatch = (_) => FakeCloud.json({'error': 'the list could not be saved'}, 503);
      await feed.refresh([_a]);
      final refused = await feed.mark([_a], row(), favorite: true, rank: -99);
      expect(refused, (server: 'Home', why: 'the list could not be saved'));
      expect(feed.rows([_a]).single.session.favoriteRank, -7);
    });
  });

  group('an open chat', () {
    Future<void> open(WidgetTester tester) async {
      a().sessions = [cloudJson()];
      b().sessions = [cloudJson(copy: true)];
      b().messages = [turn('assistant', 'read by Lab')];
      await feed.refresh(_both);
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: CloudSessionScreen(
          server: _a,
          session: _s(cloudJson(state: 'running')),
          showServer: true,
          clientBuilder: (s) => clouds[s.baseUrl]!.client(s),
          feed: feed,
          servers: _both,
        ),
      ));
      await _settle(tester);
    }

    Future<void> close(WidgetTester tester) async {
      await tester.pumpWidget(const SizedBox());
      await _settle(tester);
    }

    Future<void> send(WidgetTester tester, String text) async {
      await tester.enterText(find.byType(TextField), text);
      await tester.pump();
      await tester.tap(find.byTooltip('Send'));
      await _settle(tester);
    }

    testWidgets('moves to the other server when its own goes away, and says which one it is on', (tester) async {
      await open(tester);
      expect(find.text('hello back'), findsOneWidget);
      expect(b().reads, 0);
      stop(_a);
      await tester.tap(find.byKey(const ValueKey('cloud-refresh')));
      await _settle(tester);
      expect(find.text('read by Lab'), findsOneWidget);
      expect(find.textContaining('· via Lab'), findsOneWidget);
      expect(find.byKey(const ValueKey('cloud-read-error')), findsNothing);
      await send(tester, 'hi Lab');
      expect(b().bodies('/message').single['text'], 'hi Lab');
      await close(tester);
    });

    testWidgets('renamed from the app bar, through the server that can; it says it is here only', (tester) async {
      a().sessions = [cloudJson()];
      b().sessions = [cloudJson(copy: true, title: 'Given on Lab', titleAt: 50, favorite: false)];
      await feed.refresh(_both);
      a().session = cloudJson(state: 'running');
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: CloudSessionScreen(
          server: _a,
          session: _s(cloudJson(state: 'running')),
          clientBuilder: (s) => clouds[s.baseUrl]!.client(s),
          feed: feed,
          servers: _both,
        ),
      ));
      await _settle(tester);
      Finder title(String t) => find.descendant(of: find.byType(AppBar), matching: find.text(t));
      // Read through a server that does not know the name.
      expect(title('Given on Lab'), findsOneWidget);
      await tester.tap(find.byKey(const ValueKey('cloud-rename')));
      await _settle(tester);
      expect(find.text('This renames it here only, not on claude.ai.'), findsOneWidget);
      await tester.enterText(find.byKey(const ValueKey('cloud-rename-field')), '  Mine  ');
      await tester.tap(find.byKey(const ValueKey('cloud-rename-confirm')));
      await _settle(tester);
      expect(b().patches, ['/api/cloud/sessions/local-1 {"title":"Mine","after":50}']);
      expect(title('Mine'), findsOneWidget);
      await close(tester);
    });

    testWidgets('both away: the messages stay, with the reason', (tester) async {
      await open(tester);
      stop(_a);
      stop(_b);
      await tester.tap(find.byKey(const ValueKey('cloud-refresh')));
      await _settle(tester);
      expect(find.text('hello back'), findsOneWidget);
      expect(find.textContaining('could not update'), findsOneWidget);
      await close(tester);
    });

    testWidgets('removed there is removed: a 404 is not looked for elsewhere', (tester) async {
      await open(tester);
      a().transcriptFailure = FakeCloud.json({'error': 'no such cloud session'}, 404);
      await tester.tap(find.byKey(const ValueKey('cloud-refresh')));
      await _settle(tester);
      expect(find.text("No longer on this server's list"), findsOneWidget);
      expect(b().reads, 0);
      await close(tester);
    });

    testWidgets('cloud sessions switched off there: it goes on through the other one', (tester) async {
      await open(tester);
      a().transcriptFailure = FakeCloud.json({'error': 'cloud sessions are not enabled on this server'}, 404);
      await tester.tap(find.byKey(const ValueKey('cloud-refresh')));
      await _settle(tester);
      expect(find.text('read by Lab'), findsOneWidget);
      await close(tester);
    });

    testWidgets('a message without an answer is repeated to its own server only', (tester) async {
      await open(tester);
      stop(_a);
      await send(tester, 'only once');
      final first = a().bodies('/message').single['requestId'];
      expect(find.text('read by Lab'), findsOneWidget, reason: 'the read after it moved on');
      await send(tester, 'only once');
      expect(b().bodies('/message'), isEmpty);
      expect(a().bodies('/message').map((m) => m['requestId']), [first, first]);
      expect(find.textContaining('through Home, which does not answer'), findsOneWidget);
      await send(tester, 'something else');
      expect(b().bodies('/message').single['text'], 'something else');
      await close(tester);
    });
  });

  testWidgets('a start without an answer is not started on the other server at the first press', (tester) async {
    Widget form(ServerConfig s) => MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: CloudStartForm(
                key: ValueKey(s.baseUrl),
                server: s,
                clientBuilder: (s) => clouds[s.baseUrl]!.client(s),
                onStarted: (_) {},
              ),
            ),
          ),
        );
    Future<void> press() async {
      await tester.tap(find.widgetWithText(FilledButton, 'Start'));
      await _settle(tester);
    }

    CloudStartDraft.fill(prompt: 'build it', project: 'demo', environment: 'Default');
    await tester.pumpWidget(form(_a));
    await _settle(tester);
    stop(_a);
    await press();
    final id = a().bodies('/sessions').single['requestId'];

    await tester.pumpWidget(form(_b));
    await _settle(tester);
    await press();
    expect(b().bodies('/sessions'), isEmpty);
    expect(find.textContaining('Home did not answer'), findsOneWidget);
    await press();
    // The same id: if a copy of the first one arrived meanwhile, the answer is that session.
    expect(b().bodies('/sessions').single['requestId'], id);
  });
}
