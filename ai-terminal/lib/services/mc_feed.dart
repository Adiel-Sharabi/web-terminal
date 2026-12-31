// #507 - Mission Control's data, for every MC screen: which server answers it, and its
// last answer to `GET /api/mc/now`.
//
// Mission Control is computed on ONE server per cluster (the lease authority). The app
// does not know which, so it asks its servers in order, and reads the answers with ONE
// rule, here:
//   * a 200 is the answer, from the server that gave it (remembered and asked first next);
//   * a 409 peer answer names the authority: the configured server whose url matches
//     (else whose name matches) is asked next. Not in this app's list: the screen says
//     "served by <name> - add that server". In the list but not answering: says that;
//   * a 404 is a server without Mission Control yet. Every server saying so is the
//     screen's "this server has no Mission Control yet", never a crash or an empty list;
//   * a transport failure is that server's answer, said when nobody else answers.
// A failed refresh keeps the last answer on screen with the reason beside it: an older
// list that says how old it is beats a blank one.
//
// #561 - beside Now the feed reads the efforts (`GET /api/mc/efforts`) from the server that
// answered Now. A 404 is an authority without them: [efforts] stays null, and it is asked
// again after [kEffortsRetry], so an upgrade is picked up. Any other failure keeps the last
// efforts.
//
// #589 - the one home (`GET /api/mc/home`) is read the same way, from the same server, with
// the same rules ([home], [homeMessage]): with no home, Now says why.

import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api/api_client.dart';
import '../api/mc_models.dart';
import '../api/models.dart';
import '../api/supervisor_models.dart';
import '../util/supervisor_cards.dart';
import 'mc_card_life.dart';
import 'mc_freshness.dart';

/// How long an authority that answered 404 to the efforts is left alone before it is asked again.
const Duration kEffortsRetry = Duration(minutes: 5);

/// #729 - how often the supervisor's state (its whole answer, cards included) is read: less often than Now,
/// and at once after the person answers one of its cards or asks to see the latest.
const Duration kSupervisorEvery = Duration(seconds: 30);


/// #715 - where the last Mission Control answer is kept for the next cold launch.
const String kMcCacheKey = 'wt.mcLast';

enum McStatus {
  /// No answer yet.
  loading,

  /// [McFeed.now] is the authority's answer.
  ok,

  /// No server is configured.
  noServers,

  /// Every answering server is too old for `/api/mc` (404).
  unsupported,

  /// A peer named the authority, and no configured server is it.
  notListed,

  /// Nobody answered (the authority included, when one was named).
  unreachable,
}

/// The configured server whose url is [authority]'s (scheme, host, port and path; case,
/// default-port and trailing-slash insensitive), else null. By url ONLY, as the contract
/// says: a same-named server elsewhere may be another install with its own state, and
/// to-dos sent there would land in the wrong place.
ServerConfig? serverForAuthority(List<ServerConfig> servers, McAuthority authority) =>
    serverForUrl(servers, authority.url);

/// The configured server at [url] (the same url rule as [serverForAuthority]), else null.
/// A session's own server (#509's pause) is found this way: by url only, never by name.
ServerConfig? serverForUrl(List<ServerConfig> servers, String? url) {
  final want = _place(url);
  if (want == null) return null;
  for (final sv in servers) {
    if (_place(sv.baseUrl) == want) return sv;
  }
  return null;
}

String? _place(String? url) {
  if (url == null) return null;
  final u = Uri.tryParse(url.trim());
  if (u == null || u.host.isEmpty) return null;
  final port = u.hasPort ? u.port : (u.scheme == 'https' ? 443 : 80);
  var path = u.path;
  while (path.endsWith('/')) {
    path = path.substring(0, path.length - 1);
  }
  return '${u.scheme.toLowerCase()}://${u.host.toLowerCase()}:$port$path';
}

/// #711 - a to-do action (`done`, `reopen`, `back`) the person took from this app: the row follows it at the
/// tap, before the server has answered, like a card folded by the lifecycle ([McCardLives]).
class McTodoActed {
  McTodoActed(this.action);
  final String action;

  /// Reads started when the server took the action ([McCardLives.readsStarted]); null while it is on its
  /// way. Only a read started after it lets the row go (#718: a read, never a clock).
  int? mark;
}

class McFeed extends ChangeNotifier {
  McFeed({
    required this.servers,
    required this.client,
    this.pollInterval = const Duration(seconds: 10),
    this.isForeground,
    this.effortsRetry = kEffortsRetry,
    this.supervisorEvery = kSupervisorEvery,
    this.clock = DateTime.now,
    McCardLives? lives,
  }) : lives = lives ?? McCardLives(clock: clock) {
    // A fold or a return is a change of what every Mission Control screen draws.
    this.lives.addListener(_livesChanged);
  }

  void _livesChanged() {
    if (!_disposed) notifyListeners();
  }

  /// The time, for the card lifecycle's own clock ([McCardLives]); tests pass their own.
  final DateTime Function() clock;

  /// #718 - THE card lifecycle: every card's fold and return, judged by this feed's Now reads.
  final McCardLives lives;

  /// The configured servers, read at every ask.
  final List<ServerConfig> Function() servers;
  final ApiClient Function(ServerConfig) client;

  /// How often [now] is re-read while [active].
  final Duration pollInterval;

  /// #561 - how long a server that answered 404 to the efforts is left alone ([kEffortsRetry]).
  final Duration effortsRetry;

  /// #729 - how often the supervisor's state is read ([kSupervisorEvery]).
  final Duration supervisorEvery;

  /// Whether the app is in the foreground; a background app does not poll. Null: always.
  final bool Function()? isForeground;

