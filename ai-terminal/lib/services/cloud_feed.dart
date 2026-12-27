// #975 - each cloud-capable server's cloud list, as last read. The dashboard asks, the start form
// and the cloud screen write what they learn, so a row never lags behind what was just done.

import 'dart:async';

import 'package:flutter/foundation.dart';

import '../api/api_client.dart';
import '../api/cloud_models.dart';
import '../api/models.dart';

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

  void remove(ServerConfig server, String id) {
    final listing = _listings[server.baseUrl];
    if (listing == null) return;
    _write(server.baseUrl, listing.copyWith(sessions: [
      for (final s in listing.sessions)
        if (s.id != id) s,
    ]));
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
