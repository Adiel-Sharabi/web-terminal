/// New-session bottom sheet — mirrors the web app's inline "New session"
/// form (`#newSessionForm` in app.html): a server picker, name, working
/// directory (with live folder autocomplete) and an optional auto-command,
/// prefilled from the target server's own defaults.
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../api/agent_catalog.dart';
import '../api/api_client.dart';
import '../api/cloud_models.dart';
import '../api/models.dart';
import '../screens/cloud_session_screen.dart' show cloudSessionRoute;
import '../services/cloud_feed.dart';
import '../services/dictation_service.dart';
import '../services/pin_started_settings.dart';
import '../services/session_repository.dart';
import '../theme/app_theme.dart';
import '../util/launch_command.dart';
import '../util/session_draft.dart';
import 'app_bottom_sheet.dart';
import 'cloud_start_form.dart';
import 'dictation_controls.dart';
import 'format_utils.dart' show kWarnAmber;

/// #603 - a mission a new session can be part of: the main session's id and the name the home shows.
class NewSessionMission {
  const NewSessionMission({required this.id, required this.name});
  final String id;
  final String name;
}

/// Opens the new-session sheet for [initialServer] (pre-selected; usually the
/// server of the currently-viewed context, falling back to the first
/// configured server). On successful creation, refreshes
/// [SessionRepository] and calls [onCreated] with the new (partially
/// populated — the create endpoint returns only `{id, name, agent}`) [Session].
/// `agent` is load-bearing among those three: the screen opened from this object
/// gates its Chat lens on it (#119).
///
/// The session is RECORDED, not waited for: [SessionRepository.noteCreated]
/// paints it at once and refreshes in the background. Awaiting that refresh
/// meant waiting on every configured server, so one unreachable peer held the
/// new session closed for its whole client deadline (27-40 s measured).
///
/// [clientBuilder] and [recordCreated] are injectable for tests; production
/// callers use the defaults, a real [ApiClient] and [SessionRepository.noteCreated].
Future<void> showNewSessionSheet(
  BuildContext context, {
  required List<ServerConfig> servers,
  required ServerConfig initialServer,
  required ValueChanged<Session> onCreated,
  ApiClient Function(ServerConfig server)? clientBuilder,
  void Function(Session created)? recordCreated,
  List<NewSessionMission> missions = const [],
  // #684 - the description's mic. Null: the platform's own (Android), none elsewhere. Injectable for tests.
  DictationService? dictation,
  // #975 - "Cloud" in the server picker, for each server that advertises it. [startOnCloud] opens
  // on [initialServer]'s, else the first. A started one opens its conversation unless [onCloudCreated] takes it.
  bool Function(String baseUrl)? supportsCloud,
  bool startOnCloud = false,
  void Function(ServerConfig server, CloudSession session)? onCloudCreated,
}) {
  final has = supportsCloud ?? SessionRepository.instance.supportsCloud;
  final cloudServers = servers.where((s) => has(s.baseUrl)).toList(growable: false);
  return showAppBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    showDragHandle: true,
    builder: (context) => _NewSessionSheet(
      servers: servers,
      initialServer: initialServer,
      onCreated: onCreated,
      clientBuilder: clientBuilder ?? ApiClient.new,
      recordCreated: recordCreated ?? SessionRepository.instance.noteCreated,
      missions: missions,
      dictation: dictation ?? (DictationService.supported ? DictationService.instance : null),
      cloudServers: cloudServers,
      startOnCloud: startOnCloud,
      onCloudCreated: onCloudCreated,
    ),
  );
}

/// The line under the server picker (#421): how many sessions the chosen machine
/// already runs. The limit is SOFT - nothing is refused - so this only informs; the
/// server's `level` (lib/machine-profile.js `sessionsLevel`) decides the colour and
/// the wording past it, and this client holds no threshold. [loading] = still asking;
/// a null [s] after that = the machine did not say (offline, or an older server).
/// Pure/testable.
String sessionCountLine(
  ({int count, int working, int waiting, int max, String? level})? s, {
  required bool loading,
}) {
  if (s == null) return loading ? 'Counting sessions on this machine...' : 'Sessions on this machine: unknown';
  final noun = s.count == 1 ? 'session' : 'sessions';
  final limit = switch (s.level) {
    'hot' => ' - over the limit of ${s.max}',
    'warn' => ' - at the limit of ${s.max}',
    _ => '',
  };
  return '${s.count} $noun already on this machine '
      '(${s.working} working, ${s.waiting} waiting)$limit';
}

