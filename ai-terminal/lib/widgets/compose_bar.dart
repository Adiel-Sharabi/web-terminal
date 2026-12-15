/// Compose-first input bar — mirrors the web app's mobile compose bar
/// (`composeMode` in `C:\dev\web-terminal-shadow\app.html`): a real,
/// IME-capable multiline `TextField` pinned above the key strip, replacing
/// direct typing into the xterm view (which has none of the platform's
/// autocomplete/swipe/IME support). See `SessionScreen` for the send/history/
/// live-streaming logic that drives this bar.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../services/dictation_service.dart';
import '../theme/app_theme.dart';
import '../theme/status_colors.dart';
import '../util/text_direction.dart';

/// Whether the compose field is driven by a soft (on-screen) keyboard (mobile).
/// Mobile stays a strict single-line field: a multi-line TextField makes Android
/// treat Enter as a newline action and ignore [TextInputAction.send], so the soft
/// keyboard's send never submits (hard-won — see the mobile Enter history).
/// Desktop, with a hardware Enter + the _SendIntent shortcut, grows to wrap.
/// Pure/testable.
bool composeUsesSoftKeyboard(TargetPlatform platform) =>
    platform == TargetPlatform.android || platform == TargetPlatform.iOS;

class _SendIntent extends Intent {
  const _SendIntent();
}

class _EscapeIntent extends Intent {
  const _EscapeIntent();
}

class _ArrowIntent extends Intent {
  const _ArrowIntent(this.seq);
  final String seq;
}

class _TabIntent extends Intent {
  const _TabIntent();
}

class _BackspaceIntent extends Intent {
  const _BackspaceIntent();
}

class _NewlineIntent extends Intent {
  const _NewlineIntent();
}

/// Inserts a newline at the caret — desktop Ctrl+Enter (Enter itself submits).
/// Written straight to the controller so it lands regardless of how the platform
/// would treat the key.
class _NewlineAction extends Action<_NewlineIntent> {
  _NewlineAction(this.controller);
  final TextEditingController controller;

  @override
  Object? invoke(_NewlineIntent intent) {
    final value = controller.value;
    final sel = value.selection;
    final start = sel.isValid ? sel.start : value.text.length;
    final end = sel.isValid ? sel.end : value.text.length;
    controller.value = TextEditingValue(
      text: value.text.replaceRange(start, end, '\n'),
      selection: TextSelection.collapsed(offset: start + 1),
    );
    return null;
  }
}

/// Sends an arrow key to the terminal when the terminal is the active input
/// target (the Terminal lens or a live question overlay — #50: drive Claude's
/// TUI, not the app's focus ring), when the compose field is empty (you're
/// driving Claude, not editing text), OR while a live '/' line is streaming (so
/// hardware ↑/↓ navigate Claude's slash menu even though the field has text).
/// When disabled the key falls through to the field's normal caret/line nav.
class _ArrowAction extends Action<_ArrowIntent> {
  _ArrowAction(this.controller, this.onArrow, this.isLive, this.terminalActive);
  final TextEditingController controller;
  final void Function(String seq)? onArrow;
  final bool isLive;
  final bool terminalActive;

  @override
  bool isEnabled(_ArrowIntent intent) =>
      onArrow != null && (terminalActive || controller.text.isEmpty || isLive);

  @override
  Object? invoke(_ArrowIntent intent) {
    onArrow?.call(intent.seq);
    return null;
  }
}

/// Sends Tab to the terminal when the terminal is the active input target (the
/// Terminal lens or a live question overlay — #50: Tab must reach Claude's TUI,
/// e.g. its `/status` tabs, not traverse the app's on-screen buttons) OR while a
/// live '/' line is streaming (Tab autocompletes the highlighted slash command).
/// Disabled otherwise, so a normal Tab keeps its default focus-traversal
/// behavior when the user is genuinely editing a compose draft.
class _TabAction extends Action<_TabIntent> {
  _TabAction(this.onTab, this.isLive, this.terminalActive);
  final VoidCallback? onTab;
  final bool isLive;
  final bool terminalActive;

  @override
  bool isEnabled(_TabIntent intent) =>
      onTab != null && (terminalActive || isLive);

  @override
  Object? invoke(_TabIntent intent) {
    onTab?.call();
    return null;
  }
}

