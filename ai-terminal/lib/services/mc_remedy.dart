// #588 - runs the remedy a verdict offers. The SERVER decides which remedies apply to a verdict
// (`lib/mc-efforts.js` withRemedies) and the screens only render them; this is the one place that
// turns a verb into a call, through the #558 routes the sessions screens already use:
//   take-over     PATCH /api/sessions/:id/parent {parentId: null}   ([ApiClient.setSessionParent])
//   hand-to-lead  the shared "Move under..." picker                  ([promptAndMoveSession])
// The call goes to the server that OWNS the session (a verdict names it), the answer is said, and the
// efforts are read again so the page shows what the remedy did. A verb this app does not know is said,
// never guessed.

import '../api/api_client.dart';
import '../api/mc_models.dart';
import '../api/models.dart';
import 'mc_pick_sender.dart' show mcSessionById;

class McRemedyRunner {
  McRemedyRunner({required this.sessions, required this.client, required this.say, required this.refresh, required this.moveUnderPicked});

  /// Every session the app lists, on every server.
  final List<Session> Function() sessions;
  final ApiClient Function(ServerConfig server) client;

  /// Tells the person what happened (a snackbar).
  final void Function(String text) say;

  /// Reads the efforts again.
  final Future<void> Function() refresh;

  /// hand-to-lead: lets the person pick a running parent for [session] and sends the move to [api]
  /// (`promptAndMoveSession`). True once a move was sent, false when it was cancelled.
  final Future<bool> Function(Session session, ApiClient api) moveUnderPicked;

  Future<void> run(McVerdict verdict, McVerdictAction action) async {
    if (!action.isKnown) {
      say('This app cannot run "${action.label}" yet: update it');
      return;
    }
    final target = mcSessionById(sessions(), verdict.sessionId, verdict.server);
    if (target == null) {
      say('This app does not know that session${verdict.server == null ? '' : ' on ${verdict.server}'}: nothing was changed');
      return;
    }
    final api = client(target.server);
    switch (action.verb) {
      case McVerdictAction.takeOver:
        try {
          await api.setSessionParent(target.id, null);
        } on ApiException catch (e) {
          say('Take over failed: ${e.message}');
          return;
        } catch (e) {
          say('Take over failed: $e');
          return;
        }
        say('${target.displayName} is now the lead of its effort');
        await refresh();
      case McVerdictAction.handToLead:
        if (await moveUnderPicked(target, api)) await refresh();
    }
  }
}