/// Case-insensitive substring filter over the live folder list — matches the
/// web's `showFolders`: an empty [query] shows every folder.
List<String> filterFolders(List<String> folders, String query) {
  final needle = query.trim().toLowerCase();
  if (needle.isEmpty) return folders;
  return folders
      .where((f) => f.toLowerCase().contains(needle))
      .toList(growable: false);
}

/// The default folder as it is PRE-FILLED, with a trailing separator so a
/// subfolder can be typed straight onto the end (`C:\dev\` + `myproj`) instead of
/// the user having to type the separator every time.
///
/// Display only. The server canonicalises the cwd on create (`lib/cwd.js`), which
/// is what stops the trailing separator reaching `claudeProjectDirName` — it gives
/// every non-alphanumeric char its own dash, so a trailing one names a project
/// directory Claude never created and the Chat lens silently finds nothing.
///
/// The separator matches the path's own style rather than the host's: this field
/// may be showing the default cwd of a REMOTE cluster server. Pure/testable.
String cwdWithTrailingSep(String cwd) {
  if (cwd.isEmpty) return cwd;
  if (cwd.endsWith('\\') || cwd.endsWith('/')) return cwd;
  return cwd + (cwd.contains('\\') ? '\\' : '/');
}

/// Next highlight index after moving [delta] (+1 down / -1 up) through [count]
/// folder-suggestion rows, from [current] (-1 = nothing highlighted). Entering
/// an unhighlighted list highlights the first row going down / the last going
/// up, and it wraps around at both ends — parity with the web `folderKeydown`
/// (issue #48). Pure/testable.
int nextFolderHighlight(int current, int delta, int count) {
  if (count <= 0) return -1;
  if (current < 0) return delta > 0 ? 0 : count - 1;
  return ((current + delta) % count + count) % count;
}

/// Arrow ↑/↓ through the open folder-suggestion list (issue #48).
class _FolderMoveIntent extends Intent {
  const _FolderMoveIntent(this.delta);
  final int delta;
}

/// Escape closes the folder-suggestion list (web `folderKeydown` parity).
class _FolderDismissIntent extends Intent {
  const _FolderDismissIntent();
}

/// Arrow/Escape are only intercepted while the suggestion list is open and
/// non-empty; otherwise the Action is disabled so the key keeps its default
/// behavior (caret nav in the field / dismissing the sheet on Escape).
class _FolderMoveAction extends Action<_FolderMoveIntent> {
  _FolderMoveAction(this.state);
  final _NewSessionSheetState state;

  @override
  bool isEnabled(_FolderMoveIntent intent) => state._suggestionsVisible;

  @override
  Object? invoke(_FolderMoveIntent intent) {
    state._moveHighlight(intent.delta);
    return null;
  }
}

class _FolderDismissAction extends Action<_FolderDismissIntent> {
  _FolderDismissAction(this.state);
  final _NewSessionSheetState state;

  @override
  bool isEnabled(_FolderDismissIntent intent) => state._suggestionsVisible;

  @override
  Object? invoke(_FolderDismissIntent intent) {
    state._dismissSuggestions();
    return null;
  }
}

class _NewSessionSheet extends StatefulWidget {
  const _NewSessionSheet({
    required this.servers,
    required this.initialServer,
    required this.onCreated,
    required this.clientBuilder,
    required this.recordCreated,
    this.missions = const [],
    this.dictation,
    this.cloudServers = const [],
    this.startOnCloud = false,
    this.onCloudCreated,
  });

