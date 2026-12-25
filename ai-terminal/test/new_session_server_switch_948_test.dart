// #948 - switching the server in New session kept the previous machine's folders and
// prefilled defaults until (or unless) the new one answered.
import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/theme/app_theme.dart';
import 'package:ai_terminal/widgets/new_session_sheet.dart';

const _a = ServerConfig(name: 'Alpha', baseUrl: 'http://a', bearerToken: 't');
const _b = ServerConfig(name: 'Beta', baseUrl: 'http://b', bearerToken: 't');

http.Response _json(Object body) => http.Response(jsonEncode(body), 200);

/// Answers by host and path. A path in [held] waits for its completer.
ApiClient _client(ServerConfig server, Map<String, Completer<http.Response>> held) => ApiClient(
      server,
      httpClient: MockClient((req) {
        final key = '${req.url.host}${req.url.path}';
        final wait = held[key];
        if (wait != null) return wait.future;
        return Future.value(switch (key) {
          'a/api/config' => _json({'defaultCwd': '/alpha', 'defaultCommand': 'alpha-cmd'}),
          'a/api/history/folders' => _json(['/alpha/one']),
          'b/api/config' => _json({'defaultCwd': '/beta', 'defaultCommand': 'beta-cmd'}),
          'b/api/history/folders' => _json(['/beta/one']),
          _ => http.Response('{}', 200),
        });
      }),
    );

String _field(WidgetTester tester, String label) => tester
    .widget<TextField>(find.ancestor(of: find.text(label), matching: find.byType(TextField)))
    .controller!
    .text;

Future<void> _open(WidgetTester tester, Map<String, Completer<http.Response>> held) async {
  await tester.pumpWidget(
    MaterialApp(
      theme: AppTheme.dark,
      home: Scaffold(
        body: Builder(
          builder: (context) => ElevatedButton(
            onPressed: () => showNewSessionSheet(
              context,
              servers: const [_a, _b],
              initialServer: _a,
              onCreated: (_) {},
              clientBuilder: (server) => _client(server, held),
            ),
            child: const Text('open'),
          ),
        ),
      ),
    ),
  );
  await tester.tap(find.text('open'));
  await tester.pumpAndSettle();
}

Future<void> _switchToBeta(WidgetTester tester) async {
  await tester.tap(find.byType(DropdownButtonFormField<ServerConfig>));
  await tester.pumpAndSettle();
  await tester.tap(find.text('Beta').last);
  await tester.pumpAndSettle();
}

Future<void> _showFolders(WidgetTester tester) async {
  await tester.tap(find.text('Working directory'));
  await tester.pumpAndSettle();
}

void main() {
  setUp(() => SharedPreferences.setMockInitialValues({}));

  testWidgets('while the new server has not answered, nothing of the old one is left', (tester) async {
    final config = Completer<http.Response>();
    final held = {'b/api/config': config};
    await _open(tester, held);
    expect(_field(tester, 'Working directory'), '/alpha/');

    await _switchToBeta(tester);
    expect(_field(tester, 'Working directory'), '');
    expect(_field(tester, 'Command (optional)'), '');
    await _showFolders(tester);
    expect(find.text('/alpha/one'), findsNothing);

    config.complete(_json({'defaultCwd': '/beta', 'defaultCommand': 'beta-cmd'}));
    await tester.pumpAndSettle();
    expect(_field(tester, 'Working directory'), '/beta/');
    expect(_field(tester, 'Command (optional)'), 'beta-cmd');
  });

  testWidgets('a field only tapped, not typed in, is not the person\'s', (tester) async {
    await _open(tester, {});
    for (final label in ['Command (optional)', 'Working directory']) {
      await tester.tap(find.ancestor(of: find.text(label), matching: find.byType(TextField)));
      await tester.pumpAndSettle();
    }
    FocusManager.instance.primaryFocus?.unfocus();
    await tester.pumpAndSettle();

    await _switchToBeta(tester);
    expect(_field(tester, 'Working directory'), '/beta/');
    expect(_field(tester, 'Command (optional)'), 'beta-cmd');
  });

  testWidgets('what the person typed survives the switch', (tester) async {
    await _open(tester, {});
    await tester.enterText(
        find.ancestor(of: find.text('Working directory'), matching: find.byType(TextField)), '/mine');
    await tester.pumpAndSettle();

    await _switchToBeta(tester);
    expect(_field(tester, 'Working directory'), '/mine');
    expect(_field(tester, 'Command (optional)'), 'beta-cmd');
  });

  testWidgets('the old server failing late does not empty the new one\'s folders', (tester) async {
    final folders = Completer<http.Response>();
    final held = {'a/api/history/folders': folders};
    await _open(tester, held);
    await _switchToBeta(tester);

    folders.completeError(http.ClientException('gone'));
    await tester.pumpAndSettle();
    await tester.enterText(
        find.ancestor(of: find.text('Working directory'), matching: find.byType(TextField)), '/beta');
    await tester.pumpAndSettle();
    expect(find.text('/beta/one'), findsOneWidget);
  });

  testWidgets("the old server's 'could not reach' warning does not stay under the new one's name", (tester) async {
    final alpha = Completer<http.Response>();
    final beta = Completer<http.Response>();
    await _open(tester, {'a/api/config': alpha, 'b/api/config': beta});
    alpha.complete(http.Response('{}', 500));
    await tester.pumpAndSettle();
    expect(find.textContaining('Could not reach this server'), findsOneWidget);

    await _switchToBeta(tester);
    expect(find.textContaining('Could not reach this server'), findsNothing);
    beta.complete(_json({'defaultCwd': '/beta'}));
    await tester.pumpAndSettle();
  });
}
