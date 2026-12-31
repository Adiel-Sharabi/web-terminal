/// HTTP + WebSocket client for a single web-terminal server.
///
/// One [ApiClient] wraps exactly one [ServerConfig]. Every REST call carries the
/// server's bearer token, uses a 10-second timeout and surfaces failures as a
/// typed [ApiException] — no raw `SocketException`/`TimeoutException` ever
/// escapes. Live streams (`/ws/notify`, `/ws/:id`) are exposed as auto-managed
/// Dart streams.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:http/http.dart' as http;
import 'package:web_socket_channel/web_socket_channel.dart';

import '../services/ui_events.dart';
import 'cloud_models.dart';
import 'mc_ask_models.dart';
import 'mc_models.dart';
import 'models.dart';
import 'resource_models.dart';
import 'supervisor_models.dart';

/// #558 - what a hand-over of a session's children did: how many moved, how many
/// were refused, the first reason given, and the servers that could not be seen
/// (any children there were NOT moved).
class ChildrenMoveResult {
  const ChildrenMoveResult({required this.moved, required this.failed, this.firstError, this.unreachable = const <String>[]});
  final int moved;
  final int failed;
  final String? firstError;
  final List<String> unreachable;
}

/// Uniform error type for every [ApiClient] operation.
///
/// [status] is the HTTP status code, or `0` for transport-level failures
/// (timeout, DNS, connection refused, malformed response).
class ApiException implements Exception {
  /// HTTP status code, or `0` for a transport/timeout/parse failure.
  final int status;

  /// Human-readable, already-mapped error message safe to show or log.
  final String message;

  /// Creates an API exception.
  const ApiException(this.status, this.message, {this.retired = false});

  /// #829 - the server said that what was acted on is gone for good: there is nothing to try again.
  final bool retired;

  /// True when the failure was transport-level (unreachable/timeout), i.e.
  /// [status] is `0`.
  bool get isTransport => status == 0;

  @override
  String toString() => 'ApiException($status, $message)';
}

/// #507 - a server that is not the cluster's Mission Control answered with the one that is.
class McPeerException extends ApiException {
  final McAuthority authority;
  McPeerException(this.authority) : super(409, 'Mission Control is served by ${authority.label}');
}

/// #1003 - the server cannot say whether claude.ai archived the session or not.
class MaybeArchivedException extends ApiException {
  const MaybeArchivedException(String message) : super(502, message);
}

/// A file name that can actually ride an HTTP header value.
///
/// **This is not tidiness — a raw name FAILS THE WHOLE ATTACH.** `dart:io`'s
/// `HttpHeaders` accepts a value byte only when it is `> 31 && < 128`, and
/// throws `FormatException` before a byte reaches the wire otherwise; the
/// upload's own catch then reports `Server unreachable`, so a Hebrew, accented
/// or emoji file name surfaces as "Could not attach `<name>`" with no hint of the
/// cause. Reproduced against a real loopback server in
/// `test/upload_filename_header_test.dart` — a MockClient never traverses that
/// validation, which is why the drop path (#90) shipped with it unnoticed: the
/// names it meets come from a desktop, and #166 aims the same header at a
/// phone's Downloads folder.
///
/// Two jobs, and only the first is conditional: encode when the value cannot
/// ride a header, and keep the result inside [serverFilenameBudget] either way.
///
/// Encoded ONLY when it has to be. The server slices the name through
/// `safeDropName`, which maps anything outside `[A-Za-z0-9._-]` to `_`, so
/// encoding unconditionally would land `my_20file.pdf` on disk where today's
/// space gives `my_file.pdf`.
///
/// Which makes the value alone AMBIGUOUS — `100%-done.pdf` rides verbatim and
/// would blow up a receiver that decoded everything (`URIError` in node,
/// `FormatException` in Dart). So the encoding is announced rather than guessed:
/// [encodedFilenameHeader] is sent only alongside an encoded value, and a server
/// that later wants the real name decodes exactly when it is present. Today's
/// server ignores the extra header, so nothing has to ship in lockstep.
String headerSafeFilename(String name) {
  // The budget applies to BOTH branches. A long all-ASCII name is the common
  // case, not the exotic one, and the server's slice takes the same bite out of
  // it — the tail, i.e. the `.pdf`. Only the encoding is conditional.
  final encoded =
      filenameNeedsEncoding(name) ? Uri.encodeComponent(name) : name;
  if (encoded.length <= serverFilenameBudget) return encoded;
  // Every Hebrew letter costs SIX characters encoded, so a 14-letter name
  // overruns the server's 80-character slice and loses its `.pdf` off the end —
  // handing the agent a file whose type it can no longer tell. Truncate the
  // stem instead and keep the extension.
  //
  // Built up one whole character at a time rather than cut out of the encoded
  // string: slicing that could end mid-escape (`%D7`), which is not decodable
  // at all.
  String enc(String part) =>
      filenameNeedsEncoding(name) ? Uri.encodeComponent(part) : part;
  final dot = name.lastIndexOf('.');
  var ext = dot > 0 ? enc(name.substring(dot)) : '';
  // An "extension" can be longer than the whole budget — `backup.<a Hebrew
  // sentence>` has no real extension at all — and keeping it would return a
  // value OVER budget, which the server then slices mid-`%D7`: precisely the
  // undecodable half-escape the rune-walk below exists to avoid. Past a quarter
  // of the budget it is not an extension worth saving.
  if (ext.length > serverFilenameBudget ~/ 4) ext = '';
  final stem = ext.isEmpty ? name : name.substring(0, dot);
  final out = StringBuffer();
  var used = ext.length;
  for (final rune in stem.runes) {
    final piece = enc(String.fromCharCode(rune));
    if (used + piece.length > serverFilenameBudget) break;
    out.write(piece);
    used += piece.length;
  }
  return '$out$ext';
}

/// How much of a file name survives the server's `safeDropName`, which slices
/// the first 80 characters. Duplicated here for the same reason
/// [ApiClient.uploadLimitBytes] is — the client has to keep its own output
/// inside a budget the server enforces — and guarded by the same kind of drift
/// test, which reads server.js's own slice.
const int serverFilenameBudget = 80;

/// Whether [name] cannot ride a header value as itself — see
/// [headerSafeFilename] for what happens when one tries.
bool filenameNeedsEncoding(String name) =>
    !name.codeUnits.every((c) => c > 31 && c < 128);

/// Marks `X-Filename` as percent-encoded. Absent means the value is literal.
const String encodedFilenameHeader = 'X-Filename-Encoded';

/// A stateless client for one server's REST + WebSocket surface.
class ApiClient {
  /// The server this client talks to.
  final ServerConfig server;

  final http.Client _http;
  static const Duration _timeout = Duration(seconds: 10);

  /// #729 - an answer to the supervisor waits on the server, which waits on the session's own machine
  /// (20 s a prompt, asked twice for a stale wait; 30 s a replacement): giving up sooner would call a
  /// decision that lands "not sent".
  static const Duration _supervisorActTimeout = Duration(seconds: 45);

  /// The [ApiException.message] of a call that got no answer in time (status 0, like an
  /// unreachable server - but the server may still be working on it).
  static const String timedOutMessage = 'Request timed out';

  /// The message of an answer that came and could not be read: what was asked may have been done.
  static const String malformedMessage = 'Malformed server response';
  static const Duration _uploadTimeout = Duration(seconds: 30);

  /// How long an upload of [bytes] may take before it is called dead.
  ///
  /// A flat 30s was right while the only body on this route was a desktop drop
  /// over a LAN. #166 aims it at a phone on cellular, where 30s cannot deliver
  /// even a 25 MB PDF — it would need a sustained ~7 Mbps just to beat the
  /// timer, and losing that race reports "Could not attach report.pdf" for a
  /// file the server may well have written, leaving an orphan in DROPPED_DIR.
  ///
  /// So the allowance scales with the body, against a deliberately pessimistic
  /// [_uploadFloorBytesPerSecond]: fast links never notice, and a slow one is
  /// judged on whether it is moving rather than on a stopwatch. It is a
  /// backstop, not a progress bar — a genuinely dead socket errors long before
  /// this, which is why a generous ceiling costs nothing.
  static Duration uploadTimeoutFor(int bytes) => _uploadTimeout +
      Duration(seconds: bytes ~/ _uploadFloorBytesPerSecond);

  /// ~100 KB/s — under a poor mobile connection, not over a good one. Sizing
  /// this optimistically would put the timer back in front of the transfer.
  static const int _uploadFloorBytesPerSecond = 100 * 1024;

  /// Creates a client for [server]. A custom [httpClient] may be injected for
  /// testing; otherwise a default [http.Client] is used.
  ApiClient(this.server, {http.Client? httpClient})
      : _http = httpClient ?? http.Client();

  /// Exchanges a username + password for a bearer token (#96).
  ///
  /// STATIC, and takes a bare [baseUrl] rather than a [ServerConfig], because
  /// this is what runs when there is no token yet — it is how you GET one. The
  /// server side already exists (`POST /api/auth/token`, rate-limited, no prior
  /// auth), so adding a server by credentials needs no server change at all.
  ///
  /// **The password is used once and never stored.** Only the returned token is
  /// persisted, exactly as if it had been pasted in by hand — so a stolen
  /// device yields a revocable token rather than the account password, and
  /// revoking it server-side (`DELETE /api/auth/tokens/:token`) is enough.
  ///
  /// [label] is what the server records against the token so it can be
  /// recognised and revoked later in the tokens list.
  static Future<String> fetchToken({
    required String baseUrl,
    required String user,
    required String password,
    String label = 'companion',
    http.Client? httpClient,
  }) async {
    final base = baseUrl.trim().replaceAll(RegExp(r'/+$'), '');
    if (base.isEmpty) throw const ApiException(0, 'Enter a base URL first');
    final client = httpClient ?? http.Client();
    try {
      final res = await client
          .post(
            Uri.parse('$base/api/auth/token'),
            headers: const {'Content-Type': 'application/json'},
            body: jsonEncode({
              'user': user,
              'password': password,
              'label': label,
            }),
          )
          .timeout(_timeout);
      if (res.statusCode == 401) {
        throw const ApiException(401, 'Wrong username or password');
      }
      if (res.statusCode == 429) {
        // The server rate-limits failed logins per IP; say so rather than
        // letting it read as bad credentials.
        throw const ApiException(429, 'Too many attempts — wait and retry');
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw ApiException(res.statusCode, 'Server rejected sign-in');
      }
      final body = jsonDecode(res.body);
      final token = (body is Map && body['token'] is String)
          ? body['token'] as String
          : '';
      if (token.isEmpty) {
        throw const ApiException(0, 'Server returned no token');
      }
      return token;
    } on ApiException {
      rethrow;
    } on TimeoutException {
      throw const ApiException(0, timedOutMessage);
    } catch (_) {
      throw const ApiException(0, 'Server unreachable');
    } finally {
      if (httpClient == null) client.close();
    }
  }

  /// The peers this server knows about (`GET /api/cluster/servers`) — #97.
  ///
  /// Returns `{name, url, hasToken}` records. `hasToken` is about the SERVER's
  /// own trust in that peer, not ours: a peer the server cannot authenticate to
  /// is one it cannot mint us a token for either, so it is not adoptable yet.
  Future<List<ClusterPeer>> listClusterServers() async {
    final res = await _send('GET', '/api/cluster/servers');
    final body = _decode(res);
    if (body is! List) return const <ClusterPeer>[];
    return [
      for (final e in body)
        if (e is Map<String, dynamic>)
          ClusterPeer(
            name: (e['name'] ?? '').toString(),
            url: (e['url'] ?? '').toString(),
            hasToken: e['hasToken'] == true,
          ),
    ];
  }

  /// Asks this server to obtain a token for peer [url] on our behalf (#97).
  ///
  /// The server spends the cluster trust it already holds for that peer to have
  /// the peer mint a FRESH token for this device — so what we store is revocable
  /// on its own, rather than a copy of the server-to-server credential.
  Future<String> requestClientToken({
    required String url,
    String label = 'companion',
  }) async {
    final res = await _send('POST', '/api/cluster/client-token',
        body: {'url': url, 'label': label});
    final body = _decode(res);
    final token =
        (body is Map && body['token'] is String) ? body['token'] as String : '';
    if (token.isEmpty) throw const ApiException(0, 'Server returned no token');
    return token;
  }

  /// What this server knows of the token this client holds (`GET /api/cluster/token`, #415).
  ///
  /// Asked of the server that MINTED the token - always [server] itself, never through the
  /// cluster proxy, which refuses both token routes (`isProxiedTokenRoute`): the answer is
  /// about the credential in the Authorization header and nothing else. A 401 means the
  /// token is dead; a 404 is a server older than #415.
  Future<TokenInfo> tokenInfo() async {
    final body = _decode(await _send('GET', '/api/cluster/token'));
    if (body is! Map || !body.containsKey('expires')) return const TokenInfo();
    final e = body['expires'];
    if (e == null) return const TokenInfo(neverExpires: true);
    if (e is! num) return const TokenInfo();
    return TokenInfo(expires: DateTime.fromMillisecondsSinceEpoch(e.toInt()));
  }