  /// #975 - the servers that can start a cloud session.
  final List<ServerConfig> cloudServers;
  final bool startOnCloud;
  final void Function(ServerConfig server, CloudSession session)? onCloudCreated;

  /// The description's mic (#684); null hides it (desktop).
  final DictationService? dictation;

  final List<NewSessionMission> missions;
  final List<ServerConfig> servers;
  final ServerConfig initialServer;
  final ValueChanged<Session> onCreated;
  final ApiClient Function(ServerConfig server) clientBuilder;
  final void Function(Session created) recordCreated;

  @override
  State<_NewSessionSheet> createState() => _NewSessionSheetState();
}

class _NewSessionSheetState extends State<_NewSessionSheet> {
  late ServerConfig _server = widget.initialServer;

  /// #975 - the server whose cloud is picked; null while a machine is.
  late ServerConfig? _cloud = !widget.startOnCloud
      ? null
      : [if (widget.cloudServers.contains(widget.initialServer)) widget.initialServer, ...widget.cloudServers]
              .where((s) => CloudFeed.instance.errorFor(s.baseUrl) == null) // one that answers, if any (#988)
              .firstOrNull ??
          widget.cloudServers.firstOrNull;

  /// The picker's "Cloud" entry for [server]: its address cannot be a configured server's.
  static ServerConfig _cloudEntry(ServerConfig server) =>
      ServerConfig(name: server.name, baseUrl: 'cloud:${server.baseUrl}', bearerToken: '');
  final _name = TextEditingController();
  final _cwd = TextEditingController();
  final _command = TextEditingController();
  final _description = TextEditingController();
  final _descriptionFocus = FocusNode();
  final _cwdFocus = FocusNode();

  // #603 - the mission this session is part of (its main session's id); null: its own.
  String? _mission;

  // Only overwritten by the server-default prefill while the user hasn't
  // typed their own value — mirrors the web form re-populating on server
  // switch without clobbering a manual edit.
  bool _cwdEdited = false;
  bool _commandEdited = false;
  bool _settingProgrammatically = false;

  // #252 - a failed defaults fetch is NOT "this server has no defaults". The two were
  // indistinguishable here: the catch below left the fields blank and said nothing, and
  // the web did the same, which is why one server blip cost the defaults on BOTH
  // clients. This client cannot be reloaded the way a browser tab can, so it retries.
  bool _defaultsUnavailable = false;
  Timer? _cfgRetry;
  Duration _cfgRetryDelay = Duration.zero;

  List<String> _folders = const [];
  bool _showSuggestions = false;
  bool _creating = false;
  String? _error;

  // Keyboard-highlighted row in the folder suggestion list (issue #48). -1 =
  // nothing highlighted, so Enter submits the typed path (existing #18
  // behavior); ArrowDown enters the list at the first row. Reset to -1 whenever
  // the filtered list can change (typing, server switch), so it never points at
  // a stale row.
  int _highlight = -1;
  final _suggestScroll = ScrollController();
  static const double _kSuggestRowExtent = 34;

  // The AI agent picker. `null` is "Auto (detect from command)" — the same
  // default behavior as omitting the field entirely. Agent choices are
  // per-server, so a server switch resets this back to Auto.
  List<AgentInfo> _agents = const [];
  String? _agent;

  // #421 - the chosen machine's session count, from its `GET /api/machine`.
  MachineProfile? _machine;
  bool _machineLoading = true;

  @override
  void initState() {
    super.initState();
    _cwd.addListener(() {
      if (_settingProgrammatically) return;
      _cwdEdited = true;
    });
    _command.addListener(() {
      if (_settingProgrammatically) return;
      _commandEdited = true;
    });
    _cwdFocus.addListener(() {
      if (mounted) setState(() => _showSuggestions = _cwdFocus.hasFocus);
    });
    // #684 - dictation writes the description in code, which fires no onChanged: the
    // command line and the Command field's lock must still follow the words.
    _description.addListener(_onDescriptionChanged);
    _descriptionFocus.addListener(
      () => endDictationOnFocus(widget.dictation, _description, _descriptionFocus),
    );
    _loadForServer(_server);
  }

