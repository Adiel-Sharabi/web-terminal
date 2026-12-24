/// #814 - what a tap on the "Claude logins need your attention" notification opens.
///
/// An approval has to return to 127.0.0.1 of the PC it is clicked on (#797), so a
/// phone cannot give it. The dialog says that, says where to go on the PC, and asks
/// the server that pushed until when a renewal waits (in words when it cannot say).
/// The same notice is sent when nothing could be started, so nothing here promises
/// that something waits for a click.
/// Only a phone gets here: the desktop app has no FCM.
library;

import 'dart:async';

import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/models.dart';
import '../services/app_config.dart';
import '../services/notification_service.dart';
import '../util/supervisor_session.dart' show serverNamed;

/// The navigator the dialog is open on: one tap may arrive twice (cold start and stream).
NavigatorState? _openOn;

/// Opens the dialog over whatever is on screen. [serverName] is the server that pushed.
Future<void> openClaudeLoginsNotice(
  NavigatorState nav,
  String? serverName, {
  List<ServerConfig>? servers,
  ApiClient Function(ServerConfig)? apiFor,
}) async {
  if (identical(_openOn, nav)) return;
  _openOn = nav;
  try {
    await showDialog<void>(
      context: nav.context,
      builder: (_) => _ClaudeLoginsNotice(
        serverName: serverName ?? '',
        servers: servers ?? AppConfig.servers,
        apiFor: apiFor ?? ApiClient.new,
      ),
    );
  } finally {
    if (identical(_openOn, nav)) _openOn = null;
  }
}

class _ClaudeLoginsNotice extends StatefulWidget {
  const _ClaudeLoginsNotice({required this.serverName, required this.servers, required this.apiFor});

  final String serverName;
  final List<ServerConfig> servers;
  final ApiClient Function(ServerConfig) apiFor;

  @override
  State<_ClaudeLoginsNotice> createState() => _ClaudeLoginsNoticeState();
}

class _ClaudeLoginsNoticeState extends State<_ClaudeLoginsNotice> {
  /// What the server said about the wait; null while it is asked.
  String Function(BuildContext)? _status;

  @override
  void initState() {
    super.initState();
    unawaited(_ask());
  }

  void _say(String Function(BuildContext) status) {
    if (mounted) setState(() => _status = status);
  }

  Future<void> _ask() async {
    final name = widget.serverName;
    final server = serverNamed(widget.servers, name);
    if (server == null) {
      _say((_) => name.isEmpty
          ? 'The notice named no server, so this phone cannot say what waits.'
          : 'This phone has no server named $name, so it cannot say what waits.');
      return;
    }
    final client = widget.apiFor(server);
    try {
      final until = await client.claudeReloginWaitingUntil();
      _say((context) => until == null
          ? 'A renewal waits for your Authorize.'
          : 'A renewal waits for your Authorize, at the latest until ${TimeOfDay.fromDateTime(until).format(context)}.');
    } on ApiException catch (e) {
      _say((_) => switch (e.status) {
            404 => '$name cannot say what waits: update web-terminal on it.',
            0 => 'Could not reach $name, so this phone cannot say what waits.',
            _ => '$name says: ${e.message}',
          });
    } finally {
      client.close();
    }
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text(kClaudeReloginTitle),
      content: SingleChildScrollView(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Text('Open Claude logins on your PC to see what needs you. It is done there: an '
                'Authorize sign-in returns to the machine it is clicked on, so this phone cannot do it.'),
            const SizedBox(height: 12),
            const SelectableText('On that PC open web-terminal and go to /claude-logins '
                '(usually http://localhost:7681/claude-logins).'),
            const SizedBox(height: 12),
            Text(_status?.call(context) ?? 'Checking what waits...'),
          ],
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('Close')),
      ],
    );
  }
}
