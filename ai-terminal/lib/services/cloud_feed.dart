// #975 - each cloud-capable server's cloud list, as last read. The dashboard asks, the start form
// and the cloud screen write what they learn, so a row never lags behind what was just done.
// #992 - a star or a name is read from every list and written to one; the servers copy it.

import 'dart:async';
import 'dart:math';

import 'package:flutter/foundation.dart';

import '../api/api_client.dart';
import '../api/cloud_models.dart';
import '../api/models.dart';

/// A cloud session as one server lists it.
typedef CloudEntry = ({ServerConfig server, CloudSession session});

/// One row of the session list: the entry it is opened through, and whether only that server has it.
typedef CloudListRow = ({ServerConfig server, CloudSession session, bool alone});

/// A star, a rank or a name that was not saved: the server that refused it, and why.
typedef CloudRefusal = ({String server, String why});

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

  final Map<String, int> _finishedAt = {};

  /// The last listing read from the server at [baseUrl]; kept when a later read fails.
  CloudListing? listingFor(String baseUrl) => _listings[baseUrl];

  /// Why the last read of the server at [baseUrl] failed, or null when it did not.
  String? errorFor(String baseUrl) => _errors[baseUrl];

  /// #1003 - is [session] archived at claude.ai? A server that answers is believed; what one whose last
  /// read failed still holds counts only while no answering server lists the session.
  bool isArchived(Iterable<ServerConfig> servers, CloudSession session) {
    bool marks(ServerConfig s) => _listings[s.baseUrl]?.archived.any((m) => m.covers(session)) ?? false;
    final answering = servers.where((s) => !_errors.containsKey(s.baseUrl));
    if (answering.any(marks)) return true;
    if (answering.any((s) => _listings[s.baseUrl]?.sessions.any(session.sameAs) ?? false)) return false;
    return servers.any(marks);
  }

  /// Ids taken off any of [servers]' lists.
  Set<String> removedFrom(Iterable<ServerConfig> servers) =>
      {for (final s in servers) ...?_listings[s.baseUrl]?.removed};

  /// The archived sessions once each, with the servers that keep them, the one to use first.
  List<({CloudArchivedMark mark, List<ServerConfig> servers})> archived(Iterable<ServerConfig> servers) {
    final removed = removedFrom(servers);
    final found = <({CloudArchivedMark mark, List<ServerConfig> servers})>[];
    final ordered = [
      ...servers.where((s) => !_errors.containsKey(s.baseUrl)),
      ...servers.where((s) => _errors.containsKey(s.baseUrl)),
    ];
    for (final server in ordered) {
      for (final mark in _listings[server.baseUrl]?.archived ?? const <CloudArchivedMark>[]) {
        if (removed.contains(mark.id)) continue;
        // An errored server's stale mark for a session that is listed again.
        if (_errors.containsKey(server.baseUrl) &&
            ordered.any((s) =>
                !_errors.containsKey(s.baseUrl) &&
                (_listings[s.baseUrl]?.sessions.any(mark.covers) ?? false))) {
          continue;
        }
        final known = found
            .where((f) => f.mark.id == mark.id || (mark.url != null && f.mark.url == mark.url))
            .firstOrNull;
        known == null ? found.add((mark: mark, servers: [server])) : known.servers.add(server);
      }
    }
    return found;
  }

  /// When a session finished (ms epoch), null for one that did not: its last change. From a server that
  /// sends none, the earliest `readAt` seen stays, so that opening an old session does not make it new.
  int? finishedSince(CloudSession session) {
    if (session.state != CloudState.finished) {
      _finishedAt.remove(session.id);
      return null;
    }
    final changed = session.lastChangeAt;
    if (changed != null) return changed;
    final at = session.readAt;
    // Finished with no time of any read: not known to be old, so it stays where it is seen.
    if (at == null) return null;
    return _finishedAt[session.id] = min(at, _finishedAt[session.id] ?? at);
  }

  /// Every cloud session once, newest first (#988): servers can hold copies of each other's, and a row is
  /// opened through the one that serves it best - [_rank]. `alone`: only one server has it. Its star and
  /// name are the newest any of them holds (#992).
  List<CloudListRow> rows(Iterable<ServerConfig> servers) {
    final removed = removedFrom(servers);
    final groups = <List<CloudEntry>>[];
    for (final server in servers) {
      for (final session in _listings[server.baseUrl]?.sessions ?? const <CloudSession>[]) {
        if (removed.contains(session.id) || isArchived(servers, session)) continue;
        final entry = (server: server, session: session);
        final known = groups.where((g) => g.any((e) => e.session.sameAs(session))).firstOrNull;
        known == null ? groups.add([entry]) : known.add(entry);
      }
    }
    final rows = [
      for (final g in groups)
        if (g.reduce((a, b) => _rank(b) < _rank(a) ? b : a) case final best)
          (
            server: best.server,
            session: best.session.withMarksOf([for (final e in g) e.session]),
            alone: g.length == 1,
          ),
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

  /// Every list of [servers] that holds [session].
  List<CloudEntry> holders(Iterable<ServerConfig> servers, CloudSession session) => [
        for (final server in servers)
          for (final s in _listings[server.baseUrl]?.sessions ?? const <CloudSession>[])
            if (s.sameAs(session)) (server: server, session: s),
      ];

  /// [session] with the newest star and name that any of [servers] holds.
  CloudSession marked(Iterable<ServerConfig> servers, CloudSession session) =>
      session.withMarksOf([for (final e in holders(servers, session)) e.session]);

  /// Where a star or a name of [session] is saved: the best of [servers] that can and whose list was
  /// read, or null. [opened] stands in for a session no list here holds.
  CloudEntry? writeTo(Iterable<ServerConfig> servers, CloudSession session, {CloudEntry? opened}) {
    var known = holders(servers, session);
    if (known.isEmpty && opened != null) known = [opened];
    CloudEntry? best;
    for (final e in known) {
      if (e.session.favorite == null || _errors.containsKey(e.server.baseUrl)) continue;
      if (best == null || _rank(e) < _rank(best)) best = e;
    }
    return best;
  }

  /// Stars, renames or (with [rank]) moves [session] on one of [servers]; null when saved. A move shows
  /// at once and is taken back when refused, as a terminal session's is.
  Future<CloudRefusal?> mark(Iterable<ServerConfig> servers, CloudSession session,
      {String? title, bool? favorite, int? rank, CloudEntry? opened}) async {
    final to = writeTo(servers, session, opened: opened);
    if (to == null) {
      final names = {for (final e in holders(servers, session)) e.server.name};
      return (server: names.isEmpty ? 'the server' : names.join(', '), why: 'it does not answer');
    }
    final shown = marked(servers, session);
    final times = [if (title != null) ?shown.titleAt, if (favorite != null) ?shown.favoriteAt];
    final after = times.isEmpty ? null : times.reduce(max);
    if (rank != null) put(to.server, to.session.starredAt(rank, (after ?? 0) + 1));
    try {
      put(
        to.server,
        await clientBuilder(to.server)
            .cloudEdit(to.session.id, title: title, favorite: favorite, rank: rank, after: after),
      );
      return null;
    } on ApiException catch (e) {
      if (rank != null) put(to.server, to.session);
      return (server: to.server.name, why: e.message);
    }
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

  /// Puts [session] on [server]'s list, or replaces the row it already has. An archived one (#1003)
  /// is never a row: it is taken off the list and counted with the archived.
  void put(ServerConfig server, CloudSession session) {
    final base = server.baseUrl;
    final listing = _listings[base] ?? const CloudListing();
    final known = listing.sessions.any((s) => s.id == session.id);
    final mark = listing.archived.where((m) => m.covers(session)).firstOrNull;
    final others = [
      for (final m in listing.archived)
        if (!m.covers(session)) m,
    ];
    if (session.archived) {
      _write(
        base,
        listing.copyWith(
          sessions: [
            for (final s in listing.sessions)
              if (!session.sameAs(s)) s,
          ],
          archived: [
            ...others,
            mark ?? CloudArchivedMark(id: session.id, url: session.url, at: DateTime.now().millisecondsSinceEpoch),
          ],
        ),
      );
      return;
    }
    _write(
      base,
      listing.copyWith(
        sessions: [
          if (!known) session,
          for (final s in listing.sessions) s.id == session.id ? session : s,
        ],
        archived: others,
      ),
    );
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
          archived: [
            for (final m in listing.archived)
              if (!m.covers(session)) m,
          ],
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
    _finishedAt.clear();
    clientBuilder = ApiClient.new;
  }
}