  String _lastDescription = '';
  void _onDescriptionChanged() {
    if (_description.text == _lastDescription || !mounted) return;
    _lastDescription = _description.text;
    setState(() {});
  }

  @override
  void dispose() {
    // #684 - the sheet is going: nothing more may be written into its field.
    widget.dictation?.cancelFor(_description);
    _descriptionFocus.dispose();
    _name.dispose();
    _cwd.dispose();
    _command.dispose();
    _description.dispose();
    _cfgRetry?.cancel();
    _cwdFocus.dispose();
    _suggestScroll.dispose();
    super.dispose();
  }

  /// Fetches this server's defaults and prefills the untouched fields.
  ///
  /// NEVER THROWS. On failure it says so and schedules a retry, because a blank field
  /// cannot distinguish "the server has no default" from "we never heard back", and
  /// `GET /api/config` fills every default in server-side - so a blank is always the
  /// second one. See #252.
  Future<void> _loadConfig(ServerConfig server) async {
    final api = widget.clientBuilder(server);
    try {
      final config = await api.serverConfig();
      if (!mounted || _server != server) return;
      _settingProgrammatically = true;
      if (!_cwdEdited && config.defaultCwd.isNotEmpty) {
        _cwd.text = cwdWithTrailingSep(config.defaultCwd);
      }
      if (!_commandEdited && config.defaultCommand.isNotEmpty) {
        _command.text = config.defaultCommand;
      }
      _settingProgrammatically = false;
      _cfgRetry?.cancel();
      _cfgRetryDelay = Duration.zero;
      // A later success must take the warning down, or it becomes the thing you learn
      // to ignore.
      if (_defaultsUnavailable) setState(() => _defaultsUnavailable = false);
    } catch (_) {
      if (!mounted || _server != server) return;
      if (!_defaultsUnavailable) setState(() => _defaultsUnavailable = true);
      _scheduleConfigRetry(server);
    }
  }

  /// Backs off 2s, 4s, 8s ... to a minute. Only the config is retried - re-running the
  /// whole load would re-fetch folders and agents, which have their own handling.
  void _scheduleConfigRetry(ServerConfig server) {
    _cfgRetry?.cancel();
    final next = _cfgRetryDelay == Duration.zero
        ? const Duration(seconds: 2)
        : Duration(seconds: (_cfgRetryDelay.inSeconds * 2).clamp(2, 60));
    _cfgRetryDelay = next;
    _cfgRetry = Timer(next, () {
      if (mounted && _server == server) _loadConfig(server);
    });
  }

  /// Never blocks the rest of the load: the count is information, not a gate. Asks for
  /// the sessions part only, so opening the sheet never costs the server a CIM query.
  Future<void> _loadMachine(ServerConfig server) async {
    final profile = await widget.clientBuilder(server).machine(sessionsOnly: true);
    if (!mounted || _server != server) return;
    setState(() {
      _machine = profile;
      _machineLoading = false;
    });
  }

  Future<void> _loadForServer(ServerConfig server) async {
    final api = widget.clientBuilder(server);
    unawaited(_loadMachine(server));
    await _loadConfig(server);

    try {
      final folders = await api.folders();
      if (!mounted || _server != server) return;
      setState(() => _folders = folders);
    } catch (_) {
      if (mounted) setState(() => _folders = const []);
    }
    // ApiClient.agents() never throws (failures yield an empty list), so an
    // unreachable server or an older build without the endpoint just leaves
    // the picker showing "Auto" only — it never blocks session creation.
    final agents = await api.agents();
    // Feed the shared catalogue too, so the session-list chips learn any provider
    // this fetch just discovered without a second round-trip.
    for (final a in agents) {
      AgentCatalog.instance.adopt(a);
    }
    if (!mounted || _server != server) return;
    setState(() => _agents = agents);
  }

