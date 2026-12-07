// #603 - what the sessions home may DO, each one the existing route: attach a tracker item
// (`POST /api/mc/sessions/:id/attach`, to the server that answers Mission Control), move a session under
// another (`setSessionParent`, #558, to the server that owns the moved session), write to a mission's main
// session (`promptSession`, the gated prompt the home's Message uses). Every call answers null (done) or the
// words saying why not; the screen says them. Nothing here decides which session may move where: the
// server refuses a loop or an unknown parent, and an older server is never asked (see [canMove]).

import '../api/api_client.dart';
import '../api/models.dart';
import 'mc_pick_sender.dart' show mcSessionById;

class McSessionsActions {
  McSessionsActions({
    required this.client,
    required this.sessions,
    required this.authority,
    required this.canMove,
    required this.changed,
  });

  final ApiClient Function(ServerConfig) client;

  /// The sessions the app knows now (the repository's current list).
  final List<Session> Function() sessions;

  /// The server that answers Mission Control: the one attach goes to.
  final ServerConfig? Function() authority;

  /// Whether the server that owns [s] advertises `session-parent` (`SessionRepository.canMoveSession`).
  final bool Function(Session s) canMove;

  /// Told after a change that went through: the home reads again.
  final void Function() changed;

  /// Attaches [ref] (`ado:N` or `owner/repo#N`) to the mission led by [leadId]; a null [ref] detaches.
  /// Null: done. Else why not, in the server's words.
  Future<String?> attach(String leadId, String? ref) async {
    final sv = authority();
    if (sv == null) return 'Mission Control has not found its server yet';
    try {
      await client(sv).mcAttach(leadId, ref);
      changed();
      return null;
    } on McPeerException {
      return 'That server is not the Mission Control server';
    } on ApiException catch (e) {
      return e.status == 404 ? 'This server cannot attach tracker items yet (it needs an update)' : e.message;
    } catch (e) {
      return 'Not attached: $e';
    }
  }

  /// Moves session [sessionId] (on server [server], named [label] in the words) under [parentId], or to the
  /// top level (a null [parentId]: "Its own"). Its own children come with it (the server's tree).
  Future<String?> move(String sessionId, String? server, String label, String? parentId) async {
    final target = mcSessionById(sessions(), sessionId, server);
    if (target == null) {
      return 'This app does not know $label${server == null ? '' : ' on $server'}: nothing was moved';
    }
    if (!canMove(target)) return '${target.server.name} cannot move sessions yet (it needs an update)';
    try {
      await client(target.server).setSessionParent(sessionId, parentId);
      changed();
      return null;
    } on ApiException catch (e) {
      return 'Move failed: ${e.message}';
    } catch (e) {
      return 'Move failed: $e';
    }
  }

  /// Types [text] into session [sessionId]'s prompt through the server's gated prompt (only when the
  /// session can take one). [delivered] says whether it went in; [said] is what became of it.
  Future<({bool delivered, String said})> send(String sessionId, String? server, String label, String text) async {
    final target = mcSessionById(sessions(), sessionId, server);
    if (target == null) {
      return (delivered: false, said: 'This app does not know $label${server == null ? '' : ' on $server'}: nothing was sent');
    }
    try {
      final r = await client(target.server).promptSession(sessionId, text, card: 'send');
      return (delivered: r.delivered, said: r.delivered ? 'Sent to $label' : '$label: ${r.text}');
    } on ApiException catch (e) {
      return (delivered: false, said: 'Not sent to $label: ${e.message}');
    } catch (e) {
      return (delivered: false, said: 'Not sent to $label: $e');
    }
  }
}
