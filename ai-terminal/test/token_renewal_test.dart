// #781 - the companion renews the server tokens it holds.
//
// The incident: 2026-12-20 the tablet could not reach Office. Its app token (90 days) had
// expired and nothing on the device renewed it; the entry was a MANUAL one, which discovery
// never repaired. Servers renew their peer tokens (#415); these tests pin the same rules on
// the caller side in the app, and every edge case a renewal can hit:
//   lost answers, dead tokens, failing writes, a server too old to renew, two callers at once.
import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/token_renewal.dart';

/// One scripted server: what its two token routes answer, and every call it saw.
class _Script {
  int infoStatus = 200;
  int renewStatus = 200;

  /// The expiry `GET /api/cluster/token` reports; null with [neverExpires] = "never".
  DateTime? expires;
  bool neverExpires = false;
  bool omitExpires = false;
  Completer<void>? infoGate;
  Completer<void>? renewGate;
  int renewals = 0;
  final List<String> calls = [];
}

class _FakeClient implements ApiClient {
  _FakeClient(this.server, this.script, this.clock);

  @override
  final ServerConfig server;
  final _Script script;
  final DateTime Function() clock;

  @override
  Future<TokenInfo> tokenInfo() async {
    script.calls.add('info with ${server.bearerToken}');
    await script.infoGate?.future;
    if (script.infoStatus != 200) throw ApiException(script.infoStatus, 'info');
    if (script.omitExpires) return const TokenInfo();
    if (script.neverExpires) return const TokenInfo(neverExpires: true);
    return TokenInfo(expires: script.expires);
  }

  @override
  Future<RenewedToken> renewToken() async {
    script.calls.add('renew with ${server.bearerToken}');
    await script.renewGate?.future;
    if (script.renewStatus != 200) throw ApiException(script.renewStatus, 'renew');
    script.renewals++;
    return RenewedToken(
      token: 'fresh-${script.renewals}',
      expires: clock().add(const Duration(days: 90)),
    );
  }

  @override
  void close() {}

  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

/// A prefs store whose writes can be made to fail, as a full disk or a locked file does.
class _FlakyStore extends InMemorySharedPreferencesStore {
  _FlakyStore(super.data) : super.withData();
  bool reportFailure = false;
  bool throwError = false;