/// Sends a backspace to the terminal when a live '/' line is streaming AND the
/// compose field is already empty. Tab-completing a slash command adds chars to
/// Claude's input line that the field never tracked, so once the field empties
/// the leftover completion can't be deleted through it — this forwards further
/// backspaces raw so the whole line clears. While the field still has text,
/// backspace edits it normally (the stream sends the DELs). Disabled otherwise.
class _BackspaceAction extends Action<_BackspaceIntent> {
  _BackspaceAction(this.controller, this.onBackspace, this.isLive);
  final TextEditingController controller;
  final VoidCallback? onBackspace;
  final bool isLive;

  @override
  bool isEnabled(_BackspaceIntent intent) =>
      onBackspace != null && isLive && controller.text.isEmpty;

  @override
  Object? invoke(_BackspaceIntent intent) {
    onBackspace?.call();
    return null;
  }
}

class ComposeBar extends StatelessWidget {
  const ComposeBar({
    super.key,
    required this.controller,
    required this.focusNode,
    required this.onSend,
    required this.isLive,
    this.onEscape,
    this.onArrow,
    this.onTab,
    this.onBackspace,
    this.terminalActive = false,
    this.attachments = const <ComposeAttachment>[],
    this.onRemoveAttachment,
    this.agentReady = true,
    this.blockedReason,
    this.onCommand,
    this.dictation,
    this.onDictate,
  });

  final TextEditingController controller;
  final FocusNode focusNode;
  final VoidCallback onSend;

  /// Staged attachments (#29 pasted/picked images, #90 dropped files), shown as
  /// a strip of removable chips above the field. The underlying file paths live
  /// in `SessionScreen` and are sent to the PTY on submit; only the preview is
  /// here — see [ComposeAttachment].
  final List<ComposeAttachment> attachments;

  /// Remove the attachment at `index` (the chip's ✕). `null` disables removal.
  final void Function(int index)? onRemoveAttachment;

  /// Hardware Esc → send ESC to the terminal (always). `null` disables it.
  final VoidCallback? onEscape;

  /// Hardware arrows → send the escape sequence to the terminal, when the field
  /// is empty or while a live '/' line is streaming (slash-menu nav). `null`
  /// disables it.
  final void Function(String seq)? onArrow;

  /// Hardware Tab → send Tab to the terminal, only while a live '/' line is
  /// streaming (autocomplete the highlighted slash command). `null` disables it.
  final VoidCallback? onTab;

  /// Hardware Backspace → send a backspace to the terminal, only while a live
  /// '/' line is streaming AND the field is already empty (clears the leftover
  /// of a Tab-completed command). `null` disables it.
  final VoidCallback? onBackspace;

  /// True while the buffer is a `/`-prefixed line streaming live to the
  /// terminal so Claude's own slash-command menu can render. Tints the
  /// field's border to signal "this is live, not just a local draft".
  final bool isLive;

  /// True when the terminal/PTY is the active input target — the Terminal lens,
  /// or a live interactive-question overlay (#50). In that state hardware Tab
  /// and arrows are forwarded straight to the PTY (so Claude's TUI — `/status`
  /// tabs, menus, the question phase — is driveable) instead of moving focus
  /// between the app's on-screen buttons. Mirrors the web client, where every
  /// key reaches the socket.
  final bool terminalActive;

  /// False while the session's agent CLI is still booting and its composer does
  /// not exist yet (#147). Server-derived (`agentReady` on the session), never
  /// timed here — measured on the rig, Claude's composer appeared at 5.0s on one
  /// run and 6.1s on the next, so any client-side timer is wrong on some boots.
  ///
  /// Defaults to TRUE so every existing call site, a plain shell, and an older
  /// server that sends no such field behave exactly as before. The gate must fail
  /// OPEN: a bar that wrongly believes a live session is starting can never
  /// submit to it again, which is worse than the bug it guards.
  final bool agentReady;