  void _onServerChanged(ServerConfig? value) {
    if (value == null) return;
    for (final s in widget.cloudServers) {
      if (value == _cloudEntry(s)) {
        widget.dictation?.cancelFor(_description);
        setState(() => _cloud = s);
        return;
      }
    }
    if (_cloud != null) setState(() => _cloud = null);
    if (value == _server) return;
    setState(() {
      _server = value;
      // Agent choices are per-server; reset to Auto rather than carry a
      // selection that may not exist on the new server.
      _agent = null;
      // The folder list is about to be replaced; drop any stale highlight.
      _highlight = -1;
      // Never show one machine's count under another's name.
      _machine = null;
      _machineLoading = true;
    });
    _loadForServer(value);
  }

  void _pickFolder(String folder) {
    _settingProgrammatically = true;
    _cwd.value = TextEditingValue(
      text: folder,
      selection: TextSelection.collapsed(offset: folder.length),
    );
    _settingProgrammatically = false;
    _cwdEdited = true;
    _cwdFocus.unfocus();
    setState(() {
      _showSuggestions = false;
      _highlight = -1;
    });
  }

  /// The folder suggestion list is showing at least one row — the only state in
  /// which the arrow-nav / Escape shortcuts are active (issue #48).
  bool get _suggestionsVisible =>
      _showSuggestions && filterFolders(_folders, _cwd.text).isNotEmpty;

  /// Move the keyboard highlight through the suggestion list (issue #48),
  /// keeping the highlighted row scrolled into view.
  void _moveHighlight(int delta) {
    final n = filterFolders(_folders, _cwd.text).length;
    if (n == 0) return;
    setState(() => _highlight = nextFolderHighlight(_highlight, delta, n));
    _scrollHighlightIntoView();
  }

  void _dismissSuggestions() {
    setState(() {
      _showSuggestions = false;
      _highlight = -1;
    });
  }

  /// Keeps the highlighted row visible in the fixed-extent suggestion list.
  void _scrollHighlightIntoView() {
    if (_highlight < 0 || !_suggestScroll.hasClients) return;
    final pos = _suggestScroll.position;
    final rowTop = _highlight * _kSuggestRowExtent;
    final rowBottom = rowTop + _kSuggestRowExtent;
    double? to;
    if (rowTop < pos.pixels) {
      to = rowTop;
    } else if (rowBottom > pos.pixels + pos.viewportDimension) {
      to = rowBottom - pos.viewportDimension;
    }
    if (to != null) {
      _suggestScroll.jumpTo(
        to.clamp(pos.minScrollExtent, pos.maxScrollExtent),
      );
    }
  }

  void _onCloudStarted(ServerConfig server, CloudSession session) {
    CloudFeed.instance.put(server, session);
    final navigator = Navigator.of(context);
    navigator.pop();
    final created = widget.onCloudCreated;
    if (created != null) {
      created(server, session);
    } else {
      navigator.push(cloudSessionRoute(server, session, showServer: widget.cloudServers.length > 1));
    }
  }

