// #589 - Mission Control's ONE home: what the person works on, as project > mission > item, and every
// card that waits on them in place, under the mission or item it is about - shown once, opened there.
//
// It renders `GET /api/mc/home` (read by [McFeed] beside Now and the efforts) and re-derives nothing:
// which project a mission is in, where a card is placed, the order of the person's debts (`order`) and
// every state and verdict are the server's (`lib/mc-home.js`, `lib/mc-efforts.js`). What is its own:
//  - what is folded: a project, a mission (open by default while it holds a card), its closed sessions,
//    the work nobody runs (per project);
//  - the "Waiting on you (N)" bar, which walks `order`: it opens the card's project and mission and
//    scrolls the card into view;
//  - the search bar, a client-side cut of the same answer ([McHome.filtered]): a match keeps its
//    project and mission visible.
// #649 - what it draws is HELD ([McHold]): while a card is on screen no card leaves and nothing moves;
// the latest answer shows on Refresh, a pull, the "N new" pill or coming back to Mission Control.
// A card is the same card every Mission Control screen shows ([mcWaitCard]: answered in place, its
// context a tap away), and a mission opens its page ([McEffortScreen]) like the Running home's effort.
// An authority without the home keeps the Running view - see [McFeed.home].

import 'package:flutter/material.dart';

import '../../api/mc_models.dart';
import '../../services/mc_feed.dart';
import '../../services/mc_hold.dart';
import '../../theme/app_theme.dart';
import '../../widgets/format_utils.dart';
import 'now_view.dart';
import 'running_view.dart';

class McHomeView extends StatefulWidget {
  const McHomeView({
    super.key,
    required this.feed,
    required this.onAnswer,
    required this.onOpenSession,
    required this.onOpenEffort,
    required this.onOpenSubject,
    required this.onOpenLine,
    required this.onStartWork,
    this.onStartMission,
    this.onMessage,
    this.onRemedy,
    this.now,
  });

  final McFeed feed;
  final void Function(McCard card) onAnswer;
  final void Function(String sessionId) onOpenSession;

  /// A mission's page (the effort page, by the mission's id).
  final void Function(String effortId) onOpenEffort;

  /// A work item's page.
  final void Function(String subjectKey) onOpenSubject;
  final void Function(String lineId) onOpenLine;
  final void Function(McIdleItem item, String? projectId) onStartWork;

  /// #593 - a new session in a mission (Start work, opened under the mission's live lead); null: no +.
  final void Function(McHomeMission mission)? onStartMission;

  /// Sends a message to a live session of a mission; null: no Message button.
  final void Function(McEffortSession session)? onMessage;

  /// #588 - runs the remedy of a mission's verdict (a stuck mission's one button); null: no button.
  final void Function(McVerdict verdict, McVerdictAction action)? onRemedy;

  /// Injectable for tests: the clock ages are read against.
  final DateTime? now;

  @override
  State<McHomeView> createState() => McHomeViewState();
}

class McHomeViewState extends State<McHomeView> {
  final TextEditingController _search = TextEditingController();
  String _query = '';

  /// What the person folded or opened; absent: the default ([_projectDefault], [_missionDefault]).
  final Map<String, bool> _projectOpen = {};
  final Map<String, bool> _missionOpen = {};
  final Set<String> _closedOpen = {};

  /// The card the Waiting bar is on.
  String? _focus;
  final Map<String, GlobalKey> _cardKeys = {};

  /// #649 - the home on screen, held while it shows a card.
  late final McHold<McHome> _hold =
      McHold(cards: (h) => h.allCards, silent: (h) => h.silent, answered: (id) => widget.feed.wasAnswered(id));

  @override
  void dispose() {
    _search.dispose();
    super.dispose();
  }

  bool get _searching => _query.trim().isNotEmpty;

  static bool _projectDefault(McHomeProject p) => p.missions.isNotEmpty || p.cards.isNotEmpty || p.todo.isNotEmpty;
  static bool _missionDefault(McHomeMission m) => m.allCards.isNotEmpty;