  McStatus _status = McStatus.loading;
  McNow? _now;
  McEfforts? _efforts;
  final Map<String, DateTime> _noEfforts = {};
  McHome? _home;
  String? _homeMessage;

  /// #708 - when [_home] was read, and when each machine in it last answered (by name).
  DateTime? _homeAt;
  final Map<String, DateTime> _heard = {};
  final Map<String, DateTime> _noHome = {};

  /// #729 - the authority's supervisor answer and its cards merged into [_home] ([home] serves that).
  SupervisorState? _supervisor;
  String? _supervisorMessage;
  final Map<String, DateTime> _noSupervisor = {};
  DateTime? _supervisorAt;
  int _supervisorGen = 0;

  /// The [_supervisorGen] the state held was asked at.
  int _supervisorReadGen = -1;
  McHome? _shownHome;

  /// #729 - what was typed into a supervisor card's dialog and not taken by the server yet, by
  /// `dialog:card id`: a refused send is offered again with the same words.
  final Map<String, ({String text, bool checked})> supervisorDrafts = {};

  /// #729 - the cards whose answer went out but got no confirmation (the server's `uncertain`).
  final Set<String> supervisorUnconfirmed = {};

  /// #829 - what the server said of an unconfirmed one ("look on that machine before asking again"),
  /// by card id; absent when it said nothing.
  final Map<String, String> supervisorUncertainWhy = {};

  /// #763, #1023 - the requests whose take-back is on its way or was taken, by card id: not pressed twice.
  final Set<String> supervisorTakingBack = {};

  /// #763 - why the server refused the last answer to a card that still waits, by card id: the card keeps
  /// saying it, since a card that only comes back reads as a button that does nothing.
  final Map<String, String> supervisorRefused = {};

  /// #1022 - what each refused request said of itself when it was refused ([_requestSaid]): a later read that
  /// says otherwise is newer than the refusal, which is then dropped.
  final Map<String, String> _refusedOver = {};

  /// Keeps why the server refused [cardId], until the card is answered again or a read changes it.
  void refuseSupervisor(String cardId, String why) {
    supervisorRefused[cardId] = why;
    final said = _requestSaid(cardId);
    said == null ? _refusedOver.remove(cardId) : _refusedOver[cardId] = said;
  }

  /// The server's stamp and state of the request [cardId]; null when the last answer lists no such request.
  String? _requestSaid(String cardId) {
    final p = allRequests.where((c) => c.id == cardId).firstOrNull?.proposal;
    return p == null ? null : '${p.at}|${p.request?.state}';
  }

  void _dropOldRefusals() {
    _refusedOver.removeWhere((id, over) {
      final said = _requestSaid(id);
      if (said == null || said == over) return false;
      supervisorRefused.remove(id);
      return true;
    });
  }
  ServerConfig? _servedBy;
  String? _message;
  DateTime? _at;
  bool _asking = false;
  bool _again = false;
  bool _active = false;
  bool _disposed = false;
  Timer? _timer;
  Timer? _hurryTimer;

  /// #550 - bumped when the person asks to see the latest list (see [seenEpoch]).
  int _seenEpoch = 0;
  bool _showWanted = false;

  McStatus get status => _status;

  /// #829 - the last ask failed and what is shown is older ([message] says why). False for a cached answer
  /// that is still being re-read.
  bool get askFailed => _askFailed;
  bool _askFailed = false;

  /// The last answer, kept through a failed refresh (with [message] saying why it is old).
  McNow? get now => _now;

  /// #561 - the last efforts the authority sent, kept through a failed read; null when it has
  /// none (an older server, or not read yet).
  McEfforts? get efforts => _efforts;

  /// #589 - the last home the authority sent, kept through a failed read; null when it has none (an
  /// older server, a failed first read, or not read yet): Now says which ([homeMessage]).
  McHome? get home => _shownHome;

  /// The server that answered Now said it has no home (404), and none is kept from it.
  bool get homeUnsupported => _home == null && _noHome.containsKey(_servedBy?.baseUrl);

  /// #729 - why the supervisor's cards are old or missing (their last read failed), or null.
  String? get supervisorMessage => _supervisorMessage;

  /// #829 - whether [requests] rests on an answer: false before the supervisor was read, or once it was
  /// forgotten. A request missing from an unknown list is not "no longer waiting".
  bool get requestsKnown => _supervisor != null;

  /// #829 - taken right after [checkRequests], it names that ask for [supervisorReadSince].
  int get supervisorMark => _supervisorGen;

  /// #829 - whether the supervisor was really read by an ask made at or after [mark]. A round whose home read
  /// failed may leave the older answer in place, and that one says nothing of a request filed since.
  bool supervisorReadSince(int mark) => _supervisorReadGen >= mark;

  /// #829 - the requests waiting for the owner right now, the soonest to expire first (one without a time
  /// last): what the pop-up shows. Not an approved close that is under way.
  List<McCard> get requests {
    final out = allRequests.where((c) => c.isOpenRequest).indexed.toList();
    out.sort((a, b) {
      final x = a.$2.expiresAt, y = b.$2.expiresAt;
      final by = x == null || y == null ? (x == null ? (y == null ? 0 : 1) : -1) : x.compareTo(y);
      return by != 0 ? by : a.$1.compareTo(b.$1);
    });
    return [for (final e in out) e.$2];
  }

  /// #829 - every request card of the last supervisor answer (kept through a failed read), the closing ones
  /// too; expired ones are left out.
  List<McCard> get allRequests {
    final now = clock();
    return [
      for (final c in supervisorCardsOf(_supervisor, now: now))
        if (c.isRequest && (c.expiresAt == null || c.expiresAt!.isAfter(now))) c
    ];
  }