  /// Exchanges the token this client holds for a fresh one (`POST /api/cluster/token/renew`,
  /// #415). The old token keeps working for the server's grace period, so a caller that dies
  /// between this answer and saving it can ask again. The token comes back only if it LOOKS
  /// like one the server mints (hex): it is about to be stored and sent as a header, and a
  /// value of any other shape is refused, never trimmed into one.
  Future<RenewedToken> renewToken() async {
    final body = _decode(await _send('POST', '/api/cluster/token/renew'));
    final token = body is Map ? body['token'] : null;
    final expires = body is Map ? body['expires'] : null;
    if (token is! String || !_serverTokenShape.hasMatch(token) || expires is! num) {
      throw const ApiException(0, 'Malformed renew response');
    }
    return RenewedToken(
      token: token,
      expires: DateTime.fromMillisecondsSinceEpoch(expires.toInt()),
    );
  }

  /// `lib/peer-tokens.js` TOKEN_SHAPE: what a token this cluster mints looks like.
  static final RegExp _serverTokenShape = RegExp(r'^[0-9a-f]{32,256}$');

  // --- REST ---------------------------------------------------------------

  /// Fetches this server's sessions (`GET /api/sessions`), each tagged with
  /// [server].
  Future<List<Session>> listSessions() async {
    final res = await _send('GET', '/api/sessions');
    final body = _decode(res);
    if (body is! List) {
      throw const ApiException(0, 'Malformed sessions response');
    }
    return body
        .whereType<Map<String, dynamic>>()
        .map((j) => Session.fromJson(server, j))
        .toList(growable: false);
  }

  /// Reads server version + capabilities (`GET /api/version`).
  Future<ServerInfo> version() async {
    final res = await _send('GET', '/api/version');
    return ServerInfo.fromJson(_asMap(_decode(res)));
  }

  /// Reads this server's CPU/memory detail (`GET /api/resources`, #152).
  ///
  /// Three levels in one answer: the machine, web-terminal's own footprint on
  /// it, and a reading per live session. It is deliberately NOT part of the
  /// session poll — the server has to run a whole-machine process query
  /// (~370 ms) to answer, so it is fetched only while a resources view is
  /// actually being looked at.
  ///
  /// Returns `null` rather than throwing on any failure — an unreachable
  /// server, a malformed body, or a server too old to have the endpoint. The
  /// caller renders `null` as "unknown", which is the honest reading in all
  /// three cases; a thrown exception here would only turn a missing number
  /// into a broken screen.
  Future<ServerResources?> resources() async {
    try {
      // Its own, longer deadline. The server's worst case here is not the usual one:
      // a cold cache costs a settle delay plus TWO whole-machine process queries, and
      // on a loaded box that can pass ten seconds. Timing out under the server's own
      // worst case would leave the view permanently unknown on exactly the busiest
      // machine — the one it exists to identify — while the server kept paying for
      // work nobody ever read. Overlapping polls are already dropped by
      // ResourceMonitor, so a long wait here stacks nothing up.
      final res = await _send('GET', '/api/resources',
          timeout: const Duration(seconds: 25));
      return ServerResources.fromJson(_asMap(_decode(res)));
    } catch (_) {
      return null;
    }
  }

  /// This server's machine profile (`GET /api/machine`, #331): free disk, memory and
  /// virtual memory, load and session count, for the dashboard's Machines section.
  /// The server runs a CIM query to answer, so it is asked only while that section is
  /// open. `null` on any failure, which the section renders as unknown.
  ///
  /// [sessionsOnly] (#421, the new-session sheet's count line) asks the server to skip
  /// the CIM query: its virtual-memory and drive fields come back unknown, the session
  /// count and level at once. An older server ignores the parameter and answers in full.
  Future<MachineProfile?> machine({bool sessionsOnly = false}) async {
    try {
      final res = await _send('GET', sessionsOnly ? '/api/machine?part=sessions' : '/api/machine',
          timeout: const Duration(seconds: 15));
      return MachineProfile.fromJson(_decode(res));
    } catch (_) {
      return null;
    }
  }

  /// Each Claude account's week, pace and forecast over the whole cluster (`GET /api/account-usage`,
  /// #1034). Throws, so the caller can ask the next server and say why none answered.
  Future<AccountUsageView> accountUsage() async {
    final view = AccountUsageView.fromJson(
        _decode(await _send('GET', '/api/account-usage', timeout: const Duration(seconds: 15))));
    if (view == null) throw const ApiException(0, malformedMessage);
    return view;
  }

  // --- #975 cloud sessions (only for a server that advertises `cloud-sessions`) ---

  /// This server's cloud projects, environments and sessions (`GET /api/cloud`).
  Future<CloudListing> cloud() async {
    final listing = CloudListing.fromJson(_decode(await _send('GET', '/api/cloud')));
    if (listing == null) throw const ApiException(0, malformedMessage);
    return listing;
  }

  /// Starts a cloud session (`POST /api/cloud/sessions`). The same [requestId] again answers
  /// with the session the first one made, so a retry never starts two.
  Future<CloudSession> cloudStart({
    required String project,
    required String prompt,
    required String requestId,
    String? environment,
  }) async {
    final res = await _send('POST', '/api/cloud/sessions',
        body: {'project': project, 'prompt': prompt, 'environment': ?environment, 'requestId': requestId},
        timeout: const Duration(seconds: 30));
    final session = CloudSession.fromJson(_asMap(_decode(res))['session']);
    if (session == null) throw const ApiException(0, malformedMessage);
    return session;
  }

  /// Stars, moves or renames a cloud session (#992, `PATCH /api/cloud/sessions/:id`). Only what is
  /// given is sent; `favorite: true` without a [rank] moves it to the top. [after] is the time of the
  /// value shown, so that the change wins over it whatever the server's clock says.
  Future<CloudSession> cloudEdit(String id, {String? title, bool? favorite, int? rank, int? after}) async {
    final res = await _send('PATCH', '/api/cloud/sessions/${Uri.encodeComponent(id)}',
        body: {'title': ?title, 'favorite': ?favorite, 'rank': ?rank, 'after': ?after});
    final session = CloudSession.fromJson(_asMap(_decode(res))['session']);
    if (session == null) throw const ApiException(0, malformedMessage);
    return session;
  }

  /// Sends a message into a cloud session. Never throws: a failure says whether the message may
  /// have gone anyway. No answer, a garbled one or a server error without `maybeSent: false`
  /// all read as "may have".
  Future<CloudSendResult> cloudSend(String id, {required String text, required String requestId}) async {
    try {
      final res = await _send('POST', '/api/cloud/sessions/${Uri.encodeComponent(id)}/message',
          body: {'text': text, 'requestId': requestId},
          timeout: const Duration(seconds: 60),
          alsoAccept: const {409, 502});
      final body = _asMap(_decode(res));
      if (res.statusCode < 300 && body['ok'] == true) return CloudSendResult.sent(CloudSession.fromJson(body['session']));
      final error = body['error'];
      // 409 is a refusal before anything was sent, as every 4xx is; its body says why.
      final refused = res.statusCode == 409;
      return CloudSendResult.failed(error is String && error.isNotEmpty ? error : 'the server could not send it',
          maybeSent: !refused && body['maybeSent'] != false,
          answered: true,
          archived: refused && body['reason'] == 'archived');
    } on ApiException catch (e) {
      // 4xx: refused before anything was sent.
      return CloudSendResult.failed(e.message, maybeSent: e.isTransport || e.status >= 500, answered: !e.isTransport);
    }
  }

  /// The conversation of a cloud session; [read] says whether to read the cloud for it, which
  /// takes several seconds.
  Future<CloudTranscript> cloudTranscript(String id,
      {CloudRead read = CloudRead.stored, String? have, Duration timeout = const Duration(seconds: 60)}) async {
    final refresh = read.refresh;
    final res = await _send('GET', '/api/cloud/sessions/${Uri.encodeComponent(id)}/transcript',
        query: {'refresh': ?refresh, 'have': ?have}, timeout: timeout);
    final transcript = CloudTranscript.fromJson(_decode(res));
    if (transcript == null) throw const ApiException(0, malformedMessage);
    return transcript;
  }

  /// Takes a cloud session off this server's list. It stays in the owner's claude.ai.
  Future<void> cloudRemove(String id) => _send('DELETE', '/api/cloud/sessions/${Uri.encodeComponent(id)}');

  /// Archives a cloud session at claude.ai (#1003; only for a server that advertises `cloud-archive`).
  /// Returns once that is confirmed, also when it already was. Throws [MaybeArchivedException] when the
  /// server cannot tell.
  Future<void> cloudArchive(String id) async {
    final res = await _send('POST', '/api/cloud/sessions/${Uri.encodeComponent(id)}/archive',
        timeout: const Duration(seconds: 60), alsoAccept: const {502});
    final body = _asMap(_decode(res));
    if (res.statusCode < 300 && body['ok'] == true) return;
    final error = body['error'];
    final said = error is String && error.isNotEmpty;
    final why = said ? error : 'the server could not archive it';
    // A 502 with no words is a gateway's, not the server's: what it was doing is not known.
    if (body['maybeArchived'] == true || (res.statusCode == 502 && !said)) throw MaybeArchivedException(why);
    throw ApiException(res.statusCode < 300 ? 0 : res.statusCode, why);
  }

  /// The sessions this server keeps off its list because claude.ai archived them (#1003). Only
  /// those marked archived: an older server ignores the query and answers its whole list.
  Future<List<CloudSession>> cloudArchived() async {
    final res = await _send('GET', '/api/cloud', query: {'archived': '1'});
    final list = _asMap(_decode(res))['sessions'];
    if (list is! List) throw const ApiException(0, malformedMessage);
    return [
      for (final j in list)
        if (CloudSession.fromJson(j) case final session? when session.archived) session,
    ];
  }

  /// Every cluster resource lease: who holds each one and who waits (`GET /api/leases`,
  /// #412), for the board's Leases section (#428). Only for a server that advertises
  /// `leases`; any such server forwards to the lease authority.
  ///
  /// Throws [ApiException] rather than answering empty: a 503 is the server saying the
  /// authority could not be reached (or none is configured), and its message - with the
  /// authority's name when the server gave it - is what the section shows instead of a
  /// list. A malformed body is a transport-level failure, never "no leases".
  Future<LeaseListing> leases() async {
    final res = await _send('GET', '/api/leases', alsoAccept: const {503});
    final body = _decode(res);
    if (res.statusCode == 503) {
      final m = _asMap(body);
      final error = m['error'] is String ? m['error'] as String : 'the lease authority is unavailable';
      final authority = m['authority'];
      throw ApiException(503, authority is String && authority.isNotEmpty ? '$error (authority: $authority)' : error);
    }
    final listing = LeaseListing.fromJson(body, receivedAt: DateTime.now());
    if (listing == null) throw const ApiException(0, malformedMessage);
    return listing;
  }

  /// The supervisor's view of the cluster (`GET /api/supervisor/state`, #466). Only the
  /// lease authority carries the graph; any other server answers `role: peer` with the
  /// authority's name, or `role: none`. A server too old for the route 404s, thrown like
  /// any failure; a body that is not a state is a transport-level failure, never "empty".
  Future<SupervisorState> supervisorState() async {
    final res = await _send('GET', '/api/supervisor/state');
    final state = SupervisorState.fromJson(_decode(res), receivedAt: DateTime.now());
    if (state == null) throw const ApiException(0, malformedMessage);
    return state;
  }

  /// #475 - pauses or resumes the Supervisor's dispatcher (`POST /api/supervisor/pause`), on
  /// the lease authority only (409 elsewhere, thrown like any failure). Paused, the cases it
  /// would take go straight to the owner. Returns the paused state the server recorded.
  Future<bool> setSupervisorPaused(bool paused) async {
    final res = await _send('POST', '/api/supervisor/pause', body: {'paused': paused});
    return _asMap(_decode(res))['paused'] == true;
  }

  /// #475 - sets one class of the supervisor's actions ([cls]: `wake`, `coach`, `answer`,
  /// `lead`, `close`, `spawn`) to act on its own (`act`) or to make a card for the owner
  /// (`recommend`), through `POST /api/supervisor/autonomy`, on the lease authority only.
  /// Returns the mode the server recorded.
  Future<String?> setSupervisorAutonomy(String cls, String mode) async {
    final res = await _send('POST', '/api/supervisor/autonomy', body: {'class': cls, 'mode': mode});
    final m = _asMap(_decode(res))['mode'];
    return m is String ? m : null;
  }

  /// #763 - whether Duet may pass the owner's own answers on with no Approve (`GET /api/mc/relay-answers`), on the lease
  /// authority only. The server answers a device the owner signed in on, and no other caller.
  Future<bool> relayAnswers() async => _asMap(_decode(await _send('GET', '/api/mc/relay-answers')))['on'] == true;

  /// #763 - turns that on or off (`POST /api/mc/relay-answers`). Returns what the server holds now.
  Future<bool> setRelayAnswers(bool on) async =>
      _asMap(_decode(await _send('POST', '/api/mc/relay-answers', body: {'on': on})))['on'] == true;

  /// Answers an escalated supervisor case (#498, `POST /api/supervisor/cases/:id`), on the
  /// lease authority only. [action] is `write` ([text]: typed into the session through the
  /// gated prompt; the case closes), `later` ([hours]), `tell` ([note]: to the supervisor,
  /// whose case it is again) or `resolve` ([how]: "nothing needed"). Refusals are thrown
  /// like [decideSupervisorCard]'s, with the server's plain-words `reason`.
  Future<Map<String, dynamic>> decideSupervisorCase(String id,
      {required String action, String? text, String? note, num? hours, String? how}) async {
    final res = await _send('POST', '/api/supervisor/cases/${Uri.encodeComponent(id)}',
        body: {'action': action, 'text': ?text, 'note': ?note, 'hours': ?hours, 'how': ?how}, alsoAccept: const {400, 409},
        uiCard: 'supervisor-case',
        timeout: _supervisorActTimeout);
    final m = _asMap(_decode(res));
    if (res.statusCode == 409 || res.statusCode == 400) {
      final why = m['reason'] ?? m['refused'] ?? m['error'];
      throw ApiException(res.statusCode, why is String && why.isNotEmpty ? why : 'refused');
    }
    return m;
  }

