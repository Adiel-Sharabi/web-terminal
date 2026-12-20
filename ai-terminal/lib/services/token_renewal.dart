/// The companion renews the server tokens it holds before they run out (#781).
///
/// **The problem.** An app token (`POST /api/auth/token`, or one a peer minted for us through
/// `/api/cluster/client-token`) lives 90 days and is pruned server-side on first use after
/// that. Servers renew the tokens they hold for each other (#415); the companion did not, so
/// 90 days after a device first signed in to a server, that server answered 401 forever. For a
/// discovered entry discovery re-minted the token; for the server the device was first signed
/// in to - a manual entry - it did not, and the app stayed locked out until someone typed the
/// password again (the tablet, 2026-12-20).
///
/// **The rules** mirror the server's caller side (`lib/peer-tokens.js` `renewPeerTokens`), and
/// the two numbers that must agree with it are pinned by `test/token_renewal_constants_test.dart`:
///
///  * Every held token is renewed once less than [kTokenRenewBeforeDays] days are left. The
///    expiry is RE-LEARNED from the server on every pass (`GET /api/cluster/token`), never
///    kept from storage: a renewal whose answer was lost (the server renewed, we never saved)
///    shows up there as the old token's started grace, and is renewed again while that token
///    still works.
///  * The fresh token is saved BEFORE the old one is dropped, and a save that fails keeps the
///    old token ([ServerStore.replaceToken]): nothing is lost, the next pass renews again.
///  * A server that answers 401 is never touched here: its token stays in the store, the
///    entry is reported as [refused], and discovery heals it through a reachable peer.
///  * Renewal goes to the server that minted the token, directly. The cluster proxy refuses
///    both token routes on purpose (`isProxiedTokenRoute`), so there is no other way.
///  * A server older than #415 (404) is asked once and left alone: no banner, no retries.
///  * Failure of any other kind (no network, a timeout, a 5xx) keeps the token and waits for
///    the next pass; passes per server are at least [kTokenCheckEvery] apart however often
///    the screen refreshes, and two callers at once share one pass (single flight).
///
/// The one thing the UI reads is [statusOf]: days left, shown from [kTokenWarnBeforeDays].
library;

import 'package:flutter/foundation.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import 'server_store.dart';

/// Builds a client for a server - injectable so tests never touch the network.
typedef ApiClientBuilder = ApiClient Function(ServerConfig server);

/// `lib/peer-tokens.js` RENEW_BEFORE_MS, in days: renew when fewer are left.
const int kTokenRenewBeforeDays = 30;

/// `lib/peer-tokens.js` WARN_BEFORE_MS, in days: the server flags `tokenExpiring` below this,
/// and so does the app.
const int kTokenWarnBeforeDays = 14;

/// The least time between two passes over the same server, whatever the outcome. Short enough
/// that a server that was down at launch is retried the same day; long enough that the
/// dashboard's pull-to-refresh and the app start never become a request storm.
const Duration kTokenCheckEvery = Duration(hours: 3);

/// After a renewal that was saved, the same server is not renewed again for this long. The
/// server's answer is a token with ~90 days left, so under a correct clock nothing is due for
/// two months; a device clock that disagrees with the server's by more than 60 days would find
/// every fresh token "due" and renew on every pass, leaving a week of live tokens behind each.
const Duration kTokenRenewedQuiet = Duration(days: 1);

const Duration _day = Duration(days: 1);

/// What the app knows of one held token's life, as last reported by the server.
class TokenStatus {
  const TokenStatus.expiresAt(DateTime this.expires) : neverExpires = false;
  const TokenStatus.never() : expires = null, neverExpires = true;

  final DateTime? expires;

  /// A token minted before expiry existed. Nothing to renew, nothing to warn about.
  final bool neverExpires;

  /// Whole days left, rounded down like the server's `tokenDaysLeft`; negative once expired;
  /// null when it never expires.
  int? daysLeft(DateTime now) {
    final at = expires;
    return at == null ? null : (at.difference(now).inMilliseconds / _day.inMilliseconds).floor();
  }

  /// Less than [kTokenWarnBeforeDays] left: the server's `tokenExpiring`.
  bool expiring(DateTime now) {
    final at = expires;
    return at != null && at.difference(now) < const Duration(days: kTokenWarnBeforeDays);
  }