  /// #1023 - the messages that only wait for their session, oldest first. Now's cards leave them out
  /// ([_mergeHome]) and folds them into one line.
  List<McCard> get waitingSends => [for (final c in allRequests) if (c.waitsToSend) c];

  /// #829 - reads the supervisor's cards again now (a push said a request waits or ended). Not
  /// [refresh] with show: that would also move the cards Now holds still under the person's finger.
  Future<void> checkRequests() {
    _supervisorGen++;
    _supervisorAt = null;
    return refresh();
  }

  /// Why [home] is old, or why there is none (its last read failed, or the server has none), or null.
  String? get homeMessage => _homeMessage;

  /// #708 - the machines that did not answer, by [mcFreshness]'s one rule (#793: an old read of the
  /// whole home is the stale banner's to say, never a chip per machine).
  List<McMachineFreshness> get freshness {
    final home = _shownHome;
    if (home == null) return const [];
    return mcFreshness(servers: home.servers, heard: _heard);
  }

  /// The server that answered [now]; actions on a card go to it.
  ServerConfig? get servedBy => _servedBy;

  /// What the screen says instead of (or beside) the data, or null.
  String? get message => _message;

  /// When [now] was received.
  DateTime? get receivedAt => _at;

  /// #793 - when [home] was read: the age its stale banner shows. Not [receivedAt]: Now can keep answering
  /// while the home read fails, and the home on screen is then older than Now.
  DateTime? get homeReceivedAt => _homeAt;


  /// #550 - changes whenever the person asks to see what is there NOW: pull-to-refresh, the Refresh
  /// button, the "N new" pill, a notification tap. Between two changes the screen
  /// holds back the cards that arrived since it last showed the list, so the one the person is
  /// working on never moves because another one popped up.
  int get seenEpoch => _seenEpoch;

  /// #661 - every card an answer went out to from this app, kept after the server dropped it.
  final Set<String> _answeredIds = {};
  bool wasAnswered(String id) => _answeredIds.contains(id);

  /// #550 - an answer to [card] went out from elsewhere in the app (the answer sheet, the ask dialog):
  /// every card that lists it folds into its "Answered" row at once ([McCardLives.answeredElsewhere]), and
  /// Now is read again every couple of seconds ([hurry]): the card leaves the server's list long before the
  /// next poll. A card answered on the card itself folds through [McCardLives.pick] / [McCardLives.deliver]
  /// and calls [answered].
  void answerWentOut(McCard card, {String? shown}) {
    if (_disposed) return;
    lives.answeredElsewhere(card, shown: shown);
    answered(card);
  }

  /// An answer to [card] went out (its lifecycle already folded it): remembered ([wasAnswered]) and read
  /// again soon ([hurry]).
  void answered(McCard card) {
    if (_disposed) return;
    _answeredIds.add(card.id);
    notifyListeners();
    hurry();
  }

  /// #724 - whether the server that answered Now has `POST /api/mc/later/cancel`: it reports the Laters running
  /// ([McNow.reportsLaters]) in the same release, and an older one (which would answer the route 404) does not.
  /// So Bring back is offered only where the server said it can; nothing is asked of it for that.
  bool get canBringBack => _now?.reportsLaters ?? false;

  /// #711 - to-do actions taken from this app, by to-do id.
  final Map<String, McTodoActed> _todoActed = {};

  /// The `done` / `reopen` / `back` the person took on to-do [id] from this app that the list has not
  /// caught up with yet; null once a read shows it, or once a read started after the server took it came in.
  McTodoActed? todoActedFor(String id) => _todoActed[id];

  /// What read [seq] that listed [todos] says of the actions taken: one it shows has done its work, and a
  /// read started after the server took an action says where it stands whatever it shows. An action still on
  /// its way is never judged.
  void _followTodoActed(int seq, List<McTodo> todos) {
    _todoActed.removeWhere((id, a) {
      final mark = a.mark;
      if (mark == null) return false;
      final t = todos.where((x) => x.id == id).firstOrNull;
      final shown = switch (a.action) {
        'back' => t == null,
        'done' => t != null && t.done,
        _ => t != null && !t.done,
      };
      return shown || seq > mark;
    });
  }

  /// #718 - every card id read [now] and [home] list, with the `saidAt` it carries: what the lifecycle
  /// judges the folded cards by ([McCardLives.observeRead]).
  static Map<String, DateTime?> listedCards(McNow now, McHome? home) {
    final out = <String, DateTime?>{};
    for (final c in [...now.answerNow, ...now.actions, ...?home?.allCards]) {
      // #882 - a card whose Done the server holds is done: a list that still carries it says nothing new.
      if (c.done?.held == true) continue;
      if (!out.containsKey(c.id) || out[c.id] == null) out[c.id] = c.saidAt;
    }
    return out;
  }

  /// #882 - the action cards a read lists saying their Done was not delivered.
  static Set<String> notToldCards(McNow now) => {for (final c in now.actions) if (c.done?.isRefused == true) c.id};

  /// #550 - the person asks to see the latest list: the cards held back are shown. No network.
  void showLatest() {
    if (_disposed) return;
    _seenEpoch++;
    notifyListeners();
  }

  /// Polls while true. Mission Control turns it on while it is the home on screen.
  bool get active => _active;
  set active(bool on) {
    if (on == _active) return;
    _active = on;
    _timer?.cancel();
    _timer = null;
    if (!on) _stopHurry();
    if (on) {
      // #961 - no `show`: the cards painted at the start (the saved answer) are already under the person's
      // finger when this read comes back, so what it changes waits behind the pill like any poll's.
      unawaited(refresh());
      _timer = Timer.periodic(pollInterval, (_) {
        if (isForeground?.call() ?? true) unawaited(refresh());
      });
    }
  }

