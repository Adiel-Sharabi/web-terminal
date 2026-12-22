/// Persistent, user-editable store of the configured web-terminal servers.
///
/// This is the single source of truth for [ServerConfig] list the whole app
/// runs against. It persists to [SharedPreferences] under [storageKey] as a JSON
/// array of `{name, baseUrl, bearerToken}` objects — the same three fields
/// [ServerConfig] carries — and re-emits the list on every mutation so the
/// dashboard, settings UI and [SessionRepository] can react.
///
/// **Seeding.** On the very first run (the key is absent) the store seeds itself
/// from the gitignored `spike_config.dart` constants as a single server named
/// `Shadow`, so an existing spike install keeps working with no migration. If
/// those constants are empty, it seeds an empty list. Once the key exists (even
/// as an empty array, e.g. the user removed every server) the store never
/// re-seeds — the persisted list wins.
///
/// **De-duplication.** Servers are unique by base URL, compared with the
/// trailing slash normalized away (`http://x:7785/` == `http://x:7785`). [add]
/// of an already-known base URL updates that entry in place instead of creating
/// a duplicate; [setAll] keeps the first occurrence of each base URL. Stored
/// base URLs are normalized (no trailing slash) so [ApiClient] never builds a
/// double-slashed request path.
///
/// **Lifecycle.** The production [instance] loads eagerly on construction and
/// also lazily on the first [servers] read, so it is safe whether or not
/// `main()` awaits [init]. [init] is idempotent — calling it twice returns the
/// same in-flight/completed load. Until the load completes, [servers] returns
/// the synchronous seed (matching the app's previous hardcoded single server),
/// so early readers never see an empty list by accident.
///
/// **Several windows (#845).** On Windows a detached session window is another
/// process with its own [ServerStore] on the same settings file. What this one
/// holds may therefore be old, so there every change is made to the list as it
/// is on DISK ([_editFile]), never by writing back the list in memory, and
/// [syncFromDisk] takes over what another window saved.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../spike_config.dart' as spike;
import 'shared_json_file.dart';
import 'shared_prefs_store.dart';

/// One change to the server list: the list after it, or null for "nothing to do".
typedef _ListChange = List<ServerConfig>? Function(List<ServerConfig> list);

/// How often each window looks for a server list another window saved (#845). A renewed token's
/// predecessor lives a week, but a healed one was already dead: that window waits this long.
const Duration kServerSyncEvery = Duration(seconds: 30);

/// Singleton store of the persisted, user-editable [ServerConfig] list.
class ServerStore {
  /// The [SharedPreferences] key holding the JSON array of servers. Mirrors the
  /// web terminal's `wt.*` `localStorage` naming.
  static const String storageKey = 'wt.servers';

  ServerStore._() {
    _servers = _seed();
    // The production singleton loads eagerly so [servers] is correct as early as
    // possible; late listeners still get the loaded list via the onListen replay.
    unawaited(init());
  }

  /// The shared instance (auto-loads the persisted servers on construction).
  static final ServerStore instance = ServerStore._();

  /// Creates an isolated, non-auto-loading instance for tests. Call [init]
  /// yourself after `SharedPreferences.setMockInitialValues(...)`.
  @visibleForTesting
  ServerStore.forTest() {
    _servers = _seed();
  }

  late List<ServerConfig> _servers;
  SharedPreferences? _prefs;
  Future<void>? _initFuture;

  late final StreamController<List<ServerConfig>> _controller =
      StreamController<List<ServerConfig>>.broadcast(
    onListen: () => scheduleMicrotask(_emit),
  );

  /// The configured servers (unmodifiable). Returns the synchronous seed until
  /// [init] has loaded the persisted list; reading it also kicks off a lazy
  /// [init] if none has started, so callers work even when `main()` skips it.
  List<ServerConfig> get servers {
    if (_initFuture == null) unawaited(init());
    return List<ServerConfig>.unmodifiable(_servers);
  }

  /// Broadcast stream of the server list. Emits on every mutation and replays
  /// the current value to each new listener.
  Stream<List<ServerConfig>> get changes => _controller.stream;

  /// Loads the persisted servers (seeding + persisting on first run) and emits
  /// them. Idempotent: concurrent or repeated calls share one load. Awaited by
  /// tests and by `main()`; the production [instance] also calls it eagerly.
  Future<void> init() => _initFuture ??= _load();

