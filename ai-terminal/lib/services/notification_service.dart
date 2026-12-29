/// Renders the app's own notifications from content-free FCM wake-ups.
///
/// FCM messages are data-only; this service turns a `{kind, sessionId,
/// serverName, origin}` payload into a visible, channeled notification. Its words are
/// never in the push: they are read from the server that sent it (`origin`), over the
/// private network (#830). When that fails, only the locally-cached session name is left.
/// It also owns the SharedPreferences session-name cache that
/// [showFromPush] reads and [SessionRepository] writes.
///
/// The critical path is [showFromPush] running in the FCM **background
/// isolate** with the app killed: it must be self-sufficient (its own
/// [init]) and never throw.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';
import 'dart:ui' show Color, DartPluginRegistrant;

import 'package:flutter/foundation.dart' show visibleForTesting;

import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../util/notif_answer.dart';
import '../util/notif_ledger.dart';
import 'notification_answer.dart';
import 'server_store.dart';

/// Top-level background handler for a notification button that does not open the app: the answer
/// buttons of a waiting question (#1026). Runs in its own isolate, with the app closed too.
/// (A tap that opens the app is read from the launch payload, [NotificationService.initialTap].)
@pragma('vm:entry-point')
Future<void> notificationTapBackground(NotificationResponse response) async {
  DartPluginRegistrant.ensureInitialized();
  try {
    await NotificationService.init();
    await NotificationAnswer.press(response);
  } finally {
    // The broadcast stays alive until this is said, so the send is not frozen halfway.
    await NotificationService.pressDone(response);
  }
}

/// #823 - the id of the "Notify level" button on a phone notification.
const String kNotifyLevelActionId = 'notify-level';

/// #814 - the push kind that says the Claude logins need the owner (server #797): a
/// renewal waits for their Authorize, or a due one could not be started (nothing to
/// click yet), so the words promise neither. Always about no session.
const String kClaudeReloginKind = 'claude-relogin';

/// #814 - its title. Content-free: no account and no machine name.
const String kClaudeReloginTitle = 'Claude logins need your attention';

/// #763 - the push kind that says an access key which renews by itself has not: it ends soon, or
/// has ended. Always about no session, and its tap only opens the app.
const String kAccessKeyKind = 'access-key';
const String kAccessKeyTitle = 'An access key needs your attention';

/// #868 - the kind of the one desktop toast for several alerts a quiet hold kept back.
const String kHeldSummaryKind = 'held-summary';

/// The pushes that are about a server, never a session.
const Set<String> kServerKinds = {kClaudeReloginKind, kAccessKeyKind};

/// A tapped notification: the session it is about and the kind of push that raised it
/// (`approval`, `owner-wait`, ...). The kind decides where the tap goes (#492).
class NotificationTap {
  const NotificationTap(this.sessionId, this.kind, {this.pickLevel = false, this.serverName, this.summary = false, this.requestId});

  /// #829 - the alert of a request waiting for approval: the tap opens its pop-up. [sessionId] is
  /// then the session the request is about, empty when it is about none.
  final String? requestId;

  /// #830 - the notification spoke for several sessions ([sessionId] is its top one), or (#763) for a
  /// request about [sessionId] that waits for Approve: the tap goes to Now, on its card.
  final bool summary;

  /// Empty for a tap about no session: [kClaudeReloginKind], and a request that waits for the
  /// owner's Approve and hangs on none (#763).
  final String sessionId;

  /// #814 - the server that pushed. Set only for a [kClaudeReloginKind] tap.
  final String? serverName;

  /// #823 - the "Notify level" button was pressed, not the notification itself.
  final bool pickLevel;

  /// Null for a payload from before the kind was carried.
  final String? kind;

  @override
  bool operator ==(Object other) =>
      other is NotificationTap &&
      other.sessionId == sessionId &&
      other.kind == kind &&
      other.pickLevel == pickLevel &&
      other.summary == summary &&
      other.serverName == serverName &&
      other.requestId == requestId;

  @override
  int get hashCode => Object.hash(sessionId, kind, pickLevel, serverName, summary, requestId);

  @override
  String toString() =>
      'NotificationTap($sessionId, $kind${pickLevel ? ', pickLevel' : ''}${summary ? ', summary' : ''}${serverName == null ? '' : ', $serverName'}${requestId == null ? '' : ', request $requestId'})';
}

/// Creates channels and renders notifications from FCM payloads.
class NotificationService {
  NotificationService._();

  static final FlutterLocalNotificationsPlugin _plugin =
      FlutterLocalNotificationsPlugin();
  static final StreamController<NotificationTap> _tapController =
      StreamController<NotificationTap>.broadcast();
  static bool _initialized = false;

  /// SharedPreferences key holding the JSON session-name cache map.
  static const String nameCachePrefKey = 'wt_session_names';

  /// Approval channel id (importance MAX, long vibration).
  static const String channelApproval = 'wt_approval';