  /// Asks the servers again (see the file header). One ask at a time; an ask made while
  /// one is out (after a to-do or a Later, say) runs once it is back, never dropped.
  /// [show]: the person asked to see the latest list (#550): once an answer that was asked for
  /// AFTER this call arrives, [seenEpoch] changes with it, so the screen merges in the cards
  /// it held back. A poll or an action's follow-up passes none.
  /// The returned future completes once an answer asked for after this call has arrived (#702): a
  /// call made while an ask is out waits for the ask it queued, not only for the one already out.
  Future<void> refresh({bool show = false}) async {
    if (_disposed) return;
    if (show) {
      _showWanted = true;
      _supervisorAt = null;
    }
    if (_asking) {
      _again = true;
      return _round?.future;
    }
    _asking = true;
    final round = _round = Completer<void>();
    try {
      do {
        _again = false;
        // #715: the cached answer is painted first; a refresh asked meanwhile still runs once more.
        await _prime();
        final showThis = _showWanted;
        _showWanted = false;
        await _ask();
        if (showThis) _seenEpoch++;
        if (!_disposed) notifyListeners();
      } while (_again && !_disposed);
    } finally {
      _asking = false;
      _round = null;
      round.complete();
    }
  }

  /// The asks [refresh] is running now, done when the last one queued is back.
  Completer<void>? _round;

  /// #702 - reads Now again, showing the latest ([refresh] with show), and says whether that read
  /// came back: false when the servers did not answer (the screen then still shows an older list).
  Future<bool> readFresh() async {
    await refresh(show: true);
    return !_disposed && _status == McStatus.ok && _message == null;
  }

  /// #702 - the first card Now shows for [sessionId], in screen order; null: none.
  McCard? cardForSession(String sessionId) {
    final home = this.home;
    // #763 - a tap about no session is about a request that hangs on none.
    if (sessionId.isEmpty) return home?.requests.where((c) => c.sessionId == null).firstOrNull;
    for (final c in home?.cardsInOrder ?? const <McCard>[]) {
      if (c.sessionId == sessionId) return c;
    }
    return null;
  }

  /// #550 - an answer just went out: the card it answers leaves the server's list within a few
  /// seconds (the session's server clears it in well under one, then Mission Control's server
  /// re-reads the cluster), but the next poll is up to [pollInterval] away. Asks again every
  /// [every] for [span] (longer than the card's grace, so a card still listed then is read as not
  /// taken), then the usual poll resumes. A second call restarts the window.
  void hurry({Duration every = const Duration(seconds: 2), Duration span = const Duration(seconds: 24)}) {
    if (_disposed || !_active) return;
    _stopHurry();
    final ticks = span.inMilliseconds ~/ every.inMilliseconds;
    _hurryTimer = Timer.periodic(every, (t) {
      if (_disposed || !_active || t.tick > ticks) {
        t.cancel();
        if (identical(_hurryTimer, t)) _hurryTimer = null;
        return;
      }
      if (isForeground?.call() ?? true) unawaited(refresh());
    });
    unawaited(refresh());
  }

  void _stopHurry() {
    _hurryTimer?.cancel();
    _hurryTimer = null;
  }

