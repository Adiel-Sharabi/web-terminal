// Removing a cloud session (#975), with the choice to archive it at claude.ai too (#1003): the
// question and what is done about the answer, for the conversation and for the Archived list.

import 'package:flutter/material.dart';

import '../api/api_client.dart';
import '../api/cloud_models.dart';
import '../services/cloud_feed.dart';

/// Null when the person cancelled. [newer]: the server advertises `cloud-archive`. The archive choice
/// starts off each time, and is offered only for a session claude.ai has and has not archived yet.
Future<({bool archive})?> askCloudRemove(BuildContext context, CloudSession session, {required bool newer}) {
  var archive = false;
  final offer = newer && !session.archived && isClaudeAiUrl(session.url);
  // An archived one keeps its last state, since it is no longer read.
  final working = !session.archived && (session.state == CloudState.running || session.state == CloudState.waiting);
  return showDialog<({bool archive})>(
    context: context,
    builder: (context) => StatefulBuilder(
      builder: (context, setState) => AlertDialog(
        title: const Text('Remove from this list?'),
        content: !newer
            ? const Text('It stays in your claude.ai list; it is only taken off the list here.')
            : SingleChildScrollView(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    const Text('Remove deletes the saved copy on every server.'),
                    if (session.archived) const Text('It stays archived at claude.ai.'),
                    if (working)
                      const Padding(
                        padding: EdgeInsets.only(top: 8),
                        child: Text('This session is still working.'),
                      ),
                    if (offer) ...[
                      if (!archive)
                        const Padding(
                          padding: EdgeInsets.only(top: 8),
                          child: Text('It stays in your claude.ai list.'),
                        ),
                      CheckboxListTile(
                        key: const ValueKey('cloud-remove-archive'),
                        contentPadding: EdgeInsets.zero,
                        controlAffinity: ListTileControlAffinity.leading,
                        title: const Text('Also archive it at claude.ai'),
                        value: archive,
                        onChanged: (v) => setState(() => archive = v ?? false),
                      ),
                    ],
                  ],
                ),
              ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('Cancel')),
          FilledButton(
            key: const ValueKey('cloud-remove-confirm'),
            onPressed: () => Navigator.pop(context, (archive: archive)),
            child: const Text('Remove'),
          ),
        ],
      ),
    ),
  );
}

/// Removes [session] (its id on [api]'s server is [id]). With [archive], claude.ai first: nothing is
/// removed unless that is confirmed. `problem` is null once it is removed; `archived` says it was
/// archived even though the removal then failed.
Future<({String? problem, bool archived})> removeCloudSession({
  required ApiClient api,
  required CloudFeed feed,
  required String id,
  required CloudSession session,
  required bool archive,
  required bool newer,
}) async {
  if (archive) {
    const doubt = 'It may have been archived at claude.ai; nothing was removed here.';
    try {
      await api.cloudArchive(id);
    } on MaybeArchivedException {
      return (problem: doubt, archived: false);
    } on ApiException catch (e) {
      return (
        problem: e.isTransport || const {500, 503, 504}.contains(e.status) ? doubt : 'Could not archive it at claude.ai: ${e.message}. Nothing was removed.',
        archived: false,
      );
    }
    // Saved at once: a removal that now fails leaves it off the list, not half done.
    feed.put(api.server, session.asArchived());
  }
  try {
    await api.cloudRemove(id);
  } on ApiException catch (e) {
    // A newer server says 404 for one already removed; "not enabled" is another thing.
    if (!(newer && e.status == 404 && !e.message.contains('not enabled'))) {
      return (
        problem: archive
            ? 'Archived at claude.ai, but could not remove it: ${e.message}'
            : 'Could not remove it: ${e.message}',
        archived: archive,
      );
    }
  }
  feed.remove(session);
  return (problem: null, archived: archive);
}
