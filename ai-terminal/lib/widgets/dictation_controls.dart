/// The dictation UI (#291), ONE copy for every field that dictates: the session
/// compose bar and the New session sheet's description (#684).
///
/// What the words do in the field lives in [DictationService]; these widgets
/// only draw its state for one [TextEditingController], and [toggleDictation]
/// is the one rule for the mic button. [keyPrefix] names each field's widgets
/// (`compose-mic`, `new-session-mic`, ...) so tests and probes can tell them apart.
library;

import 'package:flutter/material.dart';

import '../services/dictation_service.dart';

/// The mic button's action: stop when listening into [controller], else close
/// the keyboard first - winning that screen space back is the whole feature -
/// and dictate at the caret.
void toggleDictation(
  DictationService d,
  TextEditingController controller,
  FocusNode focus,
) {
  if (d.isListeningTo(controller)) {
    d.stop();
  } else {
    focus.unfocus();
    d.start(controller);
  }
}

/// Tapping the field means "I want to type": the keyboard opens as it always
/// has, and dictation ends rather than writing into text being edited. Call it
/// from the field's focus listener.
void endDictationOnFocus(
  DictationService? d,
  TextEditingController controller,
  FocusNode focus,
) {
  if (!focus.hasFocus || d == null) return;
  d.cancelFor(controller);
  if (d.errorFor(controller) != null) d.clearError();
}

/// The mic: an outlined mic to start, a filled one to stop.
class DictationMicButton extends StatelessWidget {
  const DictationMicButton({
    super.key,
    required this.dictation,
    required this.controller,
    required this.onPressed,
    required this.keyPrefix,
  });

  final DictationService dictation;
  final TextEditingController controller;
  final VoidCallback? onPressed;
  final String keyPrefix;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return AnimatedBuilder(
      animation: dictation,
      builder: (context, _) {
        final on = dictation.isListeningTo(controller);
        return on
            ? IconButton.filled(
                key: ValueKey('$keyPrefix-mic'),
                onPressed: onPressed,
                style: IconButton.styleFrom(
                  backgroundColor: theme.colorScheme.error,
                  foregroundColor: theme.colorScheme.onError,
                ),
                icon: const Icon(Icons.mic),
                tooltip: 'Stop dictation',
              )
            : IconButton(
                key: ValueKey('$keyPrefix-mic'),
                onPressed: onPressed,
                icon: const Icon(Icons.mic_none),
                tooltip: 'Dictate (${dictation.language.name})',
              );
      },
    );
  }
}

/// One line while dictating ("Listening · English · AirPods", with the language
/// switch), or after a failure (what went wrong). Nothing otherwise.
class DictationStatusLine extends StatelessWidget {
  const DictationStatusLine({
    super.key,
    required this.dictation,
    required this.controller,
    required this.keyPrefix,
  });

  final DictationService dictation;
  final TextEditingController controller;
  final String keyPrefix;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final d = dictation;
    return AnimatedBuilder(
      animation: d,
      builder: (context, _) {
        final listening = d.isListeningTo(controller);
        final error = d.errorFor(controller);
        if (!listening && error == null) return const SizedBox.shrink();
        final small = theme.textTheme.bodySmall;
        if (!listening) {
          return Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: Row(
              key: ValueKey('$keyPrefix-dictation-error'),
              children: [
                Icon(Icons.mic_off, size: 16, color: theme.colorScheme.error),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(
                    error!,
                    style: small?.copyWith(color: theme.colorScheme.error),
                  ),
                ),
                IconButton(
                  onPressed: d.clearError,
                  icon: const Icon(Icons.close, size: 16),
                  tooltip: 'Dismiss',
                  visualDensity: VisualDensity.compact,
                ),
              ],
            ),
          );
        }
        final next = kDictationLanguages[
            (kDictationLanguages.indexOf(d.language) + 1) %
                kDictationLanguages.length];
        return Padding(
          padding: const EdgeInsets.only(bottom: 4),
          child: Row(
            key: ValueKey('$keyPrefix-dictation-status'),
            children: [
              Icon(Icons.circle, size: 9, color: theme.colorScheme.error),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  dictationStatusText(
                    ready: d.ready,
                    language: d.language,
                    mic: d.mic,
                    headsetMissed: d.headsetMissed,
                  ),
                  style: small?.copyWith(
                    color: theme.colorScheme.onSurfaceVariant,
                  ),
                ),
              ),
              TextButton(
                key: ValueKey('$keyPrefix-dictation-language'),
                onPressed: d.nextLanguage,
                style: TextButton.styleFrom(
                  visualDensity: VisualDensity.compact,
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                ),
                child: Text('Switch to ${next.label}'),
              ),
            ],
          ),
        );
      },
    );
  }
}

/// Keeps the dictation point on screen while the mic writes into the field
/// (#294). Flutter scrolls a text field to its caret for user edits and focus
/// changes, never for a change made in code - and dictation writes the field in
/// code, unfocused on purpose (the keyboard stays shut). So once a prompt grew
/// past [TextField.maxLines], the words being heard landed below the box and
/// there was no way to see them — or to tell whether it was still listening.
///
/// It reveals the CARET, not the end: dictation inserts at the caret, so the
/// point being written may have text after it (`DictationMerge.render` puts the
/// caret right after the spoken words).
class FollowDictation extends StatefulWidget {
  const FollowDictation({
    super.key,
    required this.controller,
    required this.focusNode,
    required this.dictation,
    required this.child,
  });

  final TextEditingController controller;
  final FocusNode focusNode;
  final DictationService? dictation;
  final Widget child;

  @override
  State<FollowDictation> createState() => _FollowDictationState();
}

class _FollowDictationState extends State<FollowDictation> {
  @override
  void initState() {
    super.initState();
    widget.controller.addListener(_onChanged);
  }

  @override
  void didUpdateWidget(FollowDictation old) {
    super.didUpdateWidget(old);
    if (!identical(old.controller, widget.controller)) {
      old.controller.removeListener(_onChanged);
      widget.controller.addListener(_onChanged);
    }
  }

  @override
  void dispose() {
    widget.controller.removeListener(_onChanged);
    super.dispose();
  }

  void _onChanged() {
    if (!(widget.dictation?.isListeningTo(widget.controller) ?? false)) return;
    // The new text is laid out in the coming frame; the caret's rect is only
    // known after it.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final caret = widget.controller.selection;
      if (!caret.isValid) return;
      // The field's FocusNode is attached inside EditableText's own build, so
      // its context is below the EditableTextState that owns the scroll.
      widget.focusNode.context
          ?.findAncestorStateOfType<EditableTextState>()
          ?.bringIntoView(caret.extent);
    });
  }

  @override
  Widget build(BuildContext context) => widget.child;
}