  /// Decides a supervisor recommendation card (#492, #498, `POST /api/supervisor/cards/:id`),
  /// on the lease authority only. [decision] is `approve`, `dismiss`, `send` (Edit, then
  /// send: [text] is typed into the session instead), `tell` (Tell the supervisor: [note],
  /// [dontAsk]) or `later` ([hours]). The server decides what each does and refuses with a
  /// 409 (the card already decided, the session cannot take it now, the supervisor paused),
  /// thrown with its plain-words `reason` (an older server: its bare `refused` code). A 400
  /// (a text the gated prompt refuses) is thrown with the server's error; a 403 (#829: the
  /// credential that asked cannot approve its own request) with its reason. A 409 that says
  /// `uncertain` is no refusal - it may have happened - so it is returned. A refusal of a card the
  /// server retired says so ([ApiException.retired]). Returns the answer.
  /// [anyway] (#763, a close that came back) closes all the same: [OwnerRequest.anyway] as served.
  Future<Map<String, dynamic>> decideSupervisorCard(String id,
      {required String decision, String? text, String? note, bool? dontAsk, num? hours, int? anyway}) async {
    final res = await _send('POST', '/api/supervisor/cards/${Uri.encodeComponent(id)}',
        body: {
          'decision': decision,
          'text': ?text,
          'note': ?note,
          'dontAsk': ?dontAsk,
          'hours': ?hours,
          'anyway': ?anyway,
        },
        alsoAccept: const {400, 403, 409},
        uiCard: 'supervisor-card',
        timeout: _supervisorActTimeout);
    final m = _asMap(_decode(res));
    if (res.statusCode == 409 && m['uncertain'] == true) return m;
    if (res.statusCode == 409 || res.statusCode == 403 || res.statusCode == 400) {
      final why = m['reason'] ?? m['refused'] ?? m['error'];
      throw ApiException(res.statusCode, why is String && why.isNotEmpty ? why : 'refused', retired: m['retired'] == true);
    }
    return m;
  }

  // --- Mission Control (#507, `docs/mission-control.md`) -------------------
  //
  // Computed on ONE server per cluster. Any other server answers every `/api/mc/*` call
  // `409 {role: 'peer', authority: {name, url}}`, thrown as [McPeerException] so the
  // caller can ask the authority instead; a server without Mission Control answers 404,
  // thrown like any failure (`status == 404`).

  /// What needs the person now (`GET /api/mc/now`).
  Future<McNow> mcNow() async => McNow.fromJson(await mcNowJson());

  /// #715 - the raw answers, for the cold-launch cache (the feed stores what the server said, never a re-serialised model).
  Future<Map<String, dynamic>> mcNowJson() => _mcGet('/api/mc/now');

  /// #561 - the efforts (one per lead session tree) and the work nobody runs (`GET /api/mc/efforts`).
  /// A server without it answers 404; an answer with no `efforts` list is no efforts answer (status 0).
  Future<McEfforts> mcEfforts() async => McEfforts.fromJson(await mcEffortsJson());

  Future<Map<String, dynamic>> mcEffortsJson() async {
    final m = await _mcGet('/api/mc/efforts');
    if (m['efforts'] is! List) throw const ApiException(0, 'the answer has no efforts');
    return m;
  }

  /// #589 - the one home: project > mission > item, each waiting card placed once (`GET /api/mc/home`).
  /// A server without it answers 404; an answer without its `projects` and `order` lists is no home
  /// (status 0): Now has a `projects` list too.
  Future<McHome> mcHome() async => McHome.fromJson(await mcHomeJson());

  Future<Map<String, dynamic>> mcHomeJson() async {
    final m = await _mcGet('/api/mc/home');
    if (m['projects'] is! List || m['order'] is! List) throw const ApiException(0, 'the answer has no home');
    return m;
  }

  /// #567 - the work board: current work in columns and the next candidates per source
  /// (`GET /api/mc/board`). A server without it answers 404; an answer with no `columns` list is
  /// no board (status 0). [refresh] asks the server to read the candidate sources again now.
  Future<McBoard> mcBoard({bool refresh = false}) async {
    final m = await _mcGet('/api/mc/board', query: refresh ? const {'refresh': '1'} : null);
    if (m['columns'] is! List) throw const ApiException(0, 'the answer has no board');
    return McBoard.fromJson(m);
  }

  /// #603 - the session list as the home: every session the person started as a row, what waits for
  /// them with the chain it came down (`GET /api/mc/sessions`, capability `mc-sessions`). A server
  /// without it answers 404; an answer with no `rows` list is no sessions home (status 0).
  Future<McSessionsHome> mcSessions() async {
    final m = await _mcGet('/api/mc/sessions');
    if (m['rows'] is! List) throw const ApiException(0, 'the answer has no sessions');
    return McSessionsHome.fromJson(m);
  }

  /// #603 - attaches the tracker item [ref] (`ado:N` or `owner/repo#N`) to the mission led by session
  /// [leadId]; a null [ref] detaches it (`POST /api/mc/sessions/:id/attach`). A refusal (a lead that runs
  /// nothing, a ref the server does not take) is thrown with the server's words.
  Future<void> mcAttach(String leadId, String? ref) async {
    await _mcPost('/api/mc/sessions/${Uri.encodeComponent(leadId)}/attach', {'ref': ref});
  }

  /// Every project with its areas and counts (`GET /api/mc/projects`).
  Future<McProjects> mcProjects() async => McProjects.fromJson(await _mcGet('/api/mc/projects'));

  /// Moves Answer-now card [cardId] to My to-do (`POST /api/mc/todo`); the server sends
  /// its session one park message. [text] is the person's own wording, or null.
  Future<McTodoResult> mcAddTodo(String cardId, {String? text}) async =>
      McTodoResult.fromJson(await _mcPost('/api/mc/todo', {'cardId': cardId, 'text': ?text}));

  /// Marks to-do [id] `done`, `reopen`s it, sends it `back` to Answer now, or (`park`)
  /// asks the server to tell its session once more after a refusal.
  Future<McTodoResult> mcTodoAction(String id, String action) async =>
      McTodoResult.fromJson(await _mcPost('/api/mc/todo/${Uri.encodeComponent(id)}', {'action': action}));

  /// #522: tells the session of action card [cardId] the person did it
  /// (`POST /api/mc/actions/done`), once, through the gated prompt.
  Future<McTodoResult> mcActionDone(String cardId) async =>
      McTodoResult.fromDone(await _mcPost('/api/mc/actions/done', {'cardId': cardId}, uiCard: 'action'));

  /// #547: tells the session of wait card [cardId] that the person answered it in another session
  /// (`POST /api/mc/tell`), once, through the gated prompt.
  Future<McTodoResult> mcTell(String cardId) async =>
      McTodoResult.fromTell(await _mcPost('/api/mc/tell', {'cardId': cardId}, uiCard: 'answered-elsewhere'));

  /// Hides card [cardId] for [hours] (1-24); it comes back only if still pending.
  Future<Map<String, dynamic>> mcLater(String cardId, int hours) =>
      _mcPost('/api/mc/later', {'cardId': cardId, 'hours': hours});

  /// #712 - brings card [cardId] back now, ending its Later (`POST /api/mc/later/cancel`). Idempotent.
  Future<Map<String, dynamic>> mcLaterCancel(String cardId) => _mcPost('/api/mc/later/cancel', {'cardId': cardId});

  /// The subjects of [project] (and of [area], when given), with their runs
  /// (`GET /api/mc/subjects?project=&area=`, #508).
  Future<McSubjects> mcSubjects({String? project, String? area, String? line}) async => McSubjects.fromJson(
      await _mcGet('/api/mc/subjects', query: {'project': ?project, 'area': ?area, 'line': ?line}));

  /// The lines of work, of [project] when given, with the configured ones for the pickers
  /// (`GET /api/mc/lines?project=`, #523).
  Future<McLines> mcLines({String? project}) async =>
      McLines.fromJson(await _mcGet('/api/mc/lines', query: {'project': ?project}));

  /// Moves [subject] to the line [line] (an id), to a new line called [name], or - with
  /// neither - back to the rules (`POST /api/mc/lines/move`, #523). A refusal (4xx) is an
  /// [ApiException] with the server's reason.
  Future<McMoveResult> mcMoveLine(String subject, {String? line, String? name}) async {
    assert(line == null || name == null, 'a line or a name, not both');
    return McMoveResult.fromJson(await _mcPost('/api/mc/lines/move', {
      'subject': subject,
      if (name != null) 'name': name else 'line': line,
    }));
  }

  /// One subject by its key (`GET /api/mc/subjects/:key`, #509); a 404 is an unknown key.
  Future<McSubjectDetail> mcSubject(String key) async =>
      McSubjectDetail.fromJson(await _mcGet('/api/mc/subjects/${Uri.encodeComponent(key)}'));

  /// Types one gated prompt [text] into session [id] on THIS server
  /// (`POST /api/sessions/:id/prompt`, `lib/safe-prompt.js`): the server types it only
  /// when every gate says it is safe, else answers why not. A refusal (409) and a text it
  /// will not take (400) are answers, never thrown; a transport failure is thrown.
  ///
  /// [card] (#608) names where the person typed it (`say`, `tell`, `send`): a name, never text.
  Future<McPromptResult> promptSession(String id, String text, {String? card}) async {
    final res = await _send('POST', '/api/sessions/${Uri.encodeComponent(id)}/prompt',
        body: {'text': text}, alsoAccept: const {400, 404, 409, 503}, uiCard: card);
    dynamic body;
    try {
      body = _decode(res);
    } on ApiException {
      // Not JSON: the route's own answers always are, so this is a server WITHOUT the
      // route (an older one answers Express's HTML `Cannot POST`), not a missing session.
      return McPromptResult(
          error: res.statusCode == 404 ? 'its server cannot take prompts yet (it needs an update)' : 'no answer (${res.statusCode})');
    }
    final r = McPromptResult.fromJson(body);
    if (r.delivered || r.refused != null || r.error != null) return r;
    return McPromptResult(error: 'no answer (${res.statusCode})');
  }

  /// #510 - a question card ([cardId], an Answer-now card's id) at one [level]: `ask`,
  /// `context` or `everything`. Built by the server from what it holds; no model runs.
  Future<McQuestionContext> mcQuestionContext(String cardId, String level) async => McQuestionContext.fromJson(
      await _mcGet('/api/mc/questions/${Uri.encodeComponent(cardId)}/context', query: {'level': level}));

  /// #510 - the Analyst answers [question] about option [option] (its index in the card's
  /// `ask.options`; null: the whole question). Never typed into the waiting session.
  Future<McAnswer> mcQuestionFollowup(String cardId, int? option, String question) async => McAnswer.fromJson(
      await _mcModel('/api/mc/questions/${Uri.encodeComponent(cardId)}/followup', {'option': option, 'question': question}));

  /// #510 - the Analyst suggests other answers to the card's question.
  Future<McSuggestions> mcQuestionSuggest(String cardId) async =>
      McSuggestions.fromJson(await _mcModel('/api/mc/questions/${Uri.encodeComponent(cardId)}/suggest', const {}));

  /// A POST answered by the Analyst's model run (#511, #510): a 502/503 says why in words.
  Future<Map<String, dynamic>> _mcModel(String path, Map<String, Object?> body) async {
    final res = await _send('POST', path,
        body: body, timeout: const Duration(seconds: 150), alsoAccept: const {400, 409, 502, 503});
    if (res.statusCode == 502 || res.statusCode == 503) {
      final m = _asMap(_decode(res));
      // A run that could not answer says why in `reason`; Mission Control's own refusal (a
      // `leases.authority` naming no known server) is a 503 with only `error`: show its words.
      final error = m['error'];
      throw ApiException(res.statusCode,
          m['reason'] == null && error is String && error.isNotEmpty ? error : McAnswer.failureText(m['reason']));
    }
    return _mcAnswer(res);
  }

  /// How long a Start work call is waited on: longer than everything the server waits on.
  static const Duration kMcStartTimeout = Duration(seconds: 30);

  /// The machines a session can be started on, the suggested one named (`GET /api/mc/machines`, #512).
  Future<McMachines> mcMachines() async => McMachines.fromJson(await _mcGet('/api/mc/machines'));

  /// Starts a session bound to [project] and [subjects] (or a [hunt]) on [server]
  /// (`POST /api/mc/start`, #512). A refusal is an [ApiException] with the server's reason.
  Future<McStartResult> mcStart({
    required String project,
    List<String> subjects = const [],
    bool hunt = false,
    required String server,
    String? name,
    String? brief,
    String? line,
    String? lineName,
    String? mission,
  }) async {
    final r = McStartResult.fromJson(await _mcPost('/api/mc/start', {
      'project': project,
      'subjects': subjects,
      'hunt': hunt,
      'server': server,
      'name': ?name,
      'brief': ?brief,
      // #650 - this app pastes a first prompt the launch command cannot carry (`firstPrompt`).
      'paste': true,
      'line': ?line,
      'lineName': ?lineName,
      'mission': ?mission,
      // The server may wait on the tracker (1.5 s) and on a peer's create (15 s): the app
      // must not give up first and invite a second start of the same session.
    }, timeout: kMcStartTimeout));
    if (r == null) throw const ApiException(0, malformedMessage);
    return r;
  }

