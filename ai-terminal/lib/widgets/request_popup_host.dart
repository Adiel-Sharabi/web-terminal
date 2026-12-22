// #829 - the pop-up for a request waiting for the owner's approval, over whatever screen the person is on.
//
// It sits above the Navigator (main.dart, MaterialApp.builder), so it is no route and no dialog:
//  - it never takes a key: nothing in it can hold focus, so typing in the terminal goes on and Enter, Space or
//    Esc decide nothing;
//  - a touch outside it goes to the app;
//  - its buttons are dead for [kRequestArmDelay] after anything on it changes, so a finger or a click already on
//    its way can not approve what the person has not seen.
// There is no Overlay up here: no tooltips, menus or selectable text.

import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../services/mc_card_life.dart';
import '../services/request_popup.dart';
import '../theme/app_theme.dart';
import '../util/request_words.dart';
import 'directional_text.dart';

/// How long the buttons stay dead after the pop-up appears or changes.
const Duration kRequestArmDelay = Duration(seconds: 1);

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
    _arm?.cancel();
    _tick?.cancel();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state != AppLifecycleState.resumed) return;
    _stamp = null;
    _changed();
    unawaited(_popup.checkRequests());
  }

  void _changed() {
    final p = _popup;
    final c = p.card;
    final stamp = p.visible ? '${c?.id}|${c?.title}|${c?.what}|${c?.proposal?.text}|${p.sending != null}|${p.gone}' : null;
    if (stamp != _stamp) {
      _stamp = stamp;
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
                child: TextFieldTapRegion(child: ExcludeFocus(child: _card(context))),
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
    // The whole of what was filed, where the sentence above it does not already hold it: an Azure DevOps change
    // is only there.
    final text = c?.proposal?.text ?? '';
    final filed = text.isNotEmpty && !(c?.what ?? '').contains(text) ? text : null;
    final expires = c?.expiresAt;
    final count = p.waiting;
    final meta = [
      'Waiting for your approval',
      if (gone == null && expires != null) requestTimeLeft(expires, p.now),
      if (count > 1) '1 of $count',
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
                if (gone == null && c?.what != null) ...[
                  const SizedBox(height: 8),
                  Text('What Approve does', style: muted),
                  // The asker's own words: kept inside this box.
                  Container(
                    margin: const EdgeInsets.only(top: 4),
                    padding: const EdgeInsets.all(8),
                    decoration: BoxDecoration(color: AppColors.background, borderRadius: BorderRadius.circular(8)),
                    child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                      DirectionalText(c!.what!, key: const ValueKey('req-what'), style: theme.textTheme.bodyMedium),
                      if (filed != null) ...[
                        const Divider(height: 16),
                        DirectionalText(filed, key: const ValueKey('req-text'), style: theme.textTheme.bodyMedium),
                      ],
                    ]),
                  ),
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
                        TextButton(key: const ValueKey('req-close'), onPressed: _when(p.close), child: const Text('Close')),
                        TextButton(key: const ValueKey('req-later'), onPressed: _when(() => unawaited(p.later())), child: const Text('Later')),
                        TextButton(key: const ValueKey('req-dismiss'), onPressed: _when(p.dismiss), child: const Text('Dismiss')),
                        FilledButton(key: const ValueKey('req-approve'), onPressed: _when(p.approve), child: const Text('Approve')),
                      ],
          ),
        ]),
      ),
    );
  }
}
