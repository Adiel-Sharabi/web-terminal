// Issue #845: a detached session window is another process with its own ServerStore on the same
// settings file. Each `_window()` here is one: its own store object on its own copy of the file.
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/services/prefs_file_guard.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/session_repository.dart';
import 'package:ai_terminal/services/shared_json_file.dart';
import 'package:ai_terminal/services/shared_prefs_store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';

const _office = ServerConfig(name: 'Office', baseUrl: 'http://office:7681', bearerToken: 'old', origin: ServerOrigin.manual);
const _home = ServerConfig(name: 'Home', baseUrl: 'http://home:7681', bearerToken: 'home', origin: ServerOrigin.cluster);

void main() {
  late Directory dir;
  late File live;
  late SharedPreferencesStorePlatform before;

  /// The settings file as the current window's process sees it; `inWindow` switches process.
  final files = <ServerStore, SharedPrefsStore>{};
  T inWindow<T>(ServerStore window, T Function(ServerStore) body) {
    SharedPreferencesStorePlatform.instance = files[window]!;
    return body(window);
  }

  Future<ServerStore> window() async {
    final prefs = SharedPrefsStore(SharedJsonFile(live.path, lockWait: const Duration(milliseconds: 200)));
    SharedPreferencesStorePlatform.instance = prefs;
    SharedPreferences.resetStatic();
    final store = ServerStore.forTest();
    files[store] = prefs;
    await store.init();
    return store;
  }

  void write(Object servers) => live.writeAsStringSync(jsonEncode({
        'flutter.${ServerStore.storageKey}': servers is String
            ? servers
            : jsonEncode([
                for (final s in servers as List<ServerConfig>)
                  {'name': s.name, 'baseUrl': s.baseUrl, 'bearerToken': s.bearerToken, 'origin': s.origin.name},
              ]),
        'flutter.other': 1,
      }));
  Map<String, String> tokensOnDisk() {
    final json = jsonDecode(live.readAsStringSync()) as Map<String, dynamic>;
    final list = jsonDecode(json['flutter.${ServerStore.storageKey}'] as String) as List<dynamic>;
    return {for (final s in list) s['name'] as String: s['bearerToken'] as String};
  }

  Map<String, String> tokens(ServerStore s) => {for (final c in s.servers) c.name: c.bearerToken};

  /// A handle that lets nothing replace or read the file: every save fails (Windows).
  Future<void> whileUnsavable(Future<void> Function() body) async {
    final other = live.openSync(mode: FileMode.append)..lockSync();
    try {
      await body();
    } finally {
      other
        ..unlockSync()
        ..closeSync();
    }
  }

  setUp(() {
    before = SharedPreferencesStorePlatform.instance;
    dir = Directory.systemTemp.createTempSync('server_windows_');
    live = File('${dir.path}${Platform.pathSeparator}$prefsFileName');
    write([_office, _home]);
  });
  tearDown(() {
    files.clear();
    SharedPreferencesStorePlatform.instance = before;
    SharedPreferences.resetStatic();
    dir.deleteSync(recursive: true);
  });

  /// A main and a detached window open, and the main one has renewed Office's token.
  Future<(ServerStore, ServerStore)> renewed() async {
    final main = await window(), detached = await window();
    expect(await inWindow(main, (s) => s.replaceToken(_office.baseUrl, 'new', expected: 'old')), isTrue);
    expect(tokens(main)['Office'], 'new');
    expect(tokens(detached)['Office'], 'old');
    return (main, detached);
  }

  group('a detached window never puts an old token back', () {
    test('by saving something else (its session list, a draft)', () async {
      final (_, detached) = await renewed();
      await inWindow(detached, (_) async {
        await (await SharedPreferences.getInstance()).setString('wt.lastSessions', '[]');
      });
      expect(tokensOnDisk(), {'Office': 'new', 'Home': 'home'});
    });

    test('by saving the name a server answered with', () async {
      final (_, detached) = await renewed();
      await inWindow(detached, (s) async {
        s.updateServerName(_home.baseUrl, 'Home PC');
        expect(tokens(s).keys, contains('Home PC'), reason: 'shown at once');
        await files[s]!.file.read(); // behind the save
      });
      expect(tokensOnDisk(), {'Office': 'new', 'Home PC': 'home'});
      expect(tokens(detached), {'Office': 'new', 'Home PC': 'home'});
    });

    test('by any other change to the list', () async {
      final (_, detached) = await renewed();
      const xps = ServerConfig(name: 'XPS', baseUrl: 'http://xps:7681', bearerToken: 'x');
      await inWindow(detached, (s) => s.add(xps));
      expect(tokensOnDisk(), {'Office': 'new', 'Home': 'home', 'XPS': 'x'});
      await inWindow(detached, (s) => s.removeAt(2));
      expect(tokensOnDisk(), {'Office': 'new', 'Home': 'home'});
    });

    test('by a cluster round started from the old list', () async {
      final (main, detached) = await renewed();
      await inWindow(main, (s) => s.replaceToken(_home.baseUrl, 'home-new', expected: 'home'));
      expect(await inWindow(detached, (s) => s.syncDiscovered([_home.copyWith(name: 'Home 2')])), isTrue);
      expect(tokensOnDisk()['Office'], 'new');
    });
  });

  group('taking over what another window saved', () {
    test('a renewed token arrives, is emitted once, and is not written again', () async {
      final (_, detached) = await renewed();
      final seen = <String>[];
      final sub = detached.changes.listen((l) => seen.add(l.first.bearerToken));
      await Future<void>.delayed(Duration.zero);
      seen.clear();
      final stamp = live.readAsStringSync();
      await inWindow(detached, (s) => s.syncFromDisk());
      await inWindow(detached, (s) => s.syncFromDisk());
      await Future<void>.delayed(Duration.zero);
      expect(seen, ['new']);
      expect(live.readAsStringSync(), stamp);
      await sub.cancel();
    });

    test('a list emptied in another window is taken over; a missing or damaged one is not', () async {
      final w = await window();
      for (final bad in <void Function()>[
        () => live.writeAsStringSync('{"flutter.other":1}'),
        () => write('[{"name":'),
        () => live.writeAsStringSync('{"flutter.wt.servers":7}'),
        () => live.writeAsBytesSync(List.filled(32, 0)),
        () => live.deleteSync(),
      ]) {
        bad();
        await inWindow(w, (s) => s.syncFromDisk());
        expect(tokens(w), {'Office': 'old', 'Home': 'home'});
      }
      write('[]');
      await inWindow(w, (s) => s.syncFromDisk());
      expect(w.servers, isEmpty);
    });

    test('an open session of the detached window is served with the new token', () async {
      final (_, detached) = await renewed();
      final asked = <String>[];
      final repo = SessionRepository.forTest(
        store: detached,
        clientFactory: (server) => ApiClient(server,
            httpClient: MockClient((r) async {
              asked.add(r.headers['Authorization'] ?? r.headers['authorization'] ?? '');
              return http.Response('[]', 200);
            })),
      );
      await repo.refresh();
      expect(asked, contains('Bearer old'));
      asked.clear();
      await inWindow(detached, (s) => s.syncFromDisk());
      await repo.refresh();
      expect(asked, contains('Bearer new'));
      expect(asked, isNot(contains('Bearer old')));
    });
  });

  test('two windows that renew the same token: the one saved first stays, and both hold it', () async {
    final (_, other) = await renewed();
    expect(await inWindow(other, (s) => s.replaceToken(_office.baseUrl, 'second', expected: 'old')), isFalse);
    expect(tokensOnDisk()['Office'], 'new');
    expect(tokens(other)['Office'], 'new');
  });

  group('editing a server from a window with an old list', () {
    test('a token left alone keeps the renewed one; a typed one wins', () async {
      final (_, w) = await renewed();
      await inWindow(w, (s) => s.update(0, _office.copyWith(name: 'Work')));
      expect(tokensOnDisk(), {'Work': 'new', 'Home': 'home'});
      await inWindow(w, (s) => s.update(0, _office.copyWith(name: 'Work', bearerToken: 'typed')));
      expect(tokensOnDisk(), {'Work': 'typed', 'Home': 'home'});
    });

    test('the server meant is found by its URL, not by its place in a list that has moved', () async {
      final a = await window(), b = await window();
      await inWindow(a, (s) => s.removeAt(0)); // Office is gone, Home is now first
      await inWindow(b, (s) => s.update(1, _home.copyWith(name: 'Home PC')));
      expect(tokensOnDisk(), {'Home PC': 'home'});
    });

    test('a server removed in another window meanwhile comes back when it is saved here', () async {
      final a = await window(), b = await window();
      await inWindow(a, (s) => s.removeAt(0));
      await inWindow(b, (s) => s.update(0, _office.copyWith(name: 'Work')));
      expect(tokensOnDisk(), {'Home': 'home', 'Work': 'old'});
    });
  });

  group('a save that fails', () {
    test('a renewed token: the old one stays, in memory and on disk', () async {
      final w = await window();
      await whileUnsavable(() async {
        expect(await inWindow(w, (s) => s.replaceToken(_office.baseUrl, 'new', expected: 'old')), isFalse);
      });
      expect(tokens(w)['Office'], 'old');
      expect(tokensOnDisk()['Office'], 'old');
    }, skip: Platform.isWindows ? false : 'Windows locks');

    test('what the user typed keeps working, outlives a sync, and goes in with the next save', () async {
      final w = await window();
      const xps = ServerConfig(name: 'XPS', baseUrl: 'http://xps:7681', bearerToken: 'x');
      await whileUnsavable(() => inWindow(w, (s) => s.add(xps)));
      expect(tokens(w).keys, contains('XPS'));
      expect(tokensOnDisk().keys, isNot(contains('XPS')));
      await inWindow(w, (s) => s.syncFromDisk());
      expect(tokens(w).keys, contains('XPS'));
      await inWindow(w, (s) => s.replaceToken(_office.baseUrl, 'new', expected: 'old'));
      expect(tokensOnDisk(), {'Office': 'new', 'Home': 'home', 'XPS': 'x'});
      await inWindow(w, (s) => s.removeAt(2));
      expect(tokensOnDisk().keys, isNot(contains('XPS')), reason: 'saved once, not put back for ever');
      expect(tokens(w), tokensOnDisk());
    }, skip: Platform.isWindows ? false : 'Windows locks');
  });

  test('first run in two windows: the second does not write its starting list over the first\'s', () async {
    live.deleteSync();
    final prefs = SharedPrefsStore(SharedJsonFile(live.path));
    SharedPreferencesStorePlatform.instance = prefs;
    SharedPreferences.resetStatic();
    await SharedPreferences.getInstance(); // read while there was no file
    write([_office]); // the other window, meanwhile
    final store = ServerStore.forTest();
    files[store] = prefs;
    await store.init();
    expect(tokensOnDisk(), {'Office': 'old'});
    expect(tokens(store), {'Office': 'old'});
  });

  test('every window looks for a changed list: on a timer and when it comes to the front', () {
    // main.dart cannot be driven by a widget test (as in token_renewal_constants_test.dart).
    final src = File('lib/main.dart').readAsStringSync();
    expect(src, contains('if (DetachWindow.supported) _serversTimer = Timer.periodic(kServerSyncEvery, (_) => _syncServers());'));
    expect(RegExp(r'case AppLifecycleState\.resumed:\s*if \(DetachWindow\.supported\) _syncServers\(\);').hasMatch(src), isTrue);
    expect(src, contains('_serversTimer?.cancel()'));
    expect(src, contains('guard: openPrefsFileForPlatform,'));
    expect(kServerSyncEvery, lessThanOrEqualTo(const Duration(minutes: 1)));
  });
}