  Future<Map<String, dynamic>> _mcGet(String path, {Map<String, String>? query}) async {
    final res = await _send('GET', path, query: query == null || query.isEmpty ? null : query, alsoAccept: const {409});
    return _mcAnswer(res);
  }

  Future<Map<String, dynamic>> _mcPost(String path, Map<String, Object?> body, {Duration? timeout, String? uiCard}) async {
    final res = await _send('POST', path, body: body, timeout: timeout, alsoAccept: const {400, 409}, uiCard: uiCard);
    return _mcAnswer(res);
  }

  /// A 2xx body as a map; a 409 peer answer as [McPeerException]; any other 409 or a 400
  /// thrown with the server's own reason.
  Map<String, dynamic> _mcAnswer(http.Response res) {
    final body = _decode(res);
    if (res.statusCode == 409 || res.statusCode == 400) {
      final peer = res.statusCode == 409 ? McAuthority.fromPeerAnswer(body) : null;
      if (peer != null) throw McPeerException(peer);
      final m = _asMap(body);
      final why = m['reason'] ?? m['refused'] ?? m['error'];
      throw ApiException(res.statusCode, why is String && why.isNotEmpty ? why : 'refused');
    }
    if (body is! Map<String, dynamic>) throw const ApiException(0, malformedMessage);
    return body;
  }

  /// This machine's Claude login and its saved accounts (`GET /api/claude-account`,
  /// #389). Only for a server that advertises `claude-account`. Throws [ApiException];
  /// a 409 carries the server's reason (an unreadable login file, say).
  Future<ClaudeAccountStatus> claudeAccount() async {
    final res = await _send('GET', '/api/claude-account');
    return ClaudeAccountStatus.fromJson(_asMap(_decode(res)));
  }

  /// Switches THIS machine to the saved account [account] (its label or email); the
  /// server saves the current login first. Returns the status after the switch.
  Future<ClaudeAccountStatus> switchClaudeAccount(String account) async {
    final res = await _send('POST', '/api/claude-account/switch', body: {'account': account});
    return ClaudeAccountStatus.fromJson(_asMap(_asMap(_decode(res))['status']));
  }

  /// Saves this machine's current login, so it can be switched back to later.
  Future<ClaudeAccountStatus> saveClaudeAccount() async {
    final res = await _send('POST', '/api/claude-account/save', body: const <String, dynamic>{});
    return ClaudeAccountStatus.fromJson(_asMap(_asMap(_decode(res))['status']));
  }

  /// Reads this server's runtime defaults (`GET /api/config`).
  ///
  /// Only the [ServerRuntimeConfig] subset is surfaced; auth/cluster/tuning keys
  /// in the response are ignored. The server masks the password as `***`.
  Future<ServerRuntimeConfig> serverConfig() async {
    final res = await _send('GET', '/api/config');
    return ServerRuntimeConfig.fromJson(_asMap(_decode(res)));
  }

  /// Fetches the AI CLI agents this server can launch a session with
  /// (`GET /api/agents`), for the New Session sheet's agent picker.
  ///
  /// Best-effort: any failure (unreachable server, malformed body, an older
  /// server without the endpoint) yields an empty list rather than throwing —
  /// a picker that can't load extra agents must still let "Auto" through, so a
  /// failure here can never block session creation.
  Future<List<AgentInfo>> agents() async {
    try {
      final res = await _send('GET', '/api/agents');
      final list = _asMap(_decode(res))['agents'];
      if (list is! List) return const <AgentInfo>[];
      return list
          .whereType<Map<String, dynamic>>()
          .map(AgentInfo.fromJson)
          .toList(growable: false);
    } catch (_) {
      return const <AgentInfo>[];
    }
  }

  /// Fetches the per-command lens policy (`GET /api/commands`, #131) — which
  /// slash commands write something the chat lens can render, and which are TUI
  /// paint only.
  ///
  /// Best-effort like [agents]: an older server without the endpoint yields an
  /// empty list and the client falls back to its own built-in table, so a slash
  /// command never depends on this call succeeding.
  /// Returns `{commands: [...], quick: [...]}` — the whole catalogue plus the
  /// ordered button row (#188). Both come from one request because they are one
  /// table; fetching them separately would let the two drift within a session.
  ///
  /// `quick` is absent on a server older than #188, and an empty list there is
  /// exactly right: no buttons, everything else unchanged.
  Future<Map<String, List<Map<String, dynamic>>>> commandPolicy() async {
    List<Map<String, dynamic>> rows(Object? v) => v is List
        ? v.whereType<Map<String, dynamic>>().toList(growable: false)
        : const <Map<String, dynamic>>[];
    try {
      final body = _asMap(_decode(await _send('GET', '/api/commands')));
      return {'commands': rows(body['commands']), 'quick': rows(body['quick'])};
    } catch (_) {
      return const {
        'commands': <Map<String, dynamic>>[],
        'quick': <Map<String, dynamic>>[],
      };
    }
  }

  /// Lists the folders offered in the New Session picker
  /// (`GET /api/history/folders`).
  ///
  /// The response is a **flat JSON array of absolute path strings**. This is a
  /// live, per-server filesystem scan performed on every request — never cache
  /// the result client-side. A `Cache-Control: no-store` header is sent so no
  /// intermediary caches it either.
  Future<List<String>> folders() async {
    final res = await _send('GET', '/api/history/folders',
        extraHeaders: const {'Cache-Control': 'no-store'});
    final body = _decode(res);
    if (body is! List) {
      throw const ApiException(0, 'Malformed folders response');
    }
    return body.map((e) => e.toString()).toList(growable: false);
  }

  /// Reads the structured attention record for [sessionId]
  /// (`GET /api/sessions/:id/attention`).
  Future<AttentionInfo> attention(String sessionId) async {
    final res = await _send('GET', '/api/sessions/$sessionId/attention');
    return AttentionInfo.fromJson(_asMap(_decode(res)));
  }

  /// Clears a session's attention across every device (issue #24): the server
  /// flips the recorded attention to cleared, fans out an FCM 'clear' so phones
  /// dismiss their OS notification, and broadcasts a 'clear' notify frame so
  /// other in-app viewers drop the chip. Called when the session is opened/viewed
  /// or its chip is dismissed. Idempotent server-side.
  Future<void> clearAttention(String sessionId) async {
    await _send('POST', '/api/sessions/$sessionId/attention/clear', body: {});
  }

  /// Hands an AskUserQuestion answer to the server to TYPE (`POST /api/sessions/:id/answer`,
  /// #271): [frames] are `{keys, delayMs}` in order, and the server writes each one and
  /// waits its delay before the next, so an app pause or a socket reattach mid-answer can
  /// no longer cut the sequence short.
  ///
  /// Returns how long the typing takes in ms once the server accepted it, or null when
  /// the server is too old for the route (a bare 404; the route's own 404 names the
  /// session in a JSON `error` and throws like every other failure). A null is the one
  /// answer that lets the caller fall back to typing over its socket: any other failure
  /// may already have reached the server, and typing it a second time would put the keys
  /// into the selector twice.
  ///
  /// [expect] (#1026) names the question this answers (its `toolUseId`): the server types only
  /// while that one is on screen, and answers 409 with why when it is not.
  Future<int?> postAnswer(String sessionId, List<Map<String, Object>> frames, {String? expect}) async {
    final res = await _send('POST', '/api/sessions/$sessionId/answer',
        body: {'frames': frames, if (expect != null) 'expect': {'toolUseId': expect}},
        alsoAccept: const {404});
    if (res.statusCode == 404) {
      Object? body;
      try {
        body = jsonDecode(res.body);
      } catch (_) {/* a bare 404 page: the route does not exist */}
      if (body is Map && body['error'] != null) {
        throw ApiException(404, body['error'].toString());
      }
      return null;
    }
    final ms = _asMap(_decode(res))['ms'];
    return ms is int ? ms : 0;
  }

  /// #608: sends a batch of screen visits and notification opens (`POST /api/usage/ui-events`,
  /// shape in [UiEvents]). True when the server took it, null when the server is too old for
  /// the route (a bare 404), false on any other answer; a transport failure throws.
  Future<bool?> postUiEvents(Map<String, Object?> body) async {
    final res = await _send('POST', '/api/usage/ui-events', body: body, alsoAccept: const {400, 404});
    if (res.statusCode == 404) return null;
    return res.statusCode == 200;
  }

  /// Reads the per-session push level (`GET /api/sessions/:id/notify-level`),
  /// one of `off` / `important` / `finished` / `all`.
  Future<String> notifyLevel(String sessionId) async {
    final res = await _send('GET', '/api/sessions/$sessionId/notify-level');
    return (_asMap(_decode(res))['level'] ?? 'important').toString();
  }

  /// Sets the per-session push level (`PATCH /api/sessions/:id/notify-level`).
  Future<void> setNotifyLevel(String sessionId, String level) async {
    await _send('PATCH', '/api/sessions/$sessionId/notify-level',
        body: {'level': level});
  }

  /// #699: this server's quiet hours (`GET /api/quiet-hours`).
  Future<QuietHours> quietHours() async =>
      QuietHours.fromJson(_asMap(_decode(await _send('GET', '/api/quiet-hours'))));

  /// #699: saves this server's quiet hours (`PUT /api/quiet-hours`); every server keeps its own.
  Future<QuietHours> setQuietHours(QuietHours q) async => QuietHours.fromJson(_asMap(_decode(
      await _send('PUT', '/api/quiet-hours', body: {'enabled': q.enabled, 'nights': q.nights, 'holyDays': q.holyDays}))));

  /// #868: mutes everything on this server until [muteUntil] (epoch ms), or unmutes (null). Sent
  /// alone, so it never overwrites the server's quiet hours. An older server answers 400.
  Future<QuietHours> setMute(int? muteUntil) async => QuietHours.fromJson(_asMap(
      _decode(await _send('PUT', '/api/quiet-hours', body: {'muteUntil': muteUntil}))));

  /// #699: one session ignores quiet hours (`PATCH /api/sessions/:id/ignore-quiet-hours`).
  Future<void> setIgnoreQuietHours(String sessionId, bool ignore) async {
    await _send('PATCH', '/api/sessions/$sessionId/ignore-quiet-hours', body: {'ignore': ignore});
  }

  /// Turns the 5-hour auto-resume off (or back on) for one session
  /// (`PATCH /api/sessions/:id/auto-resume`, issue #137).
  ///
  /// Server-side state, like the notify level above and for the same reason: it
  /// is a property OF THE SESSION, so every device reads one truth rather than
  /// each keeping a local flag. The result rides back on the next session poll
  /// as `usageLimit.enabled` — this client stores nothing.
  ///
  /// A server too old for the route 404s; the caller only offers the control when
  /// the session actually carries a `usageLimit`, which such a server never sends.
  Future<void> setAutoResume(String sessionId, bool enabled) async {
    await _send('PATCH', '/api/sessions/$sessionId/auto-resume',
        body: {'enabled': enabled});
  }

  /// Edits [sessionId]'s dashboard brief (`PATCH /api/sessions/:id/brief`, #298):
  /// [pinned] replaces the WHOLE list of person-pinned work items, [optOut] stops
  /// or resumes reporting, [hidden] hides it from the dashboard (#314), [clearWait]
  /// clears a wrong reported wait (#320). A null
  /// argument is left out of the request, so it is left unchanged. Returns the
  /// brief the server rebuilt.
  Future<SessionBrief?> patchBrief(String sessionId,
      {List<Map<String, dynamic>>? pinned,
      bool? optOut,
      bool? hidden,
      bool clearWait = false}) async {
    final res = await _send('PATCH', '/api/sessions/$sessionId/brief', body: {
      'pinned': ?pinned,
      'optOut': ?optOut,
      'hidden': ?hidden,
      if (clearWait) 'clearWait': true,
    });
    return SessionBrief.fromJson(_asMap(_decode(res))['brief']);
  }

  /// Starts handing [sessionId] off to a fresh session (`POST /api/sessions/:id/handoff`,
  /// #340). The server answers 409 `{error}` when the session is not a candidate or a
  /// run is already going; that text is the [ApiException] message. The run itself
  /// rides back on the next session poll as `handoff.run`.
  Future<void> startHandoff(String sessionId) async {
    await _send('POST', '/api/sessions/$sessionId/handoff', body: const <String, dynamic>{});
  }

  /// Cancels [sessionId]'s run before the old session is closed, or dismisses one that
  /// ended (`DELETE /api/sessions/:id/handoff`, #340). Either way the run is cleared.
  /// 409 once the old session is closing; 404 when there is no run.
  Future<void> cancelHandoff(String sessionId) async {
    await _send('DELETE', '/api/sessions/$sessionId/handoff');
  }

  /// Sessions on THIS server that ended in the last day, newest first
  /// (`GET /api/dashboard/closed`, #298). A server too old for the route 404s,
  /// which throws like any other failure; the caller treats that as "none".
  Future<List<ClosedSession>> dashboardClosed() async {
    final res = await _send('GET', '/api/dashboard/closed');
    final list = _asMap(_decode(res))['closed'];
    return list is List
        ? list
            .map((j) => ClosedSession.fromJson(server, j))
            .whereType<ClosedSession>()
            .toList(growable: false)
        : const <ClosedSession>[];
  }

