/// "Answers from Duet" (#763): the owner's switch that lets Claude in the Duet app pass the owner's own answers on to
/// a session with no second Approve (`mc.withoutApprove` `answer` on the server that runs Mission Control). Off unless
/// the owner turned it on here: the server takes it from a signed-in device only, never from Duet, a tool or a session.
library;

import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../services/server_store.dart';
import '../services/supervisor_lookup.dart';
import '../theme/app_theme.dart';
import '../util/supervisor_authority.dart';

class RelayAnswersScreen extends StatefulWidget {
  RelayAnswersScreen({super.key, List<ServerConfig>? servers, ApiClient Function(ServerConfig)? apiFor})
      : servers = servers ?? ServerStore.instance.servers,
        apiFor = apiFor ?? ApiClient.new;

  final List<ServerConfig> servers;
  final ApiClient Function(ServerConfig) apiFor;

  @override
  State<RelayAnswersScreen> createState() => _RelayAnswersScreenState();
}

class _RelayAnswersScreenState extends State<RelayAnswersScreen> {
  /// The server that runs Mission Control; null until it was found.
  ServerConfig? _server;

  /// What that server says; null until it answered, and the switch cannot be moved until then.
  bool? _on;
  bool _busy = true;
  String? _error;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final find = await askSupervisor(widget.servers, widget.apiFor);
    // A supervisor that is switched off still holds the setting.
    final server = find.found || find.kind == SupervisorFindKind.off ? find.server : null;
    if (server == null) {
      _show(error: find.message);
      return;
    }
    _server = server;
    await _ask(() => widget.apiFor(server).relayAnswers());
  }

  Future<void> _set(bool on) async {
    setState(() => _busy = true);
    await _ask(() => widget.apiFor(_server!).setRelayAnswers(on));
  }

  /// Shows what the server answered, never what was pressed: a refusal leaves the switch where it was.
  Future<void> _ask(Future<bool> Function() call) async {
    try {
      final on = await call();
      _show(on: on);
    } on ApiException catch (e) {
      _show(on: _on, error: e.status == 404 ? '${_server!.name} is too old for this: it needs server 1.208.0' : e.message);
    }
  }

  void _show({bool? on, String? error}) {
    if (!mounted) return;
    setState(() {
      _on = on;
      _error = error;
      _busy = false;
    });
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodyMedium?.copyWith(color: theme.colorScheme.onSurfaceVariant);
    return Scaffold(
      appBar: AppBar(title: const Text('Answers from Duet')),
      body: ListView(children: [
        SwitchListTile(
          key: const ValueKey('relay-answers-switch'),
          title: const Text('Pass my answers on without a second Approve'),
          subtitle: Text(_server == null ? 'Off unless you turn it on' : 'Kept on ${_server!.name}. Off unless you turn it on'),
          value: _on ?? false,
          onChanged: _busy || _on == null ? null : _set,
        ),
        if (_busy) const LinearProgressIndicator(),
        if (_error != null)
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: AppSpacing.screenPadding, vertical: 8),
            child: Text(_error!, key: const ValueKey('relay-answers-error'), style: TextStyle(color: theme.colorScheme.error)),
          ),
        Padding(
          padding: const EdgeInsets.all(AppSpacing.screenPadding),
          child: Text(
            'When this is on, an answer that Claude in Duet says you gave goes straight to the session, and the session acts on it '
            'as your word. Your computers cannot check that you really said it: you trust Duet to pass your answers on correctly.\n\n'
            'Each one is marked in the session as relayed by Duet. The recent ones are in Mission Control: Browse, Sessions, '
            'Supervisor, under "Recent decisions".\n\n'
            'It covers only your answers. Asking for a cold restart, changing Azure DevOps and closing a favorite still wait for you. '
            'But if a session asks you whether to do such a thing, your relayed answer is its yes.\n\n'
            'It can only be changed here in the app, not by Duet.',
            style: muted,
          ),
        ),
      ]),
    );
  }
}