  @override
  Future<bool> setValue(String valueType, String key, Object value) async {
    if (throwError) throw StateError('disk is gone');
    if (reportFailure) return false;
    return super.setValue(valueType, key, value);
  }
}

const _office = ServerConfig(
  name: 'Office',
  baseUrl: 'http://office:7681',
  bearerToken: 'office-tok',
  origin: ServerOrigin.manual,
);
const _home = ServerConfig(
  name: 'Home',
  baseUrl: 'http://home:7681',
  bearerToken: 'home-tok',
  origin: ServerOrigin.cluster,
);

Future<ServerStore> _store(List<ServerConfig> servers, {_FlakyStore? flaky}) async {
  final json = jsonEncode([
    for (final s in servers)
      {'name': s.name, 'baseUrl': s.baseUrl, 'bearerToken': s.bearerToken, 'origin': s.origin.name},
  ]);
  if (flaky != null) {
    SharedPreferencesStorePlatform.instance = flaky;
    SharedPreferences.resetStatic();
    await flaky.setValue('String', 'flutter.${ServerStore.storageKey}', json);
  } else {
    SharedPreferences.setMockInitialValues({ServerStore.storageKey: json});
  }
  final st = ServerStore.forTest();
  await st.init();
  return st;
}

ServerConfig _held(ServerStore st, String baseUrl) => st.servers.firstWhere((s) => s.baseUrl == baseUrl);

void main() {
  late DateTime now;
  late Map<String, _Script> scripts;

  TokenRenewal renewalFor(ServerStore st) => TokenRenewal(
        store: st,
        clock: () => now,
        clientBuilder: (s) => _FakeClient(s, scripts.putIfAbsent(s.baseUrl, _Script.new), () => now),
      );

  _Script script(String baseUrl) => scripts.putIfAbsent(baseUrl, _Script.new);

  setUp(() {
    now = DateTime.utc(2026, 12, 20, 12);
    scripts = {};
  });

  tearDown(() {
    SharedPreferencesStorePlatform.instance = InMemorySharedPreferencesStore.empty();
    SharedPreferences.resetStatic();
  });

  group('renewal', () {
    test('a token with under 30 days left is renewed, and the new one is stored', () async {
      final st = await _store([_office]);
      script(_office.baseUrl).expires = now.add(const Duration(days: 20));
      final r = renewalFor(st);

      await r.run();

      expect(script(_office.baseUrl).calls, ['info with office-tok', 'renew with office-tok']);
      expect(_held(st, _office.baseUrl).bearerToken, 'fresh-1');
      expect(r.statusOf(_held(st, _office.baseUrl))!.daysLeft(now), 90);
    });

    test('a token with plenty left is read, never renewed (the load-bearing negative)', () async {
      final st = await _store([_office]);
      script(_office.baseUrl).expires = now.add(const Duration(days: 60));
      final r = renewalFor(st);

      await r.run();

      expect(script(_office.baseUrl).calls, ['info with office-tok'], reason: 'no renew call');
      expect(_held(st, _office.baseUrl).bearerToken, 'office-tok');
      expect(r.statusOf(_office)!.daysLeft(now), 60);
    });

    test('the boundary is the server\'s: 30 days is not yet due, just under it is', () async {
      final st = await _store([_office, _home]);
      script(_office.baseUrl).expires = now.add(const Duration(days: 30));
      script(_home.baseUrl).expires = now.add(const Duration(days: 30)).subtract(const Duration(minutes: 1));
      await renewalFor(st).run();
      expect(script(_office.baseUrl).renewals, 0);
      expect(script(_home.baseUrl).renewals, 1);
    });

    test('manual and discovered entries alike; name, URL and origin never change', () async {
      final st = await _store([_office, _home]);
      script(_office.baseUrl).expires = now.add(const Duration(days: 5));
      script(_home.baseUrl).expires = now.add(const Duration(days: 5));

      await renewalFor(st).run();

      final office = _held(st, _office.baseUrl);
      expect(office.bearerToken, 'fresh-1');
      expect(office.origin, ServerOrigin.manual, reason: 'a manual entry stays manual');
      expect(office.name, 'Office');
      expect(_held(st, _home.baseUrl).bearerToken, 'fresh-1');
      expect(_held(st, _home.baseUrl).origin, ServerOrigin.cluster);
    });

    test('the new token is what the store holds on disk, not only in memory', () async {
      final st = await _store([_office]);
      script(_office.baseUrl).expires = now.add(const Duration(days: 5));
      await renewalFor(st).run();

      final reloaded = ServerStore.forTest();
      await reloaded.init();
      expect(_held(reloaded, _office.baseUrl).bearerToken, 'fresh-1');
    });

    test('the expiry is re-learned each pass, never trusted from before', () async {
      // First pass: plenty left. The server then reports a started grace (the answer to an
      // earlier renewal was lost): the next pass must see it and renew again.
      final st = await _store([_office]);
      script(_office.baseUrl).expires = now.add(const Duration(days: 60));
      final r = renewalFor(st);
      await r.run();
      expect(script(_office.baseUrl).renewals, 0);

      now = now.add(kTokenCheckEvery + const Duration(minutes: 1));
      script(_office.baseUrl).expires = now.add(const Duration(days: 6));
      await r.run();

      expect(script(_office.baseUrl).renewals, 1);
      expect(_held(st, _office.baseUrl).bearerToken, 'fresh-1');
    });
  });

  group('lost answers and failing writes', () {
    test('the server renewed but the answer never arrived: the next pass renews with the OLD token', () async {
      final st = await _store([_office]);
      final s = script(_office.baseUrl)..expires = now.add(const Duration(days: 5));
      final r = renewalFor(st);

      s.renewStatus = 0; // transport failure: whatever the server did, we heard nothing
      await r.run();
      expect(_held(st, _office.baseUrl).bearerToken, 'office-tok', reason: 'nothing to save, nothing lost');

      now = now.add(kTokenCheckEvery + const Duration(minutes: 1));
      s.renewStatus = 200;
      s.expires = now.add(const Duration(days: 6)); // the old token's started grace
      await r.run();

      expect(s.calls.where((c) => c == 'renew with office-tok').length, 2,
          reason: 'asked again with the token still held');
      expect(_held(st, _office.baseUrl).bearerToken, 'fresh-1');
    });

    test('a write that REPORTS failure keeps the old token, and the next pass renews again', () async {
      final flaky = _FlakyStore({});
      final st = await _store([_office], flaky: flaky);
      final s = script(_office.baseUrl)..expires = now.add(const Duration(days: 5));
      final r = renewalFor(st);

      flaky.reportFailure = true;
      await r.run();
      expect(_held(st, _office.baseUrl).bearerToken, 'office-tok', reason: 'memory rolled back with the disk');
      expect(r.statusOf(_office)!.daysLeft(now), 5, reason: 'nothing was renewed as far as the app knows');

      flaky.reportFailure = false;
      now = now.add(kTokenCheckEvery + const Duration(minutes: 1));
      await r.run();

      expect(s.renewals, 2);
      expect(_held(st, _office.baseUrl).bearerToken, 'fresh-2');
    });

    test('a write that THROWS keeps the old token too', () async {
      final flaky = _FlakyStore({});
      final st = await _store([_office], flaky: flaky);
      script(_office.baseUrl).expires = now.add(const Duration(days: 5));

      flaky.throwError = true;
      await renewalFor(st).run();

      expect(_held(st, _office.baseUrl).bearerToken, 'office-tok');
    });

    test('a token typed in meanwhile wins over a renewal that was still in flight', () async {
      final st = await _store([_office]);
      final s = script(_office.baseUrl)
        ..expires = now.add(const Duration(days: 5))
        ..renewGate = Completer<void>();
      final r = renewalFor(st);

      final run = r.run();
      while (!s.calls.contains('renew with office-tok')) {
        await Future<void>.delayed(Duration.zero);
      }
      await st.update(_office, _office.copyWith(bearerToken: 'typed-by-user'));
      s.renewGate!.complete();
      await run;

      expect(_held(st, _office.baseUrl).bearerToken, 'typed-by-user');
      expect(r.statusOf(_held(st, _office.baseUrl)), isNull, reason: 'a status is about one token only');
    });
  });

  group('a clock that disagrees with the server', () {
    test('a token just renewed is not renewed again within a day, whatever the clock says (review of #781)', () async {
      // The server keeps reporting a due expiry, as it would to a device whose clock runs months
      // ahead: every fresh token looks about to expire. Without the quiet period each pass would
      // renew again and leave a week of live tokens behind it.
      final st = await _store([_office]);
      final s = script(_office.baseUrl)..expires = now.add(const Duration(days: 5));
      final r = renewalFor(st);

      await r.run();
      expect(s.renewals, 1);
      for (var i = 0; i < 7; i++) {
        now = now.add(kTokenCheckEvery);
        await r.run();
      }
      expect(s.renewals, 1, reason: 'seven passes in 21 hours renewed nothing more');

      now = now.add(kTokenRenewedQuiet);
      await r.run();
      expect(s.renewals, 2, reason: 'a day later it is allowed again');
    });

    test('a renewal that was not saved does not start the quiet period (it is the retry case)', () async {
      final flaky = _FlakyStore({});
      final st = await _store([_office], flaky: flaky);
      final s = script(_office.baseUrl)..expires = now.add(const Duration(days: 5));
      final r = renewalFor(st);

      flaky.reportFailure = true;
      await r.run();
      flaky.reportFailure = false;
      now = now.add(kTokenCheckEvery + const Duration(minutes: 1));
      await r.run();

      expect(s.renewals, 2, reason: 'the next pass renewed again, not held back by a renewal nobody saved');
    });
  });

  group('the check schedule (gate review of #781)', () {
    test('runs at most once per interval, however often the app is brought back', () async {
      var t = DateTime.utc(2026, 12, 20, 12);
      final sched = TokenCheckSchedule(clock: () => t);
      var rounds = 0;
      Future<void> round() async => rounds++;

      expect(await sched.runIfDue(round), isTrue);
      for (var i = 0; i < 20; i++) {
        t = t.add(const Duration(minutes: 5));
        expect(await sched.runIfDue(round), isFalse);
      }
      expect(rounds, 1);

      t = DateTime.utc(2026, 12, 20, 12).add(kTokenCheckEvery);
      expect(await sched.runIfDue(round), isTrue);
      expect(rounds, 2);
    });

    test('two callers at once share the one round', () async {
      final sched = TokenCheckSchedule(clock: () => DateTime.utc(2026, 12, 20));
      var rounds = 0;
      final gate = Completer<void>();
      Future<void> round() async {
        rounds++;
        await gate.future;
      }

      final a = sched.runIfDue(round);
      final b = sched.runIfDue(round);
      gate.complete();
      expect([await a, await b], [true, false]);
      expect(rounds, 1);
    });

    test('a round that throws never throws into the lifecycle callback or the timer', () async {
      final sched = TokenCheckSchedule(clock: () => DateTime.utc(2026, 12, 20));
      expect(await sched.runIfDue(() async => throw StateError('boom')), isTrue);
    });
  });

  group('minting through a peer is paced', () {
    test('mayMint is true until a mint is recorded, then false until the interval has passed', () async {
      final st = await _store([_office]);
      final r = renewalFor(st);
      expect(r.mayMint(_office), isTrue);
      r.markMinted(_office);
      expect(r.mayMint(_office), isFalse);
      now = now.add(kTokenCheckEvery - const Duration(minutes: 1));
      expect(r.mayMint(_office), isFalse);
      now = now.add(const Duration(minutes: 2));
      expect(r.mayMint(_office), isTrue);
    });
  });

  group('a dead token', () {
    test('401 on the expiry question: the token stays in the store, the entry is reported refused', () async {
      final st = await _store([_office, _home]);
      script(_office.baseUrl).infoStatus = 401;
      script(_home.baseUrl).expires = now.add(const Duration(days: 60));
      final r = renewalFor(st);

      await r.run();

      expect(_held(st, _office.baseUrl).bearerToken, 'office-tok', reason: 'never wiped');
      expect(st.servers.length, 2, reason: 'no vanished row');
      expect(r.refused(_held(st, _office.baseUrl)), isTrue);
      expect(r.refused(_held(st, _home.baseUrl)), isFalse);
      expect(script(_office.baseUrl).calls.any((c) => c.startsWith('renew')), isFalse,
          reason: 'a dead token cannot renew itself');
    });

    test('401 on the renew itself (it died between the two calls) is the same', () async {
      final st = await _store([_office]);
      script(_office.baseUrl)
        ..expires = now.add(const Duration(days: 2))
        ..renewStatus = 401;
      final r = renewalFor(st);

      await r.run();

      expect(_held(st, _office.baseUrl).bearerToken, 'office-tok');
      expect(r.refused(_office), isTrue);
    });

    test('refusal belongs to the token: a re-typed token is not refused until the server says so', () async {
      final st = await _store([_office]);
      script(_office.baseUrl).infoStatus = 401;
      final r = renewalFor(st);
      await r.run();
      expect(r.refused(_office), isTrue);

      expect(r.refused(_office.copyWith(bearerToken: 'typed-by-user')), isFalse);
    });

    test('a pass that succeeds clears the refusal', () async {
      final st = await _store([_office]);
      final s = script(_office.baseUrl)..infoStatus = 401;
      final r = renewalFor(st);
      await r.run();

      now = now.add(kTokenCheckEvery + const Duration(minutes: 1));
      s
        ..infoStatus = 200
        ..expires = now.add(const Duration(days: 60));
      await r.run();

      expect(r.refused(_office), isFalse);
    });
  });

  group('pacing, old servers, single flight', () {
    test('a failing server is asked at most once per interval, however often refresh runs', () async {
      final st = await _store([_office]);
      final s = script(_office.baseUrl)..infoStatus = 503;
      final r = renewalFor(st);

      await r.run();
      await r.run();
      now = now.add(const Duration(hours: 1));
      await r.run();
      expect(s.calls.length, 1, reason: 'no storm: two refreshes and an hour later changed nothing');

      now = now.add(kTokenCheckEvery);
      await r.run();
      expect(s.calls.length, 2);
      expect(_held(st, _office.baseUrl).bearerToken, 'office-tok', reason: 'a 5xx keeps the token');
    });

    test('a network error keeps the token and is retried on the next interval', () async {
      final st = await _store([_office]);
      final s = script(_office.baseUrl)..infoStatus = 0;
      final r = renewalFor(st);
      await r.run();
      expect(_held(st, _office.baseUrl).bearerToken, 'office-tok');
      expect(r.refused(_office), isFalse, reason: 'unreachable is not refused');

      now = now.add(kTokenCheckEvery);
      s
        ..infoStatus = 200
        ..expires = now.add(const Duration(days: 10));
      await r.run();
      expect(_held(st, _office.baseUrl).bearerToken, 'fresh-1');
    });

    test('force skips the pacing', () async {
      final st = await _store([_office]);
      final s = script(_office.baseUrl)..expires = now.add(const Duration(days: 60));
      final r = renewalFor(st);
      await r.run();
      await r.run(force: true);
      expect(s.calls.length, 2);
    });

    test('a server without the routes (404) is asked once: silent, no banner, no retries', () async {
      final st = await _store([_office]);
      final s = script(_office.baseUrl)..infoStatus = 404;
      final r = renewalFor(st);

      await r.run();
      for (var i = 0; i < 4; i++) {
        now = now.add(const Duration(days: 1));
        await r.run();
        await r.run(force: true);
      }

      expect(s.calls.length, 1);
      expect(r.statusOf(_office), isNull);
      expect(r.expiringAmong(st.servers), isEmpty);
      expect(r.refused(_office), isFalse);
      expect(_held(st, _office.baseUrl).bearerToken, 'office-tok');
    });

    test('two callers at once share one pass per server', () async {
      final st = await _store([_office, _home]);
      for (final u in [_office.baseUrl, _home.baseUrl]) {
        script(u)
          ..expires = now.add(const Duration(days: 5))
          ..infoGate = Completer<void>();
      }
      final r = renewalFor(st);

      final a = r.run();
      final b = r.run(force: true); // even a forced second call joins the pass in flight
      await Future<void>.delayed(Duration.zero);
      for (final u in [_office.baseUrl, _home.baseUrl]) {
        script(u).infoGate!.complete();
      }
      await Future.wait([a, b]);

      for (final u in [_office.baseUrl, _home.baseUrl]) {
        expect(script(u).calls.where((c) => c.startsWith('info')).length, 1, reason: u);
        expect(script(u).renewals, 1, reason: '$u renewed once, not once per caller');
      }
    });

    test('an entry with no token is not asked at all', () async {
      final st = await _store([_office.copyWith(bearerToken: '')]);
      final r = renewalFor(st);
      await r.run();
      expect(scripts, isEmpty);
      expect(r.expiringAmong(st.servers), isEmpty);
    });

    test('one server failing does not hold up or spoil another', () async {
      final st = await _store([_office, _home]);
      script(_office.baseUrl).infoStatus = 0;
      script(_home.baseUrl).expires = now.add(const Duration(days: 3));
      await renewalFor(st).run();
      expect(_held(st, _home.baseUrl).bearerToken, 'fresh-1');
      expect(_held(st, _office.baseUrl).bearerToken, 'office-tok');
    });
  });

  group('what the server says about expiry', () {
    test('"never expires" (a pre-#415 token): no renewal, no warning, no crash', () async {
      final st = await _store([_office]);
      script(_office.baseUrl).neverExpires = true;
      final r = renewalFor(st);
      await r.run();

      expect(script(_office.baseUrl).calls, ['info with office-tok']);
      final status = r.statusOf(_office)!;
      expect(status.neverExpires, isTrue);
      expect(status.daysLeft(now), isNull);
      expect(status.expiring(now), isFalse);
      expect(r.expiringAmong(st.servers), isEmpty);
    });

    test('an answer without any expiry says nothing: not renewed, not warned about', () async {
      final st = await _store([_office]);
      script(_office.baseUrl).omitExpires = true;
      final r = renewalFor(st);
      await r.run();

      expect(script(_office.baseUrl).calls, ['info with office-tok']);
      expect(r.statusOf(_office), isNull);
      expect(r.expiringAmong(st.servers), isEmpty);
    });

    test('expiringAmong lists what is under 14 days, soonest first', () async {
      final st = await _store([_office, _home, const ServerConfig(name: 'Xps', baseUrl: 'http://xps:7681', bearerToken: 'x')]);
      // Renewals refuse here (503), so the warning is what is left to say.
      for (final u in [_office.baseUrl, _home.baseUrl, 'http://xps:7681']) {
        script(u).renewStatus = 503;
      }
      script(_office.baseUrl).expires = now.add(const Duration(days: 9, hours: 3));
      script(_home.baseUrl).expires = now.add(const Duration(days: 2, hours: 3));
      script('http://xps:7681').expires = now.add(const Duration(days: 20));
      final r = renewalFor(st);
      await r.run();

      final out = r.expiringAmong(st.servers);
      expect([for (final e in out) e.server.name], ['Home', 'Office']);
      expect([for (final e in out) e.daysLeft], [2, 9]);
    });

    test('whole days round down, like the server\'s tokenDaysLeft', () {
      final at = now.add(const Duration(days: 9, hours: 23));
      expect(TokenStatus.expiresAt(at).daysLeft(now), 9);
      expect(TokenStatus.expiresAt(now.subtract(const Duration(hours: 1))).daysLeft(now), -1);
      expect(TokenStatus.expiresAt(now.add(const Duration(days: 14))).expiring(now), isFalse);
      expect(TokenStatus.expiresAt(now.add(const Duration(days: 14)).subtract(const Duration(seconds: 1))).expiring(now), isTrue);
    });

    test('listeners hear a pass finish, so the banner can redraw', () async {
      final st = await _store([_office]);
      script(_office.baseUrl).expires = now.add(const Duration(days: 60));
      final r = renewalFor(st);
      var heard = 0;
      r.addListener(() => heard++);
      await r.run();
      expect(heard, greaterThan(0));
    });
  });

  test('the shared renewal is one per store, so both call sites see the same pacing', () async {
    final a = await _store([_office]);
    final b = await _store([_office]);
    expect(identical(TokenRenewal.shared(a), TokenRenewal.shared(a)), isTrue);
    expect(identical(TokenRenewal.shared(a), TokenRenewal.shared(b)), isFalse);
  });
}
