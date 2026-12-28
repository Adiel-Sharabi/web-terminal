// #829 - the pop-up for a request waiting for the owner's approval, over whatever screen the person is on.
//
// It sits above the Navigator (main.dart, MaterialApp.builder), so it is no route and no dialog:
//  - it never takes a key: nothing in it can hold focus, so typing in the terminal goes on and Enter, Space or
//    Esc decide nothing;
//  - a touch outside it goes to the app;
//  - its buttons are dead for [kRequestArmDelay] after anything on it changes, and after the app comes back from
//    off the screen, so a finger or a click already on its way can not approve what the person has not seen.
//    A window that only lost the focus stayed armed: the click that focuses it is taken (#1022). It may have been
//    covered all the same, so what appeared or changed meanwhile takes only a press that comes with the focus
//    ([kRequestFocusPress]), and else waits the delay again once the focus is back.
// There is no Overlay up here: no tooltips, menus or selectable text.

import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../screens/mission_control/supervisor_card.dart' show mcExpiry;
import '../services/mc_card_life.dart';
import '../services/request_popup.dart';
import '../theme/app_theme.dart';
import 'directional_text.dart';
import 'request_facts.dart';

/// How long the buttons stay dead after the pop-up appears or changes.
const Duration kRequestArmDelay = Duration(seconds: 1);

/// How soon after the focus comes back a press counts as the one that brought it.
const Duration kRequestFocusPress = Duration(milliseconds: 200);

class RequestPopupHost extends StatefulWidget {
  const RequestPopupHost({super.key, required this.child, this.popup});

  final Widget child;

  /// Test seam; the app's one otherwise.
  final RequestPopup? popup;

  @override
  State<RequestPopupHost> createState() => _RequestPopupHostState();
}

class _RequestPopupHostState extends State<RequestPopupHost> with WidgetsBindingObserver {
  RequestPopup get _popup => widget.popup ?? RequestPopup.instance;

  String? _stamp;
  bool _armed = false;
  bool _wasAway = false;
  bool _unfocused = false;

