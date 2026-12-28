// #975 - a cloud session's conversation. Chat only: there is no terminal, so nothing here is a
// keystroke, and nothing calls a session route - every request is under /api/cloud.
//
// The conversation is drawn by [ConversationView], fed from what THIS screen last read: its
// fetch is local, and a bumped `lastActivity` tells it to look again. The state is a check, not
// a live feed, so the read repeats only while the screen is in view and the work is not over.

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:url_launcher/url_launcher.dart';

import '../api/api_client.dart';
import '../api/cloud_models.dart';
import '../api/models.dart';
import '../services/app_config.dart';
import '../services/cloud_feed.dart';
import '../services/session_repository.dart';
import '../services/ui_events.dart';
import '../theme/app_theme.dart';
import '../util/session_draft.dart';
import '../widgets/cloud_remove.dart';
import '../widgets/cloud_row.dart';
import '../widgets/cloud_start_form.dart';
import '../widgets/cloud_waiting_card.dart';
import '../widgets/compose_bar.dart';
import '../widgets/conversation_view.dart';
import '../widgets/empty_state.dart';
import '../widgets/format_utils.dart' show kWarnAmber;
import '../widgets/new_session_sheet.dart';
import '../widgets/timed_snack_bar.dart';
import 'session_screen.dart' show pushSessionScreen;

/// Time between reads of a session that is not over.
const Duration kCloudReadEvery = Duration(seconds: 60);

/// How long a server may take when another one can answer instead: more than the 20 s it waits for a read.
const Duration kCloudMoveAfter = Duration(seconds: 30);

/// While it is being created the server is only asked what it already knows, so it can be often.
const Duration kCloudStartingEvery = Duration(seconds: 5);

/// While the server reads the conversation: it is only asked whether that read is done.
const Duration kCloudReadingEvery = Duration(seconds: 5);

/// Where the words typed for the session [id] are kept.
String cloudDraftKey(String id) => sessionDraftKey('cloud_$id');

/// The words kept for a removed session, and the doubt about them.
Future<void> forgetCloudDraft(String id) async {
  final prefs = await SharedPreferences.getInstance();
  await prefs.remove(cloudDraftKey(id));
  await prefs.remove('${cloudDraftKey(id)}_doubt');
}

Route<void> cloudSessionRoute(ServerConfig server, CloudSession session, {bool showServer = false, CloudFeed? feed}) =>
    MaterialPageRoute<void>(
        builder: (_) => CloudSessionScreen(
            server: server, session: session, showServer: showServer, feed: feed, clientBuilder: feed?.clientBuilder));

class CloudSessionScreen extends StatefulWidget {
  const CloudSessionScreen({
    super.key,
    required this.server,
    required this.session,
    this.showServer = false,
    this.clientBuilder,
    this.feed,
    this.servers,
  });

  /// The server it is opened through; when that one stops answering, another that lists it takes over (#988).
  final ServerConfig server;

  /// The row it was opened from; every read replaces it.
  final CloudSession session;

  /// Say which server's list it is from (several have one).
  final bool showServer;
  final ApiClient Function(ServerConfig server)? clientBuilder;
  final CloudFeed? feed;

  /// The configured servers when they are not the app's own (tests).
  final List<ServerConfig>? servers;

  @override
  State<CloudSessionScreen> createState() => _CloudSessionScreenState();
}

class _CloudSessionScreenState extends State<CloudSessionScreen> with WidgetsBindingObserver {
  late CloudSession _session = widget.session;

  /// Where it is read and sent now, and its id there.
  late ServerConfig _at = widget.server;
  late String _id = widget.session.id;
  late final CloudFeed _feed = widget.feed ?? CloudFeed.instance;
  List<TranscriptTurn>? _messages;
  int _revision = 0;

  /// The server's name for [_messages], so they are not sent again while they stand.
  String? _have;
  String? _readError;
  bool _reading = false;

  /// Asked for while another read ran.
  CloudRead? _queued;
  bool _gone = false;
  Timer? _timer;
  bool _tickerOn = true;
  bool _foreground = true;

  final _input = TextEditingController();
  final _inputFocus = FocusNode(debugLabel: 'cloud-compose');
  final _sentPrompts = StreamController<String>.broadcast();
  bool _sending = false;
  bool _removing = false;
  String? _notice;

  /// The words of a send that failed and are not back in the box, to copy.
  String? _unsent;

