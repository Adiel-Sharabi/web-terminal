// #608 - which screen of this app is used, and from where a wait is answered.
//
// The SERVER owns the record shape and what passes (`lib/usage-log.js`): names only, never
// text. This app is its only client and says two things:
//
// * `X-WT-UI` on every request ([headerValue]): the screen on view, the device (kind,
//   platform, app version) and, on an answer, the card it came from. The answer routes log
//   it on the session's own server.
// * Screen visits and notification opens, batched to `POST /api/usage/ui-events` on the
//   first server in the list ([flush]): one event per visit (`screen`, `at`, `ms`), sent
//   every minute and when the app goes to the background.
//
// What "the screen on view" is: every screen claims its name with a [UiScreen] widget;
// a claim counts while its subtree's tickers run. Both ways a screen goes out of view
// turn them off: a page pushed over it (the Overlay builds a covered route offstage, under
// `TickerMode(enabled: false)`) and a hidden home (HomeShell's IndexedStack). A dialog or
// a sheet is not opaque, so the screen under it stays the screen: an answer given in a
// sheet is the screen's. The newest live claim is the screen. A visit ends when the screen
// changes or the app leaves the foreground.

import 'dart:async';
import 'dart:io' show Platform;

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:package_info_plus/package_info_plus.dart';

import '../api/api_client.dart';
import 'app_config.dart';

/// The device as the server's grammar names it.
class UiDevice {
  const UiDevice({required this.kind, required this.platform, this.app});

  /// `desktop`, `phone` or `tablet`.
  final String kind;

  /// `windows`, `android`, `ios`, `macos`, `linux` or `web`.
  final String platform;

  /// The app version (pubspec `version`, without the build number), or null until read.
  final String? app;

  Map<String, Object?> toJson() => {'kind': kind, 'platform': platform, 'app': ?app};
}

/// The device this app runs on. [shortestSideDp] is the window's shorter side in
/// logical pixels: a phone OS on 600 or more is a tablet (Flutter's own breakpoint).
UiDevice uiDeviceOf({required bool web, required String os, required double shortestSideDp, String? app}) {
  if (web) return UiDevice(kind: 'desktop', platform: 'web', app: app);
  final mobile = os == 'android' || os == 'ios';
  final platform = const {'windows', 'android', 'ios', 'macos', 'linux'}.contains(os) ? os : 'linux';
  return UiDevice(kind: mobile ? (shortestSideDp >= 600 ? 'tablet' : 'phone') : 'desktop', platform: platform, app: app);
}

/// The `X-WT-UI` header value for [screen], [device] and [card] (URL-query syntax).
String uiHeaderValue({String? screen, UiDevice? device, String? card}) => Uri(queryParameters: {
      'screen': ?screen,
      'card': ?card,
      'kind': ?device?.kind,
      'platform': ?device?.platform,
      'app': ?device?.app,
    }).query;

class _Claim {
  _Claim(this.name, this.order, this.fallback);
  String name;
  bool live = false;

  /// Mounting order. A page, a pane or a nested view mounts after what it sits on, so the
  /// latest live claim is the screen. Not the order of waking: two claims side by side are woken
  /// in no set order.
  final int order;

  /// The session list: it stays beside an open pane, which is then the screen.
  final bool fallback;
}

/// Whether [state] puts the app on view (true), takes it off (false), or says neither (null).
/// Windows never reaches `paused`: a minimised window stops at `hidden`.
bool? uiForegroundFor(AppLifecycleState state) => switch (state) {
      AppLifecycleState.resumed => true,
      AppLifecycleState.hidden || AppLifecycleState.paused || AppLifecycleState.detached => false,
      AppLifecycleState.inactive => null,
    };

/// A screen visit shorter than this is passing through (a route animating by), not use.
const Duration kUiMinVisit = Duration(milliseconds: 800);

/// Unsent events kept at most; the oldest go first when a server stays unreachable.
const int kUiQueueMax = 500;

/// Events in one POST (the server takes 200).
const int kUiBatchMax = 200;

class UiEvents {
  UiEvents({DateTime Function()? clock, Future<bool> Function(Map<String, Object?> body)? send})
      : _clock = clock ?? DateTime.now,
        _sendOverride = send;

  static final UiEvents instance = UiEvents();

  final DateTime Function() _clock;
  final Future<bool> Function(Map<String, Object?> body)? _sendOverride;

  final List<_Claim> _claims = [];
  int _order = 0;
  bool _foreground = true;
  String? _visitScreen;
  DateTime? _visitStart;
  final List<Map<String, Object?>> _queue = [];
  Timer? _timer;
  bool _sending = false;
  bool _serverLacksRoute = false;

  UiDevice? _device;
  String? _app;

  /// The device, read from the platform the first time it is asked (and when the app
  /// version arrives). Overridable for tests.
  @visibleForTesting
  UiDevice? deviceOverride;

  UiDevice get device {
    if (deviceOverride != null) return deviceOverride!;
    final cached = _device;
    if (cached != null && cached.app == _app) return cached;
    double side = 0;
    try {
      final views = WidgetsBinding.instance.platformDispatcher.views;
      if (views.isNotEmpty) {
        final v = views.first;
        side = v.physicalSize.shortestSide / v.devicePixelRatio;
      }
    } catch (_) {/* no binding yet */}
    final found = uiDeviceOf(web: kIsWeb, os: kIsWeb ? 'web' : Platform.operatingSystem, shortestSideDp: side, app: _app);
    if (side > 0) _device = found; // before the first frame a tablet has no size yet: ask again
    return found;
  }

