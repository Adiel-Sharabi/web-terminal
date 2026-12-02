// #595 - a session a person starts is pinned to the favorites by default.
//
// The wire rule lives in ApiClient.createSession (`favorite: true` is sent only when asked for,
// and an older server's missing echo falls back to PATCH /favorite); the person paths ask for it
// through PinStartedSettings ("Pin sessions I start", ON unless turned off). An agent's call
// goes through the API, never through these paths, so it sends nothing.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/settings_screen.dart';
import 'package:ai_terminal/services/pin_started_settings.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/new_session_sheet.dart';
import 'package:ai_terminal/widgets/session_action_sheet.dart';

const _server = ServerConfig(name: 'Home', baseUrl: 'http://x', bearerToken: 't');

Session _claudeSession() => Session(
      id: 'sess-1',
      name: 'my-project',
      cwd: r'C:\dev\my-project',
      status: 'idle',
      claudeSessionId: 'claude-abc',
      lastActivity: 0,
      notifyLevel: 'important',
      server: _server,
      autoCommand: '',
    );

/// A client whose server answers every create with [createReply] and records each request.
ApiClient _client(List<http.Request> seen, {String createReply = '{"id":"s1","name":"n"}', int favoriteStatus = 200}) {
  return ApiClient(_server, httpClient: MockClient((req) async {
    seen.add(req);
    if (req.method == 'POST' && req.url.path == '/api/sessions') return http.Response(createReply, 200);
    if (req.method == 'PATCH' && req.url.path.endsWith('/favorite')) return http.Response('{}', favoriteStatus);
    return http.Response('{}', 200);
  }));
}

Map<String, dynamic> _createBody(List<http.Request> seen) =>
    jsonDecode(seen.firstWhere((r) => r.method == 'POST' && r.url.path == '/api/sessions').body) as Map<String, dynamic>;

List<http.Request> _favoritePatches(List<http.Request> seen) =>
    seen.where((r) => r.method == 'PATCH' && r.url.path.endsWith('/favorite')).toList();