  /// API-error channel id (importance HIGH).
  static const String channelApiError = 'wt_api_error';

  /// Owner-wait channel id (#492; importance HIGH): a session waits on the owner.
  static const String channelOwnerWait = 'wt_owner_wait';

  /// Idle/updates channel id (importance LOW, silent).
  static const String channelIdle = 'wt_idle';

  /// Emits a tapped notification (foreground taps). Cold-start taps are read via
  /// [initialTap].
  static Stream<NotificationTap> get onNotificationTap => _tapController.stream;

  /// Initializes the plugin and creates the notification channels. Idempotent
  /// and safe to call from the background isolate.
  static Future<void> init() async {
    if (_initialized) return;
    _initialized = true;
    const androidInit =
        AndroidInitializationSettings('@mipmap/ic_launcher');
    // Desktop (issue #16): the same plugin renders OS toasts on Windows/Linux/
    // macOS. Windows needs a stable AppUserModelId + GUID to own its toasts.
    const windowsInit = WindowsInitializationSettings(
      appName: 'AiTerminal',
      appUserModelId: 'net.hilashnet.aiTerminal',
      guid: '2f6c9a1e-3b7d-4e5a-9c2f-8a1b4d6e7f30',
    );
    const linuxInit =
        LinuxInitializationSettings(defaultActionName: 'Open');
    const darwinInit = DarwinInitializationSettings();
    await _plugin.initialize(
      settings: const InitializationSettings(
        android: androidInit,
        windows: windowsInit,
        linux: linuxInit,
        macOS: darwinInit,
      ),
      onDidReceiveNotificationResponse: _onForegroundTap,
      onDidReceiveBackgroundNotificationResponse: notificationTapBackground,
    );
    await _createChannels();
  }

  /// Renders a local OS notification directly (no FCM), used by the desktop
  /// alert path (issue #16). [kind] is `approval` / `apierror` / `idle`; the
  /// body is built from [name] exactly like the phone push. Never throws.
  static Future<void> showLocal({
    required String sessionId,
    required String serverName,
    required String kind,
    required String name,
  }) async {
    try {
      await init();
      final spec = _specFor(kind);
      if (spec == null) return;
      final body = buildBody(kind, name);
      final title = serverName.isEmpty ? 'AiTerminal' : serverName;
      final key = notifKey(sessionId);
      await _plugin.show(
        id: key.id,
        title: title,
        body: body,
        notificationDetails: NotificationDetails(
          android: AndroidNotificationDetails(
            spec.channelId,
            spec.channelName,
            importance: spec.importance,
            priority: spec.priority,
            tag: key.tag,
            autoCancel: true,
            styleInformation: BigTextStyleInformation(body),
          ),
          windows: const WindowsNotificationDetails(),
          linux: const LinuxNotificationDetails(),
          macOS: const DarwinNotificationDetails(),
        ),
        payload: payloadFor(kind, sessionId, serverName),
      );
    } catch (_) {
      // Best-effort — a desktop toast failure must never break the app.
    }
  }

  /// #868 - the desktop's one toast for [count] sessions whose hold ended together. Its tap is a
  /// summary's: it opens the app on Now. Never throws.
  static Future<void> showHeldSummary(int count) async {
    try {
      await init();
      final key = notifKey(kHeldSummaryKind);
      await _plugin.show(
        id: key.id,
        title: 'AiTerminal',
        body: '$count sessions need you',
        notificationDetails: const NotificationDetails(
          windows: WindowsNotificationDetails(),
          linux: LinuxNotificationDetails(),
          macOS: DarwinNotificationDetails(),
        ),
        payload: payloadFor(kHeldSummaryKind, '', '', count: count),
      );
    } catch (_) {
      // Best-effort: a failed toast must never break the app.
    }
  }

  /// Builds a notification from a content-free FCM [data] payload
  /// (`{kind, sessionId, serverName, ...}`).
  ///
  /// `kind == 'clear'` cancels the session's notification instead of posting. Whether it
  /// does, and whether an alert is still news, is [NotifLedger]'s call (#748): a clear names
  /// the kind it retracts (`clears`), and both are ordered by the server's `ts`.
  /// Pushes are handled one at a time ([_pushQueue]), so a clear never races an alert.
  /// The words come from the server that pushed ([readAttention]), asked for before the push
  /// takes its turn. (Android runs background pushes one after the other, so there a server that
  /// does not answer costs each push [kWordsWait].)
  /// Some pushes name no session and are shown all the same: the [kServerKinds] (#814), the alert of a
  /// request (`requestId`, #829), which has its own notification, and an `owner-wait` without one (#763, from
  /// a server older than 1.198.0); any other kind without a session is dropped. Never throws.
  static Future<void> showFromPush(Map<String, String> data) {
    final kind = data['kind'] ?? '';
    final sessionId = data['sessionId'] ?? '';
    final origin = data['origin'] ?? '';
    final info = kind == 'clear' || kServerKinds.contains(kind) || sessionId.isEmpty || origin.isEmpty || _requestOf(data) != null
        ? Future<AttentionInfo?>.value()
        : _read(origin, sessionId);
    final question = _mayAsk(data) ? _question(origin, sessionId) : Future<PendingQuestion?>.value();
    final next = _pushQueue.then((_) => _showFromPush(data, info, question));
    _pushQueue = next.catchError((_) {});
    return next;
  }

