import 'package:flutter/material.dart';

/// Shows [text] in the nearest messenger's snackbar, replacing the one on screen, for
/// [duration], with an optional [action] (an Undo). Returns its controller, or null
/// when there is no messenger.
///
/// `persist: false` is load-bearing: the SDK defaults a snackbar WITH an action (our Undo)
/// to persist, ignoring `duration`, so the toast never left the screen (#322). It does not
/// follow `accessibleNavigation` either (#815): Android raises that flag for ANY running
/// accessibility service that reads the screen (an automation app is enough), not only for
/// TalkBack, so on such a phone every Undo toast stayed until it was swiped away. An
/// answer's Undo does nothing once its window is over anyway, and a session hidden from the
/// board can be brought back from its Hidden fold. One place, so a second
/// screen with an Undo cannot bring the bug back.
ScaffoldFeatureController<SnackBar, SnackBarClosedReason>? showTimedSnackBar(
  BuildContext context,
  String text, {
  SnackBarAction? action,
  Duration duration = const Duration(seconds: 5),
  Key? key,
}) {
  final m = ScaffoldMessenger.maybeOf(context);
  if (m == null) return null;
  m.hideCurrentSnackBar();
  return m.showSnackBar(
    SnackBar(
      key: key,
      content: Text(text),
      action: action,
      duration: duration,
      persist: false,
    ),
  );
}
