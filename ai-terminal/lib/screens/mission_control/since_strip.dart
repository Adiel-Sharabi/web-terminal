// #709 - the "since you looked" strip: when the app is opened after a while, ONE dismissible strip at the top
// of Now says what changed ("3 new questions · 1 newly stuck · 4 cleared · 2 finished · 1 merged"), instead of
// the person re-scanning the board. The rule and the stored snapshot are [McSince]; this only draws it.
// Self-contained: one insertion point (the top of Now), it reads the [McFeed] it is given and nothing else.

import 'package:flutter/material.dart';

import '../../services/mc_feed.dart';
import '../../services/mc_since.dart';
import '../../theme/app_theme.dart';
import '../../widgets/format_utils.dart';

class McSinceStrip extends StatefulWidget {
  const McSinceStrip({super.key, required this.feed, this.since, this.now, this.hold = false, this.onDismiss});
  final McFeed feed;

  /// #961 - the list is held and its "N new" pill floats here: a strip not on screen yet waits until the
  /// latest list is shown. One already on screen stays.
  final bool hold;

  /// #961 - the person closed the strip: its place may close too.
  final VoidCallback? onDismiss;

  /// Injectable for tests: the state machine (its clock and storage).
  final McSince? since;

  /// Injectable for tests: the clock the "how long ago" is read against.
  final DateTime? now;

  @override
  State<McSinceStrip> createState() => _McSinceStripState();
}

class _McSinceStripState extends State<McSinceStrip> with WidgetsBindingObserver {
  late final McSince _since = widget.since ?? McSince();
  late final bool _owns = widget.since == null;
  bool _shown = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    widget.feed.addListener(_look);
    _since.load().then((_) => _look());
  }

  /// Only a live read counts: the answer saved at the last start, or one whose refresh failed, is old.
  void _look() {
    final feed = widget.feed;
    final home = feed.home;
    final at = feed.receivedAt;
    if (home == null || at == null || feed.message != null || feed.homeMessage != null) return;
    _since.observe(home, at);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed) {
      _since.arrive();
      _look();
    } else if (state == AppLifecycleState.paused || state == AppLifecycleState.hidden) {
      _since.leave();
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    widget.feed.removeListener(_look);
    _since.leave();
    if (_owns) _since.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: _since,
      builder: (context, _) {
        final delta = _since.delta;
        final at = _since.since;
        _shown = delta != null && at != null && (_shown || !widget.hold);
        if (!_shown || delta == null || at == null) return const SizedBox.shrink();
        final theme = Theme.of(context);
        return Container(
          key: const ValueKey('mc-since-strip'),
          margin: const EdgeInsets.only(bottom: 8),
          padding: const EdgeInsets.fromLTRB(12, 4, 4, 4),
          decoration: BoxDecoration(
            color: AppColors.surfaceContainer,
            border: Border.all(color: AppColors.outline),
            borderRadius: BorderRadius.circular(8),
          ),
          child: Row(children: [
            Expanded(
              child: Text.rich(
                TextSpan(children: [
                  TextSpan(
                      text: 'Since you looked, ${relativeTime(at.millisecondsSinceEpoch, now: widget.now)}: ',
                      style: theme.textTheme.bodyMedium?.copyWith(color: AppColors.onSurfaceVariant)),
                  TextSpan(text: delta.parts.join(' · '), style: theme.textTheme.bodyMedium?.copyWith(fontWeight: FontWeight.w600)),
                ]),
                key: const ValueKey('mc-since-text'),
              ),
            ),
            IconButton(
              key: const ValueKey('mc-since-dismiss'),
              tooltip: 'Dismiss',
              icon: const Icon(Icons.close, size: 18),
              constraints: const BoxConstraints(minWidth: 48, minHeight: 48),
              onPressed: () {
                _since.dismiss();
                widget.onDismiss?.call();
              },
            ),
          ]),
        );
      },
    );
  }
}