  Future<void> _load() async {
    final prefs = await _prefsInstance();
    final raw = prefs.getString(storageKey);
    if (raw == null) {
      // First run: persist the seed so the choice sticks across launches.
      _servers = _seed();
      final file = _sharedPrefs;
      if (file == null) {
        await _persist(prefs);
      } else {
        String? stored;
        await file.edit((json) {
          stored = json[_fileKey] as String?;
          if (stored != null) return false; // another window was first
          json[_fileKey] = _encode(_servers);
          return true;
        });
        _adopt(stored);
      }
    } else {
      _servers = _decode(raw);
    }
    _emit();
  }

  /// Takes over the list as another window last saved it (#845): a renewed or healed token, a
  /// server added or removed. Emits when that changes anything, which is what moves an open
  /// session screen to the new token. Does nothing where the app is one process (every platform
  /// but Windows), and keeps the list held when the file cannot be read.
  Future<void> syncFromDisk() async {
    final file = _sharedPrefs;
    if (file == null) return;
    await init();
    if (_unsaved.isNotEmpty) {
      await _editFile(file, (_) => null); // another try, and it takes the stored list over too
      return;
    }
    try {
      _adopt((await file.read())[_fileKey]);
    } catch (_) {/* unreadable now: keep what we hold, the next round asks again */}
  }

  /// #830 - the configured server at [baseUrl] as stored now, or null: for the push isolate, which
  /// has no app and may outlive an edit of the list. Reads only; never seeds.
  static Future<ServerConfig?> storedServer(String baseUrl) async {
    final url = _normUrl(baseUrl);
    if (url.isEmpty) return null;
    final prefs = await SharedPreferences.getInstance();
    await prefs.reload();
    for (final s in _decode(prefs.getString(storageKey) ?? '[]')) {
      if (s.baseUrl == url) return s;
    }
    return null;
  }

  /// Adds [config], or updates the existing server with the same (normalized)
  /// base URL in place. Persists and emits.
  Future<void> add(ServerConfig config) async {
    final c = _normalize(config);
    if (c.baseUrl.isEmpty) {
      throw ArgumentError.value(config.baseUrl, 'config.baseUrl', 'must not be empty');
    }
    await _commit((list) {
      final next = List<ServerConfig>.of(list);
      final idx = next.indexWhere((s) => s.baseUrl == c.baseUrl);
      if (idx >= 0) {
        next[idx] = c;
      } else {
        next.add(c);
      }
      return next;
    });
  }

  /// Replaces [opened], the server as the caller read it before the user began editing, with
  /// [config]. Any other entry that would collide with the updated base URL is dropped so
  /// uniqueness holds. Persists and emits.
  ///
  /// [opened] and not a position: the list can change while a form is open - another window's
  /// change arrives by itself (#845) - and a position would then name another server. It also says
  /// what the user did NOT touch: a token still equal to the one the form opened with is not an
  /// edit, so the one stored now stays, which may have been renewed since.
  Future<void> update(ServerConfig opened, ServerConfig config) async {
    final old = _normalize(opened);
    final c = _normalize(config);
    if (c.baseUrl.isEmpty) {
      throw ArgumentError.value(config.baseUrl, 'config.baseUrl', 'must not be empty');
    }
    await _commit((list) {
      final next = <ServerConfig>[];
      var found = false;
      for (final s in list) {
        if (s.baseUrl == old.baseUrl) {
          found = true;
          next.add(c.bearerToken == old.bearerToken ? c.copyWith(bearerToken: s.bearerToken) : c);
        } else if (s.baseUrl == c.baseUrl) {
          continue; // collides with the updated URL → drop the stale duplicate
        } else {
          next.add(s);
        }
      }
      if (!found) next.add(c); // removed in another window meanwhile: this save is the later word
      return next;
    });
  }

  /// Removes [server], found by its base URL (see [update] for why not by position). Persists and
  /// emits.
  Future<void> remove(ServerConfig server) async {
    final url = _normUrl(server.baseUrl);
    await _commit((list) => [
          for (final s in list)
            if (s.baseUrl != url) s,
        ]);
  }

  /// Replaces the entire list with [configs], normalizing base URLs and dropping
  /// duplicates (keeping the first occurrence of each base URL) and any entry
  /// with an empty base URL. Persists and emits.
  Future<void> setAll(List<ServerConfig> configs) async {
    final next = <ServerConfig>[];
    final seen = <String>{};
    for (final config in configs) {
      final c = _normalize(config);
      if (c.baseUrl.isEmpty) continue;
      if (!seen.add(c.baseUrl)) continue;
      next.add(c);
    }
    await _commit((_) => next);
  }