  /// A send that got no answer: the same words again carry the same id, to the same server - another one
  /// may not know that they went.
  ({String text, String id, String baseUrl, String sessionId})? _unanswered;

  String get _draftKey => cloudDraftKey(widget.session.id);

  /// Words that may or may not have gone, left behind by a screen that was closed: `[text]`, or
  /// `[text, request id, server address, session id there]` when the server never answered (an older app
  /// wrote the first two).
  String get _doubtKey => '${_draftKey}_doubt';

  /// The configured entry as it is now: its token can be renewed while this is open.
  ServerConfig? _configured(String baseUrl) => _servers.where((s) => s.baseUrl == baseUrl).firstOrNull;

  List<ServerConfig> get _servers => widget.servers ?? AppConfig.servers;
  ServerConfig get _server => _configured(_at.baseUrl) ?? _at;

  /// [_session] with the newest name any server holds (#992): the one read from may not have it yet.
  CloudSession get _shown => _feed.marked(_servers, _session);
  CloudEntry get _opened => (server: _server, session: _session);
  void _onFeed() {
    if (mounted) setState(() {});
  }

  ApiClient _apiOf(ServerConfig server) => (widget.clientBuilder ?? ApiClient.new)(server);
  ApiClient get _api => _apiOf(_server);

  /// This server did not give an answer another one could not better.
  static bool _unreachable(ApiException e) =>
      e.isTransport ||
      e.status == 401 ||
      (e.status >= 502 && e.status <= 504) ||
      // Cloud sessions switched off there; any other 404 is a session that was removed.
      (e.status == 404 && e.message.contains('not enabled'));

  /// The server said a read runs, and still answers: one that went away is not "updating".
  bool get _serverReading => _session.reading && _readError == null;

