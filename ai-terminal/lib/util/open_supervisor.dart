// #475 - the ONE way to open the Supervisor: the session list's Supervisor entry, and any
// other screen that offers it (Mission Control can call this too). A wide split shows it in
// the detail pane; a phone pushes it over the current screen.

import 'package:flutter/material.dart';

import '../api/models.dart';
import '../screens/mission_control/question_panel.dart' show McQuestionScope;
import '../screens/session_screen.dart' show openSessionOnStack;
import '../screens/supervisor_screen.dart';
import '../services/session_selection.dart';

/// Opens the Supervisor over [context]'s navigator. [showInPane] is how the caller shows it in a split's
/// detail pane; null falls back to [SessionSelection] when a split is mounted. With
/// neither, it is pushed as a route, and a session the person opens from it (the
/// dispatcher, or a case's session) pops it first; [openSession] opens that session, null
/// opens it on the app's one session stack.
void openSupervisor(
  BuildContext context, {
  VoidCallback? showInPane,
  void Function(Session session)? openSession,
}) {
  if (showInPane != null) {
    showInPane();
    return;
  }
  if (SessionSelection.instance.splitMounted) {
    SessionSelection.instance.showSupervisor();
    return;
  }
  final nav = Navigator.of(context);
  final scope = McQuestionScope.maybeOf(context); // #792: taken now; the route below sits above it
  nav.push(
    MaterialPageRoute<void>(
      builder: (ctx) => SupervisorScreen(
        onOpenSession: (s) {
          Navigator.of(ctx).pop();
          if (openSession != null) {
            openSession(s);
          } else {
            if (context.mounted) openSessionOnStack(context, s.id, initialSession: s, scope: scope);
          }
        },
      ),
    ),
  );
}