  /// It appeared or changed while the window had no focus: the person may not have seen it.
  bool _unseen = false;
  Timer? _focusPress;
  Timer? _arm;
  Timer? _tick;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _popup.addListener(_changed);
    _changed();
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _popup.removeListener(_changed);
    _focusPress?.cancel();
    _arm?.cancel();
    _tick?.cancel();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    switch (state) {
      case AppLifecycleState.hidden || AppLifecycleState.paused:
        _wasAway = true;
        return;
      case AppLifecycleState.detached:
        return;
      case AppLifecycleState.inactive || AppLifecycleState.resumed:
        break;
    }
    _unfocused = state == AppLifecycleState.inactive;
    if (_unfocused) _focusPress?.cancel();
    // Back in view: a phone's split screen can say only "inactive" (services/app_foreground.dart).
    if (_wasAway) {
      _wasAway = false;
      _unseen = false;
      _stamp = null;
      _changed();
    }
    // On a desktop "resumed" is the focus coming back, said before the click that brought it arrives: it
    // must not disarm.
    if (state != AppLifecycleState.resumed) return;
    // Only live buttons are a risk: dead ones are in their delay already.
    if (_unseen && _armed) {
      _focusPress?.cancel();
      _focusPress = Timer(kRequestFocusPress, () {
        _unseen = false;
        _stamp = null;
        _changed();
      });
    } else {
      _unseen = false;
    }
    _popup.release();
    unawaited(_popup.checkRequests());
  }

  void _changed() {
    final p = _popup;
    final c = p.card;
    final stamp = p.visible ? '${c == null ? '' : requestStampOf(c)}|${p.sending != null}|${p.gone}' : null;
    if (stamp != _stamp) {
      _stamp = stamp;
      _unseen = stamp != null && _unfocused;
      _armed = false;
      p.armed = false;
      _arm?.cancel();
      _arm = stamp == null
          ? null
          : Timer(kRequestArmDelay, () {
              if (!mounted) return;
              p.armed = true;
              setState(() => _armed = true);
            });
    }
    if (stamp == null) {
      _tick?.cancel();
      _tick = null;
    } else {
      // Time left moves, and an expiry has to be said.
      _tick ??= Timer.periodic(const Duration(seconds: 5), (_) => p.recheck());
    }
    if (mounted) setState(() {});
  }

  /// The button's action, or null while the pop-up is not armed. Checked again at the press: a screen reader's
  /// tap does not go through hit testing, and two taps can come before a rebuild.
  VoidCallback? _when(VoidCallback act) => !_armed
      ? null
      : () {
          if (_armed) act();
        };

  @override
  Widget build(BuildContext context) {
    return Stack(fit: StackFit.expand, children: [
      widget.child,
      if (_popup.visible) Positioned.fill(child: _place(context)),
    ]);
  }

  Widget _place(BuildContext context) {
    final media = MediaQuery.of(context);
    final wide = media.size.width >= 700;
    return Padding(
      // Above the soft keyboard.
      padding: EdgeInsets.only(bottom: media.viewInsets.bottom),
      child: SafeArea(
        child: LayoutBuilder(
          builder: (context, box) => Align(
            alignment: wide ? Alignment.bottomRight : Alignment.bottomCenter,
            child: Padding(
              padding: const EdgeInsets.all(8),
              child: ConstrainedBox(
                constraints: BoxConstraints(maxWidth: 440, maxHeight: math.max(0, box.maxHeight * 0.8 - 16)),
                // A tap on it is not a tap "outside" the text field the person is typing in.
                child: TextFieldTapRegion(
                  child: ExcludeFocus(
                    // #966 - what is under a finger stands still until it lifts.
                    child: Listener(
                      onPointerDown: (_) {
                        // The press that came with the focus: it is taken, and nothing disarms under it.
                        _focusPress?.cancel();
                        _unseen = false;
                        _popup.hold(true);
                      },
                      onPointerUp: (_) => _popup.hold(false),
                      onPointerCancel: (_) => _popup.hold(false),
                      child: _card(context),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _card(BuildContext context) {
    final theme = Theme.of(context);
    final p = _popup;
    final c = p.card;
    final gone = p.gone;
    final sending = p.sending;
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final warn = theme.textTheme.bodyMedium?.copyWith(color: AppColors.caution);
    final r = c?.proposal?.request;
    final count = p.waiting;
    final meta = [
      r?.headingWords ?? 'Waiting for your approval',
      if (gone == null) ?mcExpiry(c?.expiresAt, now: p.now),
      if (gone == null && count > 1) '1 of $count',
    ].join(' · ');
    Widget line(String words, {Key? key, TextStyle? style}) =>
        Padding(padding: const EdgeInsets.only(top: 8), child: DirectionalText(words, key: key, style: style));
    return Material(
      key: const ValueKey('req-popup'),
      elevation: 12,
      color: AppColors.cautionContainer,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(12),
        side: const BorderSide(color: AppColors.caution),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 8),
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Flexible(
            child: SingleChildScrollView(
              key: const ValueKey('req-body'),
              child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                Text(meta, key: const ValueKey('req-meta'), style: muted),
                if (c?.title != null) line(c!.title!, key: const ValueKey('req-title'), style: theme.textTheme.titleMedium),
                if (p.updated && gone == null) line('Updated while you were looking: read it again.', style: warn),
                if (gone == null && r != null) ...[
                  if (r.cameBack && r.said != null) line(r.said!, key: const ValueKey('req-said'), style: warn),
                  const SizedBox(height: 2),
                  // The asker's own words: kept inside this box.
                  Container(
                    key: const ValueKey('req-facts'),
                    margin: const EdgeInsets.only(top: 6),
                    padding: const EdgeInsets.fromLTRB(8, 2, 8, 8),
                    decoration: BoxDecoration(color: AppColors.background, borderRadius: BorderRadius.circular(8)),
                    child: RequestFacts(r.factsOr(c!.proposal!.text), key: ValueKey('${c.id}@${c.proposal!.at}')),
                  ),
                  if (r.note.isNotEmpty) line(r.note, key: const ValueKey('req-note'), style: muted),
                  if ((c.proposal!.why ?? '').isNotEmpty) line(c.proposal!.why!, key: const ValueKey('req-why'), style: muted),
                ],
                if (p.refusal != null) line(p.refusal!, key: const ValueKey('req-refusal'), style: warn),
                if (p.cannotReach != null) line(p.cannotReach!, key: const ValueKey('req-unreachable'), style: warn),
                if (gone != null) line(gone, key: const ValueKey('req-gone'), style: warn),
                if (sending != null)
                  line(
                    switch (sending.state) {
                      McLife.answering => 'Answering: ${sending.shown ?? ''}',
                      McLife.later => 'Putting it off…',
                      _ => 'Sending: ${sending.shown ?? ''}',
                    },
                    key: const ValueKey('req-sending'),
                  ),
              ]),
            ),
          ),
          const SizedBox(height: 8),
          // Pinned: always on screen, however long the words are.
          Wrap(
            alignment: WrapAlignment.end,
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: 4,
            runSpacing: 4,
            children: gone != null
                ? [FilledButton(key: const ValueKey('req-ok'), onPressed: _when(p.close), child: const Text('OK'))]
                : sending != null
                    ? [
                        if (sending.state == McLife.answering)
                          // Where Approve was: a double-click must not take back what it just did.
                          TextButton(key: const ValueKey('req-undo'), onPressed: _when(p.undo), child: const Text('Take it back')),
                      ]
                    : [
                        TextButton(key: const ValueKey('req-close'), onPressed: _when(p.close), child: const Text('Hide')), // #966 - never "Close": it closes no session
                        // Only what the server takes on this one.
                        if (r != null && r.decisions.contains('later') && r.later != null)
                          TextButton(key: const ValueKey('req-later'), onPressed: _when(() => unawaited(p.later())), child: const Text('Later')),
                        if (r != null && r.decisions.contains('dismiss'))
                          TextButton(key: const ValueKey('req-dismiss'), onPressed: _when(p.dismiss), child: Text(r.dismissLabel)),
                        if (r != null && r.decisions.contains('approve'))
                          FilledButton(key: const ValueKey('req-approve'), onPressed: _when(p.approve), child: Text(r.approveLabel)),
                      ],
          ),
        ]),
      ),
    );
  }
}
