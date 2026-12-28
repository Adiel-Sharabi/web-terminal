// #975 - the New session sheet's form for a cloud session: project, environment, first prompt.

import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/cloud_models.dart';
import '../api/models.dart';

/// What was typed and not yet started. It outlives the sheet, so closing it on a slow or failed
/// start loses nothing - and a repeat of the same start keeps its request id, so it cannot make
/// two sessions.
class CloudStartDraft {
  static String prompt = '';

  /// What the form opens on, when a failed start is tried again; null: the first project.
  static String? project;
  static String? environment;
  static String? _key;
  static String? _requestId;

  /// A failed start's words, back in the form to be started again - by the person, as a new start.
  static void fill({required String prompt, required String project, String? environment}) {
    clear();
    CloudStartDraft.prompt = prompt;
    CloudStartDraft.project = project;
    CloudStartDraft.environment = environment;
  }

  /// The start [requestId] was answered. Words typed since are another start's and stay.
  static void clearStarted(String requestId, String sent) {
    if (requestId == _requestId && sent == prompt) clear();
  }

  /// The server that never answered the start these words went out with.
  static ServerConfig? _unansweredBy;

  static void unanswered(ServerConfig server) => _unansweredBy = server;

  /// The other server that may have started this already, said once: the next press starts it here (#988).
  static ServerConfig? doubtBefore(String key, ServerConfig server) {
    final by = _unansweredBy;
    if (by == null || key != _key || by.baseUrl == server.baseUrl) return null;
    _unansweredBy = null;
    return by;
  }

  static String requestIdFor(String key) {
    if (key != _key) {
      _unansweredBy = null;
      _key = key;
      _requestId = newCloudRequestId();
    }
    return _requestId!;
  }

  static void clear() {
    prompt = '';
    project = null;
    environment = null;
    _key = null;
    _requestId = null;
    _unansweredBy = null;
  }
}

class CloudStartForm extends StatefulWidget {
  const CloudStartForm({super.key, required this.server, required this.clientBuilder, required this.onStarted});

  final ServerConfig server;
  final ApiClient Function(ServerConfig server) clientBuilder;
  final ValueChanged<CloudSession> onStarted;

  @override
  State<CloudStartForm> createState() => _CloudStartFormState();
}

class _CloudStartFormState extends State<CloudStartForm> {
  final _prompt = TextEditingController(text: CloudStartDraft.prompt);
  CloudListing? _listing;
  String? _loadError;
  CloudProject? _project;
  String? _environment;
  bool _starting = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    _prompt.dispose();
    super.dispose();
  }

  Future<void> _load() async {
    setState(() => _loadError = null);
    try {
      final listing = await widget.clientBuilder(widget.server).cloud();
      if (!mounted) return;
      setState(() {
        _listing = listing;
        final wanted = listing.projects.where((p) => p.name == CloudStartDraft.project).firstOrNull;
        _pick(wanted ?? listing.projects.firstOrNull);
        final environment = CloudStartDraft.environment;
        if (wanted != null && listing.environments.contains(environment)) _environment = environment;
      });
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() => _loadError =
          e.status == 404 ? 'This server has no cloud sessions turned on.' : 'Could not read the projects: ${e.message}');
    }
  }

  void _pick(CloudProject? project) {
    _project = project;
    _environment = project?.environment;
  }

  Future<void> _start() async {
    if (_starting) return;
    final project = _project;
    final prompt = _prompt.text;
    final missing = project == null
        ? (_listing == null ? 'The project list is not loaded yet.' : 'No project to start in.')
        : prompt.trim().isEmpty
            ? 'Write what it should do.'
            : null;
    if (missing != null) {
      setState(() => _error = missing);
      return;
    }
    // One id wherever it goes: a server that holds a copy of the session answers a repeat with it (#988).
    final key = [project!.name, _environment ?? '', prompt].join('\n');
    final by = CloudStartDraft.doubtBefore(key, widget.server);
    if (by != null) {
      setState(() => _error = '${by.name} did not answer, so it may have started this already. Press Start again to start it here too.');
      return;
    }
    setState(() {
      _starting = true;
      _error = null;
    });
    final requestId = CloudStartDraft.requestIdFor(key);
    try {
      final session = await widget.clientBuilder(widget.server).cloudStart(
            project: project.name,
            environment: _environment,
            prompt: prompt,
            requestId: requestId,
          );
      CloudStartDraft.clearStarted(requestId, prompt);
      if (mounted) widget.onStarted(session);
    } on ApiException catch (e) {
      if (e.isTransport) CloudStartDraft.unanswered(widget.server);
      if (!mounted) return;
      setState(() {
        _starting = false;
        _error = e.isTransport
            ? '${e.message}. Your text is kept; pressing Start again will not start a second one.'
            : 'Could not start: ${e.message}';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final listing = _listing;
    final project = _project;
    // "Account default" only where the project names none: leaving the environment out of the
    // request starts in the project's own, so it could not mean the account's there.
    final environments = <String?>[
      if (project?.environment == null) null,
      ...{?project?.environment, ...?listing?.environments},
    ];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        if (_loadError != null) ...[
          Text(_loadError!, style: TextStyle(color: theme.colorScheme.error)),
          TextButton(onPressed: _load, child: const Text('Retry')),
        ] else if (listing == null)
          const LinearProgressIndicator()
        else if (listing.projects.isEmpty)
          const Text('No project is set up for cloud sessions on this server (cloud.projects in its config).')
        else ...[
          DropdownButtonFormField<CloudProject>(
            key: const ValueKey('cloud-project'),
            initialValue: project,
            isExpanded: true,
            decoration: const InputDecoration(labelText: 'Project'),
            items: [
              for (final p in listing.projects)
                DropdownMenuItem(value: p, child: Text(p.name, overflow: TextOverflow.ellipsis)),
            ],
            onChanged: (p) => setState(() => _pick(p)),
          ),
          const SizedBox(height: 12),
          DropdownButtonFormField<String?>(
            // A new project brings its own preselection.
            key: ValueKey('cloud-environment-${project?.name}'),
            initialValue: _environment,
            isExpanded: true,
            decoration: const InputDecoration(labelText: 'Environment'),
            items: [
              for (final e in environments)
                DropdownMenuItem<String?>(value: e, child: Text(e ?? 'Account default', overflow: TextOverflow.ellipsis)),
            ],
            onChanged: (e) => setState(() => _environment = e),
          ),
        ],
        const SizedBox(height: 12),
        TextField(
          key: const ValueKey('cloud-prompt'),
          controller: _prompt,
          minLines: 3,
          maxLines: 8,
          keyboardType: TextInputType.multiline,
          decoration: const InputDecoration(
            labelText: 'What should it do?',
            helperText: 'Runs on Anthropic\'s machines, from the project\'s GitHub repository.',
            helperMaxLines: 2,
          ),
          onChanged: (v) {
            CloudStartDraft.prompt = v;
            if (_error != null) setState(() => _error = null);
          },
        ),
        if (_error != null) ...[
          const SizedBox(height: 8),
          Text(_error!, key: const ValueKey('cloud-start-error'), style: TextStyle(color: theme.colorScheme.error)),
        ],
        const SizedBox(height: 20),
        Row(
          children: [
            Expanded(
              child: OutlinedButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
            ),
            const SizedBox(width: 12),
            Expanded(
              child: FilledButton(
                key: const ValueKey('cloud-start'),
                onPressed: _starting ? null : _start,
                child: _starting
                    ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2))
                    : const Text('Start'),
              ),
            ),
          ],
        ),
      ],
    );
  }
}
