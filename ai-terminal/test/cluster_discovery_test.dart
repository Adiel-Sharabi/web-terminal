// #97 — the app's server list follows the cluster, instead of being retyped on
// every device.
//
// Two rules carry the whole feature, and both are easy to get subtly wrong:
//   * the cluster owns what it gave us; the user owns what they typed;
//   * an unreachable server REMOVES NOTHING — otherwise one flaky moment wipes
//     the list.
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';
import 'dart:async';
import 'dart:convert';

import 'package:ai_terminal/api/api_client.dart';
import 'package:ai_terminal/api/models.dart';
import 'package:ai_terminal/services/cluster_discovery.dart';
import 'package:ai_terminal/services/server_store.dart';
import 'package:ai_terminal/services/token_renewal.dart';

/// A fake client: canned peer lists and minted tokens, no network.
class _FakeClient implements ApiClient {
  _FakeClient(this.server, this.peers, this.mint, this.calls,
      {this.tokenStatus = const {}, this.onMint});

  @override
  final ServerConfig server;
  final Map<String, List<ClusterPeer>> peers; // baseUrl -> advertised peers
  final Map<String, String?> mint; // peer url -> token, or null to fail
  final List<String> calls;

  /// What `GET /api/cluster/token` answers per server: 401 = the token is dead. Absent = 404, a
  /// server older than #415, which the renewal leaves alone (#781).
  final Map<String, int> tokenStatus;

  /// Runs while a mint is in flight - the moment the user may change the entry under it.
  final Future<void> Function()? onMint;

  @override
  Future<TokenInfo> tokenInfo() async {
    calls.add('token:${server.baseUrl}');
    throw ApiException(tokenStatus[server.baseUrl] ?? 404, 'no token routes');
  }

  @override
  void close() {}

  @override
  Future<List<ClusterPeer>> listClusterServers() async {
    calls.add('list:${server.baseUrl}');
    final p = peers[server.baseUrl];
    if (p == null) throw const ApiException(0, 'Server unreachable');
    return p;
  }

  @override
  Future<String> requestClientToken({
    required String url,
    String label = 'companion',
  }) async {
    calls.add('mint:$url via ${server.baseUrl}');
    await onMint?.call();
    final t = mint[url];
    if (t == null) throw const ApiException(0, 'nope');
    return t;
  }

  @override
  dynamic noSuchMethod(Invocation i) => super.noSuchMethod(i);
}

/// A prefs store whose writes can be made to report failure, as a full disk does.
class _FlakyStore extends InMemorySharedPreferencesStore {
  _FlakyStore() : super.withData(<String, Object>{});
  bool reportFailure = false;

  @override
  Future<bool> setValue(String valueType, String key, Object value) async {
    if (reportFailure) return false;
    return super.setValue(valueType, key, value);
  }
}

Future<ServerStore> _store(List<ServerConfig> servers) async {
  SharedPreferences.setMockInitialValues({
    ServerStore.storageKey: jsonEncode([
      for (final s in servers)
        {
          'name': s.name,
          'baseUrl': s.baseUrl,
          'bearerToken': s.bearerToken,
          'origin': s.origin.name,
        },
    ]),
  });
  final st = ServerStore.forTest();
  await st.init();
  return st;
}

const _home = ServerConfig(
  name: 'Home',
  baseUrl: 'http://home:7681',
  bearerToken: 'home-tok',
  origin: ServerOrigin.manual,
);