  /// WHY [agentReady] is false, in the user's own words, or null for an ordinary
  /// boot (#190).
  ///
  /// Without this the bar says "Starting the agent - type now, send in a moment" and
  /// spins, which is true of a boot and FALSE of a session parked on Claude's
  /// folder-trust selector: that one never clears itself, and the reassurance is
  /// worst on the session where pressing Send would confirm `No, exit` and kill the
  /// agent. "Wait" and "go and answer something" are different instructions and the
  /// bar must not give the first when it means the second.
  ///
  /// Typing stays allowed either way - only SUBMIT waits, and the draft stays in the
  /// box, which is the half of #190 that stops the words being lost at all.
  final String? blockedReason;

  /// Opens the slash-command menu (#188). `null` hides the button entirely —
  /// which is what a plain shell and a server with no published button row get,
  /// since neither has any command to offer.
  ///
  /// Gated on [agentReady] by the same rule as submit: running a command IS a
  /// submit, so firing one into a booting agent loses it to the shell exactly
  /// as a prompt would (#147).
  final VoidCallback? onCommand;

  /// Dictation into this bar without the keyboard (#291). Both null (desktop, and
  /// every existing call site) means no mic button at all. The bar only DRAWS the
  /// state; starting and stopping, and closing the keyboard first, belong to the
  /// screen that owns the field's focus ([onDictate]).
  final DictationService? dictation;
  final VoidCallback? onDictate;

  /// Typing is always allowed — the text stays in the box and is sent the moment
  /// the agent is up. Only SUBMIT waits, because a submit during boot goes to the
  /// shell the TUI has not replaced yet and the prompt is silently lost (#147).
  bool get _canSend =>
      agentReady &&
      (controller.text.isNotEmpty || isLive || attachments.isNotEmpty);

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final liveColor = StatusColor.serverNeedsAuth;
    final borderColor = isLive ? liveColor : theme.colorScheme.outlineVariant;
    final softKeyboard = composeUsesSoftKeyboard(defaultTargetPlatform);

