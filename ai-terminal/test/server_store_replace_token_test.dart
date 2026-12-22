// #781 - ServerStore.replaceToken: swap ONE entry's token, nothing else, and never lose the old
// one to a write that did not happen.
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';

import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/services/server_store.dart';

class _FlakyStore extends InMemorySharedPreferencesStore {
  _FlakyStore() : super.withData(<String, Object>{});
  bool reportFailure = false;
  bool throwError = false;
  int writes = 0;

  @override
  Future<bool> setValue(String valueType, String key, Object value) async {
    writes++;
    if (throwError) throw StateError('disk is gone');
    if (reportFailure) return false;
    return super.setValue(valueType, key, value);
  }
}

const _manual = ServerConfig(name: 'My Office', baseUrl: 'http://office:7681', bearerToken: 'old', origin: ServerOrigin.manual);
const _cluster = ServerConfig(name: 'Home', baseUrl: 'http://home:7681', bearerToken: 'home-old', origin: ServerOrigin.cluster);

Future<ServerStore> _store(List<ServerConfig> servers) async {
  SharedPreferences.setMockInitialValues({
    ServerStore.storageKey: jsonEncode([
      for (final s in servers) {'name': s.name, 'baseUrl': s.baseUrl, 'bearerToken': s.bearerToken, 'origin': s.origin.name},
    ]),
  });
  final st = ServerStore.forTest();
  await st.init();
  return st;
}

Future<List<dynamic>> _onDisk() async {
  final prefs = await SharedPreferences.getInstance();
  return jsonDecode(prefs.getString(ServerStore.storageKey)!) as List<dynamic>;
}

void main() {
  tearDown(() {
    SharedPreferencesStorePlatform.instance = InMemorySharedPreferencesStore.empty();
    SharedPreferences.resetStatic();
  });

  test('swaps the token only: a manual entry keeps its name, URL and origin', () async {
    final st = await _store([_manual, _cluster]);
    expect(await st.replaceToken('http://office:7681', 'new', expected: 'old'), isTrue);

    expect(st.servers[0], _manual.copyWith(bearerToken: 'new'));
    expect(st.servers[0].origin, ServerOrigin.manual);
    expect(st.servers[1], _cluster, reason: 'no other entry is touched');
    final disk = await _onDisk();
    expect(disk[0]['bearerToken'], 'new');
    expect(disk[0]['origin'], 'manual');
    expect(disk[1]['bearerToken'], 'home-old');
  });

  test('emits the change, so the screens redraw', () async {
    final st = await _store([_manual]);
    final seen = <String>[];
    final sub = st.changes.listen((l) => seen.add(l.single.bearerToken));
    await Future<void>.delayed(Duration.zero);
    seen.clear();
    await st.replaceToken('http://office:7681', 'new', expected: 'old');
    await Future<void>.delayed(Duration.zero);
    await sub.cancel();
    expect(seen, ['new']);
  });

  test('refuses when the entry no longer holds the token the caller asked with', () async {
    // The user signed in again while the request was in flight: their token wins.
    final st = await _store([_manual.copyWith(bearerToken: 'typed-by-user')]);
    expect(await st.replaceToken('http://office:7681', 'new', expected: 'old'), isFalse);
    expect(st.servers.single.bearerToken, 'typed-by-user');
    expect((await _onDisk()).single['bearerToken'], 'typed-by-user');
  });

  test('refuses an unknown server and an empty token', () async {
    final st = await _store([_manual]);
    expect(await st.replaceToken('http://nowhere:1', 'new', expected: 'old'), isFalse);
    expect(await st.replaceToken('http://office:7681', '', expected: 'old'), isFalse);
    expect(st.servers.single, _manual);
  });

  test('finds the entry by its normalised URL (trailing slash)', () async {
    final st = await _store([_manual]);
    expect(await st.replaceToken('http://office:7681/', 'new', expected: 'old'), isTrue);
    expect(st.servers.single.bearerToken, 'new');
  });

  test('a write that reports failure keeps the OLD token in memory and on disk', () async {
    final flaky = _FlakyStore();
    SharedPreferencesStorePlatform.instance = flaky;
    SharedPreferences.resetStatic();
    await flaky.setValue('String', 'flutter.${ServerStore.storageKey}', jsonEncode([
      {'name': 'My Office', 'baseUrl': 'http://office:7681', 'bearerToken': 'old', 'origin': 'manual'},
    ]));
    final st = ServerStore.forTest();
    await st.init();

    flaky.reportFailure = true;
    expect(await st.replaceToken('http://office:7681', 'new', expected: 'old'), isFalse);

    expect(st.servers.single.bearerToken, 'old');
    expect(flaky.writes, greaterThan(0), reason: 'the write was attempted');
  });

  test('a write that throws keeps the old token too', () async {
    final flaky = _FlakyStore();
    SharedPreferencesStorePlatform.instance = flaky;
    SharedPreferences.resetStatic();
    await flaky.setValue('String', 'flutter.${ServerStore.storageKey}', jsonEncode([
      {'name': 'My Office', 'baseUrl': 'http://office:7681', 'bearerToken': 'old', 'origin': 'manual'},
    ]));
    final st = ServerStore.forTest();
    await st.init();

    flaky.throwError = true;
    expect(await st.replaceToken('http://office:7681', 'new', expected: 'old'), isFalse);
    expect(st.servers.single.bearerToken, 'old');
  });

  test('syncDiscovered still never touches a manual entry (the swap is not a back door)', () async {
    final st = await _store([_manual]);
    await st.syncDiscovered([_manual.copyWith(bearerToken: 'from-cluster', origin: ServerOrigin.cluster)]);
    expect(st.servers.single.bearerToken, 'old');
    expect(st.servers.single.origin, ServerOrigin.manual);
  });
}