  /// Fewer than [kTokenRenewBeforeDays] left.
  bool dueForRenewal(DateTime now) {
    final at = expires;
    return at != null && at.difference(now) < const Duration(days: kTokenRenewBeforeDays);
  }
}

/// One held token that is running out, for the banner and the servers list.
class ExpiringToken {
  const ExpiringToken(this.server, this.daysLeft);

  final ServerConfig server;
  final int daysLeft;
}

class _Track {
  Future<void>? inFlight;
  DateTime? lastPass;

  /// What the server last said about [statusToken]; ignored once the entry holds another token.
  TokenStatus? status;
  String? statusToken;

  /// A token the server answered 401 to.
  String? refusedToken;

  /// The server has no token routes (404): older than #415.
  bool unsupported = false;

  /// When a renewal was last SAVED (a failed save does not count: that is the retry case).
  DateTime? lastRenewed;

  /// When a token was last minted through a peer for this server's refused entry.
  DateTime? lastMinted;
}

/// How often the app, left running, asks again whether a token is due or refused.
///
/// A cold start and a pull on the session list were the only triggers; a window left open on
/// Mission Control for weeks (no pull on a desktop with a mouse) or an Android process the OS
/// keeps alive would hold its token until it died. The app calls [runIfDue] when it comes back
/// to the foreground and from a timer; the round itself (discovery, which renews first and heals
/// a refused manual entry) is not repeated within [kTokenCheckEvery], so a window that gains
/// focus twenty times an hour costs one round.
class TokenCheckSchedule {
  TokenCheckSchedule({DateTime Function()? clock}) : _now = clock ?? DateTime.now;

  /// The one the app uses; tests build their own with a clock.
  static final TokenCheckSchedule instance = TokenCheckSchedule();

  final DateTime Function() _now;
  DateTime? _last;

  /// Runs [round] unless one started less than [kTokenCheckEvery] ago. Returns whether it ran.
  /// The start time is taken BEFORE the round, so two callers arriving together share it, and a
  /// round that fails is not retried at once (the timer asks again).
  Future<bool> runIfDue(Future<void> Function() round) async {
    final last = _last;
    final now = _now();
    if (last != null && now.difference(last) < kTokenCheckEvery) return false;
    _last = now;
    try {
      await round();
    } catch (_) {
      // A round that throws is a bug in the round; the schedule must still never throw into
      // the lifecycle callback or the timer that called it.
    }
    return true;
  }
}

class TokenRenewal extends ChangeNotifier {
  TokenRenewal({
    required ServerStore store,
    ApiClientBuilder? clientBuilder,
    DateTime Function()? clock,
  })  : _build = clientBuilder ?? ApiClient.new,
        _now = clock ?? DateTime.now,
        // ignore: prefer_initializing_formals
        _store = store;

  final ServerStore _store;
  final ApiClientBuilder _build;
  final DateTime Function() _now;
  final Map<String, _Track> _track = <String, _Track>{};

  static final Expando<TokenRenewal> _shared = Expando<TokenRenewal>('TokenRenewal');

  /// The one renewal for [store]. [ClusterDiscovery] is built afresh at each of its call sites
  /// (the app start and the dashboard's pull), so the single-flight and the pacing live here,
  /// keyed by the store, where every one of them reaches the same state.
  static TokenRenewal shared(ServerStore store, {ApiClientBuilder? clientBuilder}) =>
      _shared[store] ??= TokenRenewal(store: store, clientBuilder: clientBuilder);

  /// The production instance.
  static TokenRenewal get instance => shared(ServerStore.instance);

  /// What the server last reported of [server]'s token, or null: not asked yet, the server
  /// does not say (or is too old to), or the entry now holds a token we never asked about.
  TokenStatus? statusOf(ServerConfig server) {
    final t = _track[server.baseUrl];
    if (t == null || t.status == null || t.statusToken != server.bearerToken) return null;
    return t.status;
  }

  /// True once the server answered 401 to exactly the token [server] holds.
  bool refused(ServerConfig server) {
    final t = _track[server.baseUrl];
    return t != null && server.bearerToken.isNotEmpty && t.refusedToken == server.bearerToken;
  }

