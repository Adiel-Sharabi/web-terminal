// #603 / #513 - the missions: every session the person started, grouped by mission, read from
// `GET /api/mc/sessions` ([McSessionsFeed]). The SERVER owns every rule (which row, which card waits and in
// which order, what an item counts as, who asks) - this file lays the answer out.
//
//  - [McMissionRows]: Now's In progress section grouped by mission (#513 - Missions is a grouping inside Now,
//    no tab of its own). One row per session the person started: what it is doing, who in it asks, its open
//    work counted by stage, finished work as ONE muted line. An arrow opens the live children inline. The
//    cards are Now's (Needs you, above): this lists no card of its own.
//  - [McMissionPage]: one mission, tapped from a row or a card's chain ([McMissionView]), as a page over
//    Mission Control. Its cards are held ([McHold], #649): while a card waits on screen no card leaves or
//    moves; the latest cards show on a pull or the pill.
//  - One column on a phone, the counts beside the row on a desktop ([kMcMissionCountsBeside]).
//
// Nothing here runs a model: no screen asks one, and no session is woken by being looked at.

import 'package:flutter/material.dart';

import '../../api/mc_models.dart';
import '../../services/mc_sessions_actions.dart';
import '../../services/mc_hold.dart';
import '../../services/mc_sessions_feed.dart';
import '../../services/ui_events.dart';
import '../../theme/app_theme.dart';
import '../../theme/status_vocabulary.dart';
import '../../widgets/notify_bell.dart';
import 'question_panel.dart';
import 'sessions_mission_view.dart';
import 'sessions_parts.dart';

/// #513 - from this width of Now's column up, a mission row's counts sit beside it (Now's column is at most
/// 900 wide, so the app's breakpoint would never be reached inside it).
const double kMcMissionCountsBeside = 700;

/// Whether [r] matches a search of Now ([query] trimmed, any case): its name, what it is doing, its item,
/// or a session inside it. A client-side cut of the same answer, as [McHome.filtered] is.
bool mcMissionRowMatches(McSessionRow r, String query) {
  final q = query.trim().toLowerCase();
  if (q.isEmpty) return true;
  bool has(String? s) => s != null && s.toLowerCase().contains(q);
  return has(r.label) || has(r.doing) || has(r.item?.label) || has(r.item?.title) || r.kids.any((k) => has(k.label));
}

void _say(BuildContext context, String text) => ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(content: Text(text)));

/// "Attach a tracker item" / "Change the tracker item" for [row]: [ref] given (a suggestion's Attach), it is
/// attached at once; else a small dialog asks for it. What became of it is said.
Future<void> mcAttachItem(BuildContext context, McSessionsActions actions, McSessionRow row, {String? ref}) async {
  final text = ref ??
      await showMcAttachDialog(context,
          title: row.item == null ? 'Attach a tracker item' : 'Change the tracker item', initial: row.item?.key);
  if (text == null) return;
  final why = await actions.attach(row.id, text);
  if (context.mounted) _say(context, why ?? '$text attached to ${row.label}');
}

/// "Move into a mission": [id] (a row's lead or a session inside one) becomes a child of the mission picked;
/// "Its own" (for a session that is inside one) moves it back out. Its own children come with it.
Future<void> mcMoveIntoMission(BuildContext context, McSessionsActions actions, McSessionsHome home,
    {required String id, required String? server, required String label, McSessionRow? inRow}) async {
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
  final why = await actions.move(id, server, label, pick.target?.id);
  if (context.mounted) _say(context, why ?? (pick.target == null ? '$label is its own again' : '$label moved into ${pick.target!.name}'));
}

/// #513 - Now's In progress, grouped by mission: the rows of `GET /api/mc/sessions`, always the latest answer
/// (only cards are held, #649, and this lists none). Polled only while it is on screen.
class McMissionRows extends StatefulWidget {
  const McMissionRows({
    super.key,
    required this.feed,
    required this.actions,
    required this.onOpenSession,
    this.query = '',
    this.now,
  });

  final McSessionsFeed feed;
  final McSessionsActions actions;

  /// A session tapped opens it on the app's session stack. A row tapped opens its mission's page
  /// ([McMissionPage]), from here: under Mission Control's [McQuestionScope], which the page carries.
  final void Function(String sessionId) onOpenSession;