  static Future<void> _pushQueue = Future.value();

  /// #829 - the request a push is about, or null.
  static String? _requestOf(Map<String, String> data) {
    final id = data['requestId'];
    return id == null || id.isEmpty ? null : id;
  }

  /// How long a notification waits for its words: Android gives a background push about 20 s.
  static const Duration kWordsWait = Duration(seconds: 5);

  /// Reads what a push is about from the server at `origin` (`GET /api/sessions/:id/attention`).
  /// Only a server configured in this app is asked, so its token never goes anywhere else.
  @visibleForTesting
  static Future<AttentionInfo?> Function(String origin, String sessionId) readAttention = _readAttention;

  static Future<AttentionInfo?> _readAttention(String origin, String sessionId) async {
    final server = await ServerStore.storedServer(origin);
    if (server == null) return null;
    final client = ApiClient(server);
    try {
      return await client.attention(sessionId);
    } finally {
      client.close();
    }
  }

  static Future<AttentionInfo?> _read(String origin, String sessionId) async {
    try {
      return await readAttention(origin, sessionId).timeout(kWordsWait);
    } catch (_) {
      return null; // no answer: shown without its words
    }
  }

  /// #1026 - whether the push may be about a question a button can answer: one session's
  /// approval or "waits on you", from a server that can be asked. Not a summary, not a request.
  static bool _mayAsk(Map<String, String> data) {
    final kind = data['kind'];
    return (kind == 'approval' || kind == 'owner-wait') &&
        (data['sessionId'] ?? '').isNotEmpty &&
        (data['origin'] ?? '').isNotEmpty &&
        (int.tryParse(data['count'] ?? '') ?? 1) <= 1 &&
        _requestOf(data) == null &&
        requestBody(data['ask'], null) == null;
  }

  /// #1026 - reads the question a session waits on from the server at `origin`.
  @visibleForTesting
  static Future<PendingQuestion?> Function(String origin, String sessionId) readQuestion = _readQuestion;

  static Future<PendingQuestion?> _readQuestion(String origin, String sessionId) async {
    final server = await ServerStore.storedServer(origin);
    if (server == null) return null;
    final client = ApiClient(server);
    try {
      return await client.pendingQuestion(sessionId);
    } finally {
      client.close();
    }
  }

  static Future<PendingQuestion?> _question(String origin, String sessionId) async {
    try {
      return await readQuestion(origin, sessionId).timeout(kWordsWait);
    } catch (_) {
      return null; // no answer: shown without buttons, on time
    }
  }

  static Future<void> _showFromPush(Map<String, String> data, Future<AttentionInfo?> words, Future<PendingQuestion?> question) async {
    try {
      final kind = data['kind'] ?? '';
      final sessionId = data['sessionId'] ?? '';
      final serverName = data['serverName'] ?? '';
      // #814 - about no session: the server counts it as sent, so it must be shown.
      if (kind == kClaudeReloginKind) {
        await _showAboutServer(kind, kClaudeReloginTitle, buildBody(kind, null), serverName);
        return;
      }
      if (kind == kAccessKeyKind) {
        await _showAboutServer(kind, kAccessKeyTitle, buildBody(kind, serverName), serverName);
        return;
      }
      final requestId = _requestOf(data);
      if (requestId != null) {
        await _showRequestPush(requestId, data);
        return;
      }
      if (sessionId.isEmpty) {
        if (kind == 'owner-wait') await _showRequest(serverName, data['ask']);
        return;
      }

      final key = notifKey(sessionId);
      final tag = key.tag;
      final id = key.id;

      final ts = int.tryParse(data['ts'] ?? '');
      if (kind == 'clear') {
        final cancel = await _withLedger((l) => l.clear(sessionId, data['clears'] ?? '', ts));
        if (cancel) await _plugin.cancel(id: id, tag: tag);
        return;
      }

      final spec = _specFor(kind);
      if (spec == null) return; // unknown kind — nothing to render
      if (await _staleAlert(sessionId, kind, ts)) return;

      final info = await words;
      final count = int.tryParse(data['count'] ?? '');
      if (isOver(kind, info, count: count)) return;
      final cached = await _lookupName(sessionId);
      // #1026 - a question a button can answer says itself and its options, from the one object
      // the buttons are made of. One already answered from here gets no buttons again.
      final asked = await question;
      var offer = asked != null && answerableFromNotification(asked) ? asked : null;
      final ref = offer == null ? null : AnswerRef.of(data['origin']!, offer);
      if (ref != null && await NotificationAnswer.isTaken(ref.markKey(sessionId))) offer = null;
      var (:title, :body) = wordsFor(kind,
          name: cached ?? info?.name, serverName: serverName, info: info, count: count, asked: (data['origin'] ?? '').isNotEmpty, ask: data['ask']);
      if (offer != null) {
        title = titleFor(cached ?? info?.name, serverName);
        body = answerBody(offer.questions.single);
      }

      await showSession(
        kind: kind,
        sessionId: sessionId,
        serverName: serverName,
        title: title,
        body: body,
        count: count,
        silent: data['silent'] == '1', // #830 - one sound for a batch
        request: kind == 'owner-wait' && requestBody(data['ask'], null) != null,
        question: offer?.questions.single,
        answer: offer == null ? null : ref,
      );
      await _withLedger((l) => l.shown(sessionId, kind, ts, count: count));
    } catch (_) {
      // A malformed/partial push must never crash the background isolate.
    }
  }