  bool get _visible => _tickerOn && _foreground;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _feed.addListener(_onFeed);
    final state = WidgetsBinding.instance.lifecycleState;
    _foreground = state == null || uiForegroundFor(state) != false;
    unawaited(_restoreDraft());
    unawaited(_open());
  }

  /// The stored read first (at once), then a fresh one.
  Future<void> _open() async {
    await _read(CloudRead.stored);
    if (mounted) await _read(CloudRead.now);
  }

  Future<void> _restoreDraft() async {
    final prefs = await SharedPreferences.getInstance();
    final had = prefs.getString(_draftKey);
    if (!mounted) return;
    if (had != null && _input.text.isEmpty) _input.text = had;
    final doubt = prefs.getStringList(_doubtKey);
    if (doubt != null && doubt.isNotEmpty) {
      final text = doubt.first;
      if (doubt.length > 1) {
        _unanswered = (
          text: text,
          id: doubt[1],
          baseUrl: doubt.length > 3 ? doubt[2] : widget.server.baseUrl,
          sessionId: doubt.length > 3 ? doubt[3] : widget.session.id,
        );
      }
      final inBox = _input.text == text;
      setState(() {
        _notice = 'It may have been sent. Check the conversation before sending it again.';
        _unsent = inBox ? null : text;
      });
      // With the words in the box it is said again on every visit, until they are sent or erased.
      if (!inBox) await prefs.remove(_doubtKey);
    }
    if (mounted) _input.addListener(_saveDraft);
  }

  void _saveDraft() {
    unawaited(_storeDraft(_input.text));
    if (_input.text.isEmpty) unawaited(_forgetDoubt());
  }

  Future<void> _forgetDoubt() async => (await SharedPreferences.getInstance()).remove(_doubtKey);

  /// A send came back after the screen was closed and was not a success: the words wait for the
  /// next visit, in the box unless something else was typed there.
  Future<void> _keepForNextVisit(String text, CloudSendResult result) async {
    final unanswered = _unanswered;
    final prefs = await SharedPreferences.getInstance();
    if ((prefs.getString(_draftKey) ?? '').isEmpty) await prefs.setString(_draftKey, text);
    if (result.maybeSent) {
      await prefs.setStringList(_doubtKey, [
        text,
        if (unanswered != null) ...[unanswered.id, unanswered.baseUrl, unanswered.sessionId],
      ]);
    }
  }

  Future<void> _storeDraft(String text) async {
    final prefs = await SharedPreferences.getInstance();
    if (text.isEmpty) {
      await prefs.remove(_draftKey);
    } else {
      await prefs.setString(_draftKey, text);
    }
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _setVisibility(tickerOn: TickerMode.valuesOf(context).enabled);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final foreground = uiForegroundFor(state);
    if (foreground != null) _setVisibility(foreground: foreground);
  }

  void _setVisibility({bool? tickerOn, bool? foreground}) {
    final was = _visible;
    _tickerOn = tickerOn ?? _tickerOn;
    _foreground = foreground ?? _foreground;
    if (was == _visible) return;
    if (!_visible) {
      _timer?.cancel();
    } else if (_session.reading || !_session.state.isOver) {
      // Not during the build that changed the ticker mode.
      scheduleMicrotask(() {
        if (mounted) unawaited(_read(CloudRead.auto));
      });
    }
  }

  Future<void> _read(CloudRead kind) async {
    if (_reading) {
      // The read in flight may predate what this one is for. A person's read outranks a timer's.
      if (kind != CloudRead.stored && _queued != CloudRead.now) _queued = kind;
      return;
    }
    _timer?.cancel();
    setState(() => _reading = true);
    final tried = <String>{};
    try {
      while (true) {
        tried.add(_at.baseUrl);
        final other = _feed.elsewhere(_servers, _session, tried);
        try {
          final t = await _api.cloudTranscript(_id,
              read: kind, have: _have, timeout: other == null ? const Duration(seconds: 60) : kCloudMoveAfter);
          if (!mounted) return;
          setState(() {
            if (!t.unchanged || _messages == null) {
              _messages = t.messages;
              _have = t.revision;
              _revision++;
            }
            _readError = null;
            _session = t.session ?? _session;
          });
          if (t.session != null) _feed.put(_at, t.session!);
        } on ApiException catch (e) {
          if (!mounted) return;
          if (other != null && _unreachable(e)) {
            setState(() {
              _at = other.server;
              _id = other.session.id;
            });
            continue;
          }
          setState(() {
            if (e.status == 404) {
              _gone = true;
            } else {
              _readError = e.message;
            }
          });
        }
        break;
      }
    } finally {
      if (mounted) setState(() => _reading = false);
    }
    if (!mounted) return;
    final queued = _queued;
    if (queued != null && !_gone) {
      _queued = null;
      await _read(queued);
    } else {
      _schedule();
    }
  }

  void _schedule() {
    _timer?.cancel();
    if (!_visible || _gone) return;
    // Answered with the read before while a new one runs: ask for its result, also when the work was over.
    if (_serverReading) {
      _timer = Timer(kCloudReadingEvery, () => unawaited(_read(CloudRead.stored)));
      return;
    }
    if (_session.state.isOver && !_session.reading) return;
    final starting = _session.state == CloudState.starting;
    _timer = Timer(starting ? kCloudStartingEvery : kCloudReadEvery,
        () => unawaited(_read(starting ? CloudRead.stored : CloudRead.auto)));
  }

  Future<void> _send() async {
    if (_sending) return;
    final text = _input.text.replaceFirst(RegExp(r'[\r\n]+$'), '');
    if (text.trim().isEmpty) return;
    final again = _unanswered?.text == text ? _unanswered : null;
    final to = again ?? (text: text, id: newCloudRequestId(), baseUrl: _at.baseUrl, sessionId: _id);
    final server = to.baseUrl == _at.baseUrl ? _server : _configured(to.baseUrl);
    if (server == null) {
      setState(() {
        _notice = 'It may have been sent through a server that is no longer set up here, so it was not sent again. '
            'If the conversation does not show it, change the text and send that.';
        _unsent = null;
      });
      return;
    }
    _input.clear();
    unawaited(_forgetDoubt());
    setState(() {
      _sending = true;
      _notice = null;
      _unsent = null;
    });
    final result = await _apiOf(server).cloudSend(to.sessionId, text: text, requestId: to.id);
    _unanswered = result.answered ? null : to;
    if (!mounted) {
      if (!result.ok) await _keepForNextVisit(text, result);
      return;
    }
    setState(() {
      _sending = false;
      if (result.ok) {
        _session = result.session ?? _session;
      } else if (result.maybeSent) {
        _notice = again != null && !result.answered && to.baseUrl != _at.baseUrl
            ? 'It may have been sent through ${server.name}, which does not answer, so it was not sent again. '
                'If the conversation does not show it, change the text and send that.'
            : 'It may have been sent (${result.error}). Check the conversation before sending it again.';
        _unsent = text;
      } else {
        _notice = result.archived ? 'Not sent: it is archived at claude.ai.' : 'Not sent: ${result.error}';
        if (result.archived) _session = _session.asArchived();
        if (_input.text.isEmpty) {
          _input.text = text;
        } else {
          _unsent = text;
        }
      }
    });
    if (result.archived) _feed.put(server, _session);
    if (result.ok) {
      _sentPrompts.add(text);
      if (result.session != null) _feed.put(server, result.session!);
    }
    if (result.ok || result.maybeSent) await _read(CloudRead.now);
  }

  Future<void> _openInClaude() async {
    final url = _session.url;
    if (!isClaudeAiUrl(url)) return;
    var opened = false;
    try {
      opened = await launchUrl(Uri.parse(url!), mode: LaunchMode.externalApplication);
    } catch (_) {
      // No handler: said below.
    }
    if (!opened && mounted) showTimedSnackBar(context, 'Could not open the browser');
  }

  /// #992 - the name is this app's and its servers' only.
  Future<void> _rename() async {
    final old = _shown.title;
    var typed = old;
    final name = await showDialog<String>(
      context: context,
      builder: (context) => StatefulBuilder(builder: (context, setState) {
        // Counted as the server counts (UTF-16 units, so an emoji is two): refused here, the words are kept.
        final length = typed.trim().length;
        final fits = length <= kCloudNameMax;
        return AlertDialog(
          title: const Text('Rename cloud session'),
          content: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              TextFormField(
                key: const ValueKey('cloud-rename-field'),
                initialValue: old,
                autofocus: true,
                decoration: InputDecoration(
                  counterText: '$length/$kCloudNameMax',
                  errorText: fits ? null : 'Too long: an emoji counts as 2 or more',
                ),
                onChanged: (v) => setState(() => typed = v),
                onFieldSubmitted: (v) {
                  if (v.trim().length <= kCloudNameMax) Navigator.pop(context, v);
                },
              ),
              const Text('This renames it here only, not on claude.ai.'),
            ],
          ),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
            FilledButton(
              key: const ValueKey('cloud-rename-confirm'),
              onPressed: fits ? () => Navigator.pop(context, typed) : null,
              child: const Text('Rename'),
            ),
          ],
        );
      }),
    );
    final title = name?.trim();
    if (title == null || title.isEmpty || title == old || !mounted) return;
    final refused = await _feed.mark(_servers, _session, title: title, opened: _opened);
    if (!mounted) return;
    if (refused != null) {
      showTimedSnackBar(context, 'Could not rename it on ${refused.server}: ${refused.why}');
    } else if (_session.archived) {
      // No list holds an archived one (#1003), so the new name comes with a read.
      await _read(CloudRead.stored);
    }
  }

  Future<void> _remove() async {
    final newer = SessionRepository.instance.supportsCloudArchive(_at.baseUrl);
    final choice = await askCloudRemove(context, _session, newer: newer);
    if (choice == null || !mounted) return;
    setState(() => _removing = true);
    final done = await removeCloudSession(
        api: _api, feed: _feed, id: _id, session: _session, archive: choice.archive, newer: newer);
    if (done.problem == null) unawaited(forgetCloudDraft(widget.session.id));
    if (!mounted) return;
    setState(() {
      _removing = false;
      if (done.archived) _session = _session.asArchived();
    });
    final problem = done.problem;
    if (problem == null) {
      Navigator.of(context).pop();
    } else {
      showTimedSnackBar(context, problem);
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _feed.removeListener(_onFeed);
    _timer?.cancel();
    _sentPrompts.close();
    _input.dispose();
    _inputFocus.dispose();
    super.dispose();
  }

  Future<TranscriptPage> _page(String id, {String? before, int? limit}) async =>
      TranscriptPage(messages: _messages ?? const [], cursor: null, hasMore: false);

  Future<SubagentPage> _noSubagent(String toolUseId, {String? before, int? limit}) async =>
      throw const ApiException(404, 'Not available for a cloud session: open it in claude.ai');

  /// What [ConversationView] reads of a session. The id cannot be a terminal session's.
  Session get _asSession => Session(
        id: 'cloud:${widget.session.id}',
        name: _shown.title,
        cwd: '',
        status: 'idle',
        claudeSessionId: null,
        lastActivity: _revision,
        notifyLevel: 'off',
        agent: 'claude',
        server: widget.server,
      );

  @override
  Widget build(BuildContext context) => UiScreen(name: 'cloud', child: _buildScreen(context));

  Widget _buildScreen(BuildContext context) {
    final waiting = _gone ? null : _session.waiting;
    return Scaffold(
      appBar: AppBar(
        title: Text(_shown.title, maxLines: 1, overflow: TextOverflow.ellipsis),
        actions: [
          if (!_gone && _feed.writeTo(_servers, _session, opened: _opened) != null)
            IconButton(
              key: const ValueKey('cloud-rename'),
              tooltip: 'Rename',
              onPressed: _rename,
              icon: const Icon(Icons.edit_outlined),
            ),
          IconButton(
            key: const ValueKey('cloud-refresh'),
            tooltip: 'Read it now',
            onPressed: _reading || _gone ? null : () => _read(CloudRead.now),
            icon: _reading
                ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                : const Icon(Icons.refresh),
          ),
          if (isClaudeAiUrl(_session.url))
            IconButton(
              key: const ValueKey('cloud-open'),
              tooltip: 'Open in claude.ai',
              onPressed: _openInClaude,
              icon: const Icon(Icons.open_in_new),
            ),
          IconButton(
            key: const ValueKey('cloud-remove'),
            tooltip: 'Remove from this list',
            // The server refuses while it is being created.
            onPressed: _session.state == CloudState.starting || _removing ? null : _remove,
            icon: const Icon(Icons.delete_outline),
          ),
        ],
      ),
      body: SafeArea(
        top: false,
        child: Column(
          children: [
            _header(context),
            Expanded(
              child: LayoutBuilder(
                builder: (context, box) => Column(
                  children: [
                    Expanded(child: _body()),
                    // Capped and scrolling: a long question must not overflow a phone.
                    if (waiting != null)
                      ConstrainedBox(
                        constraints: BoxConstraints(maxHeight: box.maxHeight * 0.6),
                        child: CloudWaitingCard(
                          waiting: waiting,
                          onAnswer: isClaudeAiUrl(_session.url) ? _openInClaude : null,
                        ),
                      ),
                  ],
                ),
              ),
            ),
            if (!_gone && _session.state != CloudState.failed) ...[
              if (_sending || _removing) const LinearProgressIndicator(),
              ComposeBar(
                controller: _input,
                focusNode: _inputFocus,
                onSend: _send,
                isLive: false,
                hint: switch (waiting) {
                  CloudQuestionWaiting() => 'Message - not an answer',
                  CloudApprovalWaiting() => 'Message - not an approval',
                  null => 'Message',
                },
                agentReady: _session.state != CloudState.starting,
                blockedReason:
                    _session.state == CloudState.starting ? 'Starting - you can send once it has started' : null,
              ),
            ],
          ],
        ),
      ),
    );
  }

  /// Which messages these are, said whenever they may not be the newest: a read is running, or the
  /// last one failed. Null when there is nothing to add to the header's "as of".
  ({String text, bool failed})? _freshness() {
    if (_messages == null || _messages!.isEmpty) return null;
    final at = _session.readAt;
    final last = at == null ? 'Saved messages' : 'Last updated ${cloudClock(at)}';
    if (_reading || _serverReading) return (text: '$last - updating now', failed: false);
    // An older server says it only as the reason of a state it does not know.
    final why = _readError ?? _session.readError ?? (_session.state == CloudState.unknown ? _session.stateReason : null);
    return why == null ? null : (text: '$last - could not update: $why', failed: true);
  }

  Widget _header(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant);
    final freshness = _freshness();
    // Said once: with messages on screen the line below carries it.
    final reason = freshness?.failed ?? false ? null : _session.stateReason;
    final unsent = _unsent;
    final words = cloudStateWords(_session);
    return Container(
      width: double.infinity,
      color: theme.colorScheme.surfaceContainer,
      padding: const EdgeInsets.symmetric(horizontal: AppSpacing.screenPadding, vertical: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              cloudSessionDot(_session),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  [
                    words.first,
                    _session.project,
                    _session.environment ?? 'Account default',
                    ...words.skip(1),
                    if (widget.showServer) 'via ${_at.name}',
                  ].join(' · '),
                  key: const ValueKey('cloud-header'),
                  style: muted,
                ),
              ),
            ],
          ),
          if (_session.archived)
            Text('Archived at claude.ai', key: const ValueKey('cloud-archived'), style: muted),
          if (reason != null)
            Text(reason,
                key: const ValueKey('cloud-reason'),
                style: theme.textTheme.bodySmall?.copyWith(
                    color: _session.state == CloudState.failed ? theme.colorScheme.error : kWarnAmber)),
          if (freshness != null)
            Text(freshness.text,
                key: const ValueKey('cloud-freshness'),
                style: freshness.failed ? theme.textTheme.bodySmall?.copyWith(color: kWarnAmber) : muted)
          else if (_readError != null && _messages != null)
            Text('Could not refresh: $_readError',
                key: const ValueKey('cloud-read-error'),
                style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.error)),
          if (_notice != null)
            Row(
              children: [
                Expanded(
                  child: Text(_notice!,
                      key: const ValueKey('cloud-notice'),
                      style: theme.textTheme.bodySmall?.copyWith(color: kWarnAmber)),
                ),
                if (unsent != null)
                  TextButton(
                    key: const ValueKey('cloud-copy-unsent'),
                    onPressed: () async {
                      await Clipboard.setData(ClipboardData(text: unsent));
                      if (context.mounted) showTimedSnackBar(context, 'Copied');
                    },
                    child: const Text('Copy the message'),
                  ),
              ],
            ),
        ],
      ),
    );
  }

  /// The New session sheet on this server's cloud, filled in with what failed to start.
  Future<void> _tryAgain() {
    CloudStartDraft.fill(prompt: _session.prompt!, project: _session.project, environment: _session.environment);
    final server = _server;
    final servers = AppConfig.servers;
    return showNewSessionSheet(
      context,
      servers: [...servers, if (!servers.contains(server)) server],
      initialServer: server,
      startOnCloud: true,
      clientBuilder: widget.clientBuilder,
      // This screen exists, so its server has cloud sessions.
      supportsCloud: (url) => url == server.baseUrl || SessionRepository.instance.supportsCloud(url),
      onCreated: (session) => pushSessionScreen(context, session.id, initialSession: session),
    );
  }

  Widget _notStarted(String prompt) {
    final theme = Theme.of(context);
    return SingleChildScrollView(
      padding: const EdgeInsets.all(AppSpacing.screenPadding),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text('Not started. This is what it was to do:', style: theme.textTheme.bodyMedium),
          const SizedBox(height: 8),
          SelectableText(prompt, key: const ValueKey('cloud-failed-prompt'), style: theme.textTheme.bodyLarge),
          const SizedBox(height: 12),
          Wrap(
            spacing: 12,
            runSpacing: 8,
            children: [
              OutlinedButton.icon(
                key: const ValueKey('cloud-copy-prompt'),
                onPressed: () async {
                  await Clipboard.setData(ClipboardData(text: prompt));
                  if (mounted) showTimedSnackBar(context, 'Copied');
                },
                icon: const Icon(Icons.copy),
                label: const Text('Copy'),
              ),
              FilledButton.icon(
                key: const ValueKey('cloud-try-again'),
                onPressed: _tryAgain,
                icon: const Icon(Icons.replay),
                label: const Text('Try again'),
              ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _body() {
    if (_gone) {
      return const EmptyState(icon: Icons.cloud_off, title: 'No longer on this server\'s list');
    }
    final prompt = _session.prompt;
    if (_session.state == CloudState.failed && prompt != null) return _notStarted(prompt);
    if (_messages == null) {
      if (_readError == null) return const Center(child: CircularProgressIndicator());
      return EmptyState(icon: Icons.cloud_off, title: 'Could not read it', subtitle: _readError);
    }
    if (_session.state == CloudState.failed && _messages!.isEmpty) {
      return const EmptyState(icon: Icons.cloud_off, title: 'Not started');
    }
    // Nothing saved yet and the first read is still running: that is not "No messages yet".
    if (_messages!.isEmpty && _session.reading) {
      return const Center(
        child: Column(
          key: ValueKey('cloud-first-read'),
          mainAxisSize: MainAxisSize.min,
          children: [
            CircularProgressIndicator(),
            SizedBox(height: 12),
            Text('Reading the conversation. This can take a minute.'),
          ],
        ),
      );
    }
    return ConversationView(
      key: ValueKey('cloud-chat-${widget.session.id}'),
      session: _asSession,
      fetchPage: _page,
      fetchSubagent: _noSubagent,
      submittedPrompts: _sentPrompts.stream,
    );
  }
}