  Future<void> _submit() async {
    if (_creating) return;
    // #684 - what is in the box is what starts the session: a word still being heard must not land after.
    widget.dictation?.cancelFor(_description);
    // #603 - a description makes the command (Claude, the mode the owner always uses, the text as its first
    // prompt). #659: one too long for the command starts Claude alone, and the server types it in as the first
    // prompt once Claude is ready; an older server that does not hold it gets #650's paste into the compose bar.
    final built = claudeCommandFor(_description.text);
    final refusal = built.command != null && _agent != null && _agent != 'claude'
        ? 'The description starts Claude: pick Auto or Claude as the AI agent, or clear the description.'
        : null;
    if (refusal != null) {
      setState(() => _error = refusal);
      return;
    }
    setState(() {
      _creating = true;
      _error = null;
    });
    final api = widget.clientBuilder(_server);
    try {
      final name = _name.text.trim();
      final cwd = _cwd.text.trim();
      final command = _command.text.trim();
      final answer = await api.createSessionWithPrompt(
        name: name.isEmpty ? null : name,
        cwd: cwd.isEmpty ? null : cwd,
        autoCommand: built.command ?? (command.isEmpty ? null : command),
        agent: _agent,
        parentId: _mission,
        // #595 - a session the person starts is pinned, unless they turned that off.
        favorite: await PinStartedSettings.instance.restore(),
        // Over the server's limit it would refuse the whole create: such a description is pasted, as before.
        firstPrompt: built.paste != null && built.paste!.length <= kFirstPromptMax ? built.paste : null,
      );
      final created = answer.session;
      widget.recordCreated(created);
      // #650 - not held by the server: in its compose bar before its screen opens, for the person to send.
      if (built.paste != null && !answer.firstPromptHeld) await stageFirstPrompt(created.id, built.paste!);
      if (!mounted) return;
      Navigator.of(context).pop();
      widget.onCreated(created);
    } catch (e) {
      if (mounted) setState(() => _error = 'Could not create session: $e');
    } finally {
      if (mounted) setState(() => _creating = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final suggestions = filterFolders(_folders, _cwd.text);

    return Padding(
      padding: EdgeInsets.only(
        left: AppSpacing.screenPadding,
        right: AppSpacing.screenPadding,
        top: 4,
        bottom: MediaQuery.of(context).viewInsets.bottom + AppSpacing.screenPadding,
      ),
      child: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('New session', style: theme.textTheme.titleMedium),
            const SizedBox(height: 16),
            // #252 - say it, rather than showing fallbacks that look like settings.
            if (_defaultsUnavailable && _cloud == null) ...[
              Container(
                width: double.infinity,
                padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
                decoration: BoxDecoration(
                  color: const Color(0xFF2E2617),
                  border: Border.all(color: const Color(0xFF6B5520)),
                  borderRadius: BorderRadius.circular(4),
                ),
                child: Text(
                  'Could not reach this server for its defaults. The fields below are '
                  'fallbacks, not its settings. Retrying...',
                  style: theme.textTheme.bodySmall?.copyWith(
                    color: const Color(0xFFF0D69A),
                  ),
                ),
              ),
              const SizedBox(height: 12),
            ],
            // Always shown — even with a single configured server — so the
            // server this session will run on is never a mystery (owner:
            // "there is no server selection"). Settings is where more
            // servers get added; this dropdown is how one is picked per
            // session.
            if (widget.servers.isNotEmpty) ...[
              DropdownButtonFormField<ServerConfig>(
                key: const ValueKey('new-session-server'),
                initialValue: _cloud == null ? _server : _cloudEntry(_cloud!),
                decoration: const InputDecoration(labelText: 'Server'),
                items: [
                  for (final s in widget.servers) DropdownMenuItem(value: s, child: Text(s.name)),
                  for (final s in widget.cloudServers)
                    DropdownMenuItem(
                      value: _cloudEntry(s),
                      child: Text(widget.cloudServers.length > 1 ? 'Cloud (${s.name})' : 'Cloud'),
                    ),
                ],
                onChanged: _onServerChanged,
              ),
              const SizedBox(height: 6),
              if (_cloud == null) Text(
                sessionCountLine(_machine?.sessions, loading: _machineLoading),
                key: const ValueKey('new-session-count'),
                style: theme.textTheme.bodySmall?.copyWith(
                  color: switch (_machine?.sessions?.level) {
                    'hot' => theme.colorScheme.error,
                    'warn' => kWarnAmber,
                    _ => AppColors.onSurfaceVariant,
                  },
                  fontWeight: _machine?.sessions?.level == 'hot' ? FontWeight.w600 : null,
                ),
              ),
              const SizedBox(height: 12),
            ],
            if (_cloud != null)
              CloudStartForm(
                key: ValueKey('cloud-form-${_cloud!.baseUrl}'),
                server: _cloud!,
                clientBuilder: widget.clientBuilder,
                onStarted: (session) => _onCloudStarted(_cloud!, session),
              )
            else ...[
              TextField(
                controller: _name,
                decoration: const InputDecoration(labelText: 'Name (optional)'),
                textInputAction: TextInputAction.next,
              ),
              const SizedBox(height: 12),
              // Shortcuts intercept ↑/↓/Escape for folder-list navigation (issue
              // #48) only while the list is open (the Actions are disabled
              // otherwise, so the keys keep their default field/sheet behavior).
              Shortcuts(
                shortcuts: const <ShortcutActivator, Intent>{
                  SingleActivator(LogicalKeyboardKey.arrowDown):
                      _FolderMoveIntent(1),
                  SingleActivator(LogicalKeyboardKey.arrowUp):
                      _FolderMoveIntent(-1),
                  SingleActivator(LogicalKeyboardKey.escape):
                      _FolderDismissIntent(),
                },
                child: Actions(
                  actions: <Type, Action<Intent>>{
                    _FolderMoveIntent: _FolderMoveAction(this),
                    _FolderDismissIntent: _FolderDismissAction(this),
                  },
                  child: TextField(
                    controller: _cwd,
                    focusNode: _cwdFocus,
                    decoration:
                        const InputDecoration(labelText: 'Working directory'),
                    autocorrect: false,
                    // Enter from the working-dir field creates the session (issue
                    // #18: "Enter doesn't create"), OR — when a folder row is
                    // arrow-highlighted (#48) — starts the session in that folder.
                    textInputAction: TextInputAction.done,
                    // A new filter can shift/empty the list, so drop the highlight.
                    onChanged: (_) => setState(() => _highlight = -1),
                    onSubmitted: (_) {
                      final suggestions = filterFolders(_folders, _cwd.text);
                      if (_showSuggestions &&
                          _highlight >= 0 &&
                          _highlight < suggestions.length) {
                        _pickFolder(suggestions[_highlight]);
                      }
                      _submit();
                    },
                  ),
                ),
              ),
              if (_showSuggestions && suggestions.isNotEmpty)
                // TextFieldTapRegion keeps the working-dir field focused when a
                // suggestion is clicked. Without it, a mouse click lands OUTSIDE
                // the field, blurs it, flips `_showSuggestions` false and tears
                // down this list before the InkWell's onTap can fire — so folders
                // were unselectable by mouse (issue #18). `_pickFolder` still
                // unfocuses deliberately afterwards to dismiss the list.
                TextFieldTapRegion(
                  child: Container(
                    margin: const EdgeInsets.only(top: 4),
                    constraints: const BoxConstraints(maxHeight: 160),
                    decoration: BoxDecoration(
                      color: theme.colorScheme.surfaceContainerHigh,
                      borderRadius: BorderRadius.circular(AppShape.small),
                      border: Border.all(color: theme.colorScheme.outlineVariant),
                    ),
                    child: ListView.builder(
                      controller: _suggestScroll,
                      shrinkWrap: true,
                      padding: EdgeInsets.zero,
                      itemExtent: _kSuggestRowExtent,
                      itemCount: suggestions.length,
                      itemBuilder: (context, i) {
                        final folder = suggestions[i];
                        final active = i == _highlight;
                        return InkWell(
                          onTap: () => _pickFolder(folder),
                          child: Container(
                            color:
                                active ? theme.colorScheme.primaryContainer : null,
                            alignment: Alignment.centerLeft,
                            padding: const EdgeInsets.symmetric(horizontal: 12),
                            child: Text(
                              folder,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: theme.textTheme.bodySmall?.copyWith(
                                fontFamily: 'monospace',
                                color: active
                                    ? theme.colorScheme.onPrimaryContainer
                                    : null,
                              ),
                            ),
                          ),
                        );
                      },
                    ),
                  ),
                ),
              const SizedBox(height: 12),
              // #603 - which mission it belongs to: its own (a top-level row), or a child of a mission's main session.
              if (widget.missions.isNotEmpty) ...[
                DropdownButtonFormField<String?>(
                  key: const ValueKey('new-session-mission'),
                  initialValue: _mission,
                  isExpanded: true,
                  decoration: InputDecoration(
                    labelText: 'Mission',
                    helperText: _mission == null
                        ? 'A mission of its own. It appears on the home as its own row.'
                        : "Opens as a child of that mission's main session. It shows inside that mission, and its questions say so.",
                    helperMaxLines: 3,
                  ),
                  items: [
                    const DropdownMenuItem<String?>(value: null, child: Text('Its own')),
                    for (final m in widget.missions)
                      DropdownMenuItem<String?>(value: m.id, child: Text('Part of ${m.name}', overflow: TextOverflow.ellipsis)),
                  ],
                  onChanged: (v) => setState(() => _mission = v),
                ),
                const SizedBox(height: 12),
            ],
            // #603 - what it should do, in the person's own words: the app builds the command.
            if (widget.dictation != null)
              DictationStatusLine(dictation: widget.dictation!, controller: _description, keyPrefix: 'new-session'),
            FollowDictation(
              controller: _description,
              focusNode: _descriptionFocus,
              dictation: widget.dictation,
              child: TextField(
                key: const ValueKey('new-session-description'),
                controller: _description,
                focusNode: _descriptionFocus,
                minLines: 2,
                maxLines: 5,
                decoration: InputDecoration(
                  labelText: 'What should it do?',
                  helperText: 'Claude starts with this as its first prompt, in the mode you always use. You never type the command.',
                  helperMaxLines: 3,
                  suffixIcon: widget.dictation == null
                      ? null
                      : DictationMicButton(
                          dictation: widget.dictation!,
                          controller: _description,
                          onPressed: () => toggleDictation(widget.dictation!, _description, _descriptionFocus),
                          keyPrefix: 'new-session',
                        ),
                ),
                onChanged: (_) => setState(() => _error = null),
              ),
            ),
            if (_description.text.trim().isNotEmpty) ...[
              const SizedBox(height: 6),
              Text(
                claudeCommandFor(_description.text).paste != null
                    ? 'Will run: $kClaudeLaunch - the description is too long for the command line, so it waits in '
                        'the new session\'s compose bar for you to send.'
                    : 'Will run: ${claudeCommandFor(_description.text).command}',
                key: const ValueKey('new-session-will-run'),
                style: theme.textTheme.bodySmall?.copyWith(fontFamily: 'monospace', color: AppColors.onSurfaceVariant),
              ),
            ],
            Align(
              alignment: Alignment.centerLeft,
              child: TextButton(
                key: const ValueKey('new-session-plain-shell'),
                onPressed: _description.text.isEmpty ? null : () => setState(_description.clear),
                child: const Text('A plain shell instead'),
              ),
            ),
            TextField(
              key: const ValueKey('new-session-command'),
              controller: _command,
              enabled: _description.text.trim().isEmpty,
              decoration: InputDecoration(
                labelText: 'Command (optional)',
                helperText: _description.text.trim().isEmpty ? null : 'Set by the description above',
              ),
              textInputAction: TextInputAction.done,
              onSubmitted: (_) => _submit(),
            ),
            const SizedBox(height: 12),
            // Auto is always first and always available, even when
            // GET /api/agents failed or returned nothing — a picker with only
            // "Auto" never blocks session creation.
            DropdownButtonFormField<String?>(
              initialValue: _agent,
              isExpanded: true,
              decoration: const InputDecoration(labelText: 'AI agent'),
              items: [
                const DropdownMenuItem<String?>(
                  value: null,
                  child: Text('Auto (detect from command)'),
                ),
                for (final a in _agents)
                  DropdownMenuItem<String?>(value: a.id, child: Text(a.label)),
              ],
              onChanged: (value) => setState(() => _agent = value),
            ),
            if (_error != null) ...[
              const SizedBox(height: 8),
              Text(_error!, style: TextStyle(color: theme.colorScheme.error)),
            ],
            const SizedBox(height: 20),
            Row(
              children: [
                Expanded(
                  child: OutlinedButton(
                    onPressed: () => Navigator.pop(context),
                    child: const Text('Cancel'),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: FilledButton(
                    onPressed: _creating ? null : _submit,
                    child: _creating
                        ? const SizedBox(
                            width: 18,
                            height: 18,
                            child: CircularProgressIndicator(strokeWidth: 2),
                          )
                        : const Text('Create'),
                  ),
                ),
              ],
            ),
            ],
          ],
        ),
      ),
    );
  }
}
