// #1003 - cloud sessions claude.ai archived: they are on no list, they are found under "Archived",
// and Remove can archive one too. The numbers are the edge cases of the design.
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/cloud_models.dart';
import 'package:ai_terminal/screens/cloud_archived_screen.dart';
import 'package:ai_terminal/screens/cloud_session_screen.dart';
import 'package:ai_terminal/services/cloud_feed.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/util/session_draft.dart';

import 'support/cloud_server.dart';

late FakeCloud cloud;
late CloudFeed feed;

const _id = 'local-1';
const _archivePath = 'POST /api/cloud/sessions/$_id/archive';
const _deletePath = 'DELETE /api/cloud/sessions/$_id';
const _servers = [cloudTestServer, cloudTestPeer];

final _choice = find.byKey(const ValueKey('cloud-remove-archive'));
final _confirm = find.byKey(const ValueKey('cloud-remove-confirm'));
final _remove = find.byKey(const ValueKey('cloud-remove'));

Future<void> _settle(WidgetTester tester) async {
  for (var i = 0; i < 6; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

/// The capability, as `GET /api/version` would have told it.
void _advertise([bool on = true]) =>
    SessionRepository.instance.debugSetCloudArchiveSupported(cloudTestServer.baseUrl, on);

Future<void> _open(WidgetTester tester, {String state = 'finished', String? url = 'https://claude.ai/code/session_made-up'}) async {
  cloud.session = cloudJson(state: state, url: url);
  final session = CloudSession.fromJson(cloud.session)!;
  feed.put(cloudTestServer, session);
  await tester.pumpWidget(MaterialApp(
    theme: AppTheme.dark,
    home: CloudSessionScreen(server: cloudTestServer, session: session, clientBuilder: cloud.client, feed: feed),
  ));
  await _settle(tester);
}

Future<void> _close(WidgetTester tester) async {
  await tester.pumpWidget(const SizedBox());
  // Past the snack bar's time, so that no timer is left.
  await tester.pump(const Duration(seconds: 10));
}

Future<void> _ask(WidgetTester tester) async {
  await tester.tap(_remove);
  await _settle(tester);
}

/// Remove, with "also archive it" ticked.
Future<void> _archiveAndRemove(WidgetTester tester) async {
  await _ask(tester);
  await tester.tap(_choice);
  await tester.pump();
  await tester.tap(_confirm);
  await _settle(tester);
}

List<String> _listed() => [for (final r in feed.rows(_servers)) r.session.id];

void main() {
  setUp(() {
    SharedPreferences.setMockInitialValues({});
    cloud = FakeCloud();
    feed = CloudFeed(clientBuilder: cloud.client);
    _advertise(false);
  });

  group('the lists', () {
    // One fake per host: the two servers answer differently.
    late FakeCloud a, b;
    setUp(() {
      a = FakeCloud();
      b = FakeCloud();
      feed = CloudFeed(clientBuilder: (s) => (s.baseUrl == cloudTestServer.baseUrl ? a : b).client(s));
    });

    test('1: an older server sends no archived fields, and its list is as before', () async {
      a.sessions = [cloudJson()];
      await feed.refresh(_servers);
      expect(_listed(), [_id]);
      expect(feed.archived(_servers), isEmpty);
      expect(CloudSession.fromJson(cloudJson())!.archived, isFalse);
    });

    test('8: archived on one server drops the row from every server, by id or by address', () async {
      a.archived = [archivedMark(_id), archivedMark('local-other', url: 'u2')];
      b.sessions = [cloudJson(copy: true), cloudJson(id: 'local-2', url: 'u2'), cloudJson(id: 'local-3', url: 'u3')];
      await feed.refresh(_servers);
      expect(_listed(), ['local-3']);
      expect(feed.archived(_servers).map((e) => e.mark.id), [_id, 'local-other']);
    });

    test('8: a server that stopped answering does not keep a listed session hidden', () async {
      a.archived = [archivedMark(_id)];
      await feed.refresh(_servers);
      a.down.add(Uri.parse(cloudTestServer.baseUrl).host);
      b.sessions = [cloudJson()];
      await feed.refresh(_servers);
      expect(_listed(), [_id]);
      expect(feed.archived(_servers), isEmpty);
      // Where no server that answers lists it, what was last read stands.
      b.sessions = [];
      await feed.refresh(_servers);
      expect(feed.archived(_servers), hasLength(1));
    });

    test('8: and what it last listed does not show a session another says is archived', () async {
      a.sessions = [cloudJson()];
      await feed.refresh(_servers);
      a.down.add(Uri.parse(cloudTestServer.baseUrl).host);
      b.archived = [archivedMark(_id)];
      await feed.refresh(_servers);
      expect(_listed(), isEmpty);
    });

    test('21: a view of an archived session never puts the row back; an unarchived one returns', () async {
      a.sessions = [cloudJson()];
      await feed.refresh(_servers);
      feed.put(cloudTestServer, CloudSession.fromJson(cloudJson(archived: true))!);
      expect(_listed(), isEmpty);
      expect(feed.listingFor(cloudTestServer.baseUrl)!.sessions, isEmpty);
      expect(feed.archived(_servers), hasLength(1));
      feed.put(cloudTestServer, CloudSession.fromJson(cloudJson())!);
      expect(_listed(), [_id]);
      expect(feed.archived(_servers), isEmpty);
    });

    test('a removed one is not counted as archived', () async {
      a.archived = [archivedMark(_id)];
      await feed.refresh(_servers);
      feed.remove(CloudSession.fromJson(cloudJson())!);
      expect(feed.archived(_servers), isEmpty);
    });
  });

  testWidgets('1: a server without the capability: today\'s question, a bare DELETE, no archive', (tester) async {
    await _open(tester);
    await _ask(tester);
    expect(find.text('It stays in your claude.ai list; it is only taken off the list here.'), findsOneWidget);
    expect(_choice, findsNothing);
    await tester.tap(_confirm);
    await _settle(tester);
    expect(cloud.writes, [_deletePath]);
    await _close(tester);
  });

  testWidgets('1: no archive route (404): no DELETE is sent', (tester) async {
    _advertise();
    cloud.onArchive = (_) => FakeCloud.json({'error': 'not found'}, 404);
    await _open(tester);
    await _archiveAndRemove(tester);
    expect(cloud.writes, [_archivePath]);
    expect(find.textContaining('Nothing was removed'), findsOneWidget);
    expect(_listed(), [_id]);
    await _close(tester);
  });

  testWidgets('the choice archives first, then removes; it starts off each time', (tester) async {
    _advertise();
    await _open(tester);
    await _ask(tester);
    expect(find.text('Remove deletes the saved copy on every server.'), findsOneWidget);
    expect(find.text('It stays in your claude.ai list.'), findsOneWidget);
    expect(tester.widget<CheckboxListTile>(_choice).value, isFalse);
    await tester.tap(_choice);
    await tester.pump();
    expect(find.text('It stays in your claude.ai list.'), findsNothing);
    await tester.tap(find.text('Cancel'));
    await _settle(tester);
    expect(cloud.writes, isEmpty);
    await _ask(tester);
    expect(tester.widget<CheckboxListTile>(_choice).value, isFalse);
    await tester.tap(_choice);
    await tester.pump();
    await tester.tap(_confirm);
    await _settle(tester);
    expect(cloud.writes, [_archivePath, _deletePath]);
    expect(_listed(), isEmpty);
    expect(feed.archived(_servers), isEmpty);
    await _close(tester);
  });

  testWidgets('not ticked: only the DELETE', (tester) async {
    _advertise();
    await _open(tester);
    await _ask(tester);
    await tester.tap(_confirm);
    await _settle(tester);
    expect(cloud.writes, [_deletePath]);
    await _close(tester);
  });

  for (final (name, answer, said) in <(String, FutureOr<http.Response> Function(http.Request), String)>[
    (
      'it may have gone through',
      (_) => FakeCloud.json({'error': 'no answer in time', 'maybeArchived': true}, 502),
      'It may have been archived at claude.ai; nothing was removed here.'
    ),
    (
      'refused',
      (_) => FakeCloud.json({'error': 'this account cannot reach it'}, 502),
      'Could not archive it at claude.ai: this account cannot reach it. Nothing was removed.'
    ),
    (
      'a gateway answered for it',
      (_) => http.Response('', 502),
      'It may have been archived at claude.ai; nothing was removed here.'
    ),
    (
      'the gateway gave up',
      (_) => http.Response('', 504),
      'It may have been archived at claude.ai; nothing was removed here.'
    ),
    (
      'no answer at all',
      (r) => throw http.ClientException('gone', r.url),
      'It may have been archived at claude.ai; nothing was removed here.'
    ),
  ]) {
    testWidgets('5: an archive that failed removes nothing: $name', (tester) async {
      _advertise();
      cloud.onArchive = answer;
      await _open(tester);
      await _archiveAndRemove(tester);
      expect(cloud.writes, [_archivePath]);
      expect(find.text(said), findsOneWidget);
      expect(find.byType(CloudSessionScreen), findsOneWidget);
      expect(_listed(), [_id]);
      await _close(tester);
    });
  }

  testWidgets('6: archived but not removed: it stays hidden; a later 404 is done', (tester) async {
    _advertise();
    cloud.onDelete = (_) => FakeCloud.json({'error': 'disk full'}, 500);
    await _open(tester);
    await _archiveAndRemove(tester);
    expect(find.text('Archived at claude.ai, but could not remove it: disk full'), findsOneWidget);
    expect(find.byKey(const ValueKey('cloud-archived')), findsOneWidget);
    expect(_listed(), isEmpty);
    expect(feed.archived(_servers), hasLength(1));

    cloud.onDelete = (_) => FakeCloud.json({'error': 'no such cloud session'}, 404);
    await tester.pump(const Duration(seconds: 10));
    await _ask(tester);
    expect(_choice, findsNothing, reason: 'it is archived already');
    expect(find.text('It stays archived at claude.ai.'), findsOneWidget);
    await tester.tap(_confirm);
    await _settle(tester);
    expect(cloud.writes, [_archivePath, _deletePath, _deletePath]);
    expect(feed.archived(_servers), isEmpty);
    expect(feed.listingFor(cloudTestServer.baseUrl)!.removed, contains(_id));
    await _close(tester);
  });

  testWidgets('21: a send refused as archived says so, keeps the words and hides the row', (tester) async {
    cloud.onMessage = (_) => FakeCloud.json({'error': 'the session is archived', 'reason': 'archived'}, 409);
    await _open(tester);
    await tester.enterText(find.byType(TextField), 'one more thing');
    await tester.pump();
    await tester.tap(find.byTooltip('Send'));
    await _settle(tester);
    expect(find.text('Not sent: it is archived at claude.ai.'), findsOneWidget);
    expect(tester.widget<TextField>(find.byType(TextField)).controller!.text, 'one more thing');
    final prefs = await SharedPreferences.getInstance();
    expect(prefs.getString(sessionDraftKey('cloud_$_id')), 'one more thing');
    expect(find.byKey(const ValueKey('cloud-archived')), findsOneWidget);
    expect(_listed(), isEmpty);
    await _close(tester);
  });

  testWidgets('21: the conversation of an archived one still reads, and its row stays away', (tester) async {
    cloud.session = cloudJson(archived: true);
    final session = CloudSession.fromJson(cloud.session)!;
    await tester.pumpWidget(MaterialApp(
      theme: AppTheme.dark,
      home: CloudSessionScreen(server: cloudTestServer, session: session, clientBuilder: cloud.client, feed: feed),
    ));
    await _settle(tester);
    expect(find.text('hello back'), findsOneWidget);
    expect(find.text('Archived at claude.ai'), findsOneWidget);
    expect(find.byType(TextField), findsOneWidget);
    expect(_listed(), isEmpty);
    await _close(tester);
  });

  testWidgets('22: the Archived list opens and removes, and takes only archived ones', (tester) async {
    _advertise();
    cloud.archived = [archivedMark(_id)];
    cloud.archivedSessions = [
      cloudJson(title: 'Old work', archived: true),
      cloudJson(id: 'local-7', url: 'u7', title: 'Not archived'),
    ];
    cloud.session = cloudJson(title: 'Old work', archived: true);
    unawaited(feed.refreshServer(cloudTestServer));
    await _settle(tester);
    await tester.pumpWidget(
        MaterialApp(theme: AppTheme.dark, home: CloudArchivedScreen(servers: const [cloudTestServer], feed: feed)));
    await _settle(tester);
    expect(cloud.requests.where((r) => r.url.queryParameters['archived'] == '1'), hasLength(1));
    expect(find.text('Old work'), findsOneWidget);
    expect(find.text('Not archived'), findsNothing);

    await tester.tap(find.byKey(const ValueKey('cloud-archived-open-$_id')));
    await _settle(tester);
    expect(find.byType(CloudSessionScreen), findsOneWidget);
    expect(find.text('hello back'), findsOneWidget);
    await tester.pageBack();
    await _settle(tester);

    await tester.tap(find.byKey(const ValueKey('cloud-archived-remove-$_id')));
    await _settle(tester);
    expect(_choice, findsNothing);
    await tester.tap(_confirm);
    await _settle(tester);
    expect(cloud.writes, [_deletePath]);
    expect(find.text('Old work'), findsNothing);
    expect(find.text('Nothing archived'), findsOneWidget);
    expect(feed.archived(const [cloudTestServer]), isEmpty);
    await _close(tester);
  });

  testWidgets('22: a list that cannot be read says so', (tester) async {
    cloud.archived = [archivedMark(_id)];
    unawaited(feed.refreshServer(cloudTestServer));
    await _settle(tester);
    cloud.down.add(Uri.parse(cloudTestServer.baseUrl).host);
    await tester.pumpWidget(
        MaterialApp(theme: AppTheme.dark, home: CloudArchivedScreen(servers: const [cloudTestServer], feed: feed)));
    await _settle(tester);
    expect(find.textContaining('Could not read the archived list of Home'), findsOneWidget);
    await _close(tester);
  });

  testWidgets('25: no claude.ai session: no archive choice', (tester) async {
    _advertise();
    await _open(tester, url: null);
    await _ask(tester);
    expect(find.text('Remove deletes the saved copy on every server.'), findsOneWidget);
    expect(_choice, findsNothing);
    expect(find.text('This session is still working.'), findsNothing);
    await _close(tester);
  });

  for (final state in ['running', 'waiting']) {
    testWidgets('25: $state: the question says it is still working', (tester) async {
      _advertise();
      await _open(tester, state: state);
      await _ask(tester);
      expect(find.text('This session is still working.'), findsOneWidget);
      expect(_choice, findsOneWidget);
      await _close(tester);
    });
  }

  testWidgets('25: a message going out (409): nothing is removed', (tester) async {
    _advertise();
    cloud.onArchive = (_) => FakeCloud.json({'error': 'a message is going out'}, 409);
    await _open(tester);
    await _archiveAndRemove(tester);
    expect(cloud.writes, [_archivePath]);
    expect(find.text('Could not archive it at claude.ai: a message is going out. Nothing was removed.'), findsOneWidget);
    await _close(tester);
  });
}