    return Container(
      color: theme.colorScheme.surfaceContainer,
      padding: const EdgeInsets.fromLTRB(12, 8, 8, 8),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (attachments.isNotEmpty) _attachmentStrip(theme),
          if (dictation != null) _dictationStatus(theme, dictation!),
          Row(
            crossAxisAlignment: CrossAxisAlignment.end,
            children: [
              // #188 — the slash-command button, LEFT of the field so it can
              // never be mistaken for Send. Absent (not disabled) when there is
              // nothing to offer: a plain shell has no slash commands, and an
              // older server publishes no button row.
              if (onCommand != null) ...[
                IconButton(
                  // Same gate as submit: running a command IS a submit, so it
                  // must not fire into a booting agent (#147).
                  onPressed: agentReady ? onCommand : null,
                  icon: const Icon(Icons.bolt_outlined),
                  tooltip: agentReady
                      ? 'Slash commands'
                      : 'Waiting for the agent to start…',
                  visualDensity: VisualDensity.compact,
                ),
                const SizedBox(width: 4),
              ],
              Expanded(
                child: Shortcuts(
                  shortcuts: <ShortcutActivator, Intent>{
                    // DESKTOP: Enter submits, Ctrl+Enter inserts a newline. The
                    // shortcut consumes the hardware Enter before the field can
                    // newline it, so every submit is a plain `text\r`. MOBILE has
                    // no Enter shortcut: a soft-keyboard Enter is a text insert
                    // (not a key event) so it just adds a newline, and the Send
                    // button submits.
                    if (!softKeyboard) ...const {
                      SingleActivator(LogicalKeyboardKey.enter): _SendIntent(),
                      SingleActivator(LogicalKeyboardKey.numpadEnter):
                          _SendIntent(),
                      SingleActivator(LogicalKeyboardKey.enter, control: true):
                          _NewlineIntent(),
                      SingleActivator(
                        LogicalKeyboardKey.numpadEnter,
                        control: true,
                      ): _NewlineIntent(),
                    },
                    if (onEscape != null)
                      const SingleActivator(LogicalKeyboardKey.escape):
                          const _EscapeIntent(),
                    if (onArrow != null) ...const {
                      SingleActivator(LogicalKeyboardKey.arrowUp): _ArrowIntent(
                        '\x1b[A',
                      ),
                      SingleActivator(LogicalKeyboardKey.arrowDown):
                          _ArrowIntent('\x1b[B'),
                      SingleActivator(LogicalKeyboardKey.arrowRight):
                          _ArrowIntent('\x1b[C'),
                      SingleActivator(LogicalKeyboardKey.arrowLeft):
                          _ArrowIntent('\x1b[D'),
                    },
                    if (onTab != null)
                      const SingleActivator(LogicalKeyboardKey.tab):
                          _TabIntent(),
                    if (onBackspace != null)
                      const SingleActivator(LogicalKeyboardKey.backspace):
                          _BackspaceIntent(),
                  },
                  child: Actions(
                    actions: <Type, Action<Intent>>{
                      _SendIntent: CallbackAction<_SendIntent>(
                        onInvoke: (_) {
                          if (_canSend) onSend();
                          return null;
                        },
                      ),
                      _EscapeIntent: CallbackAction<_EscapeIntent>(
                        onInvoke: (_) {
                          onEscape?.call();
                          return null;
                        },
                      ),
                      _ArrowIntent: _ArrowAction(
                        controller,
                        onArrow,
                        isLive,
                        terminalActive,
                      ),
                      _TabIntent: _TabAction(onTab, isLive, terminalActive),
                      _BackspaceIntent: _BackspaceAction(
                        controller,
                        onBackspace,
                        isLive,
                      ),
                      _NewlineIntent: _NewlineAction(controller),
                    },
                    child: _FollowDictation(
                      controller: controller,
                      focusNode: focusNode,
                      dictation: dictation,
                      // #654: the field reads the way its text does, so a Hebrew
                      // prompt (English terms and all) starts at the right edge.
                      child: AnimatedBuilder(
                        animation: controller,
                        builder: (context, _) => TextField(
                        textDirection: textDirectionFor(controller.text),
                        controller: controller,
                        focusNode: focusNode,
                        // Grows 1→5 lines so a long prompt SOFT-WRAPS and the box
                        // gets taller instead of running off as one endless line.
                        // DESKTOP: the Enter shortcut submits (Ctrl+Enter inserts a
                        // newline), so a typed prompt goes out as `text\r`. MOBILE:
                        // the soft keyboard's Enter inserts a newline (action below
                        // is `newline`), and the Send button submits — a multi-line
                        // field there can't rely on the send *action*, so it doesn't.
                        minLines: 1,
                        maxLines: 5,
                        keyboardType: TextInputType.multiline,
                        textInputAction: TextInputAction.newline,
                        style: const TextStyle(
                          fontFamily: 'monospace',
                          fontSize: 14,
                          color: AppColors.onSurface,
                        ),
                        decoration: InputDecoration(
                          isDense: true,
                          // The hint is where "you may type, it just will not send
                          // yet" gets said. Saying nothing was the bug: the bar
                          // looked ordinary, so a prompt went to the shell behind
                          // the not-yet-started TUI and vanished (#147).
                          // The hint is where "you may type, it just will not send
                          // yet" gets said, and since #190 also where WHY gets said:
                          // "starting" is a promise that it clears itself, which a
                          // recognised selector never does.
                          hintText: agentReady
                              ? 'Message — / for commands'
                              : (blockedReason ??
                                    'Starting the agent — type now, send in a moment'),
                          hintStyle: TextStyle(
                            color: theme.colorScheme.onSurfaceVariant,
                            fontSize: 14,
                          ),
                          filled: true,
                          fillColor: theme.colorScheme.surface,
                          contentPadding: const EdgeInsets.symmetric(
                            horizontal: 12,
                            vertical: 10,
                          ),
                          border: OutlineInputBorder(
                            borderRadius: BorderRadius.circular(AppShape.medium),
                            borderSide: BorderSide(color: borderColor),
                          ),
                          enabledBorder: OutlineInputBorder(
                            borderRadius: BorderRadius.circular(AppShape.medium),
                            borderSide: BorderSide(color: borderColor),
                          ),
                          focusedBorder: OutlineInputBorder(
                            borderRadius: BorderRadius.circular(AppShape.medium),
                            borderSide: BorderSide(
                              color: isLive
                                  ? liveColor
                                  : theme.colorScheme.primary,
                              width: isLive ? 2 : 1,
                            ),
                          ),
                        ),
                      ),
                      ),
                    ),
                  ),
                ),
              ),
              if (dictation != null && onDictate != null) ...[
                const SizedBox(width: 4),
                _micButton(theme, dictation!),
              ],
              const SizedBox(width: 8),
              AnimatedBuilder(
                animation: controller,
                builder: (context, _) {
                  // One gate for BOTH routes. This used to restate _canSend's
                  // condition inline, which is how a keyboard submit and a button
                  // submit come to disagree — and #55's contract is that they are
                  // the same act reached two ways.
                  return IconButton.filled(
                    onPressed: _canSend ? onSend : null,
                    // A spinner rather than a disabled arrow while the agent boots:
                    // "wait" reads very differently from "broken", and this clears
                    // itself within seconds (#147).
                    //
                    // #190 — but ONLY while that is true. A spinner on a session
                    // parked on a selector promises a wait that never ends, so a
                    // recognised block gets a question mark instead: not "wait", but
                    // "there is something to answer in the Terminal".
                    icon: agentReady
                        ? const Icon(Icons.send)
                        : (blockedReason != null
                              ? const Icon(Icons.help_outline)
                              : const SizedBox(
                                  width: 18,
                                  height: 18,
                                  child: CircularProgressIndicator(strokeWidth: 2),
                                )),
                    tooltip: agentReady ? 'Send' : (blockedReason ?? 'Starting the agent'),
                  );
                },
              ),
            ],
          ),
        ],
      ),
    );
  }

  /// The mic (#291): an outlined mic to start, a filled one to stop.
  Widget _micButton(ThemeData theme, DictationService d) {
    return AnimatedBuilder(
      animation: d,
      builder: (context, _) {
        final on = d.isListeningTo(controller);
        return on
            ? IconButton.filled(
                key: const ValueKey('compose-mic'),
                onPressed: onDictate,
                style: IconButton.styleFrom(
                  backgroundColor: theme.colorScheme.error,
                  foregroundColor: theme.colorScheme.onError,
                ),
                icon: const Icon(Icons.mic),
                tooltip: 'Stop dictation',
              )
            : IconButton(
                key: const ValueKey('compose-mic'),
                onPressed: onDictate,
                icon: const Icon(Icons.mic_none),
                tooltip: 'Dictate (${d.language.name})',
              );
      },
    );
  }

  /// One line above the field while dictating ("Listening · English", with the
  /// language switch), or after a failure (what went wrong). Nothing otherwise.
  Widget _dictationStatus(ThemeData theme, DictationService d) {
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
              key: const ValueKey('compose-dictation-error'),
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
            key: const ValueKey('compose-dictation-status'),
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
                key: const ValueKey('compose-dictation-language'),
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

  /// Horizontal strip of removable image-attachment thumbnails, shown above the
  /// text field when there are attachments (#29).
  Widget _attachmentStrip(ThemeData theme) {
    return Container(
      height: 60,
      margin: const EdgeInsets.only(bottom: 8),
      alignment: Alignment.centerLeft,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        itemCount: attachments.length,
        separatorBuilder: (_, _) => const SizedBox(width: 8),
        itemBuilder: (context, i) {
          final a = attachments[i];
          final remove =
              onRemoveAttachment == null ? null : () => onRemoveAttachment!(i);
          return a.isImage
              ? _AttachmentThumb(bytes: a.bytes!, onRemove: remove)
              : _AttachmentFileChip(name: a.name, onRemove: remove);
        },
      ),
    );
  }
}

