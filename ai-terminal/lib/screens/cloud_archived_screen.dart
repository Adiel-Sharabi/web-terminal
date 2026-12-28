// #1003 - the cloud sessions claude.ai archived: no list shows them, the servers keep them. Asked
// for only when this is opened. Each can be opened to read it, or removed.

import 'dart:async';

import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/cloud_models.dart';
import '../api/models.dart';
import '../services/cloud_feed.dart';
import '../services/session_repository.dart';
import '../theme/app_theme.dart';
import '../widgets/cloud_remove.dart';
import '../widgets/cloud_row.dart';
import '../widgets/empty_state.dart';
import '../widgets/timed_snack_bar.dart';
import 'cloud_session_screen.dart';

Route<void> cloudArchivedRoute(List<ServerConfig> servers, {CloudFeed? feed}) =>
    MaterialPageRoute<void>(builder: (_) => CloudArchivedScreen(servers: servers, feed: feed));

class CloudArchivedScreen extends StatefulWidget {
  const CloudArchivedScreen({super.key, required this.servers, this.feed});

  /// The servers with cloud sessions.
  final List<ServerConfig> servers;
  final CloudFeed? feed;

  @override
  State<CloudArchivedScreen> createState() => _CloudArchivedScreenState();
}

class _CloudArchivedScreenState extends State<CloudArchivedScreen> {
  late final CloudFeed _feed = widget.feed ?? CloudFeed.instance;

  /// Null while they are being read.
  List<({ServerConfig server, CloudSession session})>? _entries;
  List<String> _errors = const [];
  bool _removing = false;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  /// Asks every server that keeps one. One held by several is one row, through the first to answer
  /// in the feed's order.
  Future<void> _load() async {
    final keepers = <ServerConfig>{for (final a in _feed.archived(widget.servers)) ...a.servers};
    final errors = <String>[];
    final lists = await Future.wait([
      for (final server in keepers)
        _feed.clientBuilder(server).cloudArchived().then(
          (sessions) => [for (final s in sessions) (server: server, session: s)],
          onError: (Object e) {
            errors.add('Could not read the archived list of ${server.name}: ${e is ApiException ? e.message : e}');
            return <({ServerConfig server, CloudSession session})>[];
          },
        ),
    ]);
    if (!mounted) return;
    final removed = _feed.removedFrom(widget.servers);
    final entries = <({ServerConfig server, CloudSession session})>[];
    for (final e in lists.expand((l) => l)) {
      if (removed.contains(e.session.id) || entries.any((k) => k.session.sameAs(e.session))) continue;
      entries.add(e);
    }
    entries.sort((a, b) => (b.session.createdAt ?? 0).compareTo(a.session.createdAt ?? 0));
    setState(() {
      _entries = entries;
      _errors = errors;
    });
  }

  Future<void> _open(ServerConfig server, CloudSession session) async {
    await Navigator.of(context)
        .push(cloudSessionRoute(server, session, showServer: widget.servers.length > 1, feed: _feed));
    // It may have been removed there, or be listed again.
    if (mounted) await _load();
  }

  Future<void> _remove(ServerConfig server, CloudSession session) async {
    final newer = SessionRepository.instance.supportsCloudArchive(server.baseUrl);
    final choice = await askCloudRemove(context, session, newer: newer);
    if (choice == null || !mounted) return;
    setState(() => _removing = true);
    final done = await removeCloudSession(
        api: _feed.clientBuilder(server),
        feed: _feed,
        id: session.id,
        session: session,
        archive: choice.archive,
        newer: newer);
    if (done.problem == null) unawaited(forgetCloudDraft(session.id));
    if (!mounted) return;
    setState(() {
      _removing = false;
      if (done.problem == null) {
        _entries = [
          for (final e in _entries ?? const <({ServerConfig server, CloudSession session})>[])
            if (!e.session.sameAs(session)) e,
        ];
      }
    });
    if (done.problem case final problem?) showTimedSnackBar(context, problem);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final entries = _entries;
    Widget note(String text) => Padding(
          padding: const EdgeInsets.symmetric(horizontal: AppSpacing.screenPadding, vertical: 4),
          child: Text(text, style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant)),
        );
    return Scaffold(
      appBar: AppBar(title: const Text('Archived at claude.ai')),
      body: entries == null
          ? const Center(child: CircularProgressIndicator())
          : entries.isEmpty && _errors.isEmpty
              ? const EmptyState(icon: Icons.archive_outlined, title: 'Nothing archived')
              : ListView(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  children: [
                    if (_removing) const LinearProgressIndicator(),
                    for (final error in _errors) note(error),
                    for (final (:server, :session) in entries) ...[
                      CloudRow(
                        key: ValueKey('cloud-archived-${session.id}'),
                        session: session,
                        serverName: widget.servers.length > 1 ? server.name : null,
                        onTap: () => _open(server, session),
                      ),
                      Padding(
                        padding: const EdgeInsets.symmetric(horizontal: AppSpacing.screenPadding),
                        child: Row(
                          mainAxisAlignment: MainAxisAlignment.end,
                          children: [
                            TextButton(
                              key: ValueKey('cloud-archived-open-${session.id}'),
                              onPressed: () => _open(server, session),
                              child: const Text('Open'),
                            ),
                            TextButton(
                              key: ValueKey('cloud-archived-remove-${session.id}'),
                              onPressed: _removing ? null : () => _remove(server, session),
                              child: const Text('Remove'),
                            ),
                          ],
                        ),
                      ),
                    ],
                  ],
                ),
    );
  }
}