  Future<void> _ask() async {
    final list = servers();
    if (list.isEmpty) {
      _set(McStatus.noServers, null, null, 'Add a server first: Mission Control reads it from the cluster');
      return;
    }
    // The server that answered last is asked first: usually it is the authority.
    final last = _servedBy;
    final order = [
      for (final sv in list)
        if (last != null && sv.baseUrl == last.baseUrl) sv,
      for (final sv in list)
        if (last == null || sv.baseUrl != last.baseUrl) sv,
    ];
    final asked = <String>{};
    final failures = <String>[];
    final whyNot = <String, String>{};
    McAuthority? named;
    var unsupported = 0;
    // #718 - this read's number: it judges only the actions the server took before it started.
    final seq = lives.readStarted();

    Future<bool> tryOne(ServerConfig sv) async {
      asked.add(sv.baseUrl);
      try {
        final c = client(sv);
        // Read beside Now: it never throws, so a failed Now leaves nothing unawaited.
        final efforts = _readOptional(sv, _noEfforts, c.mcEffortsJson);
        final home = _readOptional(sv, _noHome, c.mcHomeJson);
        final nowJson = await c.mcNowJson();
        final now = McNow.fromJson(nowJson);
        // #729 - the supervisor runs on the same server and its cards are drawn only in the home, so it is
        // asked once a home is read; its state is heavy, so less often than Now.
        // Another server's supervisor cards are never kept under this one's home, read this round or not.
        if (_servedBy != null && _servedBy!.baseUrl != sv.baseUrl) _forgetSupervisor();
        final supGen = _supervisorGen;
        // #793 - from a server that sent a home last time it is asked now, beside the home and efforts still
        // arriving, not after them: a refresh waited one more round trip for it. Only once Now has answered,
        // so a server that is not Mission Control's is never asked. It never throws.
        final early = _rawServer == sv.baseUrl && _rawHome != null && _supervisorDue()
            ? _readOptional(sv, _noSupervisor, c.supervisorState)
            : null;
        final effortsJson = await efforts;
        final homeJson = await home;
        final effortsRead = _parsed(effortsJson, McEfforts.fromJson);
        final homeRead = _parsed(homeJson, McHome.fromJson);
        // #829: the early read is used even when the home failed this time: the last home is still drawn, and a
        // request filed since is nowhere else.
        final supRead = early != null
            ? await early
            : homeRead.$1 != null && _supervisorDue()
                ? await _readOptional(sv, _noSupervisor, c.supervisorState)
                : null;
        _applyEfforts(sv, effortsRead);
        _applyHome(sv, homeRead);
        if (supRead != null) _applySupervisor(sv, supRead, supGen);
        _followTodoActed(seq, now.todo);
        _now = now;
        _at = DateTime.now();
        _set(McStatus.ok, now, sv, null);
        _mergeHome();
        // Judged with the home THIS read brought (none from an authority without it). A home read that
        // failed says nothing of the cards the last home (still drawn) lists: they are left unjudged,
        // neither listed (no evidence the server lists them now) nor dropped. Now judges the rest.
        final (homeNow, homeUnsupported, _) = homeRead;
        final listed = listedCards(now, homeNow);
        final last = _home;
        final unknown = homeNow != null || homeUnsupported || last == null
            ? <String>{}
            : {for (final c in last.allCards) if (!listed.containsKey(c.id)) c.id};
        // #729 - the supervisor's cards are judged only by a read that brought them: one not read this round
        // (it is read less often) or that failed says nothing of them.
        final fresh = supRead?.$1;
        if (fresh != null) {
          for (final card in supervisorCardsOf(fresh, home: (homeNow ?? _home)?.allCards ?? const [], now: clock())) {
            listed[card.id] = card.saidAt;
          }
        } else {
          unknown.addAll(lives.ids.where(isSupervisorCardId));
        }
        lives.observeRead(seq, listed, unknown: unknown, laters: now.laters, notTold: notToldCards(now));
        // #715: what is cached is what is on screen: a view whose read merely failed keeps its last good
        // raw answer; only a server that said it has none (404) clears it.
        if (_rawServer != sv.baseUrl) {
          _rawEfforts = null;
          _rawHome = null;
          _rawServer = sv.baseUrl;
        }
        if (effortsJson.$1 != null || effortsJson.$2) _rawEfforts = effortsJson.$1;
        if (homeJson.$1 != null || homeJson.$2) _rawHome = homeJson.$1;
        unawaited(_writeCache(sv, nowJson, _rawEfforts, _rawHome));
        return true;
      } on McPeerException catch (e) {
        named ??= e.authority;
      } on ApiException catch (e) {
        if (e.status == 404) {
          unsupported++;
          whyNot[sv.baseUrl] = 'it has no Mission Control yet';
        } else {
          failures.add('${sv.name}: ${e.message}');
          whyNot[sv.baseUrl] = e.message;
        }
      } catch (e) {
        failures.add('${sv.name}: unreadable answer ($e)');
        whyNot[sv.baseUrl] = 'unreadable answer';
      }
      return false;
    }

    for (final sv in order) {
      if (asked.contains(sv.baseUrl)) continue;
      if (await tryOne(sv)) return;
      final a = named;
      if (a != null) {
        final target = serverForAuthority(list, a);
        if (target == null) {
          _fail(McStatus.notListed, "Mission Control is served by ${a.label} - add that server to this app's list");
          return;
        }
        if (!asked.contains(target.baseUrl) && await tryOne(target)) return;
        final why = whyNot[target.baseUrl] ?? 'it does not answer as Mission Control';
        _fail(McStatus.unreachable, "Mission Control's server (${target.name}) is not reachable: $why");
        return;
      }
    }
    if (failures.isEmpty && unsupported > 0) {
      _set(McStatus.unsupported, null, null,
          'This server has no Mission Control yet: it arrives with a server update');
      return;
    }
    _fail(McStatus.unreachable,
        failures.isEmpty ? 'No server answered for Mission Control' : 'No server answered: ${failures.join('; ')}');
  }

  /// A raw optional answer as its model; a malformed one reads as "unreadable", like any failed read.
  (T?, bool, String?) _parsed<T>((Map<String, dynamic>?, bool, String?) r, T Function(Map<String, dynamic>) from) {
    final m = r.$1;
    if (m == null) return (null, r.$2, r.$3);
    try {
      return (from(m), false, null);
    } catch (_) {
      return (null, false, 'unreadable answer');
    }
  }

  // --- #715: the last answer, kept for the next cold launch ------------------

  bool _primed = false;
  String? _rawServer;
  Map<String, dynamic>? _rawEfforts;
  Map<String, dynamic>? _rawHome;

  /// Paints MC's last answer (with its age, the banner's) before the first network read, so a cold
  /// start does not wait for the authority - and does not wait on a down machine. Only when the server
  /// that gave it is still configured; that server is then asked first. A live answer replaces it; a
  /// failed read keeps it with the reason ([_fail]). Best-effort, never throws.
  Future<void> _prime() async {
    if (_primed) return;
    _primed = true;
    if (_now != null) return;
    try {
      final prefs = await SharedPreferences.getInstance();
      final raw = prefs.getString(kMcCacheKey);
      if (raw == null) return;
      final m = jsonDecode(raw);
      if (m is! Map<String, dynamic>) return;
      final sv = serverForUrl(servers(), m['server'] as String?);
      final at = DateTime.tryParse('${m['at']}');
      final nowJson = m['now'];
      if (sv == null || at == null || nowJson is! Map<String, dynamic> || _now != null || _disposed) return;
      final now = McNow.fromJson(nowJson);
      McEfforts? efforts;
      McHome? home;
      try {
        final e = m['efforts'];
        if (e is Map<String, dynamic>) efforts = McEfforts.fromJson(e);
        final h = m['home'];
        if (h is Map<String, dynamic>) home = McHome.fromJson(h);
      } catch (_) {
        efforts = null;
        home = null;
      }
      _servedBy = sv;
      _rawServer = sv.baseUrl;
      _rawEfforts = efforts == null ? null : m['efforts'] as Map<String, dynamic>;
      _rawHome = home == null ? null : m['home'] as Map<String, dynamic>;
      _now = now;
      _efforts = efforts;
      _home = home;
      if (home != null) _noteHeard(home, at);
      _mergeHome();
      _at = at;
      _status = McStatus.ok;
      _message = 'Last known (not yet re-read), from ${sv.name}';
      if (!_disposed) notifyListeners();
    } catch (_) {/* best-effort: a bad cache is no cache */}
  }