void main() {
  group('PinStartedSettings', () {
    test('is ON when nothing was ever chosen', () async {
      SharedPreferences.setMockInitialValues({});
      expect(await PinStartedSettings.instance.restore(), isTrue);
    });

    test('keeps a choice to turn it off, and to turn it on again', () async {
      SharedPreferences.setMockInitialValues({});
      await PinStartedSettings.instance.setEnabled(false);
      expect(await PinStartedSettings.instance.restore(), isFalse);
      await PinStartedSettings.instance.setEnabled(true);
      expect(await PinStartedSettings.instance.restore(), isTrue);
    });
  });

  group('ApiClient.createSession favorite', () {
    test('sends favorite:true only when asked to', () async {
      final seen = <http.Request>[];
      await _client(seen).createSession(name: 'a', favorite: true);
      expect(_createBody(seen)['favorite'], isTrue);
    });

    test('an agent-style call sends no favorite field at all, and never pins', () async {
      final seen = <http.Request>[];
      final created = await _client(seen).createSession(name: 'a');
      expect(_createBody(seen).containsKey('favorite'), isFalse);
      expect(_favoritePatches(seen), isEmpty);
      expect(created.favorite, isFalse);
      expect(created.favoriteRank, isNull);
    });

    test('takes the pin the server recorded, with its rank, and asks for nothing more', () async {
      final seen = <http.Request>[];
      final created = await _client(seen, createReply: '{"id":"s1","name":"n","favorite":true,"favoriteRank":1700000000000}')
          .createSession(favorite: true);
      expect(created.favorite, isTrue);
      expect(created.favoriteRank, 1700000000000);
      expect(_favoritePatches(seen), isEmpty);
    });

    test('an answer that says it is not pinned is believed (no second ask)', () async {
      final seen = <http.Request>[];
      final created = await _client(seen, createReply: '{"id":"s1","name":"n","favorite":false,"favoriteRank":null}')
          .createSession(favorite: true);
      expect(created.favorite, isFalse);
      expect(_favoritePatches(seen), isEmpty);
    });

    test('an older server (no favorite in the answer) is asked to pin through PATCH /favorite', () async {
      final seen = <http.Request>[];
      final created = await _client(seen).createSession(favorite: true);
      final patches = _favoritePatches(seen);
      expect(patches, hasLength(1));
      expect(patches.single.url.path, '/api/sessions/s1/favorite');
      expect(jsonDecode(patches.single.body), {'favorite': true});
      expect(created.favorite, isTrue);
    });

    test('an older server that refuses the pin still returns the created session, unpinned', () async {
      final seen = <http.Request>[];
      final created = await _client(seen, favoriteStatus: 404).createSession(favorite: true);
      expect(created.id, 's1');
      expect(created.favorite, isFalse);
    });

    test('no favorite asked, no fallback PATCH either, whatever the answer says', () async {
      final seen = <http.Request>[];
      await _client(seen).createSession();
      expect(_favoritePatches(seen), isEmpty);
    });
  });

  group('Fork (createFork: the actions sheet and the app-bar menu both call it)', () {
    test('sends favorite:true by default', () async {
      SharedPreferences.setMockInitialValues({});
      final seen = <http.Request>[];
      await createFork(_client(seen), _claudeSession());
      final body = _createBody(seen);
      expect(body['favorite'], isTrue);
      expect(body['name'], 'my-project (fork)');
      expect(body['autoCommand'], 'claude --resume claude-abc --fork-session');
    });

    test('sends nothing when "Pin sessions I start" is off', () async {
      SharedPreferences.setMockInitialValues({PinStartedSettings.prefsKey: false});
      final seen = <http.Request>[];
      await createFork(_client(seen), _claudeSession());
      expect(_createBody(seen).containsKey('favorite'), isFalse);
      expect(_favoritePatches(seen), isEmpty);
    });
  });

  group('New session sheet', () {
    Future<List<http.Request>> createFromSheet(WidgetTester tester) async {
      final seen = <http.Request>[];
      await tester.pumpWidget(
        MaterialApp(
          theme: AppTheme.dark,
          home: Scaffold(
            body: Builder(
              builder: (context) => ElevatedButton(
                onPressed: () => showNewSessionSheet(
                  context,
                  servers: const [_server],
                  initialServer: _server,
                  onCreated: (_) {},
                  recordCreated: (_) {},
                  clientBuilder: (_) => _client(seen, createReply: '{"id":"new-1","name":"x","favorite":true,"favoriteRank":5}'),
                ),
                child: const Text('open'),
              ),
            ),
          ),
        ),
      );
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      // The description field above Command pushes Create below the fold of a small test window.
      await tester.ensureVisible(find.widgetWithText(FilledButton, 'Create'));
      await tester.tap(find.widgetWithText(FilledButton, 'Create'));
      await tester.pumpAndSettle();
      return seen;
    }

    testWidgets('Create sends favorite:true by default', (tester) async {
      SharedPreferences.setMockInitialValues({});
      final seen = await createFromSheet(tester);
      expect(_createBody(seen)['favorite'], isTrue);
    });

    testWidgets('Create sends no favorite when "Pin sessions I start" is off', (tester) async {
      SharedPreferences.setMockInitialValues({PinStartedSettings.prefsKey: false});
      final seen = await createFromSheet(tester);
      expect(_createBody(seen).containsKey('favorite'), isFalse);
    });
  });

  group('Settings: Pin sessions I start', () {
    Future<void> pumpSettings(WidgetTester tester) async {
      final store = ServerStore.forTest();
      await store.init();
      await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: SettingsScreen(store: store)));
      await tester.pumpAndSettle();
    }

    testWidgets('is ON by default, and the switch is remembered', (tester) async {
      SharedPreferences.setMockInitialValues({ServerStore.storageKey: jsonEncode(const [])});
      await pumpSettings(tester);
      final tile = find.byKey(const ValueKey('settings-pin-started'));
      expect(find.text('Pin sessions I start'), findsOneWidget);
      expect(tester.widget<SwitchListTile>(tile).value, isTrue);

      await tester.tap(tile);
      await tester.pumpAndSettle();
      expect(tester.widget<SwitchListTile>(tile).value, isFalse);
      expect(await PinStartedSettings.instance.restore(), isFalse);
    });

    testWidgets('shows a stored OFF', (tester) async {
      SharedPreferences.setMockInitialValues({
        ServerStore.storageKey: jsonEncode(const []),
        PinStartedSettings.prefsKey: false,
      });
      await pumpSettings(tester);
      expect(tester.widget<SwitchListTile>(find.byKey(const ValueKey('settings-pin-started'))).value, isFalse);
    });
  });
}