  /// Sets or clears [sessionId]'s pin (`PATCH /api/sessions/:id/favorite`,
  /// issue #60).
  ///
  /// [rank] is only ever sent for an explicit reorder (this client has none —
  /// it's a web-only affordance today). Omit it to pin: the OWNING server then
  /// assigns a monotonic (negated) wall-clock rank itself (`nextFavoriteRank` there), so
  /// no client ever has to guess a position from the partial set of peers it
  /// can currently see. The `rank` key is omitted from the request entirely
  /// when null — sending it as JSON `null` fails the server's validation
  /// (`rank !== undefined` — a bare `{favorite:true}` is what "just assign
  /// one" means on the wire).
  ///
  /// This is the ONLY write path for a favorite — there is no local list to
  /// keep in sync. Call only after confirming the owning server advertises
  /// the `favorites-sync` capability (`ServerInfo.has`); an older server
  /// without the route 404s, so never fire this blind.
  Future<void> setFavorite(String sessionId, bool favorite, {int? rank}) async {
    final body = favorite
        ? (rank == null ? {'favorite': true} : {'favorite': true, 'rank': rank})
        : {'favorite': false};
    await _send('PATCH', '/api/sessions/$sessionId/favorite', body: body);
  }

  /// Registers this device's FCM [fcmToken] with the server
  /// (`POST /api/push/devices`) so it receives content-free wake-up pushes.
  Future<void> registerDevice(
    String fcmToken, {
    String deviceName = 'S25',
    String platform = 'android',
  }) async {
    await _send('POST', '/api/push/devices', body: {
      'fcmToken': fcmToken,
      'deviceName': deviceName,
      'platform': platform,
    });
  }

  /// #814 - asks for the signed Claude-logins link (`POST
  /// /api/claude-account/relogin/link`, #797) and returns until when the renewal it is
  /// for waits (null: not said). The token is dropped: the link works only on the PC it
  /// is opened on. A server without the route answers 404, nothing waiting 409. The
  /// server may ask its peers first, so the deadline is longer than the default.
  Future<DateTime?> claudeReloginWaitingUntil() async {
    final res = await _send('POST', '/api/claude-account/relogin/link',
        body: const <String, Object?>{}, timeout: const Duration(seconds: 30));
    final at = _asMap(_decode(res))['expiresAt'];
    return at is num ? DateTime.fromMillisecondsSinceEpoch(at.toInt()) : null;
  }

  /// Creates a new session (`POST /api/sessions`).
  ///
  /// The create endpoint returns only `{id, name}`, so the returned [Session] is
  /// partially populated: [Session.cwd] echoes the requested [cwd] (or empty),
  /// [Session.status] defaults to `idle` and [Session.notifyLevel] to
  /// `important`. Call [listSessions] to get the fully-resolved record.
  ///
  /// [agent] selects the AI CLI provider (`claude`/`codex`/…) to launch;
  /// omit it to let the server infer from [autoCommand]. Sent only when
  /// non-null, so older servers without agent support never see the field.
  ///
  /// #595 - [favorite] pins the new session to the favorites: a path where a PERSON
  /// starts a session passes it; an agent's call never does. It is sent only when true,
  /// and the server pins through [setFavorite]'s own write path. A server that does not
  /// know the field answers no `favorite`, so the pin is then asked for here, once, and
  /// a refusal (an older server still) leaves the session created and not pinned.
  Future<Session> createSession({
    String? name,
    String? cwd,
    String? autoCommand,
    String? agent,
    bool favorite = false,
    String? parentId,
  }) async =>
      (await createSessionWithPrompt(
        name: name,
        cwd: cwd,
        autoCommand: autoCommand,
        agent: agent,
        favorite: favorite,
        parentId: parentId,
      ))
          .session;

  /// [createSession] with a #659 [firstPrompt]: the server holds it and types it into the
  /// new session once its agent is ready. [firstPromptHeld] is true only when the server
  /// answered that it holds it (`firstPrompt: 'queued'`); an older server ignores the
  /// field and answers nothing, and the caller then hands the prompt to the person (#650).
  Future<({Session session, bool firstPromptHeld})> createSessionWithPrompt({
    String? name,
    String? cwd,
    String? autoCommand,
    String? agent,
    bool favorite = false,
    String? parentId,
    String? firstPrompt,
  }) async {
    final params = <String, Object>{};
    if (name != null) params['name'] = name;
    if (cwd != null) params['cwd'] = cwd;
    if (autoCommand != null) params['autoCommand'] = autoCommand;
    if (agent != null) params['agent'] = agent;
    if (favorite) params['favorite'] = true;
    // #603 - a session started as part of a mission is a child of its main session (the server's #374 parentId).
    if (parentId != null) params['parentId'] = parentId;
    if (firstPrompt != null && firstPrompt.trim().isNotEmpty) params['firstPrompt'] = firstPrompt;
    final res = await _send('POST', '/api/sessions', body: params);
    final j = _asMap(_decode(res));
    final id = (j['id'] ?? '').toString();
    var pinned = j['favorite'] == true;
    final rank = j['favoriteRank'];
    if (favorite && j['favorite'] == null && id.isNotEmpty) {
      try {
        await setFavorite(id, true);
        pinned = true;
      } catch (_) {
        // The session exists; an unpinned one is better than a failed create.
      }
    }
    // The server resolves the agent it actually recorded — the explicit pick, else
    // inferred from the command — and that is what [listSessions] will report. An
    // older server echoes only an explicit pick, so fall back to the request.
    final served = j['agent'];
    final session = Session(
      id: (j['id'] ?? '').toString(),
      name: (j['name'] ?? name ?? '').toString(),
      cwd: cwd ?? '',
      status: 'idle',
      claudeSessionId: null,
      lastActivity: DateTime.now().millisecondsSinceEpoch,
      notifyLevel: 'important',
      autoCommand: autoCommand ?? '',
      server: server,
      // The server's answer wins. Taking the REQUEST instead left this null for
      // every session created with the picker on Auto, and the screen opened from
      // this object keeps it — so the Chat lens stayed shut until a re-select
      // replaced it with the list's copy (#119).
      agent: served is String && served.isNotEmpty ? served : agent,
      // #147 — the SAME trap as `agent` one line up, found in review of #150.
      // This object is what SessionScreen opens with, and the sessions stream is
      // broadcast with no replay, so it stands until the next poll — a booting
      // agent sends no notify frame to cut that short. Defaulting to `true` here
      // left the submit gate open for the whole boot window on a freshly created
      // session, which is precisely the flow that was reported.
      agentReady: j['agentReady'] != false,
      // #595 - what the server recorded, so the group shows it before the next poll.
      favorite: pinned,
      favoriteRank: pinned ? (rank is int ? rank : -DateTime.now().millisecondsSinceEpoch) : null,
    );
    return (session: session, firstPromptHeld: params.containsKey('firstPrompt') && j['firstPrompt'] == 'queued');
  }

  /// Renames a session (`PATCH /api/sessions/:id`).
  Future<void> renameSession(String sessionId, String name) async {
    await _send('PATCH', '/api/sessions/$sessionId', body: {'name': name});
  }

  /// #558 - moves [sessionId] under [parentId], or to the top level when it is
  /// null (`PATCH /api/sessions/:id/parent`). Sent to the server that OWNS the
  /// session. A loop, an unknown parent or the session itself is refused (409/404),
  /// thrown as an [ApiException] carrying the server's reason.
  Future<void> setSessionParent(String sessionId, String? parentId) async {
    await _send('PATCH', '/api/sessions/$sessionId/parent', body: {'parentId': parentId});
  }

  /// #558 - hands every child of [fromId] to [toId] (null = top level)
  /// (`POST /api/sessions/:id/children/move`). The children may live on any
  /// server: this one forwards each move to the child's own. Some may move and
  /// some not (207, or one refusal's status), so the answer is read, not thrown.
  /// A longer deadline than the default: the server waits on each peer (8 s at most,
  /// in parallel), and a timeout here would read as a failure of moves that landed.
  Future<ChildrenMoveResult> moveChildren(String fromId, String? toId) async {
    final res = await _send('POST', '/api/sessions/$fromId/children/move',
        body: {'to': toId}, alsoAccept: const {400, 404, 409, 502}, timeout: const Duration(seconds: 30));
    final j = jsonDecode(res.body);
    if (j is! Map<String, dynamic> || j['moved'] is! List) {
      throw ApiException(res.statusCode, j is Map && j['error'] is String ? j['error'] as String : 'HTTP ${res.statusCode}');
    }
    final failed = (j['failed'] as List? ?? const []).whereType<Map>().toList();
    return ChildrenMoveResult(
      moved: (j['moved'] as List).length,
      failed: failed.length,
      firstError: failed.isEmpty ? null : failed.first['error']?.toString(),
      unreachable: (j['unreachable'] as List? ?? const []).map((e) => e.toString()).toList(),
    );
  }

  /// Persists a new session display order on the server
  /// (`POST /api/sessions/order`).
  ///
  /// [orderedIds] is the full session-id list in the desired order. The server
  /// caps it at 1000 ids of ≤64 chars each; violations surface as an
  /// [ApiException] with status `400`.
  Future<void> reorderSessions(List<String> orderedIds) async {
    await _send('POST', '/api/sessions/order', body: {'orderedIds': orderedIds});
  }

  /// Kills a session (`DELETE /api/sessions/:id`).
  Future<void> killSession(String sessionId) async {
    await _send('DELETE', '/api/sessions/$sessionId');
  }

  /// Fetches a ranged slice of sanitized scrollback
  /// (`GET /api/sessions/:id/scrollback`).
  Future<ScrollbackChunk> scrollback(
    String sessionId, {
    int? offset,
    int? limit,
  }) async {
    final q = <String, String>{
      if (offset != null) 'offset': '$offset',
      if (limit != null) 'limit': '$limit',
    };
    final res = await _send('GET', '/api/sessions/$sessionId/scrollback',
        query: q.isEmpty ? null : q);
    return ScrollbackChunk.fromJson(_asMap(_decode(res)));
  }

  /// Fetches one backward-paginated page of a session's structured transcript
  /// (`GET /api/sessions/:id/transcript`).
  ///
  /// Turns come back newest-last. Omit [before] for the newest page (the last
  /// [limit] turns; default 50, server-capped at 200); pass the previous page's
  /// [TranscriptPage.cursor] as [before] to fetch the *older* page. Stop when
  /// the returned cursor is `null`.
  ///
  /// Throws [ApiException] with status `404` when the session has no transcript
  /// (a shell/terminal-only session), or `400` for a bad cursor/limit.
  Future<TranscriptPage> transcript(
    String sessionId, {
    String? before,
    int? limit,
  }) async {
    final q = <String, String>{};
    if (before != null) q['before'] = before;
    if (limit != null) q['limit'] = '$limit';
    final res = await _send('GET', '/api/sessions/$sessionId/transcript',
        query: q.isEmpty ? null : q);
    return TranscriptPage.fromJson(_asMap(_decode(res)));
  }

  /// Fetches a session's recap (`GET /api/sessions/:id/recap`) — the answer to
  /// *"where was I in this one?"*: the last prompt the USER typed, the agent's
  /// latest word, the task it is on, and the work done since.
  ///
  /// Every judgement is the server's (`lib/recap.js`) — in particular *which*
  /// `role:user` turn was actually typed by a human, which is emphatically not
  /// "the newest one": slash commands, task-notifications and teammate messages
  /// all arrive as user turns. This client must not second-guess it.
  ///
  /// Never 404s for a live session: one with no transcript still returns
  /// name/cwd/status with null prompt/reply. A `404` means the session id is
  /// unknown; older servers (< 1.57.0) also 404 the route itself.
  ///
  /// [full] (#571) asks for the reply's whole text too (`reply.full`, markdown as written) - what
  /// Mission Control's card sheet shows; a server older than 1.138.0 ignores it and sends the
  /// condensed reminder only, which the caller reads as "no whole text".
  Future<SessionRecap> recap(String sessionId, {bool full = false}) async {
    final res = await _send('GET', '/api/sessions/$sessionId/recap', query: full ? const {'full': '1'} : null);
    return SessionRecap.fromJson(_asMap(_decode(res)));
  }

  /// Fetches the agent's last answer reduced to a speakable utterance
  /// (`GET /api/sessions/:id/speech`, #70).
  ///
  /// The SERVER decides what is worth saying — it strips code blocks, tables,
  /// URLs and tool plumbing from the newest assistant prose turn. This client
  /// must not second-guess that: an **empty** string is the normal answer for
  /// "the last turns were tool calls or pure code" and means *stay silent*,
  /// never fall back to raw transcript text.
  ///
  /// Throws [ApiException] with status `404` when the session has no transcript
  /// (a shell-only session), or when the server predates 1.42.0.
  Future<String> speech(String sessionId) async {
    final res = await _send('GET', '/api/sessions/$sessionId/speech');
    final m = _asMap(_decode(res));
    final t = m['text'];
    return t is String ? t : '';
  }

  /// Fetches one backward-paginated page of a *subagent's* transcript from
  /// `GET /api/sessions/:id/subagent/:toolUseId`.
  ///
  /// [toolUseId] is the id of the `Task` tool_use that spawned the subagent (from
  /// a [ToolUse.subagent] stub). Same pagination contract as [transcript]: turns
  /// newest-last, omit [before] for the newest page, pass the previous page's
  /// cursor to page older. Throws [ApiException] `404` when that tool_use has no
  /// subagent trace, or `400` for a bad cursor/limit.
  Future<SubagentPage> subagent(
    String sessionId,
    String toolUseId, {
    String? before,
    int? limit,
  }) async {
    final q = <String, String>{};
    if (before != null) q['before'] = before;
    if (limit != null) q['limit'] = '$limit';
    final res = await _send(
        'GET', '/api/sessions/$sessionId/subagent/${Uri.encodeComponent(toolUseId)}',
        query: q.isEmpty ? null : q);
    return SubagentPage.fromJson(_asMap(_decode(res)));
  }

