/// Keeps the app's server list in step with the cluster (#97).
///
/// **The problem this solves.** The companion builds its list from its OWN
/// device-local servers — [SessionRepository] calls `GET /api/sessions` on each
/// configured server and merges client-side; it never calls
/// `/api/cluster/sessions`. So joining a box to the cluster server-side left it
/// invisible in every app until someone added it by hand, on every device.
///
/// **How it works.** For each server we can already reach, ask what peers it
/// knows (`GET /api/cluster/servers`). For any peer we do not already hold,
/// ask that same server to obtain a token for us
/// (`POST /api/cluster/client-token`) — it spends the cluster trust it already
/// has, and the peer mints a token for THIS device. Then hand the result to
/// [ServerStore.syncDiscovered], which owns the merge rule.
///
/// **Tokens are kept alive here too (#781).** Every round first lets [TokenRenewal] renew the
/// tokens that are running out, and a MANUAL entry whose token the server refuses is healed
/// below with a re-mint through a reachable peer - only its token changes.
///
/// **Failure is not removal.** A server that is unreachable contributes nothing
/// to this round, and a round that learned nothing at all makes no changes —
/// otherwise every flaky network moment would delete the user's whole list. Only
/// a peer that a reachable server actively stopped advertising is dropped. And a
/// server that ITSELF answered is dropped only once every other one answered too
/// (#928): no server lists itself, so the only one that lists it may be the one down.
library;

import 'dart:async';

import 'package:flutter/foundation.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import 'server_store.dart';
import 'session_repository.dart';
import 'token_renewal.dart';

/// Whether the token we hold for [baseUrl] was REFUSED by that server (a 401 on
/// the last refresh), keyed by the server's own `baseUrl` exactly as
/// [SessionRepository.serverNeedsAuth] keys it — never a normalised copy, so
/// the two can never disagree about which server is meant.
typedef StaleTokenProbe = bool Function(String baseUrl);

class ClusterDiscovery {
  ClusterDiscovery({
    required ServerStore store,
    ApiClientBuilder? clientBuilder,
    String deviceLabel = 'companion',
    StaleTokenProbe? staleToken,
    TokenRenewal? renewal,
    // `this._store` is what the lint would prefer, but Dart forbids a PRIVATE
    // named parameter, so the field has to be assigned in the initializer list.
  })  : _build = clientBuilder ?? ApiClient.new,
        _label = deviceLabel,
        _stale = staleToken ?? _refusedByRepository,
        // The renewal is shared per store, not per instance: both call sites build their own
        // ClusterDiscovery, and the pacing and single flight must outlive each of them.
        _renewal = renewal ?? TokenRenewal.shared(store, clientBuilder: clientBuilder),
        // ignore: prefer_initializing_formals
        _store = store;

  final ServerStore _store;
  final ApiClientBuilder _build;
  final String _label;
  final StaleTokenProbe _stale;
  final TokenRenewal _renewal;

  /// The production probe. Defaulted here rather than required at each call
  /// site on purpose: there are two (`main.dart` and the dashboard's pull), and
  /// a call site that forgot to pass it would silently lose the healing while
  /// looking correct.
  static bool _refusedByRepository(String baseUrl) =>
      SessionRepository.instance.serverNeedsAuth[baseUrl] == true;

  bool _running = false;