  /// Posts into [sessionId]'s notification: a push, or (#1026) the next page of a question's
  /// buttons. With [question] and [answer] it carries the answer buttons.
  static Future<void> showSession({
    required String kind,
    required String sessionId,
    required String serverName,
    required String title,
    required String body,
    int? count,
    bool silent = false,
    bool request = false,
    PendingQuestionItem? question,
    AnswerRef? answer,
    int? timeoutAfter,
  }) async {
    final spec = _specFor(kind) ?? _specFor('owner-wait')!;
    final key = notifKey(sessionId);
    await _plugin.show(
      id: key.id,
      title: title,
      body: body,
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          spec.channelId,
          spec.channelName,
          importance: spec.importance,
          priority: spec.priority,
          tag: key.tag,
          groupKey: 'wt_group_$serverName',
          silent: silent,
          autoCancel: true,
          timeoutAfter: timeoutAfter,
          actions: actionsFor(count: count, answers: question == null || answer == null ? const [] : answerButtons(question, answer.page)),
          styleInformation: BigTextStyleInformation(body),
        ),
      ),
      payload: payloadFor(kind, sessionId, serverName, count: count, request: request, answer: answer),
    );
  }

  /// #1026 - what became of a button press: its own notification, so neither a clear nor the
  /// session's next alert erases it. Silent; its tap opens the session.
  static Future<void> showAnswerNotice({
    required String kind,
    required String sessionId,
    required String serverName,
    required String body,
    int? timeoutAfter,
  }) async {
    final spec = _specFor('owner-wait')!;
    final key = notifKey('answer-$sessionId');
    final title = titleFor(await _lookupName(sessionId), serverName);
    await _plugin.show(
      id: key.id,
      title: title,
      body: body,
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          spec.channelId,
          spec.channelName,
          importance: spec.importance,
          priority: spec.priority,
          tag: key.tag,
          silent: true,
          autoCancel: true,
          timeoutAfter: timeoutAfter,
          styleInformation: BigTextStyleInformation(body),
        ),
      ),
      payload: payloadFor(kind, sessionId, serverName),
    );
  }

  /// The title of a session's notification: the session and its machine, or the machine alone.
  static String titleFor(String? name, String serverName) {
    final server = serverName.isEmpty ? 'Web Terminal' : serverName;
    return name == null || name.isEmpty ? server : '$name · $server';
  }

  /// #1026 - the name this phone last saw for [sessionId], or null.
  static Future<String?> cachedName(String sessionId) => _lookupName(sessionId);

  /// #1026 - tells Android the press is handled, so its broadcast may end.
  static Future<void> pressDone(NotificationResponse response) async {
    final id = response.id, action = response.actionId;
    if (id == null || action == null) return;
    try {
      await _plugin.resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>()?.actionHandled(id, action);
    } catch (_) {/* the receiver ends by itself */}
  }

  /// #829 - a push about a request waiting for approval: its own notification (no other push of
  /// the session replaces it), saying what is asked, and taken back by its own clear. The push
  /// is content-free, so the words are [requestBody]'s, with the cached name of the session it is about.
  static Future<void> _showRequestPush(String requestId, Map<String, String> data) async {
    final kind = data['kind'] ?? '';
    final slot = _requestSlot(requestId);
    final ts = int.tryParse(data['ts'] ?? '');
    if (kind == 'clear') {
      final key = notifKey(slot);
      final cancel = await _withLedger((l) => l.clear(slot, data['clears'] ?? '', ts));
      if (cancel) await _plugin.cancel(id: key.id, tag: key.tag);
      return;
    }
    if (kind != 'owner-wait' || await _staleAlert(slot, kind, ts)) return;
    final sessionId = data['sessionId'] ?? '';
    final target = sessionId.isEmpty ? null : await _lookupName(sessionId);
    final serverName = data['serverName'] ?? '';
    await showRequest(
      requestId: requestId,
      sessionId: sessionId,
      serverName: serverName,
      title: serverName.isEmpty ? 'Web Terminal' : serverName,
      body: requestBody(data['ask'], target) ?? 'A request waits for your Approve',
      silent: data['silent'] == '1',
    );
    await _withLedger((l) => l.shown(slot, kind, ts));
  }

  static String _requestSlot(String requestId) => 'req-$requestId';

  /// #829 - posts the notification of request [requestId]: the phone's push, and the desktop's
  /// toast. A tap carries the request's id and opens its pop-up.
  static Future<void> showRequest({
    required String requestId,
    required String title,
    required String body,
    String sessionId = '',
    String serverName = '',
    bool silent = false,
  }) async {
    try {
      await init();
      final spec = _specFor('owner-wait')!;
      final key = notifKey(_requestSlot(requestId));
      await _plugin.show(
        id: key.id,
        title: title,
        body: body,
        notificationDetails: NotificationDetails(
          android: AndroidNotificationDetails(
            spec.channelId,
            spec.channelName,
            importance: spec.importance,
            priority: spec.priority,
            tag: key.tag,
            silent: silent,
            autoCancel: true,
            styleInformation: BigTextStyleInformation(body),
          ),
          windows: const WindowsNotificationDetails(),
          linux: const LinuxNotificationDetails(),
          macOS: const DarwinNotificationDetails(),
        ),
        payload: payloadFor('owner-wait', sessionId, serverName, requestId: requestId),
      );
    } catch (_) {
      // Best-effort: a failed toast must never break the app.
    }
  }

  /// A notice about a server and no session ([kServerKinds]), on the "Waiting on you" channel. One id per
  /// kind, so the next one replaces it: the Claude logins (#814) have one for all servers and leave
  /// [serverName] to the payload (the tap asks that server), an access key has one per server.
  static Future<void> _showAboutServer(String kind, String title, String body, String serverName) async {
    final spec = _specFor(kind)!;
    final key = notifKey(kind == kClaudeReloginKind ? kind : '$kind-$serverName');
    await _plugin.show(
      id: key.id,
      title: title,
      body: body,
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          spec.channelId,
          spec.channelName,
          importance: spec.importance,
          priority: spec.priority,
          tag: key.tag,
          autoCancel: true,
          styleInformation: BigTextStyleInformation(body),
        ),
      ),
      payload: payloadFor(kind, '', serverName),
    );
  }

  /// #763 - a request that hangs on no session (the Duet bridge asks for a new session, or
  /// for an Azure DevOps change): its card waits on Now, and nothing else says so. One id,
  /// so a second request replaces the first: Now lists them all. It has no "Notify level"
  /// button (there is no session to set one on).
  static Future<void> _showRequest(String serverName, String? ask) async {
    final spec = _specFor('owner-wait')!;
    final key = notifKey('owner-request');
    final body = requestBody(ask, null) ?? 'A request waits for your Approve';
    await _plugin.show(
      id: key.id,
      title: serverName.isEmpty ? 'Web Terminal' : serverName,
      body: body,
      notificationDetails: NotificationDetails(
        android: AndroidNotificationDetails(
          spec.channelId,
          spec.channelName,
          importance: spec.importance,
          priority: spec.priority,
          tag: key.tag,
          autoCancel: true,
          styleInformation: BigTextStyleInformation(body),
        ),
      ),
      payload: payloadFor('owner-wait', '', serverName),
    );
  }

  /// #763 - the words of a request that waits for the owner's Approve: [ask] is the class the push names
  /// (lib/fcm.js), [name] the session it is about. Null for a push that is no request (or from an older server).
  @visibleForTesting
  static String? requestBody(String? ask, String? name) {
    final n = (name == null || name.isEmpty) ? 'a session' : name;
    return switch (ask) {
      'start' => 'Claude asks to start a new session. Approve or dismiss.',
      'message' => 'Claude asks to send a message to $n. Approve or dismiss.',
      'close' => 'Claude asks to close $n. Approve or dismiss.',
      'devops' => 'Claude asks to change Azure DevOps. Approve or dismiss.',
      'restart' => 'Claude asks to restart a server. Approve or dismiss.',
      _ => null,
    };
  }

  /// #823 - the buttons of a phone notification. A held summary ([count] > 1) is
  /// about many sessions, so it has none. The notification stays after a press: what
  /// it reports is still unread. #1026 - [answers] come first (a press answers without opening
  /// the app, and needs the phone unlocked); "Notify level" only when there is room for it.
  @visibleForTesting
  static List<AndroidNotificationAction> actionsFor({int? count, List<AnswerButton> answers = const []}) => [
        for (final b in answers)
          AndroidNotificationAction(b.id, b.title, cancelNotification: false, authenticationRequired: b.answers),
        if ((count == null || count <= 1) && answers.length < kMaxNotificationActions)
          const AndroidNotificationAction(kNotifyLevelActionId, 'Notify level',
              showsUserInterface: true, cancelNotification: false),
      ];

  /// The (id, tag) a session's notification is posted AND cancelled under.
  /// Centralized so `show*` and [cancelForSession] target the exact same OS
  /// notification — the id is a stable per-session hash, the tag namespaces it.
  /// Exposed for tests to lock the contract that show and cancel agree.
  @visibleForTesting
  static ({int id, String tag}) notifKey(String sessionId) =>
      (id: _stableId(sessionId), tag: 'wt-$sessionId');

  /// Cancels this device's OS notification for [sessionId] — used when the user
  /// opens/views the session locally (#2). The FCM 'clear' round-trip only
  /// dismisses *other* devices and does not fire while this app is foreground,
  /// so the local open must cancel directly. Mirrors the id/tag the `show*`
  /// paths post with (via [notifKey]) so the right notification is targeted.
  /// Never throws.
  static Future<void> cancelForSession(String sessionId) async {
    if (sessionId.isEmpty) return;
    final key = notifKey(sessionId);
    try {
      await _plugin.cancel(id: key.id, tag: key.tag);
      await _withLedger((l) => l.cancelled(sessionId));
    } catch (_) {
      // A cancel failure must never break session open.
    }
  }

  /// #830 - whether what the push reported has already ended by the time its words were read:
  /// the server marks the very alert (same kind) cleared. A summary speaks for several sessions
  /// and is always shown.
  @visibleForTesting
  static bool isOver(String kind, AttentionInfo? info, {int? count}) =>
      (count == null || count <= 1) && info != null && info.kind == kind && info.cleared == true;

  /// #830 - what a phone notification says. With the server's words ([info]): the session and its
  /// machine on top, then what is asked or what was done. Without them: what [buildBody] can tell,
  /// and ([asked]) that the details could not be read.
  @visibleForTesting
  static ({String title, String body}) wordsFor(String kind,
      {String? name, required String serverName, AttentionInfo? info, int? count, bool asked = false, String? ask}) {
    final server = serverName.isEmpty ? 'Web Terminal' : serverName;
    final known = info != null && info.kind == kind;
    final reason = known ? (info.reason ?? '').trim() : '';
    if (count != null && count > 1) {
      // The supervisor's summary lists what waits, a line each; its first line is the title's.
      final nl = kind == 'owner-wait' ? reason.indexOf('\n') : -1;
      final head = buildBody(kind, null, count: count);
      return nl < 0 ? (title: server, body: head) : (title: head, body: reason.substring(nl + 1));
    }
    final said = known ? _clip((info.summary ?? '').isNotEmpty ? info.summary! : info.lastMessage ?? '') : '';
    final text = switch (kind) {
      'idle' => said.isEmpty ? '' : 'Finished: $said',
      'approval' => (info?.asked ?? '').isNotEmpty ? info!.asked! : reason,
      _ => reason,
    };
    if (text.isNotEmpty) return (title: titleFor(name, serverName), body: text);
    // #763 - a request says what is asked by itself, without its server's words.
    final request = kind == 'owner-wait' ? requestBody(ask, name) : null;
    if (request != null) return (title: server, body: request);
    final plain = buildBody(kind, name);
    return (title: server, body: asked && info == null ? '$plain. Could not read the details from its server.' : plain);
  }

  static String _clip(String s) => s.length <= 300 ? s : '${s.substring(0, 299).trimRight()}…';

  /// Pure body builder (unit-tested): maps a [kind] + optional [name] to the
  /// notification body. A null/empty [name] falls back to `A session`.
  ///
  /// [count] > 1 is a held summary (#699): one push for everything that came in
  /// during quiet hours, so the body counts instead of naming one session.
  static String buildBody(String kind, String? name, {int? count}) {
    final n = (name == null || name.isEmpty) ? 'A session' : name;
    if (count != null && count > 1) {
      if (kind == 'owner-wait') return '$count things wait on you';
      return '$count sessions while it was quiet';
    }
    switch (kind) {
      case 'approval':
        return '$n needs your approval';
      case 'apierror':
        return '$n stopped — API error';
      case 'idle':
        return '$n finished';
      case 'autoresume':
        return '$n resumed on its own';
      case 'owner-wait':
        return '$n waits on you';
      case kClaudeReloginKind:
        return 'Open Claude logins on your PC';
      case kAccessKeyKind:
        return 'A key that something uses to reach ${name == null || name.isEmpty ? 'a server' : name} did not renew itself. It ends soon, or has ended';
      default:
        return n;
    }
  }

  /// The SharedPreferences cache key for a session.
  ///
  /// Keyed by [sessionId] alone (a globally-unique UUID): FCM payloads carry
  /// `serverName` but no base URL, so a server-scoped key could not be
  /// reconstructed at push time. This deviates from the UI spec's
  /// `baseUrl|sessionId` key by design.
  static String nameCacheKey(String sessionId) => sessionId;

  /// Merges [entries] (`nameCacheKey → name`) into the persisted name cache.
  /// Best-effort — swallows storage errors.
  static Future<void> updateNameCache(Map<String, String> entries) async {
    if (entries.isEmpty) return;
    try {
      final prefs = await SharedPreferences.getInstance();
      final map = _readCache(prefs)..addAll(entries);
      await prefs.setString(nameCachePrefKey, jsonEncode(map));
    } catch (_) {/* best-effort */}
  }

  /// Returns the notification that cold-started the app, or `null` if the app was
  /// launched normally.
  static Future<NotificationTap?> initialTap() async {
    try {
      // Ensure the plugin is initialized first. On Windows the launch-details
      // read throws a StateError until `initialize()` has run, and on a cold
      // toast launch nobody may have called init() yet (issue #20). init() is
      // idempotent, so this is cheap on the mobile path where it already ran.
      await init();
      final details = await _plugin.getNotificationAppLaunchDetails();
      if (details?.didNotificationLaunchApp ?? false) {
        final r = details!.notificationResponse;
        return tapFromPayload(r?.payload, actionId: r?.actionId);
      }
    } catch (_) {/* ignore */}
    return null;
  }

  // --- internals ----------------------------------------------------------

  static void _onForegroundTap(NotificationResponse response) {
    final tap = tapFromPayload(response.payload, actionId: response.actionId);
    if (tap != null && !_tapController.isClosed) {
      _tapController.add(tap);
    }
  }

  /// Extracts the `sessionId` from a notification payload (the `{sessionId,
  /// serverName}` JSON set on every toast/push). Returns null for a
  /// null/empty/malformed payload or one without a sessionId. Exposed for tests
  /// because it is the routing key for every notification tap (issue #20).
  @visibleForTesting
  static String? sessionIdFromPayload(String? payload) =>
      _sessionIdFromPayload(payload);

  /// The tap a notification [payload] stands for: its `sessionId` and `kind`. Null
  /// under the same conditions as [sessionIdFromPayload]; a missing or non-string kind
  /// reads as null.
  @visibleForTesting
  static NotificationTap? tapFromPayload(String? payload, {String? actionId}) {
    // #814 - the one tap with no session.
    try {
      final j = jsonDecode(payload ?? '');
      if (j is Map && j['kind'] == kClaudeReloginKind) {
        final server = j['serverName'];
        return NotificationTap('', kClaudeReloginKind, serverName: server is String ? server : null);
      }
      if (j is Map && j['kind'] == kAccessKeyKind) return null; // #763 - there is no screen for it: the tap opens the app where it was
    } catch (_) {/* not JSON: no tap, below */}
    // #829 - a request's tap: it may be about no session.
    try {
      final j = jsonDecode(payload ?? '');
      if (j is Map && j['requestId'] is String && (j['requestId'] as String).isNotEmpty) {
        final session = j['sessionId'];
        final kind = j['kind'];
        return NotificationTap(session is String ? session : '', kind is String ? kind : null, requestId: j['requestId'] as String);
      }
    } catch (_) {/* not JSON: no tap, below */}
    final id = _sessionIdFromPayload(payload);
    if (id == null) return null;
    String? kind;
    var summary = false;
    try {
      final j = jsonDecode(payload!);
      if (j is Map && j['kind'] is String) kind = j['kind'] as String;
      if (j is Map && j['count'] is int) summary = (j['count'] as int) > 1;
      if (j is Map && j['request'] == true) summary = true; // #763 - its card is on Now, not in the session
    } catch (_) {/* ignore */}
    return NotificationTap(id, kind, pickLevel: actionId == kNotifyLevelActionId, summary: summary);
  }

  static String? _sessionIdFromPayload(String? payload) {
    if (payload == null || payload.isEmpty) return null;
    try {
      final j = jsonDecode(payload);
      if (j is Map && j['sessionId'] != null) return j['sessionId'].toString();
    } catch (_) {/* ignore */}
    return null;
  }

  static Future<String?> _lookupName(String sessionId) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final v = _readCache(prefs)[nameCacheKey(sessionId)];
      if (v != null && v.isNotEmpty) return v;
    } catch (_) {/* cache miss on error */}
    return null;
  }

  static Map<String, String> _readCache(SharedPreferences prefs) {
    final raw = prefs.getString(nameCachePrefKey);
    final map = <String, String>{};
    if (raw != null) {
      try {
        final decoded = jsonDecode(raw);
        if (decoded is Map) {
          decoded.forEach((k, v) => map[k.toString()] = v.toString());
        }
      } catch (_) {/* corrupt cache → empty */}
    }
    return map;
  }

  static Future<void> _createChannels() async {
    final android = _plugin.resolvePlatformSpecificImplementation<
        AndroidFlutterLocalNotificationsPlugin>();
    if (android == null) return;
    await android.createNotificationChannel(AndroidNotificationChannel(
      channelApproval,
      'Needs Approval',
      description: 'A session is waiting for your approval',
      importance: Importance.max,
      enableVibration: true,
      vibrationPattern: Int64List.fromList(<int>[0, 300, 200, 300]),
      enableLights: true,
      ledColor: const Color(0xFFE94560),
    ));
    await android.createNotificationChannel(AndroidNotificationChannel(
      channelApiError,
      'API Error',
      description: 'A session stopped on an API error',
      importance: Importance.high,
      enableVibration: true,
      vibrationPattern: Int64List.fromList(<int>[0, 200, 100, 200]),
      enableLights: true,
      ledColor: const Color(0xFFFF2D4B),
    ));
    await android.createNotificationChannel(const AndroidNotificationChannel(
      channelOwnerWait,
      'Waiting on you',
      description: 'A session waits on you',
      importance: Importance.high,
    ));
    await android.createNotificationChannel(const AndroidNotificationChannel(
      channelIdle,
      'Session Updates',
      description: 'A session finished or went idle',
      importance: Importance.low,
      playSound: false,
      enableVibration: false,
    ));
  }

  /// The payload a notification of [kind] carries, which [tapFromPayload] reads back on
  /// a tap: the kind decides where the tap goes (#492).
  @visibleForTesting
  static String payloadFor(String kind, String sessionId, String serverName,
          {int? count, String? requestId, bool request = false, AnswerRef? answer}) =>
      jsonEncode({
        'kind': kind,
        'sessionId': sessionId,
        'serverName': serverName,
        if (count != null && count > 1) 'count': count,
        'requestId': ?requestId,
        if (request) 'request': true,
        if (answer != null) 'answer': answer.toJson(),
      });

  /// Whether an alert is older than its clear. An unreadable ledger is "not stale": a
  /// stale notification is better than a lost one.
  static Future<bool> _staleAlert(String sessionId, String kind, int? ts) async {
    try {
      return await _withLedger((l) => l.alertIsStale(sessionId, kind, ts));
    } catch (_) {
      return false;
    }
  }

  /// SharedPreferences key of the [NotifLedger] (#748).
  static const String ledgerPrefKey = 'wt_notif_ledger';

  /// Runs [fn] on the stored ledger and saves it. The prefs are re-read first: the
  /// background isolate and the app each keep their own cached copy.
  static Future<T> _withLedger<T>(T Function(NotifLedger l) fn) async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.reload();
    NotifLedger ledger;
    try {
      ledger = NotifLedger.fromJson(jsonDecode(prefs.getString(ledgerPrefKey) ?? '{}'));
    } catch (_) {
      ledger = NotifLedger.empty();
    }
    final out = fn(ledger);
    await prefs.setString(ledgerPrefKey, jsonEncode(ledger.toJson()));
    return out;
  }

  /// The channel and priority a push of [kind] is shown with, or null when none is.
  @visibleForTesting
  static ({String channelId, String channelName, Importance importance, Priority priority})? specForKind(String kind) {
    final s = _specFor(kind);
    return s == null
        ? null
        : (channelId: s.channelId, channelName: s.channelName, importance: s.importance, priority: s.priority);
  }

  static _KindSpec? _specFor(String kind) {
    switch (kind) {
      case 'approval':
        return const _KindSpec(
            channelApproval, 'Needs Approval', Importance.max, Priority.max);
      case 'apierror':
        return const _KindSpec(
            channelApiError, 'API Error', Importance.high, Priority.high);
      case 'autoresume':
        // Same weight as an API error: both are the agent recovering by itself.
        return const _KindSpec(
            channelApiError, 'API Error', Importance.high, Priority.high);
      case 'owner-wait':
      case kClaudeReloginKind: // #814 - a wait on the owner too
      case kAccessKeyKind:
        return const _KindSpec(
            channelOwnerWait, 'Waiting on you', Importance.high, Priority.high);
      case 'idle':
        return const _KindSpec(
            channelIdle, 'Session Updates', Importance.low, Priority.low);
      default:
        return null;
    }
  }

  /// Deterministic 32-bit FNV-1a hash → positive int. Used as the notification
  /// id so that `show` (background isolate) and `cancel` (main isolate) agree —
  /// Dart's `String.hashCode` is per-isolate seeded and would not.
  static int _stableId(String s) {
    var hash = 0x811c9dc5;
    for (final c in s.codeUnits) {
      hash ^= c;
      hash = (hash * 0x01000193) & 0xffffffff;
    }
    return hash & 0x7fffffff;
  }
}

class _KindSpec {
  const _KindSpec(
      this.channelId, this.channelName, this.importance, this.priority);
  final String channelId;
  final String channelName;
  final Importance importance;
  final Priority priority;
}