  bool _isProjectOpen(McHomeProject p) => _searching || (_projectOpen[p.id] ?? _projectDefault(p));
  bool _isMissionOpen(McHomeMission m) => _searching || (_missionOpen[m.id] ?? _missionDefault(m));

  /// The Waiting bar: opens what holds card [id] and scrolls the card into view.
  void _goTo(McHome home, String id) {
    for (final p in home.projects) {
      if ([...p.cards, ...p.todo].any((c) => c.id == id)) _projectOpen[p.id] = true;
      for (final m in p.missions) {
        if (m.allCards.any((c) => c.id == id)) {
          _projectOpen[p.id] = true;
          _missionOpen[m.id] = true;
        }
      }
    }
    setState(() => _focus = id);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      final ctx = _cardKeys[id]?.currentContext;
      if (ctx != null && ctx.mounted) {
        Scrollable.ensureVisible(ctx, duration: const Duration(milliseconds: 250), alignment: 0.1);
      }
    });
  }

  void _step(McHome home, int by) {
    final order = home.order;
    if (order.isEmpty) return;
    final at = _focus == null ? -1 : order.indexOf(_focus!);
    final next = at < 0 ? (by > 0 ? 0 : order.length - 1) : (at + by) % order.length;
    _goTo(home, order[next < 0 ? next + order.length : next]);
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: widget.feed,
      builder: (context, _) {
        final latest = widget.feed.home;
        final sent = _hold.take(latest, widget.feed.seenEpoch);
        final nowData = widget.feed.now;
        if (sent == null || nowData == null) return const Center(child: CircularProgressIndicator());
        final home = sent.filtered(_query);
        final placed = <String>{};
        // A card that is gone from the home on screen needs no key any more.
        final known = sent.cardIds;
        _cardKeys.removeWhere((id, _) => !known.contains(id));
        return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          _searchBar(context),
          _waitingBar(context, home),
          Expanded(
            child: Stack(children: [
              Positioned.fill(child: RefreshIndicator(
              onRefresh: () => widget.feed.refresh(show: true),
              child: ListView(
                key: const ValueKey('mc-home-list'),
                physics: const AlwaysScrollableScrollPhysics(),
                padding: const EdgeInsets.fromLTRB(12, 4, 12, 24),
                children: [
                  // One child holding everything: every card is built, so the Waiting bar can scroll to it.
                  Center(
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 900),
                      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                        if (widget.feed.message != null) McStaleBanner(message: widget.feed.message!, at: widget.feed.receivedAt),
                        if (widget.feed.homeMessage != null)
                          McStaleBanner(message: widget.feed.homeMessage!, at: widget.feed.receivedAt),
                        McMachineChips(machines: sent.machines),
                        if (!sent.complete) McIncompleteNote(silent: sent.silent),
                        const SizedBox(height: 8),
                        // The person's own held to-dos; a session's to-dos sit under their mission.
                        if (!_searching && nowData.todo.isNotEmpty) ...[
                          McTodoSection(feed: widget.feed, todos: nowData.todo, onOpenSession: widget.onOpenSession, now: widget.now),
                          const SizedBox(height: 12),
                        ],
                        if (home.projects.isEmpty)
                          Padding(
                            key: const ValueKey('mc-home-empty'),
                            padding: const EdgeInsets.symmetric(vertical: 16),
                            child: Text(
                                _searching ? 'Nothing matches "${_query.trim()}".' : 'Nothing is running and nothing waits on you.',
                                style: Theme.of(context).textTheme.bodyMedium?.copyWith(color: AppColors.onSurfaceVariant)),
                          ),
                        for (final p in home.projects) _project(context, p, placed),
                      ]),
                    ),
                  ),
                ],
              ),
            )),
              // Floats over the list: a pill in the flow would push every card down.
              Positioned(top: 4, left: 0, right: 0, child: _latestPill(latest)),
            ]),
          ),
        ]);
      },
    );
  }

  /// #649 - the cards that arrived or left since the screen last took the latest: one tap shows them.
  Widget _latestPill(McHome? latest) {
    final shown = _hold.shown;
    final a = shown?.generatedAt, b = latest?.generatedAt;
    final older = a != null && b != null && b.difference(a) >= kMcHoldStale;
    final label = mcHoldPillLabel(_hold.fresh(latest), _hold.done(latest), older: older);
    if (label == null) return const SizedBox.shrink();
    return Center(
      child: ActionChip(
        key: const ValueKey('mc-home-latest'),
        elevation: 4,
        avatar: const Icon(Icons.arrow_upward, size: 16),
        label: Text('$label - show the latest'),
        tooltip: 'The list holds still while you answer; this shows what changed',
        onPressed: widget.feed.showLatest,
      ),
    );
  }

  Widget _searchBar(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 4),
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 900),
          child: TextField(
            key: const ValueKey('mc-home-search'),
            controller: _search,
            onChanged: (v) => setState(() => _query = v),
            textInputAction: TextInputAction.search,
            decoration: InputDecoration(
              isDense: true,
              prefixIcon: const Icon(Icons.search),
              hintText: 'Search missions, sessions, items, questions',
              border: const OutlineInputBorder(),
              suffixIcon: _query.isEmpty
                  ? null
                  : IconButton(
                      key: const ValueKey('mc-home-search-clear'),
                      tooltip: 'Clear the search',
                      icon: const Icon(Icons.close),
                      onPressed: () => setState(() {
                        _search.clear();
                        _query = '';
                      }),
                    ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _waitingBar(BuildContext context, McHome home) {
    final n = home.order.length;
    if (n == 0) return const SizedBox.shrink();
    final at = _focus == null ? -1 : home.order.indexOf(_focus!);
    final theme = Theme.of(context);
    return Padding(
      padding: const EdgeInsets.fromLTRB(12, 0, 12, 4),
      child: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 900),
          child: Material(
            key: const ValueKey('mc-home-waiting'),
            color: AppColors.error.withValues(alpha: 0.12),
            borderRadius: BorderRadius.circular(8),
            child: Row(children: [
              Expanded(
                child: InkWell(
                  key: const ValueKey('mc-home-waiting-first'),
                  onTap: () => _goTo(home, home.order[at < 0 ? 0 : at]),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                    child: Text(
                      at < 0 ? 'Waiting on you ($n)' : 'Waiting on you (${at + 1} of $n)',
                      key: const ValueKey('mc-home-waiting-label'),
                      style: theme.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600, color: AppColors.error),
                    ),
                  ),
                ),
              ),
              IconButton(
                key: const ValueKey('mc-home-waiting-prev'),
                tooltip: 'The one before',
                icon: const Icon(Icons.chevron_left),
                onPressed: () => _step(home, -1),
              ),
              IconButton(
                key: const ValueKey('mc-home-waiting-next'),
                tooltip: 'The next one',
                icon: const Icon(Icons.chevron_right),
                onPressed: () => _step(home, 1),
              ),
            ]),
          ),
        ),
      ),
    );
  }

  /// A card, once: a card already placed is never drawn again (the server places each once; this keeps
  /// it so whatever it sends). The focused one is outlined.
  Widget? _card(BuildContext context, McCard c, Set<String> placed) {
    if (!placed.add(c.id)) return null;
    final key = _cardKeys.putIfAbsent(c.id, GlobalKey.new);
    final focused = c.id == _focus;
    // #661 - the place is the held answer's; what it draws follows the latest.
    final held = _hold.held(c);
    return Padding(
      key: key,
      padding: const EdgeInsets.only(bottom: 8),
      // The key never changes with the focus: a changed key would rebuild the card and lose what the
      // person is typing or the Undo of a pick. Only the outline changes.
      child: DecoratedBox(
        key: ValueKey('mc-home-cardbox-${c.id}'),
        decoration: BoxDecoration(
            border: Border.all(color: focused ? AppColors.primary : Colors.transparent, width: 2),
            borderRadius: BorderRadius.circular(14)),
        child: mcWaitCard(context, widget.feed, held.card,
            onAnswer: widget.onAnswer,
            onOpenSession: widget.onOpenSession,
            now: widget.now,
            slotKey: held.key,
            state: held.state,
            old: held.old,
            held: true),
      ),
    );
  }

  List<Widget> _cards(BuildContext context, Iterable<McCard> cards, Set<String> placed) =>
      [for (final c in cards) ?_card(context, c, placed)];

  Widget _project(BuildContext context, McHomeProject p, Set<String> placed) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final open = _isProjectOpen(p);
    final loose = _cards(context, [...p.cards, ...p.todo], placed);
    final idle = p.notRunningCount;
    return Padding(
      key: ValueKey('mc-home-project-${p.id}'),
      padding: const EdgeInsets.only(bottom: 12),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        InkWell(
          key: ValueKey('mc-home-project-toggle-${p.id}'),
          onTap: _searching ? null : () => setState(() => _projectOpen[p.id] = !open),
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 6),
            child: Row(children: [
              Icon(open ? Icons.expand_more : Icons.chevron_right, size: 20),
              const SizedBox(width: 4),
              Flexible(
                child: Text(p.name,
                    key: ValueKey('mc-home-project-name-${p.id}'),
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w600)),
              ),
              const SizedBox(width: 8),
              if (p.owed > 0) ...[
                McTag('Needs you (${p.owed})', key: ValueKey('mc-home-project-owed-${p.id}'), color: AppColors.error),
                const SizedBox(width: 6),
              ],
              Text(
                  [
                    if (p.running > 0) '${p.running} running',
                    if (idle > 0) '$idle not running',
                  ].join(' · '),
                  style: muted),
            ]),
          ),
        ),
        if (open) ...[
          if (loose.isNotEmpty) ...[
            Padding(
              padding: const EdgeInsets.only(left: 4, top: 2, bottom: 6),
              child: Text('Also waiting on you: no running mission carries these',
                  key: ValueKey('mc-home-loose-${p.id}'), style: muted),
            ),
            ...loose,
          ],
          for (final m in p.missions) _mission(context, m, placed),
          if (p.notRunning.isNotEmpty)
            McNotRunning(
              key: ValueKey('mc-home-idle-${p.id}'),
              groups: p.notRunning,
              // A search that kept work nobody runs shows it, never a folded count.
              forceOpen: _searching,
              onOpenLine: widget.onOpenLine,
              onStartWork: widget.onStartWork,
              now: widget.now,
            ),
        ],
      ]),
    );
  }

  Widget _mission(BuildContext context, McHomeMission m, Set<String> placed) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final e = m.effort;
    final color = mcEffortColor(e.state);
    final open = _isMissionOpen(m);
    final live = e.liveSessions;
    final closed = [for (final s in e.sessions) if (s.closed) s];
    final last = e.lastActivity;
    final where = [
      if (e.machines.isNotEmpty) e.machines.join(' · '),
      '${live.length} ${live.length == 1 ? 'session' : 'sessions'}',
      if (last != null) relativeTime(last.millisecondsSinceEpoch, now: widget.now),
    ].join(' · ');
    final v = e.verdict;
    return Padding(
      key: ValueKey('mc-home-mission-${m.id}'),
      padding: const EdgeInsets.only(bottom: 10),
      child: Card(
        margin: EdgeInsets.zero,
        clipBehavior: Clip.antiAlias,
        child: Container(
          decoration: BoxDecoration(border: Border(left: BorderSide(color: color, width: 4))),
          padding: const EdgeInsets.fromLTRB(12, 8, 4, 8),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            InkWell(
              key: ValueKey('mc-home-mission-toggle-${m.id}'),
              onTap: _searching ? null : () => setState(() => _missionOpen[m.id] = !open),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Padding(
                    padding: const EdgeInsets.only(top: 2),
                    child: Icon(open ? Icons.expand_more : Icons.chevron_right, size: 18),
                  ),
                  const SizedBox(width: 4),
                  McTag(mcEffortStateLabel(e.state), key: ValueKey('mc-home-mission-state-${m.id}'), color: color),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(e.name,
                        key: ValueKey('mc-home-mission-name-${m.id}'),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: theme.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600)),
                  ),
                  if (m.owed > 0) ...[
                    const SizedBox(width: 6),
                    McTag('Needs you (${m.owed})', key: ValueKey('mc-home-mission-owed-${m.id}'), color: AppColors.error),
                  ],
                  if (widget.onStartMission != null)
                    IconButton(
                      key: ValueKey('mc-home-mission-start-${m.id}'),
                      tooltip: 'New session in this mission',
                      visualDensity: VisualDensity.compact,
                      icon: const Icon(Icons.add, size: 18),
                      onPressed: () => widget.onStartMission!(m),
                    ),
                  IconButton(
                    key: ValueKey('mc-home-mission-open-${m.id}'),
                    tooltip: 'Open its page',
                    visualDensity: VisualDensity.compact,
                    icon: const Icon(Icons.open_in_new, size: 18),
                    onPressed: () => widget.onOpenEffort(m.id),
                  ),
                ]),
                Padding(
                  padding: const EdgeInsets.only(left: 22, right: 8),
                  child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Text(where, key: ValueKey('mc-home-mission-where-${m.id}'), style: muted),
                    if (e.doing != null)
                      Text(e.doing!,
                          key: ValueKey('mc-home-mission-doing-${m.id}'),
                          maxLines: 2,
                          overflow: TextOverflow.ellipsis,
                          style: theme.textTheme.bodyMedium),
                    if (v != null)
                      Text(v.line,
                          key: ValueKey('mc-home-mission-verdict-${m.id}'),
                          maxLines: 3,
                          overflow: TextOverflow.ellipsis,
                          style: theme.textTheme.bodySmall?.copyWith(
                              color: v.isSuspect ? AppColors.caution : (v.isLegit ? AppColors.onSurfaceVariant : AppColors.onSurfaceDisabled),
                              fontWeight: v.isSuspect ? FontWeight.w600 : null)),
                    // #588 - a stuck mission shows the top remedy the server offered as ONE button; the rest
                    // (and the why) are on its page.
                    if (v != null && widget.onRemedy != null && v.isSuspect && v.topAction != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 4),
                        child: Tooltip(
                          message: v.topAction!.consequence ?? v.topAction!.label,
                          child: FilledButton.tonal(
                            key: ValueKey('mc-home-mission-remedy-${m.id}'),
                            style: FilledButton.styleFrom(visualDensity: VisualDensity.compact),
                            onPressed: () => widget.onRemedy!(v, v.topAction!),
                            child: Text(v.topAction!.label),
                          ),
                        ),
                      ),
                  ]),
                ),
              ]),
            ),
            if (open)
              Padding(
                padding: const EdgeInsets.only(left: 8, top: 8, right: 8),
                child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                  ..._cards(context, [...m.cards, ...m.todo], placed),
                  for (final i in m.items) ...[
                    _item(context, i),
                    Padding(
                      padding: const EdgeInsets.only(left: 14),
                      child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch, children: _cards(context, [...i.cards, ...i.todo], placed)),
                    ),
                  ],
                  for (final s in live) _session(context, s),
                  if (closed.isNotEmpty) ...[
                    Align(
                      alignment: Alignment.centerLeft,
                      child: TextButton.icon(
                        key: ValueKey('mc-home-closed-toggle-${m.id}'),
                        onPressed: () => setState(() => _closedOpen.contains(m.id) ? _closedOpen.remove(m.id) : _closedOpen.add(m.id)),
                        icon: Icon(_closedOpen.contains(m.id) ? Icons.expand_less : Icons.expand_more, size: 18),
                        label: Text('Closed sessions (${closed.length})'),
                      ),
                    ),
                    if (_closedOpen.contains(m.id)) for (final s in closed) _session(context, s),
                  ],
                ]),
              ),
          ]),
        ),
      ),
    );
  }

  Widget _item(BuildContext context, McHomeItem hi) {
    final i = hi.item;
    final muted = Theme.of(context).textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final line = [?i.stateLabel, if (i.waitsOn != null) 'waits on ${i.waitsOn}'].join(' · ');
    return InkWell(
      key: ValueKey('mc-home-item-${i.key}'),
      onTap: () => widget.onOpenSubject(i.key),
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 6),
        child: Row(children: [
          const Icon(Icons.assignment_outlined, size: 16, color: AppColors.onSurfaceVariant),
          const SizedBox(width: 6),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('${i.refLabel}${i.title == null ? '' : '  ${i.title}'}', maxLines: 2, overflow: TextOverflow.ellipsis),
              if (line.isNotEmpty) Text(line, style: muted),
            ]),
          ),
          const Icon(Icons.chevron_right, size: 18, color: AppColors.onSurfaceVariant),
        ]),
      ),
    );
  }

  Widget _session(BuildContext context, McEffortSession s) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final w = s.wait;
    final line = [
      ?s.server,
      if (s.closed) 'closed' else ?s.status,
      if (w != null) 'waits on ${w.on}${w.what == null || w.what!.isEmpty ? '' : ': ${w.what}'}',
    ].join(' · ');
    return Padding(
      key: ValueKey('mc-home-session-${s.id}'),
      padding: EdgeInsets.only(left: 12.0 * s.depth.clamp(0, 4), bottom: 2),
      child: Row(children: [
        Icon(Icons.terminal, size: 16, color: s.closed ? AppColors.onSurfaceDisabled : AppColors.onSurfaceVariant),
        const SizedBox(width: 6),
        Expanded(
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(s.label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: theme.textTheme.bodyMedium?.copyWith(color: s.closed ? AppColors.onSurfaceVariant : null)),
            if (line.isNotEmpty) Text(line, maxLines: 2, overflow: TextOverflow.ellipsis, style: muted),
          ]),
        ),
        // A closed session has nothing to open or tell.
        if (!s.closed) ...[
          TextButton(
            key: ValueKey('mc-home-session-open-${s.id}'),
            onPressed: () => widget.onOpenSession(s.id),
            child: const Text('Open'),
          ),
          if (widget.onMessage != null)
            TextButton(
              key: ValueKey('mc-home-session-message-${s.id}'),
              onPressed: () => widget.onMessage!(s),
              child: const Text('Message'),
            ),
        ],
      ]),
    );
  }
}

/// What to tell a session from the home; pops the words, or null.
class McMessageDialog extends StatefulWidget {
  const McMessageDialog({super.key, required this.to});
  final String to;

  @override
  State<McMessageDialog> createState() => _McMessageDialogState();
}

class _McMessageDialogState extends State<McMessageDialog> {
  final TextEditingController _text = TextEditingController();

  @override
  void dispose() {
    _text.dispose();
    super.dispose();
  }

  void _send() {
    final t = _text.text.trim();
    if (t.isNotEmpty) Navigator.of(context).pop(t);
  }

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: Text('Message ${widget.to}', overflow: TextOverflow.ellipsis),
      content: SizedBox(
        width: 480,
        child: TextField(
          key: const ValueKey('mc-message-text'),
          controller: _text,
          autofocus: true,
          minLines: 2,
          maxLines: 6,
          decoration: const InputDecoration(
              hintText: 'It is typed into the session only when it can take a prompt', border: OutlineInputBorder()),
          onChanged: (_) => setState(() {}),
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('Cancel')),
        FilledButton(
          key: const ValueKey('mc-message-send'),
          onPressed: _text.text.trim().isEmpty ? null : _send,
          child: const Text('Send'),
        ),
      ],
    );
  }
}