  /// The clock the renewal reads, so a screen that shows days left agrees with it.
  DateTime now() => _now();

  /// Whether a token may be minted through a peer to replace [server]'s refused one: not twice
  /// within [kTokenCheckEvery]. A mint whose token then could not be saved is a token nobody
  /// holds, and without this every refresh would leave another behind.
  bool mayMint(ServerConfig server) {
    final last = _track[server.baseUrl]?.lastMinted;
    return last == null || _now().difference(last) >= kTokenCheckEvery;
  }

  /// Records that a token was just minted for [server] (see [mayMint]).
  void markMinted(ServerConfig server) {
    _track.putIfAbsent(server.baseUrl, _Track.new).lastMinted = _now();
  }

  /// Forgets a [markMinted] whose mint produced nothing (no peer could vouch), so the next
  /// refresh may try again instead of waiting out [kTokenCheckEvery] for a token never made.
  void unmarkMinted(ServerConfig server) {
    _track[server.baseUrl]?.lastMinted = null;
  }

  /// The tokens among [servers] with fewer than [kTokenWarnBeforeDays] days left, soonest first.
  List<ExpiringToken> expiringAmong(List<ServerConfig> servers) {
    final now = _now();
    final out = <ExpiringToken>[];
    for (final s in servers) {
      final st = statusOf(s);
      if (st != null && st.expiring(now)) out.add(ExpiringToken(s, st.daysLeft(now)!));
    }
    out.sort((a, b) => a.daysLeft.compareTo(b.daysLeft));
    return out;
  }

  /// One pass over every held token. Never throws: a failure keeps the token. [force] skips
  /// the pacing (not the single flight).
  Future<void> run({bool force = false}) async {
    final servers = _store.servers;
    _track.removeWhere((url, _) => !servers.any((s) => s.baseUrl == url));
    await Future.wait(<Future<void>>[for (final s in servers) _one(s, force)]);
  }

  Future<void> _one(ServerConfig s, bool force) {
    if (s.bearerToken.isEmpty) return Future<void>.value(); // nothing held, nothing to renew
    final t = _track.putIfAbsent(s.baseUrl, _Track.new);
    final running = t.inFlight;
    if (running != null) return running;
    if (t.unsupported) return Future<void>.value();
    final last = t.lastPass;
    if (!force && last != null && _now().difference(last) < kTokenCheckEvery) {
      return Future<void>.value();
    }
    t.lastPass = _now();
    return t.inFlight = _pass(s, t).whenComplete(() => t.inFlight = null);
  }

  Future<void> _pass(ServerConfig s, _Track t) async {
    final token = s.bearerToken;
    final client = _build(s);
    try {
      final info = await client.tokenInfo();
      t.refusedToken = null;
      t.status = info.neverExpires
          ? const TokenStatus.never()
          : info.expires == null
              ? null
              : TokenStatus.expiresAt(info.expires!);
      t.statusToken = token;
      final st = t.status;
      if (st == null || !st.dueForRenewal(_now())) return;
      final renewed = t.lastRenewed;
      if (renewed != null && _now().difference(renewed) < kTokenRenewedQuiet) return;

      final fresh = await client.renewToken();
      // The new token is written first; the old one is dropped only by being overwritten, and
      // not at all when the write fails.
      final saved = await _store.replaceToken(s.baseUrl, fresh.token, expected: token);
      if (saved) {
        t.lastRenewed = _now();
        t.status = TokenStatus.expiresAt(fresh.expires);
        t.statusToken = fresh.token;
      }
    } on ApiException catch (e) {
      if (e.status == 401) {
        // Dead already. Never wipe it: discovery re-mints through a peer, and until then the
        // entry stays so the user sees which server needs attention.
        t.refusedToken = token;
        t.status = null;
      } else if (e.status == 404) {
        t.unsupported = true;
      }
      // 0 / 5xx / anything else: keep the token, the next pass tries again.
    } catch (e) {
      debugPrint('[token-renewal] ${s.name}: $e');
    } finally {
      try {
        client.close();
      } catch (_) {/* a client with nothing to close */}
      notifyListeners();
    }
  }
}
