// #781 - the warning AHEAD of "needs sign-in": a token with under two weeks left that the
// renewal could not replace.
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/screens/settings_screen.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/token_renewal.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/token_expiry_banner.dart';

const _office = ServerConfig(name: 'Office', baseUrl: 'http://office:7681', bearerToken: 'a');
const _home = ServerConfig(name: 'Home', baseUrl: 'http://home:7681', bearerToken: 'b');

class _Client implements ApiClient {
  _Client(this.server, this.expires);
  @override
  final ServerConfig server;
  final Map<String, DateTime> expires;

  @override
  Future<TokenInfo> tokenInfo() async => TokenInfo(expires: expires[server.baseUrl]);

  // A renewal that cannot work, so the warning is what is left to say.
  @override
  Future<RenewedToken> renewToken() async => throw const ApiException(503, 'down');

  @override
  void close() {}

  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

Future<ServerStore> _store(List<ServerConfig> servers) async {
  SharedPreferences.setMockInitialValues({
    ServerStore.storageKey: jsonEncode([
      for (final s in servers) {'name': s.name, 'baseUrl': s.baseUrl, 'bearerToken': s.bearerToken},
    ]),
  });
  final st = ServerStore.forTest();
  await st.init();
  return st;
}

void main() {
  group('words', () {
    test('one server names it and where to fix it', () {
      expect(
        TokenExpiryBanner.messageFor([const ExpiringToken(_office, 9)]),
        'Office\'s token expires in 9 days and could not be renewed. Settings › Servers › Office',
      );
    });

    test('several servers are all named, soonest first as given', () {
      expect(
        TokenExpiryBanner.messageFor([const ExpiringToken(_home, 1), const ExpiringToken(_office, 9)]),
        'Tokens expire soon and could not be renewed: Home in 1 day, Office in 9 days. Settings › Servers',
      );
    });

    test('the last day reads as today, never "in 0 days"', () {
      expect(TokenExpiryBanner.when(0), 'today');
      expect(TokenExpiryBanner.when(1), 'in 1 day');
      expect(TokenExpiryBanner.when(2), 'in 2 days');
    });

    test('a server with no name is named by its URL', () {
      expect(
        TokenExpiryBanner.messageFor([const ExpiringToken(ServerConfig(name: '', baseUrl: 'http://x:1', bearerToken: 't'), 3)]),
        contains('http://x:1\'s token expires in 3 days'),
      );
    });
  });

  group('widget', () {
    testWidgets('shows nothing while no token is running out', (tester) async {
      await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: const Scaffold(body: TokenExpiryBanner(expiring: []))));
      expect(find.byKey(const ValueKey('token-expiry-banner')), findsNothing);
    });

    testWidgets('shows the message when one is', (tester) async {
      await tester.pumpWidget(MaterialApp(
        theme: AppTheme.dark,
        home: const Scaffold(body: TokenExpiryBanner(expiring: [ExpiringToken(_office, 9)])),
      ));
      expect(find.textContaining('Office\'s token expires in 9 days'), findsOneWidget);
    });
  });

  group('servers list in Settings', () {
    testWidgets('a server under 14 days says so; one with time left says nothing', (tester) async {
      final st = await _store([_office, _home]);
      final now = DateTime.now();
      final r = TokenRenewal(
        store: st,
        clientBuilder: (s) => _Client(s, {
          _office.baseUrl: now.add(const Duration(days: 9, hours: 2)),
          _home.baseUrl: now.add(const Duration(days: 60)),
        }),
      );
      await tester.runAsync(() => r.run());

      await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: SettingsScreen(store: st, renewal: r)));
      await tester.pump();

      expect(find.byKey(ValueKey('token-days-${_office.baseUrl}')), findsOneWidget);
      expect(find.text('Token expires in 9 days'), findsOneWidget);
      expect(find.byKey(ValueKey('token-days-${_home.baseUrl}')), findsNothing);
    });

    testWidgets('a server whose expiry is unknown says nothing', (tester) async {
      final st = await _store([_office]);
      final r = TokenRenewal(store: st, clientBuilder: (s) => _Client(s, {}));
      await tester.runAsync(() => r.run());

      await tester.pumpWidget(MaterialApp(theme: AppTheme.dark, home: SettingsScreen(store: st, renewal: r)));
      await tester.pump();

      expect(find.byKey(ValueKey('token-days-${_office.baseUrl}')), findsNothing);
    });
  });
}