  Future<void> _writeCache(ServerConfig sv, Map<String, dynamic> now, Map<String, dynamic>? efforts, Map<String, dynamic>? home) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(
          kMcCacheKey,
          jsonEncode({
            'server': sv.baseUrl,
            'at': (_at ?? DateTime.now()).toIso8601String(),
            'now': now,
            'efforts': efforts,
            'home': home,
          }));
    } catch (_) {/* best-effort */}
  }

  /// #561 - an optional view of [sv] (the efforts, #589 the home), as (answer, unsupported, why not).
  /// A server that said 404 within [effortsRetry] ([gone] holds when) is not asked again. Never throws.
  Future<(T?, bool, String?)> _readOptional<T>(ServerConfig sv, Map<String, DateTime> gone, Future<T> Function() read) async {
    final skip = gone[sv.baseUrl];
    if (skip != null && DateTime.now().isBefore(skip)) return (null, true, null);
    try {
      return (await read(), false, null);
    } on McPeerException {
      return (null, false, 'it is not the Mission Control server');
    } on ApiException catch (e) {
      if (e.status != 404) return (null, false, e.message);
      // The window starts where the ask was MADE: a poll that is skipped inside it must not slide
      // it on (every 10 s poll would, and an upgraded server would never be asked again).
      gone[sv.baseUrl] = DateTime.now().add(effortsRetry);
      return (null, true, null);
    } catch (e) {
      return (null, false, 'unreadable answer');
    }
  }

  void _applyEfforts(ServerConfig sv, (McEfforts?, bool, String?) r) {
    // No reason is kept for a failed read: nothing shows one (the last efforts stay).
    final (efforts, unsupported, _) = r;
    // Another server's efforts are never kept under this one's Now.
    if (_servedBy != null && _servedBy!.baseUrl != sv.baseUrl) _efforts = null;
    if (efforts != null) {
      _noEfforts.remove(sv.baseUrl);
      _efforts = efforts;
    } else if (unsupported) {
      _efforts = null;
    }
  }

  /// #589 - the home, by the same rules as [_applyEfforts].
  void _applyHome(ServerConfig sv, (McHome?, bool, String?) r) {
    final (home, unsupported, why) = r;
    if (_servedBy != null && _servedBy!.baseUrl != sv.baseUrl) _forgetHomeRead();
    if (home != null) {
      _noHome.remove(sv.baseUrl);
      _home = home;
      _homeMessage = null;
      _noteHeard(home, clock());
    } else if (unsupported) {
      _forgetHomeRead();
      _homeMessage = 'This server has no Now view yet: it arrives with a server update';
    } else {
      _homeMessage = 'The home could not be read: ${why ?? 'unreadable answer'}';
    }
  }

  /// #708 - every machine [home] says answered was heard from at [at].
  void _noteHeard(McHome home, DateTime at) {
    _homeAt = at;
    for (final s in home.servers) {
      if (s.ok) _heard[s.name] = at;
    }
  }

  void _forgetHomeRead() {
    _home = null;
    _homeAt = null;
    _heard.clear();
  }

  bool _supervisorDue() {
    final at = _supervisorAt;
    return at == null || clock().difference(at) >= supervisorEvery;
  }

  /// #729 - by the same rules as [_applyHome]. [gen]: an answer asked for before the person acted on a card
  /// is kept, but does not count as read, so the next round reads again.
  void _applySupervisor(ServerConfig sv, (SupervisorState?, bool, String?) r, int gen) {
    final (state, unsupported, why) = r;
    if (gen == _supervisorGen) _supervisorAt = clock();
    if (state != null) {
      _noSupervisor.remove(sv.baseUrl);
      _supervisor = state;
      _supervisorMessage = null;
      _supervisorReadGen = gen;
      _dropOldRefusals();
    } else if (unsupported) {
      _supervisor = null;
      _supervisorMessage = null;
    } else {
      _supervisorMessage = 'Supervisor cards could not be read: ${why ?? 'no answer'}';
    }
  }

  void _forgetSupervisor() {
    _supervisor = null;
    _supervisorMessage = null;
    _supervisorAt = null;
    _supervisorReadGen = -1;
  }

  /// #729 - [_home] with the supervisor's cards in it, but for [waitingSends] (#1023).
  void _mergeHome() {
    final home = _home;
    _shownHome = home?.withSupervisor([
      for (final c in supervisorCardsOf(_supervisor, home: home.allCards, now: clock()))
        if (!c.waitsToSend) c
    ]);
  }

  /// Something the screens read off this feed changed with no new read.
  void changed() {
    if (!_disposed) notifyListeners();
  }

  /// A failure keeps the last answer (if any) on screen, with the reason as [message].
  void _fail(McStatus status, String message) {
    if (_now != null && status == McStatus.unreachable) {
      _message = message;
      _askFailed = true;
      return;
    }
    _set(status, null, null, message);
  }

  void _set(McStatus status, McNow? now, ServerConfig? by, String? message) {
    _status = status;
    _askFailed = false;
    _now = now;
    _servedBy = by;
    _message = message;
    if (now == null) {
      _at = null;
      _efforts = null;
      _forgetHomeRead();
      _homeMessage = null;
      _forgetSupervisor();
      _shownHome = null;
    }
  }

  // --- actions on a card or a to-do: sent to the server that answered ------

  /// What the server said about the park message, as the end of a sentence.
  static String mcParkWords(McTodoResult r) {
    if (r.held) return '; its session is ${r.heldWords}';
    // Not told wins: a card moved again after a refusal must never read as "told".
    final why = r.refused;
    if (why != null) return ', but the session was not told: $why';
    if (r.uncertain) return '; the message may have reached the session';
    if (r.already) return '; its session was told before, so nothing was sent again';
    if (r.delivered) return '; the session was told to carry on';
    return '';
  }

  ApiClient _authority() {
    final sv = _servedBy;
    if (sv == null) throw const ApiException(0, 'Mission Control is not reachable right now');
    return client(sv);
  }

  /// #729 - decides the supervisor's card [card] ([McCard.proposal]) on the authority: `approve`,
  /// `dismiss`, `send` ([text]), `tell` ([note], [dontAsk]) or `later` ([hours]). The server can refuse;
  /// its reason is thrown ([ApiClient.decideSupervisorCard]).
  Future<Map<String, dynamic>> decideSupervisorCard(McCard card,
      {required String decision, String? text, String? note, bool? dontAsk, int? hours, int? anyway}) async {
    supervisorUnconfirmed.remove(card.id);
    supervisorUncertainWhy.remove(card.id);
    // #829 - a request that died (inside the Take it back window too) is not answered. Dismiss always goes:
    // the server takes it whatever the time (a close under way has none).
    final expires = card.expiresAt;
    if (decision != 'dismiss' && expires != null && !expires.isAfter(clock())) {
      _supervisorActed();
      throw ApiException(409, card.proposal?.request?.expiredWords ?? 'Expired, nothing was done.');
    }
    // #829 - an Approve held for Take it back was given to the card as it was read. If the close, or the message, has
    // since come back, its reason was not read: it is not sent. "Close anyway" names its reason; the server judges that.
    final latest = home?.requests.where((c) => c.id == card.id).firstOrNull?.proposal;
    if ((decision == 'approve' || decision == 'send') && anyway == null && latest?.request?.cameBack == true && latest?.at != card.proposal?.at) {
      _supervisorActed();
      throw ApiException(409, latest?.request?.stopped == true ? 'What keeps that session open has changed. Read the card again.' : 'This request has changed. Read the card again.');
    }
    try {
      final r = await _authority().decideSupervisorCard(card.proposal!.id, decision: decision, text: text, note: note, dontAsk: dontAsk, hours: hours, anyway: anyway);
      if (r['uncertain'] == true) {
        supervisorUnconfirmed.add(card.id);
        final why = r['reason'];
        if (why is String && why.isNotEmpty) supervisorUncertainWhy[card.id] = why;
      }
      if (decision != 'later') answered(card);
      return r;
    } finally {
      _supervisorActed();
    }
  }

  /// #729 - answers the escalated case [card] ([McCard.supCase]): `write` ([text]), `later` ([hours]),
  /// `tell` ([note]) or `resolve` ([how]). Refusals as [decideSupervisorCard].
  Future<void> decideSupervisorCase(McCard card, {required String action, String? text, String? note, int? hours, String? how}) async {
    supervisorUnconfirmed.remove(card.id);
    try {
      final r = await _authority().decideSupervisorCase(card.supCase!.id, action: action, text: text, note: note, hours: hours, how: how);
      if (r['uncertain'] == true) supervisorUnconfirmed.add(card.id);
      if (action != 'later') answered(card);
    } finally {
      _supervisorActed();
    }
  }

  void _supervisorActed() {
    _supervisorGen++;
    _supervisorAt = null;
    unawaited(refresh());
  }

  /// Moves [card] to My to-do: it leaves Needs you at the tap ([McCardLives.todo]). Returns what to tell
  /// the person.
  Future<String> addTodo(McCard card, {String? text}) async {
    final r = await lives.todo(card, () => _authority().mcAddTodo(card.id, text: text));
    unawaited(refresh());
    return 'On your to-do list${mcParkWords(r)}';
  }

  /// #522: the person did action [card]: its session is told once. #718: the card folds into "Done" at the
  /// tap; when it names PRs the server checks them first ([McTodoResult.notDone] opens the card again with
  /// the reason). Returns what to tell the person.
  Future<String> actionDone(McCard card) async {
    final r = await lives.done(card, () => _authority().mcActionDone(card.id));
    unawaited(refresh());
    return actionDoneWords(r);
  }

  /// What Done's answer [r] tells the person.
  static String actionDoneWords(McTodoResult r) {
    final notDone = r.notDone;
    if (notDone != null) return 'Not done: $notDone';
    final unread = r.unchecked.isEmpty ? '' : '; could not check ${r.unchecked.join(', ')}';
    // #882 - a click on Done is done: a held one only says when its session hears of it.
    if (r.held) return 'Done: ${r.heldWords}$unread';
    final why = r.refused;
    if (why != null) return 'Not told: $why';
    if (r.already) return 'Its session was already told';
    if (r.uncertain) return 'Marked done; the message may have reached the session$unread';
    return 'Done - the session was told to carry on$unread';
  }

  /// #547: [card]'s session is told the person answered its wait in another session. Returns what
  /// to tell the person; the card goes once the session has started on it.
  Future<String> tellAnswered(McCard card) async {
    final r = await _authority().mcTell(card.id);
    unawaited(refresh());
    if (r.held) return 'It will be ${r.heldWords}';
    final why = r.refused;
    if (why != null) return 'Not told: $why';
    if (r.uncertain) return 'The message may have reached the session';
    return 'The session was told it was answered in "${card.answeredIn?.name ?? 'another session'}"';
  }

  /// Hides [card] for [hours]. The card folds at once ([McCardLives.later]) and opens again if the server
  /// refuses (the error is thrown on, for the caller to say).
  Future<String> later(McCard card, int hours) async {
    if (_disposed) return '';
    await lives.later(card, hours, () => _authority().mcLater(card.id, hours));
    unawaited(refresh());
    return hours == 1 ? 'Hidden for an hour' : 'Hidden for $hours hours';
  }

  /// #712 - ends the Later of [card] now: its whole card is there again at once, and the server lists it
  /// on the next read. Throws the server's reason when it did not take it (the row stays).
  Future<String> bringBack(McCard card) async {
    if (_disposed) return '';
    await lives.bringBack(card, () => _authority().mcLaterCancel(card.id));
    unawaited(refresh());
    return 'Back in Answer now';
  }

  /// `done`, `reopen`, `back` (to Answer now) or `park` (tell its session again after a
  /// refusal). Returns what to tell the person, or null when there is nothing to say. A `done`,
  /// `reopen` or `back` shows at the tap ([todoActedFor], #711) and is undone if the server refuses.
  Future<String?> todoAction(McTodo todo, String action) async {
    McTodoActed? mine;
    if (action != 'park') {
      mine = McTodoActed(action);
      _todoActed[todo.id] = mine;
      if (!_disposed) notifyListeners();
    }
    final McTodoResult r;
    try {
      r = await _authority().mcTodoAction(todo.id, action);
    } catch (_) {
      if (mine != null && identical(_todoActed[todo.id], mine)) _todoActed.remove(todo.id);
      if (!_disposed) notifyListeners();
      rethrow;
    }
    // Judged by the reads that start after the server took it, not by the tap.
    mine?.mark = lives.readsStarted;
    // #724 - a card that comes back after the tick says the session still asks, not "back from your to-do".
    if (todo.cardId != null && (action == 'done' || action == 'reopen')) lives.todoTicked(todo.cardId!, action == 'done');
    unawaited(refresh());
    return action == 'park' ? 'Asked again${mcParkWords(r)}' : null;
  }

  // --- subjects (#508, #509): read from the server that answered ------------

  /// The subjects of [project] (of [area] too, when given). Throws when Mission Control
  /// is not reachable; a 404 is a server without the subjects route yet.
  Future<McSubjects> subjects({String? project, String? area, String? line}) =>
      _authority().mcSubjects(project: project, area: area, line: line);

  /// #523 - the lines of work (of [project] when given) and the configured ones.
  Future<McLines> lines({String? project}) => _authority().mcLines(project: project);

  /// #523 - moves [subject] to line [line], to a new line [name], or (neither) back to the
  /// rules. Throws [ApiException] with the server's reason; the next Now answer follows.
  Future<McMoveResult> moveLine(String subject, {String? line, String? name}) async {
    final r = await _authority().mcMoveLine(subject, line: line, name: name);
    unawaited(refresh());
    return r;
  }

  /// One subject by [key]; a 404 is a key the server does not know (any more).
  Future<McSubjectDetail> subject(String key) => _authority().mcSubject(key);

  // --- Start work (#512): asked of the server that answered ---------------------

  /// The machines a session can be started on, with the one the server suggests.
  Future<McMachines> machines() => _authority().mcMachines();

  /// Starts a session bound to [project] and [subjects] (or a [hunt]) on [server]; the
  /// next answer shows it under its subject. Throws [ApiException] with the server's reason.
  Future<McStartResult> start({
    required String project,
    List<String> subjects = const [],
    bool hunt = false,
    required String server,
    String? brief,
    String? line,
    String? lineName,
    String? mission,
  }) async {
    final r = await _authority().mcStart(
        project: project,
        subjects: subjects,
        hunt: hunt,
        server: server,
        brief: brief,
        line: line,
        lineName: lineName,
        mission: mission);
    unawaited(refresh());
    return r;
  }

  /// The session [r] started, as this app opens it: on its own server (the one that
  /// answered when it runs on the authority, else the configured server at its url), with
  /// the agent and readiness the server resolved (#147), as every other create flow opens
  /// the session it just made. Null when its server is not in this app's list.
  Session? startedSession(McStartResult r) {
    final sv = r.serverUrl == null ? _servedBy : serverForUrl(servers(), r.serverUrl);
    if (sv == null) return null;
    return Session(
      id: r.sessionId,
      name: r.name ?? '',
      cwd: '',
      status: 'idle',
      claudeSessionId: null,
      lastActivity: DateTime.now().millisecondsSinceEpoch,
      notifyLevel: 'important',
      server: sv,
      agent: r.agent,
      agentReady: r.agentReady,
    );
  }

  /// Tells every session in [sessions] [text], each through the gated prompt on ITS OWN
  /// server (found by url in this app's list), one after the other. Never throws: each
  /// session gets its answer - told, refused with the server's reason, or why it could
  /// not be asked.
  Future<List<(McSubjectSession, McPromptResult)>> tell(List<McSubjectSession> sessions, String text) async {
    final list = servers();
    final out = <(McSubjectSession, McPromptResult)>[];
    for (final s in sessions) {
      final sv = serverForUrl(list, s.serverUrl);
      if (sv == null) {
        out.add((s, McPromptResult(error: "its server (${s.server ?? s.serverUrl ?? 'unknown'}) is not in this app's list")));
        continue;
      }
      try {
        out.add((s, await client(sv).promptSession(s.id, text, card: 'tell')));
      } on ApiException catch (e) {
        out.add((s, McPromptResult(error: e.message)));
      } catch (e) {
        out.add((s, McPromptResult(error: '$e')));
      }
    }
    return out;
  }

  @override
  void dispose() {
    _disposed = true;
    _timer?.cancel();
    _stopHurry();
    lives
      ..removeListener(_livesChanged)
      ..dispose();
    super.dispose();
  }
}