  /// Fetches the session's pending interactive question (Claude's
  /// AskUserQuestion) from `GET /api/sessions/:id/pending-question`, or `null`
  /// when nothing is pending. A `404` (no transcript) is treated as "none"
  /// rather than an error — a plain shell session simply never has one.
  Future<PendingQuestion?> pendingQuestion(String sessionId) async {
    try {
      final res =
          await _send('GET', '/api/sessions/$sessionId/pending-question');
      return PendingQuestion.fromJson(_asMap(_decode(res)));
    } on ApiException catch (e) {
      if (e.status == 404) return null;
      rethrow;
    }
  }

  /// Uploads raw image [bytes] to `POST /api/clipboard-image` and returns the
  /// exact string to feed into the session's terminal.
  ///
  /// The server saves the image to its own disk and returns an absolute
  /// server-side file path; Claude Code detects an absolute image path pasted
  /// into the PTY and reads the file directly. The returned string is that path
  /// wrapped in bracketed-paste markers (`ESC[200~ … ESC[201~`), ready to hand
  /// straight to [TerminalConnection.sendInput] — exactly what the web UI sends.
  ///
  /// The endpoint expects **raw bytes** (not base64/JSON) with an `image/*`
  /// [mime]; a non-image [mime] is rejected before the request. [sessionId] is
  /// accepted for API symmetry but is unused — the endpoint is server-global and
  /// this client is already bound to the correct server.
  Future<String> uploadClipboardImage(
    String sessionId,
    List<int> bytes, {
    String mime = 'image/png',
  }) async {
    if (!mime.startsWith('image/')) {
      throw ApiException(0, 'mime must be an image type, got "$mime"');
    }
    final uri = Uri.parse('${server.baseUrl}/api/clipboard-image');
    try {
      final res = await _http
          .post(
            uri,
            headers: {
              'Authorization': 'Bearer ${server.bearerToken}',
              'Content-Type': mime,
            },
            body: bytes,
          )
          .timeout(_uploadTimeout);
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw ApiException(res.statusCode, _errorMessage(res));
      }
      final j = _asMap(_decode(res));
      final path = (j['path'] ?? '').toString();
      if (j['ok'] != true || path.isEmpty) {
        throw const ApiException(0, 'Image upload failed');
      }
      return '\x1b[200~$path\x1b[201~';
    } on ApiException {
      rethrow;
    } on TimeoutException {
      throw const ApiException(0, timedOutMessage);
    } catch (_) {
      throw const ApiException(0, 'Server unreachable');
    }
  }

  /// The largest body `POST /api/upload-file` will accept.
  ///
  /// The SERVER owns this number (`express.raw({ limit: '50mb' })` in
  /// `server.js`); this is a copy so the client can refuse a file before
  /// spending minutes of a phone's data earning a 413. The drift guard lives in
  /// `test/mobile_file_attach_test.dart` ("the limit tracks the SERVER") — it
  /// reads server.js's own line and goes red if the two ever disagree.
  static const int uploadLimitBytes = 50 * 1024 * 1024;

  /// Uploads an arbitrary DROPPED file (#90) and returns its path on the
  /// SERVER's disk.
  ///
  /// Unlike [uploadClipboardImage] this takes any content type, because a drop
  /// is whatever the user grabbed in Explorer. The bytes have to travel for the
  /// same reason: the agent runs on the server, so the dropping device's own path
  /// would name a file the agent cannot open on a remote cluster session.
  ///
  /// Returns the bare path (no bracketed-paste wrapper) — the caller stages it as
  /// an attachment and the existing submit path adds the wrapper, so there is
  /// still exactly one place that decides how an attachment reaches the PTY.
  Future<String> uploadDroppedFile(List<int> bytes, {required String filename}) async {
    final uri = Uri.parse('${server.baseUrl}/api/upload-file');
    try {
      final res = await _http
          .post(
            uri,
            headers: {
              'Authorization': 'Bearer ${server.bearerToken}',
              'Content-Type': 'application/octet-stream',
              // Sanitised server-side — it is joined onto a path there.
              'X-Filename': headerSafeFilename(filename),
              if (filenameNeedsEncoding(filename)) encodedFilenameHeader: '1',
            },
            body: bytes,
          )
          .timeout(uploadTimeoutFor(bytes.length));
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw ApiException(res.statusCode, _errorMessage(res));
      }
      final j = _asMap(_decode(res));
      final path = (j['path'] ?? '').toString();
      if (j['ok'] != true || path.isEmpty) {
        throw const ApiException(0, 'File upload failed');
      }
      return path;
    } on ApiException {
      rethrow;
    } on TimeoutException {
      throw const ApiException(0, timedOutMessage);
    } catch (_) {
      throw const ApiException(0, 'Server unreachable');
    }
  }

  // --- WebSocket ----------------------------------------------------------

  /// A broadcast stream of `/ws/notify` events for this server.
  ///
  /// The socket is opened when the stream gains its first listener and closed
  /// when the last listener cancels. While listened, it auto-reconnects with
  /// exponential backoff (1s → 30s, reset on a successful connect).
  Stream<NotifyEvent> notifyStream() => _NotifyConnection(server).stream;

  /// Opens a live terminal WebSocket (`/ws/:id`) for [sessionId]. The caller
  /// owns the returned [TerminalConnection] and must [TerminalConnection.close]
  /// it when done.
  ///
  /// Pass [cols]/[rows] — the size the view is ALREADY laid out at — so the PTY
  /// learns this client's size in the connect handshake (#59). A PTY has one
  /// size shared by every viewer, so a connection that never states its own
  /// inherits whatever the last viewer set: a phone attaching to a session a
  /// desktop is watching then renders desktop-width output, torn, until some
  /// unrelated relayout happens to fire a resize.
  TerminalConnection openTerminal(String sessionId, {int? cols, int? rows}) =>
      TerminalConnection(server, sessionId,
          cols: cols,
          rows: rows,
          // #608: this socket lives on the session screen; no card, so the server counts what is
          // typed on it as an answer only when the session was waiting on one.
          ui: uiHeaderValue(screen: 'session', device: UiEvents.instance.device));

  /// Closes the underlying HTTP client. Call when this client is discarded.
  void close() => _http.close();

  // --- internals ----------------------------------------------------------

  Future<http.Response> _send(
    String method,
    String path, {
    Object? body,
    Map<String, String>? query,
    Map<String, String>? extraHeaders,
    Duration? timeout,
    Set<int> alsoAccept = const {},
    String? uiCard,
  }) async {
    // Per-call deadline, defaulting to the shared one. [alsoAccept]: error statuses
    // whose body is an answer the caller reads, not a failure.
    final deadline = timeout ?? _timeout;
    var uri = Uri.parse('${server.baseUrl}$path');
    if (query != null) uri = uri.replace(queryParameters: query);
    final headers = <String, String>{
      'Authorization': 'Bearer ${server.bearerToken}',
      if (body != null) 'Content-Type': 'application/json',
      // #608: the screen on view and the device (names only; the server logs it on answers).
      'X-WT-UI': UiEvents.instance.headerValue(card: uiCard),
      ...?extraHeaders,
    };
    final payload = body == null ? null : jsonEncode(body);
    try {
      final http.Response res;
      switch (method) {
        case 'GET':
          res = await _http.get(uri, headers: headers).timeout(deadline);
        case 'POST':
          res = await _http
              .post(uri, headers: headers, body: payload)
              .timeout(deadline);
        case 'PUT':
          res = await _http
              .put(uri, headers: headers, body: payload)
              .timeout(deadline);
        case 'PATCH':
          res = await _http
              .patch(uri, headers: headers, body: payload)
              .timeout(deadline);
        case 'DELETE':
          res = await _http
              .delete(uri, headers: headers, body: payload)
              .timeout(deadline);
        default:
          throw ApiException(0, 'Unsupported method $method');
      }
      if ((res.statusCode < 200 || res.statusCode >= 300) && !alsoAccept.contains(res.statusCode)) {
        throw ApiException(res.statusCode, _errorMessage(res));
      }
      return res;
    } on ApiException {
      rethrow;
    } on TimeoutException {
      throw const ApiException(0, timedOutMessage);
    } catch (_) {
      throw const ApiException(0, 'Server unreachable');
    }
  }

  /// Decodes a JSON response body, or throws a typed parse error.
  static dynamic _decode(http.Response res) {
    if (res.body.isEmpty) return const <String, dynamic>{};
    try {
      return jsonDecode(res.body);
    } catch (_) {
      throw const ApiException(0, malformedMessage);
    }
  }

  static Map<String, dynamic> _asMap(dynamic v) =>
      v is Map<String, dynamic> ? v : const <String, dynamic>{};

  /// Maps a non-2xx response to a friendly message: the body's `error` field
  /// when present, otherwise a code-based fallback.
  static String _errorMessage(http.Response res) {
    try {
      final j = jsonDecode(res.body);
      if (j is Map && j['error'] != null) return j['error'].toString();
    } catch (_) {/* fall through */}
    switch (res.statusCode) {
      case 401:
        return 'Wrong username or password';
      case 404:
        return 'Not found';
      case 429:
        return 'Too many attempts';
      default:
        return res.statusCode >= 500
            ? 'Server error (${res.statusCode})'
            : 'Request failed (${res.statusCode})';
    }
  }
}

/// Minimal transport abstraction behind [TerminalConnection], so its
/// reconnect / heartbeat / input-buffer logic can be unit-tested with a fake
/// socket. The default implementation wraps a [WebSocketChannel].
abstract class TerminalSocket {
  /// Completes when the socket is connected, or throws if the connect fails.
  Future<void> get ready;

  /// Inbound frames from the server (each `String` or `List<int>`).
  Stream<dynamic> get stream;

  /// Sends a frame to the server (a `String` of keystrokes or a JSON control
  /// frame).
  void add(Object data);

  /// Closes the socket.
  Future<void> close();
}

/// Creates a [TerminalSocket] for a `/ws/:id` URI.
typedef TerminalSocketFactory = TerminalSocket Function(Uri uri);

TerminalSocket _defaultTerminalSocketFactory(Uri uri) =>
    _WebSocketTerminalSocket(WebSocketChannel.connect(uri));

class _WebSocketTerminalSocket implements TerminalSocket {
  _WebSocketTerminalSocket(this._ch);
  final WebSocketChannel _ch;

  @override
  Future<void> get ready => _ch.ready;

  @override
  Stream<dynamic> get stream => _ch.stream;

  @override
  void add(Object data) => _ch.sink.add(data);

  @override
  Future<void> close() async {
    try {
      await _ch.sink.close();
    } catch (_) {/* ignore */}
  }
}

/// Why a write was dropped — see [TerminalConnection.inputDropped].
///
/// TWO values, not three, because two of the three origins mean the same thing to
/// the person who typed: their write was over the app cap, and whether the server
/// said so (#193) or this client said it first (#204) changes nothing they can act
/// on. What must not be folded in is the third.
enum InputDropReason {
  /// Over the app cap (`WS_INPUT_MAX` / [TerminalConnection._inputBufferHardCap]).
  /// Actionable: send it in smaller pieces.
  tooLarge,

  /// A perfectly LEGAL write, given up because a sustained outage overflowed the
  /// buffer holding it. Nothing about its size was wrong, so "too large" is not
  /// merely imprecise here — it is untrue, and a notice that is confidently wrong
  /// costs you the occasions when it was telling the truth.
  bufferFull,
}

/// One drop: how much was lost, and why.
///
/// A record rather than a class because it is a value with no behaviour, and
/// because the alternative — keeping `Stream<int>` and inferring the reason at the
/// listener — is exactly the guessing this type exists to remove.
typedef InputDrop = ({int length, InputDropReason reason});

/// A live, self-healing connection to one session's `/ws/:id` terminal socket.
///
/// Server text/binary frames are surfaced as UTF-8 strings on [output].
/// The connection maintains itself: it heartbeats every 25s, and on an
/// unexpected drop it auto-reconnects with 0.5s→1s→2s→4s backoff (reset on
/// success), replaying the last `mode`/`resize` and flushing any input typed
/// while offline.
///
/// **[connected] semantics (important for the UI):** `true` is emitted on a
/// successful (re)connect; `false` is emitted only after a reconnect *attempt*
/// has failed — a brief blip that reconnects immediately never emits `false`,
/// so the UI won't flicker. The UI should *still* debounce ~3–4s before showing
/// any "reconnecting" banner.
///
/// **[reconnected]** fires once per successful reconnect (never on the first
/// connect), emitted *before* the replayed scrollback lands on [output]. The UI
/// must clear its terminal buffer on this event, otherwise the server's
/// on-attach scrollback replay duplicates history.
///
/// **[sessionTaken]** becomes `true` if the server reports the session was
/// opened elsewhere. That is a terminal state: `connected == false` is emitted
/// immediately, the heartbeat stops and auto-reconnect is disabled (so the app
/// isn't kicked in a loop). The UI shows an "opened elsewhere — Retake" prompt
/// and, to retake, [close]s and re-opens the connection.
class TerminalConnection {
  final ServerConfig _server;
  final String _sessionId;
  final String _browserId = _randomId();
  final String? _ui;
  final TerminalSocketFactory _socketFactory;
  final List<Duration> _backoff;
  final Duration _heartbeatInterval;