/// One staged attachment as the compose bar needs to RENDER it (#29, #90).
///
/// [bytes] drives an image thumbnail; a dropped non-image (#90) has none and
/// renders as a named file chip instead. How an attachment is DELIVERED — its
/// server-side path and the bracketed-paste wrapper — deliberately stays with
/// the screen that owns submit, so there is still exactly one place that decides
/// how an attachment reaches the PTY. This type carries only what is drawn.
class ComposeAttachment {
  const ComposeAttachment({required this.name, this.bytes});

  /// Display name — the dropped file's basename, or '' for a pasted image whose
  /// chip is the thumbnail itself.
  final String name;

  /// Image preview bytes, or null when this attachment is not an image.
  final Uint8List? bytes;

  bool get isImage => bytes != null;
}

/// One NON-image attachment (#90): a named chip with a file glyph and the same
/// ✕ affordance as an image thumbnail.
///
/// It shows the name because that is the only thing distinguishing two dropped
/// files — a generic glyph strip would leave you unable to tell which one you
/// grabbed by mistake, and removal is the whole reason the ✕ is there.
class _AttachmentFileChip extends StatelessWidget {
  const _AttachmentFileChip({required this.name, this.onRemove});

  final String name;
  final VoidCallback? onRemove;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return SizedBox(
      height: 52,
      child: Stack(
        clipBehavior: Clip.none,
        children: [
          Container(
            height: 52,
            constraints: const BoxConstraints(maxWidth: 168),
            padding: const EdgeInsets.fromLTRB(10, 8, 22, 8),
            decoration: BoxDecoration(
              color: theme.colorScheme.surfaceContainerHigh,
              borderRadius: BorderRadius.circular(AppShape.small),
              border: Border.all(color: theme.colorScheme.outlineVariant),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(
                  Icons.insert_drive_file_outlined,
                  size: 18,
                  color: theme.colorScheme.onSurfaceVariant,
                ),
                const SizedBox(width: 6),
                Flexible(
                  child: Text(
                    name,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodySmall,
                  ),
                ),
              ],
            ),
          ),
          if (onRemove != null)
            Positioned(
              top: 1,
              right: 1,
              child: GestureDetector(
                onTap: onRemove,
                child: Container(
                  decoration: BoxDecoration(
                    color: theme.colorScheme.surface.withValues(alpha: 0.85),
                    shape: BoxShape.circle,
                    border: Border.all(color: theme.colorScheme.outlineVariant),
                  ),
                  padding: const EdgeInsets.all(1),
                  child: Icon(
                    Icons.close,
                    size: 13,
                    color: theme.colorScheme.onSurface,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

/// One image attachment: a rounded thumbnail with a small ✕ to remove it (#29).
class _AttachmentThumb extends StatelessWidget {
  const _AttachmentThumb({required this.bytes, this.onRemove});

  final Uint8List bytes;
  final VoidCallback? onRemove;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return SizedBox(
      width: 52,
      height: 52,
      child: Stack(
        clipBehavior: Clip.none,
        children: [
          ClipRRect(
            borderRadius: BorderRadius.circular(AppShape.small),
            child: Image.memory(
              bytes,
              width: 52,
              height: 52,
              fit: BoxFit.cover,
              gaplessPlayback: true,
              // Decode to the size actually drawn. Without it a 12 MP photo
              // attached through Files (#166) — which, unlike the camera-roll
              // route, is NOT re-encoded at imageQuality 90 — inflates to tens
              // of MB of ARGB for a 52px chip. Off the real device pixel ratio,
              // not a hardcoded 2x: a 3x phone would otherwise decode at a third
              // of the drawn resolution and show a visibly soft thumbnail.
              // cacheWidth alone keeps the aspect ratio; pinning both would
              // squash it at decode time.
              cacheWidth: (52 * MediaQuery.devicePixelRatioOf(context)).round(),
              // A decode failure shouldn't crash the compose bar — show a generic
              // image glyph instead.
              errorBuilder: (_, _, _) => Container(
                width: 52,
                height: 52,
                color: theme.colorScheme.surfaceContainerHigh,
                child: Icon(
                  Icons.image_outlined,
                  color: theme.colorScheme.onSurfaceVariant,
                ),
              ),
            ),
          ),
          if (onRemove != null)
            Positioned(
              top: 1,
              right: 1,
              child: GestureDetector(
                onTap: onRemove,
                child: Container(
                  decoration: BoxDecoration(
                    color: theme.colorScheme.surface.withValues(alpha: 0.85),
                    shape: BoxShape.circle,
                    border: Border.all(color: theme.colorScheme.outlineVariant),
                  ),
                  padding: const EdgeInsets.all(1),
                  child: Icon(
                    Icons.close,
                    size: 13,
                    color: theme.colorScheme.onSurface,
                  ),
                ),
              ),
            ),
        ],
      ),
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
class _FollowDictation extends StatefulWidget {
  const _FollowDictation({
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
  State<_FollowDictation> createState() => _FollowDictationState();
}

class _FollowDictationState extends State<_FollowDictation> {
  @override
  void initState() {
    super.initState();
    widget.controller.addListener(_onChanged);
  }

  @override
  void didUpdateWidget(_FollowDictation old) {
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