  /// Now's search: only the rows that match ([mcMissionRowMatches]).
  final String query;

  /// Injectable for tests: the clock ages are read against.
  final DateTime? now;

  @override
  State<McMissionRows> createState() => McMissionRowsState();
}

class McMissionRowsState extends State<McMissionRows> {
  // The sessions are polled only while this is on screen: built = watching, gone = not.
  @override
  void initState() {
    super.initState();
    widget.feed.watch();
  }

  @override
  void didUpdateWidget(McMissionRows oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.feed != widget.feed) {
      oldWidget.feed.unwatch();
      widget.feed.watch();
    }
  }

  @override
  void dispose() {
    widget.feed.unwatch();
    super.dispose();
  }

  final Set<String> _expanded = {};

  void openMission(String id) => McMissionPage.open(context,
      feed: widget.feed, actions: widget.actions, leadId: id, onOpenSession: widget.onOpenSession, now: widget.now);

  Future<void> _attach(McSessionRow row, {String? ref}) => mcAttachItem(context, widget.actions, row, ref: ref);

  Future<void> _moveInto(McSessionsHome home, {required String id, required String? server, required String label, McSessionRow? inRow}) =>
      mcMoveIntoMission(context, widget.actions, home, id: id, server: server, label: label, inRow: inRow);

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: widget.feed,
      builder: (context, _) {
        final home = widget.feed.home;
        if (home == null) return _Placeholder(feed: widget.feed);
        final rows = [for (final r in home.rows) if (mcMissionRowMatches(r, widget.query)) r];
        return LayoutBuilder(builder: (context, box) {
          final wide = box.maxWidth >= kMcMissionCountsBeside;
          return Column(key: const ValueKey('mc-sessions-home'), crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            if (widget.feed.message != null)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: Text(widget.feed.message!, key: const ValueKey('mc-sessions-note'), style: McSessText.meta.copyWith(color: AppColors.caution)),
              ),
            if (!home.complete && home.silent.isNotEmpty)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: Text('Not heard from: ${home.silent.join(', ')}. Their sessions may be missing.',
                    key: const ValueKey('mc-sessions-silent'), style: McSessText.meta.copyWith(color: AppColors.caution)),
              ),
            Container(
              decoration: const BoxDecoration(border: Border(top: kMcHairline)),
              child: Column(children: [
                if (rows.isEmpty)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: 16),
                    child: Text(home.rows.isEmpty ? 'No sessions yet.' : 'No mission matches "${widget.query.trim()}".',
                        key: const ValueKey('mc-sessions-empty'), style: McSessText.meta),
                  ),
                for (final r in rows) _row(home, r, wide),
              ]),
            ),
          ]);
        });
      },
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
      onLongPress: () => openNotifyControl(context, sessionId: r.id, serverName: r.server),
      onSecondaryTapDown: (d) => openNotifyControl(context, sessionId: r.id, serverName: r.server, at: d.globalPosition),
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
          NotifyBell(sessionId: r.id, serverName: r.server),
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
            onLongPress: () => openNotifyControl(context, sessionId: k.id, serverName: k.server ?? r.server),
            onSecondaryTapDown: (d) =>
                openNotifyControl(context, sessionId: k.id, serverName: k.server ?? r.server, at: d.globalPosition),
            child: ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 40),
              child: Row(children: [
                McDot(mcKidDot(k), size: 7),
                const SizedBox(width: 10),
                Flexible(child: Text(k.label, overflow: TextOverflow.ellipsis, style: McSessText.body)),
                const SizedBox(width: 10),
                Text(mcKidMeta(k), style: McSessText.meta.copyWith(color: k.asksYou ? WorkStatus.you.color : AppColors.onSurfaceVariant)),
              ]),
            ),
          ),
        ),
        NotifyBell(sessionId: k.id, serverName: k.server ?? r.server),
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

/// #513 - one mission's page, over Mission Control: [McMissionView] for [leadId], its cards held (#649). A
/// card's chain or a row of the page opens another mission here; Back returns to Now.
class McMissionPage extends StatefulWidget {
  const McMissionPage({
    super.key,
    required this.feed,
    required this.actions,
    required this.leadId,
    required this.onOpenSession,
    this.now,
  });

  final McSessionsFeed feed;
  final McSessionsActions actions;

  /// The mission's main session.
  final String leadId;