  /// The screen on view, or null.
  String? get current {
    _Claim? top;
    for (final c in _claims) {
      if (!c.live) continue;
      if (top == null || (top.fallback && !c.fallback) || (top.fallback == c.fallback && c.order > top.order)) top = c;
    }
    return top?.name;
  }

  /// Runs [body] as an answer given on a card of kind [card]: whatever it sends names that card.
  /// A zone, because the socket a card's reply travels on is opened several awaits below the
  /// button that was pressed (`services/session_input.dart`).
  static T answering<T>(String card, T Function() body) => runZoned(body, zoneValues: {#wtUiCard: card});

  /// The card of the enclosing [answering], or null.
  static String? get answeringCard => Zone.current[#wtUiCard] as String?;

  /// The `X-WT-UI` value for a request made now; [card] names the card an answer came from.
  String headerValue({String? card}) => uiHeaderValue(screen: current, device: device, card: card ?? answeringCard);

  /// Reads the app version and starts the minute timer. Safe to call more than once.
  Future<void> start() async {
    _timer ??= Timer.periodic(const Duration(minutes: 1), (_) => unawaited(flush()));
    try {
      final info = await PackageInfo.fromPlatform();
      _app = info.version;
    } catch (_) {/* no version: sent without one */}
  }

  // --- claims (UiScreen) -------------------------------------------------------------

  Object claim(String name, {bool fallback = false}) {
    final c = _Claim(name, ++_order, fallback);
    _claims.add(c);
    return c;
  }

  void update(Object token, {required String name, required bool live}) {
    final c = token as _Claim;
    c.name = name;
    c.live = live;
    _recompute();
  }

  void release(Object token) {
    _claims.remove(token);
    _recompute();
  }

  /// The app came to (or left) the foreground: a visit never spans the background.
  void setForeground(bool foreground) {
    if (_foreground == foreground) return;
    _foreground = foreground;
    _recompute();
    if (!foreground) unawaited(flush());
  }

  /// A notification was opened: [kind] is the push's kind, [via] `push` (FCM) or `toast`
  /// (a desktop alert).
  void pushOpened(String? kind, {required String via}) {
    _enqueue({'type': 'push-open', 'kind': ?kind, 'via': via, 'at': _clock().millisecondsSinceEpoch});
  }

  /// #718 - a Mission Control card folded or came back ([McCardLives]): its session id, its kind, the
  /// lifecycle states it moved [from] and [to] and the [reason] slug. Never the card id: it holds names.
  void cardStep({String? session, required String kind, required String from, required String to, String? reason}) {
    _enqueue({'type': 'card', 'session': ?session, 'kind': kind, 'from': from, 'to': to, 'reason': ?reason,
        'at': _clock().millisecondsSinceEpoch});
  }

  void _recompute() {
    final next = _foreground ? current : null;
    if (next == _visitScreen) return;
    final now = _clock();
    final was = _visitScreen;
    final start = _visitStart;
    if (was != null && start != null) {
      final ms = now.difference(start).inMilliseconds;
      if (ms >= kUiMinVisit.inMilliseconds) {
        _enqueue({'type': 'screen', 'screen': was, 'at': start.millisecondsSinceEpoch, 'ms': ms});
      }
    }
    _visitScreen = next;
    _visitStart = next == null ? null : now;
  }

  void _enqueue(Map<String, Object?> e) {
    if (_serverLacksRoute) return;
    _queue.add(e);
    if (_queue.length > kUiQueueMax) _queue.removeRange(0, _queue.length - kUiQueueMax);
  }

  /// Unsent events (tests).
  @visibleForTesting
  List<Map<String, Object?>> get pending => List.unmodifiable(_queue);

  /// Sends what is queued; kept for the next try when the server cannot be reached. A
  /// server too old for the route (404) stops the sending for this run of the app.
  Future<void> flush() async {
    if (_sending || _queue.isEmpty || _serverLacksRoute) return;
    _sending = true;
    try {
      final batch = _queue.take(kUiBatchMax).toList();
      final body = <String, Object?>{'device': device.toJson(), 'events': batch};
      final ok = await (_sendOverride ?? _post)(body);
      if (ok) _queue.removeRange(0, batch.length);
    } catch (_) {
      // Unreachable: kept, tried again in a minute.
    } finally {
      _sending = false;
    }
  }

  Future<bool> _post(Map<String, Object?> body) async {
    final servers = AppConfig.servers;
    if (servers.isEmpty) return false;
    final client = ApiClient(servers.first);
    try {
      final r = await client.postUiEvents(body);
      if (r == null) {
        _serverLacksRoute = true;
        _queue.clear();
      }
      return r ?? false;
    } finally {
      client.close();
    }
  }
}

/// Claims [name] as the screen on view while this subtree is the top route's and shown.
/// [name] may change (the session screen's lens): the claim follows it.
class UiScreen extends StatefulWidget {
  const UiScreen({super.key, required this.name, required this.child, this.fallback = false, this.events});

  final String name;

  /// This is the screen only while no other claim is live ([_Claim.fallback]).
  final bool fallback;
  final Widget child;

  /// The tracker; [UiEvents.instance] when null (tests pass their own).
  final UiEvents? events;

  @override
  State<UiScreen> createState() => _UiScreenState();
}

class _UiScreenState extends State<UiScreen> {
  late final UiEvents _events = widget.events ?? UiEvents.instance;
  late final Object _token = _events.claim(widget.name, fallback: widget.fallback);

  bool _live() => TickerMode.valuesOf(context).enabled;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _events.update(_token, name: widget.name, live: _live());
  }

  @override
  void didUpdateWidget(UiScreen old) {
    super.didUpdateWidget(old);
    if (old.name != widget.name) _events.update(_token, name: widget.name, live: _live());
  }

  @override
  void dispose() {
    _events.release(_token);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