  /// Reconciles the list against what the cluster currently advertises (#97).
  ///
  /// **The rule: the cluster owns what it gave us; the user owns what they
  /// typed.** So, keyed on normalized base URL:
  ///
  /// * a discovered server that is new is ADDED (origin `cluster`);
  /// * a discovered server we already hold as `cluster` is REFRESHED — its name
  ///   follows the cluster, and its token is replaced only if a new one was
  ///   minted (an empty token means "no new token this round", not "clear it");
  /// * a `cluster` entry that is NO LONGER advertised is REMOVED, which is what
  ///   makes a decommissioned box disappear from every app by itself;
  /// * a `manual` entry is NEVER touched, even if the cluster also advertises
  ///   it — a box you added by hand keeps working whether or not it is in the
  ///   cluster, and a discovery blip can never delete it.
  ///
  /// [discovered] must contain only entries the caller actually obtained a token
  /// for; a peer it could not authenticate to should simply be omitted rather
  /// than passed with an empty token, or it would be stored unusable.
  ///
  /// [startedFrom] is the list the caller began its round with, network calls ago. A token goes in
  /// only while the entry still holds the one it held then, as in [replaceToken]: one renewed or
  /// typed meanwhile, here or in another window (#845), stays.
  ///
  /// Returns true when anything changed, so callers can avoid a pointless emit.
  Future<bool> syncDiscovered(
    List<ServerConfig> discovered, {
    List<ServerConfig>? startedFrom,
  }) async {
    final startToken = {for (final s in startedFrom ?? const <ServerConfig>[]) _normUrl(s.baseUrl): s.bearerToken};
    final advertised = <String, ServerConfig>{};
    for (final d in discovered) {
      final c = _normalize(d).copyWith(origin: ServerOrigin.cluster);
      if (c.baseUrl.isEmpty || c.bearerToken.isEmpty) continue;
      advertised.putIfAbsent(c.baseUrl, () => c);
    }

    return _commit((list) {
      final next = <ServerConfig>[];
      final kept = <String>{};
      for (final existing in list) {
        if (existing.origin == ServerOrigin.manual) {
          next.add(existing);
          kept.add(existing.baseUrl);
          continue;
        }
        final fresh = advertised[existing.baseUrl];
        if (fresh == null) continue; // left the cluster -> drop it
        final moved = startedFrom != null && startToken[existing.baseUrl] != existing.bearerToken;
        next.add(existing.copyWith(
          name: fresh.name.isEmpty ? existing.name : fresh.name,
          bearerToken: moved ? existing.bearerToken : fresh.bearerToken,
          origin: ServerOrigin.cluster,
        ));
        kept.add(existing.baseUrl);
      }
      for (final entry in advertised.entries) {
        if (!kept.contains(entry.key)) next.add(entry.value);
      }
      return _sameList(next, list) ? null : next;
    });
  }

  /// Swaps ONE entry's token and nothing else (#781): the name, URL and origin stay, and a
  /// `manual` entry stays `manual` - which is the reason this is not [syncDiscovered], whose
  /// rule is that the user's own entries are never touched. Used where the credential is
  /// refreshed rather than replaced by the user: a renewal, or a re-mint through a peer.
  ///
  /// [expected] is the token the caller made its request with. The swap happens only while
  /// the entry still holds it: a token typed in meanwhile (the user signed in again) wins,
  /// and the fresh one is left to expire unused. Returns whether the swap was saved.
  ///
  /// **The old token survives a failed save.** The server keeps a renewed token's
  /// predecessor alive for a week, so a token that could not be written is no loss as long as
  /// the old one stays what we hold: the next round renews again. Memory is therefore rolled
  /// back when the write fails or reports failure - never left holding a token the next
  /// start would not find on disk.
  Future<bool> replaceToken(
    String baseUrl,
    String token, {
    required String expected,
  }) async {
    if (token.isEmpty) return false;
    final prefs = await _prefsInstance();
    final key = _normUrl(baseUrl);
    List<ServerConfig>? swap(List<ServerConfig> list) {
      final i = list.indexWhere((s) => s.baseUrl == key);
      if (i < 0 || list[i].bearerToken != expected) return null;
      return List<ServerConfig>.of(list)..[i] = list[i].copyWith(bearerToken: token);
    }

    final file = _sharedPrefs;
    if (file != null) return _editFile(file, swap);
    final before = _servers;
    final next = swap(_servers);
    if (next == null) return false;
    _servers = next;
    _emit();
    var saved = false;
    try {
      saved = await prefs.setString(storageKey, _encode(next));
    } catch (_) {/* a failed write is handled below, like one that says false */}
    if (!saved) {
      // Only when nothing else has been committed since: a later change already built on `next`.
      if (identical(_servers, next)) {
        _servers = before;
        _emit();
      }
      return false;
    }
    return true;
  }