void main() {
  group('ServerStore.syncDiscovered', () {
    test('adds a newly discovered peer', () async {
      final st = await _store([_home]);
      final changed = await st.syncDiscovered([
        const ServerConfig(
            name: 'Office-Tests',
            baseUrl: 'http://ot:7681',
            bearerToken: 't',
            origin: ServerOrigin.cluster),
      ]);
      expect(changed, isTrue);
      expect(st.servers.map((s) => s.baseUrl),
          containsAll(['http://home:7681', 'http://ot:7681']));
      expect(
          st.servers.firstWhere((s) => s.baseUrl == 'http://ot:7681').origin,
          ServerOrigin.cluster);
    });

    test('a peer that LEFT the cluster is removed', () async {
      final st = await _store([
        _home,
        const ServerConfig(
            name: 'Gone',
            baseUrl: 'http://gone:7681',
            bearerToken: 't',
            origin: ServerOrigin.cluster),
      ]);
      await st.syncDiscovered(const []);
      expect(st.servers.map((s) => s.baseUrl), ['http://home:7681']);
    });

    test('a MANUAL server is never removed, even if the cluster omits it',
        () async {
      // The whole point of keeping the offline list: a box that is deliberately
      // not in the cluster must keep working.
      final st = await _store([_home]);
      await st.syncDiscovered(const []);
      expect(st.servers.single.baseUrl, 'http://home:7681');
      expect(st.servers.single.origin, ServerOrigin.manual);
    });

    test('a MANUAL server is not converted even if the cluster advertises it',
        () async {
      final st = await _store([_home]);
      await st.syncDiscovered([
        const ServerConfig(
            name: 'Renamed By Cluster',
            baseUrl: 'http://home:7681',
            bearerToken: 'other',
            origin: ServerOrigin.cluster),
      ]);
      final s = st.servers.single;
      expect(s.origin, ServerOrigin.manual);
      expect(s.name, 'Home', reason: 'the user owns their own entry');
      expect(s.bearerToken, 'home-tok');
    });

    test('a discovered entry with an empty token is ignored, not stored broken',
        () async {
      final st = await _store([_home]);
      await st.syncDiscovered([
        const ServerConfig(
            name: 'NoTok',
            baseUrl: 'http://notok:7681',
            bearerToken: '',
            origin: ServerOrigin.cluster),
      ]);
      expect(st.servers.map((s) => s.baseUrl), ['http://home:7681']);
    });

    test('no change reports false so callers can skip a pointless emit',
        () async {
      final st = await _store([_home]);
      expect(await st.syncDiscovered(const []), isFalse);
    });
  });

  group('ClusterDiscovery.refresh', () {
    test('discovers a peer and mints a token for it', () async {
      final st = await _store([_home]);
      final calls = <String>[];
      final disco = ClusterDiscovery(
        store: st,
        clientBuilder: (s) => _FakeClient(
          s,
          {
            'http://home:7681': const [
              ClusterPeer(
                  name: 'Office-Tests',
                  url: 'http://ot:7681',
                  hasToken: true),
            ],
          },
          {'http://ot:7681': 'minted-tok'},
          calls,
        ),
      );

      expect(await disco.refresh(), isTrue);
      final added = st.servers.firstWhere((s) => s.baseUrl == 'http://ot:7681');
      expect(added.bearerToken, 'minted-tok');
      expect(added.name, 'Office-Tests');
      expect(added.origin, ServerOrigin.cluster);
      expect(calls, contains('mint:http://ot:7681 via http://home:7681'));
    });

    test('a peer the advertiser cannot vouch for (hasToken:false) is skipped',
        () async {
      final st = await _store([_home]);
      final calls = <String>[];
      final disco = ClusterDiscovery(
        store: st,
        clientBuilder: (s) => _FakeClient(
          s,
          {
            'http://home:7681': const [
              ClusterPeer(name: 'Half', url: 'http://half:7681', hasToken: false),
            ],
          },
          {'http://half:7681': 'should-not-be-used'},
          calls,
        ),
      );
      expect(await disco.refresh(), isFalse);
      expect(st.servers.length, 1);
      expect(calls.any((c) => c.startsWith('mint:')), isFalse,
          reason: 'no point asking for a token the advertiser cannot get');
    });

    test('THE safety rule: everything unreachable removes NOTHING', () async {
      // A flaky network must never be read as "the cluster is empty".
      final st = await _store([
        _home,
        const ServerConfig(
            name: 'Discovered',
            baseUrl: 'http://disc:7681',
            bearerToken: 't',
            origin: ServerOrigin.cluster),
      ]);
      final disco = ClusterDiscovery(
        store: st,
        // No entry in `peers` -> every listClusterServers throws.
        clientBuilder: (s) => _FakeClient(s, const {}, const {}, <String>[]),
      );
      expect(await disco.refresh(), isFalse);
      expect(st.servers.length, 2, reason: 'nothing may be dropped');
    });

    test('a server that cannot mint is retried via another that can', () async {
      final st = await _store([
        _home,
        const ServerConfig(
            name: 'Office',
            baseUrl: 'http://office:7681',
            bearerToken: 'o',
            origin: ServerOrigin.manual),
      ]);
      final calls = <String>[];
      final disco = ClusterDiscovery(
        store: st,
        clientBuilder: (s) => _FakeClient(
          s,
          {
            // Home is unreachable; Office advertises the peer.
            'http://office:7681': const [
              ClusterPeer(name: 'OT', url: 'http://ot:7681', hasToken: true),
            ],
          },
          {'http://ot:7681': 'from-office'},
          calls,
        ),
      );
      expect(await disco.refresh(), isTrue);
      expect(
          st.servers.firstWhere((s) => s.baseUrl == 'http://ot:7681').bearerToken,
          'from-office');
    });

    // #928: nothing lists a server but ANOTHER one, so when that other one is down the entry that
    // answered looked like it had left the cluster - and the only reachable server was deleted.
    const cloud = ServerConfig(
        name: 'Cloud', baseUrl: 'http://cloud:7681', bearerToken: 'c', origin: ServerOrigin.cluster);
    const peerOfCloud = ClusterPeer(name: 'Home', url: 'http://home:7681', hasToken: true);

    Future<ServerStore> round(List<ServerConfig> held, Map<String, List<ClusterPeer>> peers) async {
      final st = await _store(held);
      await ClusterDiscovery(
        store: st,
        clientBuilder: (s) => _FakeClient(s, peers, const {}, <String>[]),
      ).refresh();
      return st;
    }

    test('#928 a cluster server that answered stays while another has not answered', () async {
      final st = await round([_home, cloud], {
        'http://cloud:7681': const [peerOfCloud],
      });
      expect(st.servers.map((s) => s.baseUrl), ['http://home:7681', 'http://cloud:7681']);
    });

    test('#928 it is dropped once every other server answered without listing it', () async {
      final st = await round([_home, cloud], {
        'http://home:7681': const <ClusterPeer>[],
        'http://cloud:7681': const [peerOfCloud],
      });
      expect(st.servers.map((s) => s.baseUrl), ['http://home:7681']);
    });

    test('#928 a server that did NOT answer and is listed by nobody is still dropped', () async {
      // Home sleeps, so not every server answered: that must not keep a decommissioned box.
      final st = await round([
        _home,
        cloud,
        cloud.copyWith(name: 'Gone', baseUrl: 'http://gone:7681'),
      ], {
        'http://cloud:7681': const [peerOfCloud],
      });
      expect(st.servers.map((s) => s.baseUrl), ['http://home:7681', 'http://cloud:7681']);
    });

    test('an empty list of known servers does nothing at all', () async {
      final st = await _store(const []);
      final disco = ClusterDiscovery(
        store: st,
        clientBuilder: (s) => _FakeClient(s, const {}, const {}, <String>[]),
      );
      expect(await disco.refresh(), isFalse);
    });
  });

  // A held token dies on a TIMER, not on anything this device does: app tokens
  // carry a 90-day expiry and are pruned server-side once past it. Discovery
  // used to call a token "usable" because the STRING was non-empty — a fact
  // about our storage, not about the server — so it sat on a dead credential
  // while this very re-mint path was available and unused.
  //
  // Measured 2026-09-21: office's companion token expired and was pruned at
  // 00:17; the phone reported "Office is unreachable" while office was healthy,
  // 37ms away, and serving every other caller.
  group('ClusterDiscovery re-mints a REFUSED token (#272)', () {
    const staleOffice = ServerConfig(
      name: 'Office',
      baseUrl: 'http://office:7681',
      bearerToken: 'expired-tok',
      origin: ServerOrigin.cluster,
    );

    ClusterDiscovery build(
      ServerStore st,
      List<String> calls, {
      required bool refused,
      String? mintResult = 'fresh-tok',
      String peerName = 'Office',
      bool hasToken = true,
      bool renewal401 = false,
    }) =>
        ClusterDiscovery(
          store: st,
          staleToken: (baseUrl) => refused && baseUrl == 'http://office:7681',
          clientBuilder: (s) => _FakeClient(
            s,
            {
              'http://home:7681': [
                ClusterPeer(
                    name: peerName,
                    url: 'http://office:7681',
                    hasToken: hasToken),
              ],
            },
            {'http://office:7681': mintResult},
            calls,
            tokenStatus: renewal401 ? {'http://office:7681': 401} : const {},
          ),
        );

    test('a refused token is replaced with a freshly minted one', () async {
      final st = await _store([_home, staleOffice]);
      final calls = <String>[];
      expect(await build(st, calls, refused: true).refresh(), isTrue);
      expect(
        st.servers.firstWhere((s) => s.baseUrl == 'http://office:7681').bearerToken,
        'fresh-tok',
      );
      expect(calls, contains('mint:http://office:7681 via http://home:7681'));
    });

    test('a token that was NOT refused is never re-minted', () async {
      // The load-bearing negative. Without the probe gating it, every refresh
      // would mint a new token for every server forever — which is both the
      // token-store flood this repo already has and a silent rotation of
      // credentials nobody asked to rotate.
      final st = await _store([_home, staleOffice]);
      final calls = <String>[];
      expect(await build(st, calls, refused: false).refresh(), isFalse);
      expect(
        st.servers.firstWhere((s) => s.baseUrl == 'http://office:7681').bearerToken,
        'expired-tok',
      );
      expect(calls.any((c) => c.startsWith('mint:')), isFalse);
    });

    test('a refused server whose re-mint FAILS is kept, not deleted', () async {
      // `syncDiscovered` reads an absent entry as "left the cluster" and drops
      // it, so returning nothing for a failed re-mint would turn a recoverable
      // auth failure into a server that vanished from the user's list.
      final st = await _store([_home, staleOffice]);
      final calls = <String>[];
      await build(st, calls, refused: true, mintResult: null).refresh();
      final kept =
          st.servers.where((s) => s.baseUrl == 'http://office:7681').toList();
      expect(kept, hasLength(1));
      expect(kept.single.bearerToken, 'expired-tok');
      expect(kept.single.name, 'Office');
    });

    test('a refused server the advertiser cannot vouch for is KEPT, not deleted',
        () async {
      // The sibling of the test above, and the one that was missing.
      //
      // `hasToken` is ONE ADVERTISER's view of its own gitignored, per-machine
      // cluster-tokens.json - it is not a statement that the server left the
      // cluster. And `advertised.putIfAbsent` keeps the FIRST advertiser's
      // answer, so a single peer missing a token for Office decides this even
      // when three others have one.
      //
      // Why it was unguarded: until a REFUSED entry could fall past the
      // keep-branch, `existing` was always null at that exit, so the bare
      // `continue` was harmless. The refused path made it reachable for a
      // server the user already had, and a `continue` there means the entry is
      // absent from `discovered`, which `syncDiscovered` reads as "left the
      // cluster -> drop it" - deleting the server AND its token, silently.
      final st = await _store([_home, staleOffice]);
      final calls = <String>[];
      await build(st, calls, refused: true, hasToken: false).refresh();
      final kept =
          st.servers.where((s) => s.baseUrl == 'http://office:7681').toList();
      expect(kept, hasLength(1),
          reason: 'the refused server was deleted outright, token and all');
      expect(kept.single.bearerToken, 'expired-tok');
      expect(kept.single.name, 'Office');
      // Nothing to mint THROUGH, so nothing should have been attempted.
      expect(calls.any((c) => c.startsWith('mint:')), isFalse);
    });

    test('a re-mint never renames the server to its own URL', () async {
      // The add path names a brand-new peer after its URL when the advertiser
      // offers no name; on a RE-mint that would rewrite "Office" to
      // "http://office:7681" in the user's list.
      final st = await _store([_home, staleOffice]);
      final calls = <String>[];
      await build(st, calls, refused: true, peerName: '').refresh();
      expect(
        st.servers.firstWhere((s) => s.baseUrl == 'http://office:7681').name,
        'Office',
      );
    });

    // #781: this used to pin a "known, deliberate gap" - a refused MANUAL entry was left dead, and
    // the tablet stayed locked out of Office (2026-12-20) until the password was typed again. The
    // gap is closed, but ONLY for the token: everything below pins what must NOT change with it.
    final manualOffice = staleOffice.copyWith(origin: ServerOrigin.manual, name: 'My Office');
    ServerConfig office(ServerStore st) =>
        st.servers.firstWhere((s) => s.baseUrl == 'http://office:7681');

    test('a refused MANUAL entry gets a fresh token and keeps everything else (#781)', () async {
      final st = await _store([_home, manualOffice]);
      final calls = <String>[];
      await build(st, calls, refused: false, renewal401: true).refresh();
      expect(office(st).bearerToken, 'fresh-tok');
      expect(office(st).origin, ServerOrigin.manual, reason: 'still the user\'s entry, never converted');
      expect(office(st).name, 'My Office', reason: 'the name the user gave it is not the cluster\'s to change');
      expect(office(st).baseUrl, 'http://office:7681');
      expect(calls, contains('mint:http://office:7681 via http://home:7681'));
    });

    test('a manual entry that is NOT refused is never re-minted', () async {
      // The load-bearing negative: without the refusal gating it, every refresh would rotate a
      // credential the user typed.
      final st = await _store([_home, manualOffice]);
      final calls = <String>[];
      await build(st, calls, refused: false).refresh();
      expect(office(st).bearerToken, 'expired-tok');
      expect(calls.any((c) => c.startsWith('mint:')), isFalse);
    });

    test('a refused manual entry whose re-mint FAILS is left exactly as it was', () async {
      final st = await _store([_home, manualOffice]);
      final calls = <String>[];
      await build(st, calls, refused: false, renewal401: true, mintResult: null).refresh();
      expect(office(st), manualOffice);
    });

    test('a refused manual entry the advertiser cannot vouch for is left alone', () async {
      final st = await _store([_home, manualOffice]);
      final calls = <String>[];
      await build(st, calls, refused: false, renewal401: true, hasToken: false).refresh();
      expect(office(st), manualOffice);
      expect(calls.any((c) => c.startsWith('mint:')), isFalse);
    });

    test('with no other server to mint through, a refused manual entry is kept', () async {
      // Office is the only server held and its token is dead: nobody can vouch for it, and the
      // row must stay so the app can say "sign in" rather than lose the server.
      final st = await _store([manualOffice]);
      final calls = <String>[];
      await ClusterDiscovery(
        store: st,
        staleToken: (_) => true,
        clientBuilder: (s) => _FakeClient(s, const {}, const {}, calls, tokenStatus: {'http://office:7681': 401}),
      ).refresh();
      expect(office(st), manualOffice);
    });

    test('the renewal\'s own 401 counts as refused before the repository has polled (#781)', () async {
      // App start: SessionRepository has no answer yet, so the stale probe says "fine". The
      // token question the renewal just asked is the evidence that heals the entry this round.
      final st = await _store([_home, manualOffice]);
      final calls = <String>[];
      await ClusterDiscovery(
        store: st,
        staleToken: (_) => false,
        clientBuilder: (s) => _FakeClient(
          s,
          {
            'http://home:7681': const [
              ClusterPeer(name: 'Office', url: 'http://office:7681', hasToken: true),
            ],
          },
          {'http://office:7681': 'fresh-tok'},
          calls,
          tokenStatus: {'http://office:7681': 401},
        ),
      ).refresh();
      expect(calls, contains('token:http://office:7681'));
      expect(office(st).bearerToken, 'fresh-tok');
    });

    test('a re-typed token wins over a heal that was still in flight (#781)', () async {
      // The user signs in again while the peer is minting: the heal made its request with the
      // OLD token and must not overwrite the new one.
      final st = await _store([_home, manualOffice]);
      final calls = <String>[];
      final disco = ClusterDiscovery(
        store: st,
        staleToken: (b) => b == 'http://office:7681',
        clientBuilder: (s) => _FakeClient(
          s,
          {
            'http://home:7681': const [
              ClusterPeer(name: 'Office', url: 'http://office:7681', hasToken: true),
            ],
          },
          {'http://office:7681': 'fresh-tok'},
          calls,
          tokenStatus: {'http://office:7681': 401},
          onMint: () => st.update(
            st.servers.firstWhere((x) => x.baseUrl == 'http://office:7681'),
            manualOffice.copyWith(bearerToken: 'typed-by-user'),
          ),
        ),
      );
      await disco.refresh();
      expect(office(st).bearerToken, 'typed-by-user');
    });

    test('a CLUSTER entry whose token changed while the round ran keeps the new one (#845)', () async {
      // The user signs in again while the peer is minting: the heal made its request with the
      // OLD token and must not overwrite the new one.
      final st = await _store([_home, manualOffice.copyWith(origin: ServerOrigin.cluster)]);
      final calls = <String>[];
      final disco = ClusterDiscovery(
        store: st,
        staleToken: (b) => b == 'http://office:7681',
        clientBuilder: (s) => _FakeClient(
          s,
          {
            'http://home:7681': const [
              ClusterPeer(name: 'Office', url: 'http://office:7681', hasToken: true),
            ],
          },
          {'http://office:7681': 'fresh-tok'},
          calls,
          tokenStatus: {'http://office:7681': 401},
          onMint: () => st.replaceToken('http://office:7681', 'renewed-meanwhile', expected: office(st).bearerToken),
        ),
      );
      await disco.refresh();
      expect(office(st).bearerToken, 'renewed-meanwhile');
    });

    test('the repository\'s URL-keyed 401 alone never overwrites a manual token (review of #781)', () async {
      // The repository keys its flag by URL, not by token: after the user types a working token it
      // can still be reporting the one before. Only the server's answer about THIS token counts.
      final st = await _store([_home, manualOffice]);
      final calls = <String>[];
      await build(st, calls, refused: true).refresh(); // stale flag up, the server says nothing (404)
      expect(office(st), manualOffice);
      expect(calls.any((c) => c.startsWith('mint:')), isFalse);
    });

    test('two refreshes at once mint ONE token, not one each (gate review of #781)', () async {
      // Each pull builds its own ClusterDiscovery, so the in-flight guard of one is blind to the
      // other. Both would pass the pacing check before either had finished minting, and the one
      // whose save is refused leaves a live token behind on the server for 90 days.
      final st = await _store([_home, manualOffice]);
      final gate = Completer<void>();
      final calls = <String>[];
      ApiClient builder(ServerConfig s) => _FakeClient(
            s,
            {
              'http://home:7681': const [
                ClusterPeer(name: 'Office', url: 'http://office:7681', hasToken: true),
              ],
            },
            {'http://office:7681': 'fresh-tok'},
            calls,
            tokenStatus: {'http://office:7681': 401},
            onMint: () => gate.future,
          );
      final renewal = TokenRenewal(store: st, clientBuilder: builder);
      ClusterDiscovery disco() =>
          ClusterDiscovery(store: st, renewal: renewal, clientBuilder: builder, staleToken: (_) => false);

      final first = disco().refresh();
      final second = disco().refresh();
      for (var i = 0; i < 50; i++) {
        await Future<void>.delayed(Duration.zero);
      }
      gate.complete();
      await Future.wait([first, second]);

      expect(calls.where((c) => c.startsWith('mint:')).length, 1);
      expect(office(st).bearerToken, 'fresh-tok');
    });

    test('a mint that produced nothing may be retried at the next refresh (no token was made)', () async {
      final st = await _store([_home, manualOffice]);
      final calls = <String>[];
      await build(st, calls, refused: false, renewal401: true, mintResult: null).refresh();
      await build(st, calls, refused: false, renewal401: true, mintResult: null).refresh();
      // The shared renewal paces its own questions, so the second refresh asks only the mint again
      // when the first one left nothing claimed.
      expect(calls.where((c) => c.startsWith('mint:')).length, 2);
    });

    test('a mint whose token cannot be saved is not repeated on every refresh (review of #781)', () async {
      // The write fails, so the minted token is one nobody holds. Without the pacing each refresh
      // would leave another behind on the server.
      final flaky = _FlakyStore();
      SharedPreferencesStorePlatform.instance = flaky;
      SharedPreferences.resetStatic();
      await flaky.setValue('String', 'flutter.${ServerStore.storageKey}', jsonEncode([
        for (final s in [_home, manualOffice])
          {'name': s.name, 'baseUrl': s.baseUrl, 'bearerToken': s.bearerToken, 'origin': s.origin.name},
      ]));
      final st = ServerStore.forTest();
      await st.init();
      var now = DateTime.utc(2026, 12, 20, 12);
      final calls = <String>[];
      ApiClient builder(ServerConfig s) => _FakeClient(
            s,
            {
              'http://home:7681': const [
                ClusterPeer(name: 'Office', url: 'http://office:7681', hasToken: true),
              ],
            },
            {'http://office:7681': 'fresh-tok'},
            calls,
            tokenStatus: {'http://office:7681': 401},
          );
      final renewal = TokenRenewal(store: st, clientBuilder: builder, clock: () => now);
      ClusterDiscovery disco() =>
          ClusterDiscovery(store: st, renewal: renewal, clientBuilder: builder, staleToken: (_) => false);
      int mints() => calls.where((c) => c.startsWith('mint:')).length;

      flaky.reportFailure = true;
      await disco().refresh();
      await disco().refresh();
      await disco().refresh();
      expect(mints(), 1, reason: 'three refreshes, one token minted');
      expect(office(st), manualOffice, reason: 'the old token is what is still held');

      flaky.reportFailure = false;
      now = now.add(kTokenCheckEvery + const Duration(minutes: 1));
      await disco().refresh();
      expect(mints(), 2, reason: 'asked again once the interval has passed');
      expect(office(st).bearerToken, 'fresh-tok');
    });
  });
}
