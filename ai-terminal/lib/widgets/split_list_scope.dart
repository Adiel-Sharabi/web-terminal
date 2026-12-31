// #1025 - on a touch split the session list beside the session can be closed. The
// split (AdaptiveHome) owns the state; the session in its pane reads it here to
// show the button that closes and reopens it.
import 'package:flutter/widgets.dart';

class SplitListScope extends InheritedWidget {
  const SplitListScope({super.key, required this.closed, required this.toggle, required super.child});

  /// Whether the list is closed: the session has the full width.
  final bool closed;

  /// Closes the list, or opens it again.
  final VoidCallback toggle;

  static SplitListScope? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<SplitListScope>();

  @override
  bool updateShouldNotify(SplitListScope oldWidget) => closed != oldWidget.closed;
}
