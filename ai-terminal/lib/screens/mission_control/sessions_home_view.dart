// #603 - Mission Control's Missions tab: the session list as the home, grouped by mission, beside the
// current screens. Reads `GET /api/mc/sessions` ([McSessionsFeed]); the SERVER owns every rule (which row,
// which card waits and in which order, what an item counts as, who asks) - this file lays the answer out.
//
//  - Home: "N things wait for you", each card with the chain it came down (answered in place through the
//    answer port Mission Control's home placed; Open is the card's full-context sheet), then one row per
//    session the person started: what it is doing, who in it asks, its open work counted by stage, finished
//    work as ONE muted line. An arrow opens the live children inline.
//  - One mission: tapped from a row or a card's chain ([McMissionView]).
//  - One column on a phone, the same page with the count and rows side by side on a desktop (the app's
//    own breakpoint, [AdaptiveHome.splitBreakpoint]).
//
// #649 - its CARDS are held ([McHold]): while a card waits on screen no card leaves or moves; the latest
// cards show on Refresh, a pull or the pill. The session rows below them are always the latest answer's.
//
// Nothing here runs a model: no screen asks one, and no session is woken by being looked at.

import 'package:flutter/material.dart';

import '../../api/mc_models.dart';
import '../../services/mc_sessions_actions.dart';
import '../../services/mc_hold.dart';
import '../../services/mc_sessions_feed.dart';
import '../../theme/app_theme.dart';
import '../adaptive_home.dart' show AdaptiveHome;
import 'sessions_mission_view.dart';
import 'sessions_parts.dart';

class McSessionsHomeView extends StatefulWidget {
  const McSessionsHomeView({
    super.key,
    required this.feed,
    required this.actions,
    required this.onOpenSession,
    this.now,
  });

  final McSessionsFeed feed;
  final McSessionsActions actions;

  /// A session tapped opens it on the app's session stack.
  final void Function(String sessionId) onOpenSession;

  /// Injectable for tests: the clock ages are read against.
  final DateTime? now;

  @override
  State<McSessionsHomeView> createState() => McSessionsHomeViewState();
}

class McSessionsHomeViewState extends State<McSessionsHomeView> {
  // The sessions are polled only while this is on screen: built = polling, gone = stopped.
  @override
  void initState() {
    super.initState();
    widget.feed.active = true;
  }