  /// A session tapped opens it on the app's session stack.
  final void Function(String sessionId) onOpenSession;

  /// Injectable for tests: the clock ages are read against.
  final DateTime? now;

  /// Pushes the page for [leadId] over [context]'s navigator, under [context]'s [McQuestionScope] (carried:
  /// the route is not below it).
  static Future<void> open(BuildContext context,
      {required McSessionsFeed feed,
      required McSessionsActions actions,
      required String leadId,
      required void Function(String sessionId) onOpenSession,
      DateTime? now}) {
    final scope = McQuestionScope.maybeOf(context);
    return Navigator.of(context).push(MaterialPageRoute<void>(
      settings: RouteSettings(name: 'mc-mission/$leadId'),
      builder: (_) {
        final page = McMissionPage(feed: feed, actions: actions, leadId: leadId, onOpenSession: onOpenSession, now: now);
        return scope == null ? page : scope.carry(page);
      },
    ));
  }

  @override
  State<McMissionPage> createState() => McMissionPageState();
}

class McMissionPageState extends State<McMissionPage> {
  late String _leadId = widget.leadId;

  // Polled while the page is open, beside Now's rows under it ([McSessionsFeed.watch]).
  @override
  void initState() {
    super.initState();
    widget.feed.watch();
  }

  @override
  void dispose() {
    widget.feed.unwatch();
    super.dispose();
  }

  /// #649 - the answer on screen, held while it shows a card.
  late final McHold<McSessionsHome> _hold = McHold(
      cards: (h) => [for (final w in h.waiting) w.card], silent: (h) => h.silent, answered: (id) => widget.feed.feed.wasAnswered(id),
      renamed: (from, to) => widget.feed.feed.lives.moveDraft(from, to));

  void _openMission(String id) => setState(() => _leadId = id);

  @override
  void didUpdateWidget(McMissionPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.leadId != widget.leadId) _leadId = widget.leadId;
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
    if (mounted) _say(context, why ?? '${t.name} moved into ${row.label}');
  }

  @override
  Widget build(BuildContext context) => UiScreen(name: 'mc-mission', child: _buildUiScreen(context));

  Widget _buildUiScreen(BuildContext context) {
    return Scaffold(
      body: SafeArea(
        child: ListenableBuilder(
          listenable: widget.feed,
          builder: (context, _) {
            final latest = widget.feed.home;
            final held = _hold.take(latest, widget.feed.seenEpoch);
            if (held == null) return _Placeholder(feed: widget.feed);
            final home = latest == null || identical(latest, held) ? held : latest.withCardsOf(held);
            final row = home.rowById(_leadId);
            final pill = mcHoldPillLabel(_hold.fresh(latest), _hold.done(latest));
            final body = row == null
                ? Center(
                    child: Padding(
                      padding: const EdgeInsets.all(24),
                      child: Column(mainAxisSize: MainAxisSize.min, children: [
                        Text('This mission is no longer listed.',
                            key: const ValueKey('mc-mission-gone'), style: McSessText.body.copyWith(color: AppColors.onSurfaceVariant)),
                        const SizedBox(height: 12),
                        TextButton(onPressed: () => Navigator.of(context).maybePop(), child: const Text('Back')),
                      ]),
                    ),
                  )
                : RefreshIndicator(
                    onRefresh: () => widget.feed.refresh(force: true, show: true),
                    child: McMissionView(
                      row: row,
                      home: home,
                      actions: widget.actions,
                      onBack: () => Navigator.of(context).maybePop(),
                      onOpenSession: widget.onOpenSession,
                      onOpenMission: _openMission,
                      onAttach: () => mcAttachItem(context, widget.actions, row),
                      onAttachSuggest: () => mcAttachItem(context, widget.actions, row, ref: row.suggest?.key),
                      onMoveIn: () => _moveIn(home, row),
                      onSent: widget.feed.hurry,
                      held: _hold.held,
                      now: widget.now,
                    ),
                  );
            // Floats over the page: a pill in the flow would push every card down. The Stack is there with or
            // without a pill: a page that moved into one would be built afresh, and every card would lose its state.
            return Stack(children: [
              Positioned.fill(child: body),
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
                      tooltip: 'The page holds still while you answer; this shows what changed',
                      onPressed: widget.feed.showLatest,
                    ),
                  ),
                ),
            ]);
          },
        ),
      ),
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