  static bool _sameList(List<ServerConfig> a, List<ServerConfig> b) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] != b[i]) return false;
    }
    return true;
  }

  /// Upgrades the display name of the server whose (normalized) base URL matches
  /// [baseUrl] — called after a successful `/api/version`. Updates in memory
  /// synchronously (so [servers] reflects it immediately) and persists in the
  /// background. No-op if [name] is empty or nothing matches.
  void updateServerName(String baseUrl, String name) {
    if (name.isEmpty) return;
    final key = _normUrl(baseUrl);
    var changed = false;
    for (var i = 0; i < _servers.length; i++) {
      if (_servers[i].baseUrl == key && _servers[i].name != name) {
        _servers[i] = _servers[i].copyWith(name: name);
        changed = true;
      }
    }
    if (!changed) return;
    _emit();
    final file = _sharedPrefs;
    if (file == null) {
      unawaited(_persist());
      return;
    }
    // Every window calls this whenever a server answers, so this was the write that put a detached
    // window's old tokens back (#845): the name goes into the stored list, and nothing else does.
    unawaited(_editFile(file, (list) {
      final i = list.indexWhere((s) => s.baseUrl == key && s.name != name);
      return i < 0 ? null : (List<ServerConfig>.of(list)..[i] = list[i].copyWith(name: name));
    }));
  }

  /// Probes [config] by calling `GET /api/version` with its token, returning the
  /// server's [ServerInfo] (name, version, capabilities) so the settings UI can
  /// confirm reachability and that the token works. Throws [ApiException] on any
  /// failure (unreachable, timeout, bad token, malformed response).
  Future<ServerInfo> probe(ServerConfig config) async {
    final client = ApiClient(_normalize(config));
    try {
      return await client.version();
    } finally {
      client.close();
    }
  }

  /// Closes the change stream. Intended for tests; the production singleton lives
  /// for the app's lifetime.
  @visibleForTesting
  Future<void> dispose() => _controller.close();

  // --- internals ----------------------------------------------------------

  /// Applies [change] to the current list, then persists and emits. [change] returns null for
  /// "nothing to do". Returns whether anything changed.
  Future<bool> _commit(_ListChange change) async {
    // Await prefs before mutating/emitting so any pending onListen replay
    // microtask fires against the pre-mutation state first — keeping the
    // `changes` stream strictly ordered (mirrors FavoritesService).
    final prefs = await _prefsInstance();
    final file = _sharedPrefs;
    if (file != null) return _editFile(file, change, keepUnsaved: true);
    final next = change(_servers);
    if (next == null) return false;
    _servers = next;
    _emit();
    await prefs.setString(storageKey, _encode(_servers));
    return true;
  }

  /// The settings file shared with the other windows, or null where the app is one process.
  static SharedJsonFile? get _sharedPrefs {
    final store = SharedPreferencesStorePlatform.instance;
    return store is SharedPrefsStore ? store.file : null;
  }

  static const String _fileKey = '${SharedPrefsStore.keyPrefix}$storageKey';

  /// Changes the user made that could not be saved. The list held is always the stored one with
  /// these on top, and the next save that works includes them ([syncFromDisk] sees to one).
  final List<_ListChange> _unsaved = [];

  /// Applies [change] to the list on disk, in one step no other window can come between, and takes
  /// the outcome over. Returns whether a change was made: not when [change] says null, and not when
  /// the save failed - unless [keepUnsaved], which then keeps it in [_unsaved].
  Future<bool> _editFile(SharedJsonFile file, _ListChange change, {bool keepUnsaved = false}) async {
    String? stored;
    var changed = false;
    var late = const <_ListChange>[];
    final saved = await file.edit((json) {
      // Taken here, not when the edit was asked for: one ahead of it in the queue may have saved
      // them by now, and a second time would put them on top of what came after.
      late = List.of(_unsaved);
      _unsaved.clear();
      final raw = json[_fileKey];
      stored = raw is String ? raw : null;
      final base = _tryDecode(stored) ?? _servers;
      final before = _applyAll(late, base);
      final next = change(before);
      changed = next != null;
      if (!changed && identical(before, base)) return false;
      json[_fileKey] = stored = _encode(next ?? before);
      return true;
    });
    if (saved) {
      _adopt(stored);
      return changed;
    }
    _unsaved.insertAll(0, late);
    final kept = keepUnsaved ? change(_servers) : null;
    if (kept == null) return false;
    _unsaved.add(change);
    _servers = kept;
    _emit();
    return true;
  }

  static List<ServerConfig> _applyAll(List<_ListChange> changes, List<ServerConfig> list) =>
      changes.fold(list, (l, change) => change(l) ?? l);

  /// Makes the stored list [raw] the one held. One that is missing or damaged changes nothing: an
  /// app that forgot its servers over it would be locked out.
  void _adopt(Object? raw) {
    final stored = raw is String ? _tryDecode(raw) : null;
    if (stored == null) return;
    final list = _applyAll(_unsaved, stored);
    if (_sameList(list, _servers)) return;
    _servers = list;
    _emit();
  }

  Future<SharedPreferences> _prefsInstance() async =>
      _prefs ??= await SharedPreferences.getInstance();

  Future<void> _persist([SharedPreferences? prefs]) async {
    final p = prefs ?? await _prefsInstance();
    await p.setString(storageKey, _encode(_servers));
  }

  void _emit() {
    if (!_controller.isClosed) {
      _controller.add(List<ServerConfig>.unmodifiable(_servers));
    }
  }

  /// The first-run seed: the spike server as `Shadow`, or empty when the spike
  /// constants are blank.
  static List<ServerConfig> _seed() {
    // Prefer the multi-server seed (the real cluster) when present.
    if (spike.kSeedServers.isNotEmpty) {
      final out = <ServerConfig>[];
      for (final s in spike.kSeedServers) {
        final base = _normUrl(s['baseUrl'] ?? '');
        final tok = s['bearerToken'] ?? '';
        if (base.isEmpty || tok.isEmpty) continue;
        out.add(ServerConfig(
          name: s['name'] ?? 'Server',
          baseUrl: base,
          bearerToken: tok,
        ));
      }
      return out;
    }
    final base = _normUrl(spike.kServerBase);
    if (base.isEmpty || spike.kBearerToken.isEmpty) return <ServerConfig>[];
    return <ServerConfig>[
      ServerConfig(name: 'Shadow', baseUrl: base, bearerToken: spike.kBearerToken),
    ];
  }

  static String _encode(List<ServerConfig> servers) => jsonEncode([
        for (final s in servers)
          <String, String>{
            'name': s.name,
            'baseUrl': s.baseUrl,
            'bearerToken': s.bearerToken,
            // #97: recorded so discovery knows what it owns. Older installs have
            // no such key and decode as `manual`, which is the safe default —
            // an entry of unknown provenance must never be auto-removed.
            'origin': s.origin.name,
          },
      ]);

  /// Parses the stored JSON array, normalizing base URLs and dropping malformed,
  /// empty-URL and duplicate entries. Corrupt storage decodes to an empty list.
  static List<ServerConfig> _decode(String raw) => _tryDecode(raw) ?? <ServerConfig>[];

  /// As [_decode], but null when [raw] is missing or corrupt.
  static List<ServerConfig>? _tryDecode(String? raw) {
    if (raw == null) return null;
    try {
      final decoded = jsonDecode(raw);
      if (decoded is List) {
        final out = <ServerConfig>[];
        final seen = <String>{};
        for (final e in decoded) {
          if (e is! Map) continue;
          final baseUrl = _normUrl((e['baseUrl'] ?? '').toString());
          if (baseUrl.isEmpty || !seen.add(baseUrl)) continue;
          out.add(ServerConfig(
            name: (e['name'] ?? '').toString(),
            baseUrl: baseUrl,
            bearerToken: (e['bearerToken'] ?? '').toString(),
            // Absent (pre-#97 storage) or unrecognised -> manual. Never
            // auto-removable by default.
            origin: (e['origin'] ?? '').toString() == ServerOrigin.cluster.name
                ? ServerOrigin.cluster
                : ServerOrigin.manual,
          ));
        }
        return out;
      }
    } catch (_) {/* corrupt value → the caller decides */}
    return null;
  }

  /// Returns [config] with its base URL trailing-slash-normalized (cheaply
  /// reusing the same instance when already normal).
  static ServerConfig _normalize(ServerConfig config) {
    final n = _normUrl(config.baseUrl);
    return n == config.baseUrl ? config : config.copyWith(baseUrl: n);
  }

  /// Trims whitespace and strips trailing slashes so URLs compare canonically.
  static String _normUrl(String url) {
    var u = url.trim();
    while (u.endsWith('/')) {
      u = u.substring(0, u.length - 1);
    }
    return u;
  }
}