  @override
  void didUpdateWidget(McSessionsHomeView oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.feed != widget.feed) {
      oldWidget.feed.active = false;
      widget.feed.active = true;
    }
  }

  @override
  void dispose() {
    widget.feed.active = false;
    super.dispose();
  }

  /// #649 - the answer on screen, held while it shows a card.
  final McHold<McSessionsHome> _hold = McHold((h) => h.cardIds);

  /// #649 - the ids the latest answer lists, for the build under way; null: every card counts as listed.
  Set<String>? _listed;

  bool _isListed(String id) => _listed?.contains(id) ?? true;

  /// The mission open on its own page; null: the home.
  String? _missionId;
  final Set<String> _expanded = {};

  void openMission(String id) => setState(() => _missionId = id);

  void _say(String text) => ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(text)));

  Future<void> _attach(McSessionRow row, {String? ref}) async {
    final text = ref ??
        await showMcAttachDialog(context,
            title: row.item == null ? 'Attach a tracker item' : 'Change the tracker item', initial: row.item?.key);
    if (text == null) return;
    final why = await widget.actions.attach(row.id, text);
    if (mounted) _say(why ?? '$text attached to ${row.label}');
  }

  /// "Move into a mission": [id] (a row's lead or a session inside one) becomes a child of the mission picked;
  /// "Its own" (for a session that is inside one) moves it back out. Its own children come with it.
  Future<void> _moveInto(McSessionsHome home, {required String id, required String? server, required String label, McSessionRow? inRow}) async {
    final pick = await showMcMovePicker(
      context,
      title: 'Move "$label" into',
      offerOwn: inRow != null,
      targets: [
        for (final r in home.rows)
          if (r.id != id && r.id != inRow?.id)
            McMoveTarget(id: r.id, name: r.label, server: r.server, meta: mcRowMeta(r)),
      ],
      note: 'It becomes a child of that mission\'s main session, on whatever machine it runs. Its own children come with it.',
    );
    if (pick == null) return;
    final why = await widget.actions.move(id, server, label, pick.target?.id);
    if (mounted) _say(why ?? (pick.target == null ? '$label is its own again' : '$label moved into ${pick.target!.name}'));
  }

  /// "Move a session in": a live session of ANOTHER row becomes a child of [row]'s main session.
  Future<void> _moveIn(McSessionsHome home, McSessionRow row) async {
    final pick = await showMcMovePicker(
      context,
      title: 'Move a session into "${row.label}"',
      targets: [
        for (final r in home.rows)
          if (r.id != row.id) ...[
            McMoveTarget(id: r.id, name: r.label, server: r.server, meta: 'its own row'),
            for (final k in r.kids) McMoveTarget(id: k.id, name: k.label, server: k.server, meta: 'in ${r.label}'),
          ],
      ],
      note: 'It becomes a child of this mission\'s main session. Its own children come with it.',
    );
    final t = pick?.target;
    if (t == null) return;
    final why = await widget.actions.move(t.id, t.server, t.name, row.id);
    if (mounted) _say(why ?? '${t.name} moved into ${row.label}');
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: widget.feed,
      builder: (context, _) {
        final latest = widget.feed.home;
        final held = _hold.take(latest, widget.feed.seenEpoch);
        if (held == null) return _Placeholder(feed: widget.feed);
        final home = latest == null || identical(latest, held) ? held : latest.withCardsOf(held);
        _listed = _hold.listedIn(latest);
        final open = _missionId == null ? null : home.rowById(_missionId!);
        if (open != null) {
          return McMissionView(
            row: open,
            home: home,
            actions: widget.actions,
            onBack: () => setState(() => _missionId = null),
            onOpenSession: widget.onOpenSession,
            onOpenMission: openMission,
            onAttach: () => _attach(open, ref: null),
            onAttachSuggest: () => _attach(open, ref: open.suggest?.key),
            onMoveIn: () => _moveIn(home, open),
            onSent: widget.feed.hurry,
            listed: _isListed,
            now: widget.now,
          );
        }
        return _homeBody(home, latest);
      },
    );
  }

  Widget _homeBody(McSessionsHome home, McSessionsHome? latest) {
    final pill = mcHoldPillLabel(_hold.fresh(latest), _hold.done(latest));
    // The real debts first, then the ones that may already be answered (the server's order within each).
    final waiting = [...home.waiting.where((w) => w.owed), ...home.waiting.where((w) => !w.owed)];
    return LayoutBuilder(builder: (context, box) {
      final wide = box.maxWidth >= AdaptiveHome.splitBreakpoint;
      final list = RefreshIndicator(
        onRefresh: () => widget.feed.refresh(force: true, show: true),
        child: ListView(
          key: const ValueKey('mc-sessions-home'),
          padding: EdgeInsets.symmetric(horizontal: wide ? 40 : 16, vertical: wide ? 32 : 16),
          children: [
            Center(
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 1080),
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  if (widget.feed.message != null)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 12),
                      child: Text(widget.feed.message!, key: const ValueKey('mc-sessions-note'), style: McSessText.meta.copyWith(color: AppColors.caution)),
                    ),
                  if (!home.complete && home.silent.isNotEmpty)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 12),
                      child: Text('Not heard from: ${home.silent.join(', ')}. Their sessions may be missing.',
                          key: const ValueKey('mc-sessions-silent'), style: McSessText.meta.copyWith(color: AppColors.caution)),
                    ),
                  _title(home.waitingCount),
                  const SizedBox(height: 12),
                  Container(
                    decoration: const BoxDecoration(border: Border(top: kMcHairline)),
                    child: Column(children: [
                      for (final w in waiting)
                        McSessionsWaitCard(
                          key: ValueKey('mc-sess-wait-${w.card.id}'),
                          entry: w,
                          now: widget.now,
                          onOpenMission: openMission,
                          onSent: widget.feed.hurry,
                          listed: _isListed(w.card.id),
                        ),
                    ]),
                  ),
                  const SizedBox(height: 40),
                  Wrap(crossAxisAlignment: WrapCrossAlignment.center, spacing: 12, children: [
                    Text('WHAT I WORK ON', style: McSessText.meta.copyWith(fontWeight: FontWeight.w600, letterSpacing: 1.1)),
                    const Text('every session you started; the ones it opened are inside it', style: McSessText.meta),
                  ]),
                  const SizedBox(height: 12),
                  Container(
                    decoration: const BoxDecoration(border: Border(top: kMcHairline)),
                    child: Column(children: [
                      if (home.rows.isEmpty)
                        const Padding(padding: EdgeInsets.symmetric(vertical: 20), child: Text('No sessions yet.', style: McSessText.meta)),
                      for (final r in home.rows) _row(home, r, wide),
                    ]),
                  ),
                  const SizedBox(height: 12),
                  const Text('Finished work items are counted, not listed. Open a session to see them.', style: McSessText.meta),
                ]),
              ),
            ),
          ],
        ),
      );
      // Floats over the list: a pill in the flow would push every card down. The Stack is there with or
      // without a pill: a list that moved into one would be built afresh, and every card would lose its state.
      return Stack(children: [
        Positioned.fill(child: list),
        if (pill != null)
          Positioned(
            top: 8,
            left: 0,
            right: 0,
            child: Center(
              child: ActionChip(
                key: const ValueKey('mc-sessions-latest'),
                elevation: 4,
                avatar: const Icon(Icons.arrow_upward, size: 16),
                label: Text('$pill - show the latest'),
                tooltip: 'The list holds still while you answer; this shows what changed',
                onPressed: widget.feed.showLatest,
              ),
            ),
          ),
      ]);
    });
  }

  Widget _title(int n) {
    final text = mcWaitingTitle(n);
    if (n <= 0) return Text(text, key: const ValueKey('mc-sessions-title'), style: McSessText.page);
    // The number is amber: it is what the person owes.
    final rest = text.substring('$n'.length);
    return Text.rich(
      TextSpan(children: [
        TextSpan(text: '$n', style: const TextStyle(color: AppColors.caution)),
        TextSpan(text: rest),
      ]),
      key: const ValueKey('mc-sessions-title'),
      style: McSessText.page,
    );
  }

  Widget _row(McSessionsHome home, McSessionRow r, bool wide) {
    final open = _expanded.contains(r.id);
    final hasKids = r.kids.isNotEmpty;
    final finished = mcFinishedLine(r.finished);
    final counts = Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text(mcOpenLine(r.open), key: ValueKey('mc-sess-open-line-${r.id}'), style: McSessText.meta.copyWith(color: AppColors.onSurface)),
      if (finished != null) Text(finished, key: ValueKey('mc-sess-finished-${r.id}'), style: McSessText.meta),
      if (r.item == null && r.suggest != null)
        Padding(
          padding: const EdgeInsets.only(top: 4),
          child: Wrap(spacing: 8, crossAxisAlignment: WrapCrossAlignment.center, children: [
            Text('It reported ${r.suggest!.name}.', key: ValueKey('mc-sess-suggest-${r.id}'), style: McSessText.meta.copyWith(color: AppColors.onSurfaceVariant)),
            OutlinedButton(
              key: ValueKey('mc-sess-attach-suggest-${r.id}'),
              style: OutlinedButton.styleFrom(minimumSize: const Size(0, 32), padding: const EdgeInsets.symmetric(horizontal: 10), side: const BorderSide(color: AppColors.primary), foregroundColor: AppColors.onSurface),
              onPressed: () => _attach(r, ref: r.suggest!.key),
              child: const Text('Attach', style: TextStyle(fontSize: 13)),
            ),
          ]),
        ),
      if (r.item == null && r.suggest == null)
        TextButton(
          key: ValueKey('mc-sess-attach-${r.id}'),
          style: TextButton.styleFrom(minimumSize: const Size(0, 28), padding: EdgeInsets.zero, alignment: Alignment.centerLeft),
          onPressed: () => _attach(r),
          child: const Text('Attach a tracker item', style: TextStyle(fontSize: 13)),
        ),
    ]);
    final main = InkWell(
      key: ValueKey('mc-sess-row-${r.id}'),
      onTap: () => openMission(r.id),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 14),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Wrap(crossAxisAlignment: WrapCrossAlignment.center, spacing: 10, children: [
            McDot(mcRowDot(r.state)),
            Text(r.label, style: McSessText.body.copyWith(fontWeight: FontWeight.w600)),
            Text(mcRowMeta(r), style: McSessText.meta),
          ]),
          if (r.doing != null)
            Padding(padding: const EdgeInsets.only(left: 19, top: 3), child: Text(r.doing!, style: McSessText.body.copyWith(color: const Color(0xFFAEBBC8)))),
          if (r.waitsYou != null)
            Padding(
              padding: const EdgeInsets.only(left: 19, top: 3),
              child: Text(mcWaitsYouLine(r.waitsYou!),
                  key: ValueKey('mc-sess-waits-${r.id}'), style: McSessText.meta.copyWith(color: AppColors.caution, fontWeight: FontWeight.w600)),
            ),
        ]),
      ),
    );
    return Container(
      key: ValueKey('mc-sess-rowbox-${r.id}'),
      decoration: const BoxDecoration(border: Border(bottom: kMcHairline)),
      child: Column(children: [
        Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          SizedBox(
            width: 36,
            child: hasKids
                ? IconButton(
                    key: ValueKey('mc-sess-toggle-${r.id}'),
                    tooltip: open ? 'Hide the sessions it opened' : 'Show the sessions it opened',
                    iconSize: 20,
                    visualDensity: VisualDensity.compact,
                    icon: AnimatedRotation(turns: open ? 0.25 : 0, duration: const Duration(milliseconds: 120), child: const Icon(Icons.chevron_right)),
                    onPressed: () => setState(() => open ? _expanded.remove(r.id) : _expanded.add(r.id)),
                  )
                : null,
          ),
          Expanded(child: main),
          if (wide) Padding(padding: const EdgeInsets.fromLTRB(12, 14, 0, 0), child: SizedBox(width: 280, child: counts)),
          _RowMenu(
            id: r.id,
            hasItem: r.item != null,
            onOpenSession: () => widget.onOpenSession(r.id),
            onMove: () => _moveInto(home, id: r.id, server: r.server, label: r.label),
            onAttach: () => _attach(r),
          ),
        ]),
        if (!wide) Padding(padding: const EdgeInsets.fromLTRB(36, 0, 12, 12), child: Align(alignment: Alignment.centerLeft, child: counts)),
        if (open && hasKids) _kids(home, r),
      ]),
    );
  }

  Widget _kids(McSessionsHome home, McSessionRow r) {
    return Padding(
      key: ValueKey('mc-sess-kids-${r.id}'),
      padding: const EdgeInsets.fromLTRB(36, 0, 12, 12),
      child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        for (final k in mcKidsInTreeOrder(r)) _kid(home, r, k),
        if (r.closedCount > 0)
          Padding(padding: const EdgeInsets.only(top: 6), child: Text(mcClosedNote(r.closedCount), key: ValueKey('mc-sess-closed-${r.id}'), style: McSessText.meta)),
      ]),
    );
  }

  Widget _kid(McSessionsHome home, McSessionRow r, McSessionKid k) {
    return Padding(
      padding: EdgeInsets.only(left: (k.depth - 1).clamp(0, 6) * 22.0),
      child: Row(children: [
        Expanded(
          child: InkWell(
            key: ValueKey('mc-sess-kid-${k.id}'),
            onTap: () => widget.onOpenSession(k.id),
            child: ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 40),
              child: Row(children: [
                McDot(mcKidDot(k), size: 7),
                const SizedBox(width: 10),
                Flexible(child: Text(k.label, overflow: TextOverflow.ellipsis, style: McSessText.body)),
                const SizedBox(width: 10),
                Text(mcKidMeta(k), style: McSessText.meta.copyWith(color: k.asksYou ? AppColors.caution : AppColors.onSurfaceVariant)),
              ]),
            ),
          ),
        ),
        IconButton(
          key: ValueKey('mc-sess-kid-move-${k.id}'),
          tooltip: 'Move into a mission',
          iconSize: 18,
          visualDensity: VisualDensity.compact,
          icon: const Icon(Icons.drive_file_move_outline),
          onPressed: () => _moveInto(home, id: k.id, server: k.server, label: k.label, inRow: r),
        ),
      ]),
    );
  }
}