  final StreamController<String> _output = StreamController<String>.broadcast();
  final StreamController<bool> _connected = StreamController<bool>.broadcast();
  final StreamController<void> _reconnected =
      StreamController<void>.broadcast();
  // #193 — TWO origins report on this stream. (1) The server's per-frame WS input cap
  // (server.js `WS_INPUT_MAX`, 256KB since #201 — it was 64KB when this was written)
  // used to refuse an oversized write with a server-side
  // log only; nothing told the client, so a dropped paste or long typed line looked
  // exactly like the agent silently ignoring the user. The server now echoes a bare
  // `{"inputDropped":true,"bytes":N}` frame back on THIS socket (the same `sessionTaken`
  // convention: only the socket that produced the oversized write is attached to it, so
  // no session id is needed on the wire). (2) [_bufferInput]'s own hard ceiling below,
  // for the same reason: a write this client itself had to give up on must never vanish
  // without a trace either.
  final StreamController<InputDrop> _inputDropped =
      StreamController<InputDrop>.broadcast();

  static const int _inputBufferCap = 8192; // bound on ORDINARY accumulated offline input (bytes)
  // Offline input is buffered as WHOLE writes, never split. A single sendInput — e.g. a
  // long compose submit made in the reconnect window after the app foregrounds — is
  // flushed intact or not at all: truncating it mid-content used to hand a half-prompt to
  // the agent (#63, "long prompt cut, tail missing"). The cap bounds ORDINARY ACCUMULATION
  // during a sustained outage (arrow keys, individual keystrokes) by evicting the OLDEST
  // whole writes; a write that exceeds the cap ALL BY ITSELF (a big paste) is never one of
  // those evictable writes — see [_bufferInput] for why exempting it is not the same as
  // leaving the buffer unbounded.
  final List<String> _inputWrites = <String>[];
  int _inputBufferLen = 0; // TOTAL bytes across every buffered write, oversized included
  // #193 review — a SEPARATE running sum, deliberately not reused from `_inputBufferLen`.
  // Once one write over `_inputBufferCap` is exempt and sitting in the buffer, TOTAL
  // length can never fall back under the ordinary cap on its own — so comparing stage
  // 1's eviction against `_inputBufferLen` made it run on EVERY call while an oversized
  // write was present, evicting every ordinary write the instant it arrived, silently.
  // (Reported in review, reproduced: paste, then a follow-up prompt, then `ls\r` —
  // buffer ends up holding only the paste, everything typed after it gone with nothing
  // to show for it.) This tracks only the writes that fit within `_inputBufferCap` on
  // their own, so the ordinary bound and the hard-ceiling bound are independent
  // quantities, and a paste can coexist with ordinary keystrokes typed around it.
  int _ordinaryBufferLen = 0;

  // #193 review — a real ceiling, chosen and stated rather than removed. Exempting an
  // oversized write from `_inputBufferCap` above must not mean the buffer can grow
  // without limit: twelve 20KB pastes queued in one outage (240,000 bytes, every one
  // over the ordinary cap on its own) would otherwise sit in memory forever. 256KB is
  // comfortably above six pastes the size #193's own probe measured against a real
  // Claude TUI (41,899 chars, ~41KB) — generous enough that one or two large pastes
  // queued during a real network blip never come near it — while still being a REAL
  // bound rather than none at all. Past it, [_bufferInput] falls back to plain
  // oldest-first eviction with NO size exemption, and reports each loss on
  // [inputDropped] so it is visible rather than silent — the whole buffer can still lose
  // data under sustained abuse, but never without a trace.
  //
  // #201 — THIS NUMBER IS HALF OF A PAIR. Its other half is `WS_INPUT_MAX` in
  // `server.js`, and together they encode one invariant:
  //
  //   NOTHING THIS BUFFER CAN HOLD WITHIN ITS CEILING MAY BE REFUSED AT THE WIRE.
  //
  // The server's per-frame cap used to be 65536 — an inherited default from commit
  // a96e7ba (2026-03-23), never measured, and the tightest limit on the whole path.
  // That left a seam: a 90KB paste typed while the socket was down was ACCEPTED here,
  // spent eviction pressure on the other queued writes, survived to reconnect, and was
  // then refused whole at the wire. #201 raised the server cap to this exact number
  // instead, and since #200 made [_flushInput] send ONE FRAME PER BUFFERED WRITE, no
  // write this buffer holds within its ceiling can exceed it. The seam is closed by
  // construction rather than by a check.
  //
  // Both caps count UTF-16 code units (`data.length` here, `msg.length` there), which
  // is why they are directly comparable; the server's separate transport bound
  // (`WS_MAX_PAYLOAD`, 4 MiB) counts real UTF-8 bytes and is 16x this cap - about 5.3x
  // its worst-case byte width of 256 KB x 3, three being the most UTF-8 bytes one BMP
  // code unit can take. MOVING ONE OF THE THREE ALONE BREAKS THE INVARIANT - the
  // arithmetic lives in the `server.js` block that defines them.
  //
  // #204 - THIS CEILING IS ALSO THE PER-WRITE ONE, applied in [sendInput] before
  // either branch. It reads as two quantities (a per-frame wire cap and a
  // whole-buffer total) but it is ONE NUMBER by the invariant above, so giving the
  // per-write check a named constant of its own would be a third copy of a value
  // whose entire problem was that its copies looked independent. See [sendInput]
  // for why the check belongs there and why the comparison is `>`.
  //
  // That closes what this block used to record as an accepted trade: a single write
  // LARGER than this ceiling was not refused here at all - stage 2 below stops
  // evicting at one entry, so an oversized lone write was buffered anyway and
  // refused at the wire, reported on [inputDropped] up to 4 MiB and, past 4 MiB,
  // not reported at all, because the transport closes the socket before the server
  // can answer and takes anything already dequeued behind it in the same flush.
  // Such a write now reaches neither the buffer nor the socket.
  //
  // (`app.html` has no single send path and is NOT gated this way, so that band is
  // still reachable from the browser. The `server.js` cap block says so in the same
  // words - the fact belongs to the server, which cannot know which client is
  // talking to it.)
  static const int _inputBufferHardCap = 256 * 1024;

  TerminalSocket? _socket;
  StreamSubscription? _sub;
  Timer? _heartbeatTimer;
  Timer? _reconnectTimer;

  bool _closed = false;
  bool _live = false; // a ready socket is currently attached
  bool _everConnected = false; // at least one successful connect happened
  bool _takenOver = false; // server said the session was opened elsewhere
  bool? _lastConnectedEmitted; // dedupe [connected]
  int _attempt = 0; // backoff index

  String? _lastMode; // last setMode, replayed on reconnect
  int? _lastCols;
  int? _lastRows;

  /// Opens the terminal socket for [sessionId] on [server].
  ///
  /// [cols]/[rows] seed the size this client renders at, so it is stated in the
  /// CONNECT HANDSHAKE rather than whenever a relayout next happens to fire
  /// (#59). They are the same fields [resize] writes, so a later real resize
  /// simply supersedes them, and both the reconnect replay and the proxy's
  /// `requestResize` can answer with a size from the very first socket.
  ///
  /// [socketFactory], [reconnectBackoff] and [heartbeatInterval] are injectable
  /// for testing; production callers use the defaults via
  /// [ApiClient.openTerminal].
  TerminalConnection(
    this._server,
    this._sessionId, {
    int? cols,
    int? rows,
    TerminalSocketFactory? socketFactory,
    List<Duration>? reconnectBackoff,
    Duration heartbeatInterval = const Duration(seconds: 25),
    String? ui,
  })  : _ui = ui, // ignore: prefer_initializing_formals
        _lastCols = cols,
        _lastRows = rows,
        _socketFactory = socketFactory ?? _defaultTerminalSocketFactory,
        _backoff = reconnectBackoff ??
            const [
              Duration(milliseconds: 500),
              Duration(seconds: 1),
              Duration(seconds: 2),
              Duration(seconds: 4),
            ],
        // A named param can't start with '_', so no initializing formal here.
        // ignore: prefer_initializing_formals
        _heartbeatInterval = heartbeatInterval {
    _connect();
  }

  /// Terminal output as UTF-8 text (server → client).
  Stream<String> get output => _output.stream;

  /// Connection state. See the class doc for the no-flicker semantics.
  Stream<bool> get connected => _connected.stream;

  /// Fires after each successful reconnect (not the first connect), before the
  /// replayed scrollback reaches [output]. Clear the terminal buffer on this.
  Stream<void> get reconnected => _reconnected.stream;

  /// Fires whenever a write THIS connection made failed to reach the agent,
  /// carrying its length (UTF-16 code units) and WHY. All of it is #193's
  /// principle — input that is dropped must be visible. THREE origins:
  ///
  /// 1. the server refused it at its per-frame WS cap (`WS_INPUT_MAX`, 256 KB —
  ///    64 KB when this stream was written, raised by #201);
  /// 2. [_bufferInput]'s hard ceiling had to give up an older buffered write
  ///    during a sustained outage (#193);
  /// 3. [sendInput] refused it locally for exceeding that same ceiling (#204),
  ///    which is the only one of the three that can report a write the wire
  ///    would have answered by hanging up.
  ///
  /// #208 — THE REASON IS ON THE STREAM BECAUSE ORIGIN 2 IS NOT ABOUT SIZE.
  /// This used to be a `Stream<int>`, so the consumer could not tell the three
  /// apart and said "too large to send" for all of them. For an eviction that is
  /// simply false: the write was a perfectly LEGAL size and was given up because
  /// the outage overflowed the buffer holding it — a 40-byte line reported as too
  /// large. That is the same confidently-wrong wording #204 fixed on the cluster
  /// proxy path with a `reason` field on the wire; here both ends are in one
  /// process, so it costs a type rather than a protocol change.
  ///
  /// `length`, not `bytes`: origins 1 and 3 count UTF-16 code units, and the
  /// wire's field name is wrong about that (recorded at `server.js`'s
  /// `WS_INPUT_MAX` block). The mistake is kept on the wire for compatibility and
  /// deliberately not carried inward.
  ///
  /// Not terminal output, so it is its own stream rather than folded into
  /// [output].
  Stream<InputDrop> get inputDropped => _inputDropped.stream;

  /// Whether the server reported this session was opened elsewhere.
  ///
  /// When `true` the connection is in a permanently-stopped state: it has
  /// emitted `connected == false`, stopped heartbeating and will **not**
  /// auto-reconnect (reconnecting would just be kicked again). This is the
  /// precise, immediate signal for an "opened elsewhere — Retake" prompt; to
  /// retake, [close] this connection and open a fresh one via
  /// [ApiClient.openTerminal].
  bool get sessionTaken => _takenOver;

  /// Sends raw keystrokes/input to the PTY (client → server). While
  /// disconnected, input is buffered (up to 8KB) and flushed on reconnect.
  ///
  /// A write LARGER than [_inputBufferHardCap] is refused HERE and reported on
  /// [inputDropped] (#204). Three things make that the right place for it:
  ///
  /// **The server would refuse it anyway.** That constant is the same number as
  /// `server.js`'s per-frame `WS_INPUT_MAX`, by the #201 invariant stated at both
  /// sites and gated by `scripts/check-shared-constants.js`. So nothing is lost by
  /// answering locally — the user just learns immediately, while the text is still
  /// in front of them, instead of after a round trip.
  ///
  /// **Past the TRANSPORT cap the round trip does not answer at all.** `ws` closes
  /// the socket (1009) on an oversize frame before any server handler runs, so
  /// nothing can send the notice back: that write is lost, and so is anything
  /// already dequeued behind it in the same flush — the user sees a reconnect blip
  /// and no explanation. Refusing at the app cap makes `WS_MAX_PAYLOAD` (4 MiB,
  /// 16x this cap) unreachable from this client, which is strictly better than
  /// defending against it.
  ///
  /// **Before the live/buffered branch, so ONE check covers both paths.** It also
  /// closes an oddity in [_bufferInput]: its stage-2 eviction stops at
  /// `_inputWrites.length > 1`, so a LONE write bigger than the whole ceiling used
  /// to survive eviction and sit in the buffer until a flush handed it to a wire
  /// that would refuse it. Such a write can no longer reach the buffer.
  ///
  /// The comparison is `>`, matching `server.js`'s `msg.length > WS_INPUT_MAX`
  /// exactly. A write AT the ceiling is legal on both sides and must still go —
  /// over-refusing here would be the same class of silent loss in the other
  /// direction.
  void sendInput(String data) {
    if (_closed) return;
    if (data.length > _inputBufferHardCap) {
      if (!_inputDropped.isClosed) {
        _inputDropped.add((
          length: data.length,
          reason: InputDropReason.tooLarge,
        ));
      }
      return;
    }
    if (_live && _socket != null) {
      _socket!.add(data);
    } else {
      _bufferInput(data);
    }
  }

  /// Requests a PTY resize to [cols]×[rows]. The size is remembered and
  /// re-sent automatically after a reconnect.
  void resize(int cols, int rows) {
    _lastCols = cols;
    _lastRows = rows;
    _sendControl({
      'resize': {'cols': cols, 'rows': rows}
    });
  }

  /// Declares this client's mode: `active` (foreground, receives focus) or
  /// `background`. The mode is remembered and re-declared after a reconnect.
  void setMode(String mode) {
    _lastMode = mode;
    _sendControl({'mode': mode, 'browserId': _browserId});
  }

  /// Closes the socket, stops reconnecting, and closes all streams. Idempotent.
  void close() {
    if (_closed) return;
    _closed = true;
    _live = false;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _stopHeartbeat();
    _teardownSocket();
    _output.close();
    _connected.close();
    _reconnected.close();
    _inputDropped.close();
  }

  // --- internals ----------------------------------------------------------