  /// Runs one reconciliation pass. Safe to call often; overlapping calls are
  /// dropped rather than queued, because two passes would race on the store.
  ///
  /// Returns true when the stored list actually changed.
  Future<bool> refresh() async {
    if (_running) return false;
    _running = true;
    try {
      if (_store.servers.isEmpty) return false;

      // #781: renew what is running out BEFORE the list is read for this round, so the token
      // carried into `syncDiscovered` below is the renewed one, and so a 401 the renewal just
      // saw (the repository may not have polled yet at app start) already counts as refused.
      // It never throws and never touches an entry it could not renew.
      await _renewal.run();
      final known = _store.servers;
      if (known.isEmpty) return false;

      final byUrl = {for (final s in known) _norm(s.baseUrl): s};

      // Peers advertised by any server we could actually reach this round.
      final advertised = <String, ClusterPeer>{};
      final answered = <String>{};

      for (final server in known) {
        try {
          final peers = await _build(server).listClusterServers();
          answered.add(_norm(server.baseUrl));
          for (final p in peers) {
            final url = _norm(p.url);
            if (url.isEmpty) continue;
            // Skip the advertising server itself; a server lists its peers, but
            // a mesh means someone else lists IT, and adopting our own entry
            // would fight with the user's manual copy of it.
            if (url == _norm(server.baseUrl)) continue;
            advertised.putIfAbsent(url, () => p);
          }
        } catch (_) {
          // Unreachable right now. Contributes nothing; removes nothing.
        }
      }

      // Nothing was reachable -> this round knows nothing. Do NOT let that be
      // read as "the cluster is empty", which would wipe every discovered entry.
      if (answered.isEmpty) return false;

      final discovered = <ServerConfig>[];

      // ONE owner for "we could not get this entry a token, so keep the one we
      // already have". `syncDiscovered` reads an absent cluster entry as "left
      // the cluster" and DELETES it, token and all, so every no-token exit in
      // the loop below has to come through here.
      //
      // It is a helper rather than two copies because the second copy is what
      // went missing: until a REFUSED entry could reach these lines, `existing`
      // was always null there and `continue` was harmless, so the rescue was
      // written at one exit and not the other and the omission looked like
      // nothing. Keeping the rule in one place is the only version of this that
      // stays true when a third exit is added.
      void keepExisting(ServerConfig? existing, ClusterPeer peer) {
        if (existing == null) return;
        discovered.add(existing.copyWith(
          name: peer.name.isEmpty ? existing.name : peer.name,
          origin: ServerOrigin.cluster,
        ));
      }

      for (final entry in advertised.entries) {
        final url = entry.key;
        final peer = entry.value;
        final existing = byUrl[url];

        // #781: whether the server REFUSED the token we hold. The renewal's question is about
        // exactly this token; the repository's poll is keyed by URL, so it can still be
        // reporting the token a user has since replaced.
        final refusedToken = existing != null && _renewal.refused(existing);
        final refused = existing != null && (_stale(existing.baseUrl) || refusedToken);

        // Already ours by hand: `syncDiscovered` never touches it and neither do we, with ONE
        // exception. A token the server refuses is a dead credential, not a decision the user
        // made: it used to lock the app out of the server it was first signed in to (the
        // tablet, 2026-12-20) until the password was typed again. Replace ONLY the token,
        // through a peer that can vouch for the server; the name, the URL and the origin
        // stay, so it is still the user's entry. No peer able to mint (or none reachable)
        // leaves the entry exactly as it was. Only the token-exact refusal counts here: a
        // credential the user has just typed must never be replaced on a flag that was raised
        // about the one before it.
        if (existing != null && existing.origin == ServerOrigin.manual) {
          if (refusedToken && peer.hasToken && _renewal.mayMint(existing)) {
            // Claimed BEFORE the await: a second ClusterDiscovery (each pull builds one) that
            // arrives while this mint is in flight must find it taken, or each would leave a
            // live token behind on the server for the one that is saved.
            _renewal.markMinted(existing);
            final fresh = await _mintVia(known, url);
            if (fresh != null) {
              await _store.replaceToken(existing.baseUrl, fresh, expected: existing.bearerToken);
            } else {
              _renewal.unmarkMinted(existing);
            }
          }
          continue;
        }

        // "Usable" USED TO MEAN "the string is not empty", which is a fact about
        // our storage and not about the server. An app token carries a 90-day
        // expiry and is pruned server-side once past it, so a held token goes
        // dead on a timer with nothing on this device changing — and the peer
        // then answers 401 forever while we sit on the corpse. Measured
        // 2026-09-21: office's companion token expired, was pruned at 00:17,
        // and the phone showed "Office is unreachable" with office healthy and
        // this very re-mint path available and unused.
        if (existing != null && existing.bearerToken.isNotEmpty && !refused) {
          // Known and usable — refresh the name, keep the token.
          discovered.add(existing.copyWith(
            name: peer.name.isEmpty ? existing.name : peer.name,
            origin: ServerOrigin.cluster,
          ));
          continue;
        }

        // Either new to us, or holding a token that server has refused. Both
        // need a token before the entry is of any use.
        // The advertiser cannot vouch for it yet. For a REFUSED entry that is
        // not "this server is gone" - it is one peer's view of a gitignored,
        // per-machine cluster-tokens.json, and `advertised.putIfAbsent` above
        // keeps the FIRST advertiser's answer, so one peer missing a token is
        // enough even when others have it.
        if (!peer.hasToken) {
          keepExisting(existing, peer);
          continue;
        }
        final token = await _mintVia(known, url);
        // Nobody could get us one. For a REFUSED entry, keep what we have
        // rather than dropping it: `syncDiscovered` treats an absent entry as
        // "left the cluster" and would delete the server outright, turning a
        // recoverable auth failure into a vanished row.
        if (token == null) {
          keepExisting(existing, peer);
          continue;
        }
        discovered.add(ServerConfig(
          // Keep the name we already had when the advertiser offers none, so a
          // re-mint never renames a server to its own URL.
          name: peer.name.isEmpty ? (existing?.name ?? url) : peer.name,
          baseUrl: url,
          bearerToken: token,
          origin: ServerOrigin.cluster,
        ));
      }

      // #928: an entry that answered but that nobody listed. A server does not list itself, so
      // while any other one is silent we cannot tell that it left the cluster.
      for (final entry in byUrl.entries) {
        if (advertised.containsKey(entry.key) || !answered.contains(entry.key)) continue;
        if (byUrl.keys.every(answered.contains)) continue;
        if (entry.value.origin == ServerOrigin.cluster) discovered.add(entry.value);
      }

      return await _store.syncDiscovered(discovered, startedFrom: known);
    } finally {
      _running = false;
    }
  }

  /// Asks each server we can reach to obtain a token for [url], stopping at the
  /// first that succeeds. More than one peer may know it; only one needs to.
  Future<String?> _mintVia(List<ServerConfig> known, String url) async {
    for (final server in known) {
      if (_norm(server.baseUrl) == url) continue;
      try {
        final token = await _build(server)
            .requestClientToken(url: url, label: _label);
        if (token.isNotEmpty) return token;
      } catch (e) {
        debugPrint('[discovery] ${server.name} could not mint for $url: $e');
      }
    }
    return null;
  }

  static String _norm(String url) =>
      url.trim().replaceAll(RegExp(r'/+$'), '').toLowerCase();
}