/// The menu of a row: the same two entries the design's session menu opens with.
class _RowMenu extends StatelessWidget {
  const _RowMenu({required this.id, required this.hasItem, required this.onOpenSession, required this.onMove, required this.onAttach});
  final String id;
  final bool hasItem;
  final VoidCallback onOpenSession;
  final VoidCallback onMove;
  final VoidCallback onAttach;

  @override
  Widget build(BuildContext context) {
    return PopupMenuButton<String>(
      key: ValueKey('mc-sess-menu-$id'),
      tooltip: 'Session menu',
      icon: const Icon(Icons.more_vert, size: 20),
      onSelected: (v) => switch (v) {
        'open' => onOpenSession(),
        'move' => onMove(),
        _ => onAttach(),
      },
      itemBuilder: (_) => [
        const PopupMenuItem(value: 'open', child: Text('Open the main session')),
        const PopupMenuItem(key: ValueKey('mc-menu-move'), value: 'move', child: Text('Move into a mission')),
        PopupMenuItem(key: const ValueKey('mc-menu-attach'), value: 'attach', child: Text(hasItem ? 'Change the tracker item' : 'Attach a tracker item')),
      ],
    );
  }
}

/// A row's live sessions in tree order: each session after its parent, siblings in the server's order. A
/// session whose parent is not among them (its row's lead, or one the server did not list) comes first.
List<McSessionKid> mcKidsInTreeOrder(McSessionRow r) {
  final ids = {for (final k in r.kids) k.id};
  final byParent = <String?, List<McSessionKid>>{};
  for (final k in r.kids) {
    final p = ids.contains(k.parentId) ? k.parentId : null;
    (byParent[p] ??= []).add(k);
  }
  final out = <McSessionKid>[];
  final seen = <String>{};
  void walk(String? parent) {
    for (final k in byParent[parent] ?? const <McSessionKid>[]) {
      if (!seen.add(k.id)) continue;
      out.add(k);
      walk(k.id);
    }
  }

  walk(null);
  return out;
}

/// What shows before there is an answer: loading, an authority too old for the route, or why it failed.
class _Placeholder extends StatelessWidget {
  const _Placeholder({required this.feed});
  final McSessionsFeed feed;

  @override
  Widget build(BuildContext context) {
    final (key, text) = switch (feed.status) {
      McSessionsStatus.unsupported => ('mc-sessions-unsupported', 'This server has no sessions home yet: it needs an update.'),
      McSessionsStatus.failed => ('mc-sessions-failed', 'The sessions could not be read: ${feed.message ?? 'no answer'}'),
      _ => ('mc-sessions-loading', 'Reading your sessions...'),
    };
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Text(text, key: ValueKey(key), textAlign: TextAlign.center, style: McSessText.body.copyWith(color: AppColors.onSurfaceVariant)),
      ),
    );
  }
}