  void _sendControl(Map<String, dynamic> frame) {
    if (_live && _socket != null) {
      try {
        _socket!.add(jsonEncode(frame));
      } catch (_) {/* replayed on reconnect */}
    }
    // When offline the frame is state (_lastMode/_lastCols) and is replayed on
    // reconnect, so nothing to buffer here.
  }

  void _bufferInput(String data) {
    if (data.isEmpty) return;
    final ordinary = data.length <= _inputBufferCap;
    _inputWrites.add(data); // buffer the write WHOLE — never split (#63)
    _inputBufferLen += data.length;
    if (ordinary) _ordinaryBufferLen += data.length;
    // STAGE 1 — the ORDINARY cap, bounded against `_ordinaryBufferLen` (NOT
    // `_inputBufferLen` — see that field's doc for the regression comparing against
    // total caused). Stay bounded by dropping whole OLDEST writes that fit within
    // `_inputBufferCap` on their own — but never a write that already exceeds the cap BY
    // ITSELF. The old guard was `_inputWrites.length > 1`: it protected only whichever
    // write happened to be left once evicted down to one, which is NOT the same as
    // protecting the important one. A paste is a single whole write already over
    // `_inputBufferCap`; any later write, however small, pushed the total back over
    // budget and evicted the paste — the oldest entry — WHOLE to make room, because
    // eviction never looked at what it was about to throw away (#193: "a 20KB paste
    // followed by any later write is dropped entirely"). Truncating the paste in place
    // instead would be worse, not better — a corrupted prefix with no sign anything was
    // cut. So a write over the cap on its own is simply never a candidate for eviction
    // HERE: this stage keeps bounding ordinary accumulation (arrow keys, individual
    // keystrokes typed during an outage) and is silent, exactly as it always was — losing
    // one buffered character is inconsequential in a way losing a paste is not.
    var i = 0;
    while (_ordinaryBufferLen > _inputBufferCap && i < _inputWrites.length) {
      if (_inputWrites[i].length > _inputBufferCap) {
        i++; // not evictable at this stage — leave it and look at the next one
        continue;
      }
      final removed = _inputWrites.removeAt(i); // shifts the next one into i
      _inputBufferLen -= removed.length;
      _ordinaryBufferLen -= removed.length;
    }
    // STAGE 2 — the HARD ceiling (`_inputBufferHardCap`, see its doc), bounded against
    // TOTAL bytes. Reached only when the buffer is nothing BUT writes stage 1 could not
    // touch (several large pastes queued in one outage). No exemption this time — plain
    // oldest-first, the same shape stage 1 uses for ordinary writes — and every eviction
    // here IS reported: unlike a stray keystroke, this is a paste-sized loss, the exact
    // class of "input vanished with nothing to show for it" #193 is about.
    while (_inputBufferLen > _inputBufferHardCap && _inputWrites.length > 1) {
      final evicted = _inputWrites.removeAt(0);
      _inputBufferLen -= evicted.length;
      if (evicted.length <= _inputBufferCap) _ordinaryBufferLen -= evicted.length;
      // #208 — THE ONE ORIGIN THAT IS NOT ABOUT SIZE. This write was a perfectly
      // legal length; it is being given up because a sustained outage overflowed the
      // buffer holding it. Reporting it as "too large" — which is what a stream
      // carrying only an int forced the consumer to say — is the confidently-wrong
      // wording #204 fixed on the proxy path, and both ends of this one are in the
      // same process, so it costs nothing to be honest.
      if (!_inputDropped.isClosed) {
        _inputDropped.add((
          length: evicted.length,
          reason: InputDropReason.bufferFull,
        ));
      }
    }
  }

  void _flushInput() {
    if (_inputWrites.isEmpty) return;
    final socket = _socket;
    // Flush only onto a socket that exists, and CLEAR ONLY AFTER the write lands.
    //
    // This used to clear first and then `_socket?.add(pending)` inside a bare
    // `catch (_) {}`. Both halves of that silently destroyed input: if the socket had
    // gone (dropped between `await socket.ready` and here, or torn down by a racing
    // reconnect) the `?.` made the send a no-op, and if `add` threw on a closing
    // socket the throw was swallowed — either way the buffer had already been
    // emptied, so there was nothing left to retry and no error anywhere. Keeping the
    // buffer until the write succeeds means a failed flush is retried by the next
    // one instead of costing the user their prompt.
    if (socket == null) return;
    // #193 review, Finding 2 — ONE write at a time, never `_inputWrites.join()`ed into
    // a single string first. Each buffered entry is already a whole frame (the entire
    // point of never splitting/merging one — #63), and joining erased that boundary
    // right before the wire: two pastes that individually fit under the server's
    // per-frame cap (server.js `handleMessage`; 64KB when this was written, 256KB since
    // #201 raised it to match this client's ceiling) could join into a string that does
    // NOT — and the server refuses the WHOLE joined frame, losing BOTH pastes to a
    // limit neither hit alone. Sending one write per `add()` call makes each write's
    // fate independent at the wire, exactly like a live (non-buffered) sendInput
    // already is. A throw still keeps the remainder buffered for the next flush,
    // same retry semantics as before.
    while (_inputWrites.isNotEmpty) {
      final next = _inputWrites.first;
      try {
        socket.add(next);
      } catch (_) {
        return; // this write, and everything behind it, stay buffered for the retry
      }
      _inputWrites.removeAt(0);
      _inputBufferLen -= next.length;
      if (next.length <= _inputBufferCap) _ordinaryBufferLen -= next.length;
    }
  }

  Future<void> _connect() async {
    if (_closed || _takenOver) return;
    late final TerminalSocket socket;
    try {
      socket = _socketFactory(_wsUri(_server, '/ws/$_sessionId', ui: _ui));
      _socket = socket;
      await socket.ready;
    } catch (_) {
      _onAttemptFailed();
      return;
    }
    if (_closed || _takenOver) {
      socket.close();
      return;
    }

    _live = true;
    _attempt = 0;
    _emitConnected(true);

    final wasReconnect = _everConnected;
    _everConnected = true;
    // Emit BEFORE forwarding any output so the UI clears before the replay.
    if (wasReconnect && !_reconnected.isClosed) _reconnected.add(null);

    // Restore session-scoped state onto the fresh socket.
    if (_lastMode != null) {
      socket.add(jsonEncode({'mode': _lastMode, 'browserId': _browserId}));
    }
    if (_lastCols != null && _lastRows != null) {
      socket.add(jsonEncode({
        'resize': {'cols': _lastCols, 'rows': _lastRows}
      }));
    }
    _flushInput();
    _startHeartbeat();

    _sub = socket.stream.listen(
      _onData,
      onError: (_) => _onSocketDropped(),
      onDone: _onSocketDropped,
      cancelOnError: true,
    );
  }

  void _onData(dynamic data) {
    if (data is String) {
      // Filter JSON control frames the server may send inline.
      if (data.startsWith('{"heartbeat":')) return;
      if (data.startsWith('{"sessionTaken"')) {
        _onTakenOver();
        return;
      }
      if (data.startsWith('{"requestResize"')) {
        if (_live && _lastCols != null && _lastRows != null) {
          _socket?.add(jsonEncode({
            'resize': {'cols': _lastCols, 'rows': _lastRows}
          }));
        }
        return;
      }
      if (data.startsWith('{"inputDropped"')) {
        try {
          final bytes = jsonDecode(data)['bytes'];
          if (!_inputDropped.isClosed) {
            // Always [InputDropReason.tooLarge]: the only refusal the DIRECT path
            // sends is the server's per-frame cap. The cluster proxy sends other
            // `reason` values (#204 'buffer-full', #209 'peer-unreachable'), but this
            // client addresses each server directly and never proxies through a peer,
            // so those frames cannot arrive here. Mapping them would be a branch for
            // a case that cannot happen.
            _inputDropped.add((
              length: bytes is int ? bytes : 0,
              reason: InputDropReason.tooLarge,
            ));
          }
        } catch (_) {/* malformed frame — nothing to report */}
        return;
      }
      if (!_output.isClosed) _output.add(data);
    } else if (data is List<int>) {
      if (!_output.isClosed) _output.add(utf8.decode(data, allowMalformed: true));
    }
  }

  /// A previously-live socket dropped unexpectedly. Do NOT emit `false` yet —
  /// try to reconnect; only a failed attempt surfaces disconnection.
  void _onSocketDropped() {
    if (_closed || _takenOver || !_live) return;
    _live = false;
    _stopHeartbeat();
    _teardownSocket();
    _scheduleReconnect();
  }

  /// A connect attempt (initial or reconnect) failed. Surface disconnection and
  /// keep retrying with backoff.
  void _onAttemptFailed() {
    if (_closed || _takenOver) return;
    _live = false;
    _stopHeartbeat();
    _teardownSocket();
    _emitConnected(false);
    _scheduleReconnect();
  }

  /// The server reported the session was opened elsewhere (`sessionTaken`).
  /// Reconnecting would just get kicked again, so stop permanently.
  void _onTakenOver() {
    _takenOver = true;
    _live = false;
    _reconnectTimer?.cancel();
    _reconnectTimer = null;
    _stopHeartbeat();
    _teardownSocket();
    _emitConnected(false);
  }

  void _scheduleReconnect() {
    if (_closed || _takenOver) return;
    _reconnectTimer?.cancel();
    final delay = _backoff[_attempt < _backoff.length ? _attempt : _backoff.length - 1];
    _attempt++;
    _reconnectTimer = Timer(delay, () {
      _reconnectTimer = null;
      _connect();
    });
  }

  void _startHeartbeat() {
    _stopHeartbeat();
    _heartbeatTimer = Timer.periodic(_heartbeatInterval, (_) {
      if (_live) {
        try {
          _socket?.add('{"heartbeat":true}');
        } catch (_) {/* ignore */}
      }
    });
  }

  void _stopHeartbeat() {
    _heartbeatTimer?.cancel();
    _heartbeatTimer = null;
  }

  void _emitConnected(bool value) {
    if (_lastConnectedEmitted == value) return;
    _lastConnectedEmitted = value;
    if (!_connected.isClosed) _connected.add(value);
  }

  void _teardownSocket() {
    _sub?.cancel();
    _sub = null;
    final s = _socket;
    _socket = null;
    if (s != null) unawaited(s.close());
  }
}

/// Manages the auto-reconnecting `/ws/notify` broadcast stream for one server.
class _NotifyConnection {
  _NotifyConnection(this._server);

  final ServerConfig _server;
  final StreamController<NotifyEvent> _controller =
      StreamController<NotifyEvent>.broadcast();
  WebSocketChannel? _channel;
  StreamSubscription? _sub;
  Timer? _retry;
  bool _active = false;
  int _attempt = 0;

  Stream<NotifyEvent> get stream {
    _controller.onListen = _start;
    _controller.onCancel = _stop;
    return _controller.stream;
  }

  void _start() {
    if (_active) return;
    _active = true;
    _attempt = 0;
    _connect();
  }

  void _stop() {
    _active = false;
    _retry?.cancel();
    _retry = null;
    _teardownSocket();
  }

  Future<void> _connect() async {
    if (!_active) return;
    final ch = WebSocketChannel.connect(_wsUri(_server, '/ws/notify'));
    _channel = ch;
    try {
      await ch.ready;
    } catch (_) {
      _scheduleReconnect();
      return;
    }
    if (!_active) {
      _teardownSocket();
      return;
    }
    _attempt = 0;
    _sub = ch.stream.listen(
      (data) {
        final evt = _parse(data);
        if (evt != null && !_controller.isClosed) _controller.add(evt);
      },
      onError: (_) => _scheduleReconnect(),
      onDone: () => _scheduleReconnect(),
      cancelOnError: true,
    );
  }

  void _scheduleReconnect() {
    if (!_active) return;
    _teardownSocket();
    final delay = _backoff(_attempt++);
    _retry?.cancel();
    _retry = Timer(delay, () {
      _retry = null;
      _connect();
    });
  }

  void _teardownSocket() {
    _sub?.cancel();
    _sub = null;
    try {
      _channel?.sink.close();
    } catch (_) {/* ignore */}
    _channel = null;
  }

  static NotifyEvent? _parse(dynamic data) {
    try {
      final text = data is String ? data : utf8.decode(data as List<int>);
      final j = jsonDecode(text);
      if (j is Map<String, dynamic>) return NotifyEvent.fromJson(j);
    } catch (_) {/* ignore malformed frame */}
    return null;
  }

  static Duration _backoff(int attempt) {
    final capped = attempt > 5 ? 5 : attempt; // cap growth at 2^5 = 32
    final base = 1000 * (1 << capped);
    final jitter = Random().nextInt(400);
    final ms = (base + jitter).clamp(1000, 30000);
    return Duration(milliseconds: ms);
  }
}

/// Builds the `ws://` / `wss://` URI for [path] on [server], deriving the scheme
/// from the server's HTTP base URL and appending the bearer token as `?token=`.
/// [ui]: the `X-WT-UI` value of a terminal socket (#608). A query parameter, which an older
/// server ignores; a new socket MESSAGE would be typed into the terminal by one.
Uri _wsUri(ServerConfig server, String path, {String? ui}) {
  final base = Uri.parse(server.baseUrl);
  final scheme = base.scheme == 'https' ? 'wss' : 'ws';
  return base.replace(
    scheme: scheme,
    path: path,
    queryParameters: {'token': server.bearerToken, 'ui': ?ui},
  );
}

String _randomId() {
  final r = Random();
  final bytes = List<int>.generate(8, (_) => r.nextInt(256));
  return bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();
}
