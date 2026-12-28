// #975 - each cloud-capable server's cloud list, as last read. The dashboard asks, the start form
// and the cloud screen write what they learn, so a row never lags behind what was just done.

import 'dart:async';

import 'package:flutter/foundation.dart';

import '../api/api_client.dart';
import '../api/cloud_models.dart';
import '../api/models.dart';

/// A cloud session as one server lists it.
typedef CloudEntry = ({ServerConfig server, CloudSession session});

class CloudFeed extends ChangeNotifier {
  CloudFeed({ApiClient Function(ServerConfig server)? clientBuilder}) : clientBuilder = clientBuilder ?? ApiClient.new;

  static final CloudFeed instance = CloudFeed();

  /// Replaceable so a test drives the shared feed without a network.
  ApiClient Function(ServerConfig server) clientBuilder;

  final Map<String, CloudListing> _listings = {};
  final Map<String, String> _errors = {};
  final Set<String> _asked = {};
  final Set<String> _inFlight = {};

  /// Moves on every local write, so a read that started before it is not believed.
  final Map<String, int> _writes = {};

  /// The last listing read from the server at [baseUrl]; kept when a later read fails.
  CloudListing? listingFor(String baseUrl) => _listings[baseUrl];

  /// Why the last read of the server at [baseUrl] failed, or null when it did not.
  String? errorFor(String baseUrl) => _errors[baseUrl];

  /// Every cloud session once, newest first (#988): servers can hold copies of each other's, and a row is
  /// opened through the one that serves it best - [_rank]. `alone`: only one server has it.
  List<({ServerConfig server, CloudSession session, bool alone})> rows(Iterable<ServerConfig> servers) {
    final removed = {for (final s in servers) ...?_listings[s.baseUrl]?.removed};
    final groups = <List<CloudEntry>>[];
    for (final server in servers) {
      for (final session in _listings[server.baseUrl]?.sessions ?? const <CloudSession>[]) {
        if (removed.contains(session.id)) continue;
        final entry = (server: server, session: session);
        final known = groups.where((g) => g.any((e) => e.session.sameAs(session))).firstOrNull;
        known == null ? groups.add([entry]) : known.add(entry);
      }
    }
    final rows = [
      for (final g in groups)
        if (g.reduce((a, b) => _rank(b) < _rank(a) ? b : a) case final best)
          (server: best.server, session: best.session, alone: g.length == 1),
    ];
    return rows..sort((a, b) => (b.session.createdAt ?? 0).compareTo(a.session.createdAt ?? 0));
  }

  /// Lower is better: a server that answers, then one whose last read worked, then the one that started it.
  int _rank(CloudEntry e) =>
      (_errors.containsKey(e.server.baseUrl) ? 4 : 0) + (e.session.readError != null ? 2 : 0) + (e.session.copy ? 1 : 0);

  /// Where else [session] can be opened: the best of [servers] outside [not] (base URLs), or null.
  CloudEntry? elsewhere(Iterable<ServerConfig> servers, CloudSession session, Set<String> not) {
    CloudEntry? best;
    for (final server in servers) {
      if (not.contains(server.baseUrl)) continue;
      for (final s in _listings[server.baseUrl]?.sessions ?? const <CloudSession>[]) {
        if (!s.sameAs(session)) continue;
        final entry = (server: server, session: s);
        if (best == null || _rank(entry) < _rank(best)) best = entry;
      }
    }
    return best;
  }

  /// Reads the servers not asked before. Safe to call while building.
  void askNew(Iterable<ServerConfig> servers) {
    for (final s in servers) {
      if (!_asked.contains(s.baseUrl)) unawaited(refreshServer(s));
    }
  }

  Future<void> refresh(Iterable<ServerConfig> servers) => Future.wait([for (final s in servers) refreshServer(s)]);

  Future<void> refreshServer(ServerConfig server) async {
    final base = server.baseUrl;
    _asked.add(base);
    if (!_inFlight.add(base)) return;
    final writes = _writes[base] ?? 0;
    try {
      final listing = await clientBuilder(server).cloud();
      if ((_writes[base] ?? 0) != writes) return;
      _listings[base] = listing;
      _errors.remove(base);
    } on ApiException catch (e) {
      // 404: cloud sessions were turned off there.
      if (e.status == 404) _listings.remove(base);
      _errors[base] = e.message;
    } finally {
      _inFlight.remove(base);
    }
    notifyListeners();
  }

  /// Puts [session] on [server]'s list, or replaces the row it already has.
  void put(ServerConfig server, CloudSession session) {
    final base = server.baseUrl;
    final listing = _listings[base] ?? const CloudListing();
    final known = listing.sessions.any((s) => s.id == session.id);
    _write(base, listing.copyWith(sessions: [
      if (!known) session,
      for (final s in listing.sessions) s.id == session.id ? session : s,
    ]));
  }

  /// Takes [session] off every list held here, and keeps it off until each server has heard (#988).
  void remove(CloudSession session) {
    for (final MapEntry(key: base, value: listing) in _listings.entries.toList()) {
      _write(
        base,
        listing.copyWith(
          sessions: [
            for (final s in listing.sessions)
              if (!session.sameAs(s)) s,
          ],
          removed: {...listing.removed, session.id},
        ),
      );
    }
  }

  void _write(String base, CloudListing listing) {
    _writes[base] = (_writes[base] ?? 0) + 1;
    _listings[base] = listing;
    notifyListeners();
  }

  @visibleForTesting
  void resetForTest() {
    _listings.clear();
    _errors.clear();
    _asked.clear();
    _inFlight.clear();
    _writes.clear();
    clientBuilder = ApiClient.new;
  }
}
