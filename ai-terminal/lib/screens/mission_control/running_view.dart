// #561 - Mission Control's Running home: what RUNS, not what is filed.
//
// One card per effort (a lead session and every session it started, on any machine), the
// state the server read off the whole tree (needs you / stuck / moving / waiting), what it
// is doing, the supervisor's verdict on its wait, its work items, and Answer on the cards
// that wait for the person. Below them, folded: the work nobody runs, grouped by line.
// A machine chip per server says how full it is.
//
// It renders `GET /api/mc/efforts` (read by [McFeed] beside Now) and re-derives nothing: the
// order, the state, the verdict kind and the not-running class are the server's
// (`lib/mc-efforts.js`). The one thing computed here is a set difference of two server lists:
// a card Now lists that no effort carries (the dispatcher's own, one whose tree has closed)
// is shown above the efforts, so a wait on the person never disappears from the home.
// An authority without the efforts keeps the Now screen ([McNowView]) - see [McFeed.efforts].

import 'package:flutter/material.dart';

import '../../api/mc_models.dart';
import '../../services/mc_feed.dart';
import '../../services/mc_freshness.dart';
import '../../theme/app_theme.dart';
import '../../theme/status_vocabulary.dart';
import '../../widgets/format_utils.dart';
import 'effort_sheets.dart';
import 'now_view.dart';
import '../../services/ui_events.dart';

/// #705 - the colour of an effort's state is its status's colour (one vocabulary).
Color mcEffortColor(String state) => workStatusOfMissionState(state).color;

/// The words of an effort's state; a state this app does not know is shown as sent.
String mcEffortStateLabel(String state) => switch (state) {
      'needs-you' => WorkStatus.you.label,
      'stuck' => WorkStatus.stuck.label,
      'moving' => WorkStatus.working.label,
      'waiting' => WorkStatus.waiting.label,
      _ => state,
    };

/// The words of a not-running class; one this app does not know is shown as sent.
String mcIdleClassLabel(String cls) => switch (cls) {
      'waits-test' => 'Waits for test',
      'not-started' => 'Not started',
      'stranded' => 'Stranded',
      'finished' => 'Finished',
      _ => cls,
    };

/// The Running home. [onOpenEffort] opens an effort's page; [onOpenLine] a line's page (by id);
/// [onStartWork] opens Start work on an item nobody runs (its line's project, when it has one).
class McRunningView extends StatelessWidget {
  const McRunningView({
    super.key,
    required this.feed,
    required this.onAnswer,
    required this.onOpenSession,
    required this.onOpenEffort,
    required this.onOpenLine,
    required this.onStartWork,
    this.onOpenSubject,
    this.onRemedy,
    this.now,
  });

  final McFeed feed;
  final void Function(McCard card) onAnswer;
  final void Function(String sessionId) onOpenSession;
  final void Function(McEffort effort) onOpenEffort;
  final void Function(String lineId) onOpenLine;
  final void Function(McIdleItem item, String? projectId) onStartWork;

  /// #588 - opens a work item's page (a tap on an item chip); null: the chips are not tappable.
  final void Function(String subjectKey)? onOpenSubject;

  /// #588 - runs the remedy of a verdict (a stuck card's one button); null: no button.
  final void Function(McVerdict verdict, McVerdictAction action)? onRemedy;

  /// Injectable for tests: the clock ages are read against.
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: feed,
      builder: (context, _) {
        final data = feed.efforts;
        final nowData = feed.now;
        if (data == null || nowData == null) return const Center(child: CircularProgressIndicator());
        final projectNames = {for (final p in nowData.projects) p.id: p.name};
        final carried = {for (final e in data.efforts) for (final c in e.needsYou) c.id};
        // A card Now lists that no effort carries: never hidden (see the file header).
        final loose = [for (final c in nowData.answerNow) if (!carried.contains(c.id)) c];
        return RefreshIndicator(
          onRefresh: () => feed.refresh(show: true),
          child: ListView(
            key: const ValueKey('mc-running-list'),
            physics: const AlwaysScrollableScrollPhysics(),
            padding: const EdgeInsets.fromLTRB(12, 8, 12, 24),
            children: [
              Center(
                child: ConstrainedBox(
                  constraints: const BoxConstraints(maxWidth: 900),
                  child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                    if (feed.message != null) McStaleBanner(message: feed.message!, at: feed.receivedAt),
                    if (feed.effortsMessage != null) McStaleBanner(message: feed.effortsMessage!, at: feed.receivedAt),
                    McMachineChips(machines: data.machines),
                    if (!data.complete) McIncompleteNote(silent: data.silent),
                    const SizedBox(height: 12),
                    McTodoSection(
                        feed: feed,
                        actions: nowData.actions,
                        todos: nowData.todo,
                        projectNames: projectNames,
                        onOpenSession: onOpenSession,
                        now: now),
                    const SizedBox(height: 16),
                    if (loose.isNotEmpty) ...[
                      mcSectionTitle(context, 'Also waiting on you (${loose.length})',
                          key: const ValueKey('mc-loose-title'), hint: 'no running effort carries these'),
                      for (final c in loose)
                        Padding(
                          padding: const EdgeInsets.only(bottom: 8),
                          // From Now's list, not the efforts': counted by Now's reads.
                          child: mcWaitCard(context, feed, c, onAnswer: onAnswer, onOpenSession: onOpenSession, now: now),
                        ),
                      const SizedBox(height: 8),
                    ],
                    mcSectionTitle(context, 'Running (${data.efforts.length})',
                        key: const ValueKey('mc-running-title'), hint: 'the sessions that run, by the lead that started them'),
                    if (data.efforts.isEmpty)
                      Padding(
                        key: const ValueKey('mc-running-empty'),
                        padding: const EdgeInsets.symmetric(vertical: 8),
                        child: Text('Nothing is running.',
                            style: Theme.of(context).textTheme.bodyMedium?.copyWith(color: AppColors.onSurfaceVariant)),
                      ),
                    for (final e in data.efforts)
                      Padding(
                        key: ValueKey('mc-effort-${e.id}'),
                        padding: const EdgeInsets.only(bottom: 10),
                        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                          McEffortCard(
                              effort: e,
                              now: now,
                              onTap: () => onOpenEffort(e),
                              onOpenSubject: onOpenSubject,
                              onOpenSession: onOpenSession,
                              onRemedy: onRemedy),
                          for (final c in e.needsYou)
                            Padding(
                              padding: const EdgeInsets.only(left: 14, top: 6),
                              child: mcWaitCard(context, feed, c, onAnswer: onAnswer, onOpenSession: onOpenSession, now: now),
                            ),
                        ]),
                      ),
                    const SizedBox(height: 8),
                    McNotRunning(groups: data.idle, onOpenLine: onOpenLine, onStartWork: onStartWork, now: now),
                  ]),
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}

/// The header: one chip per machine, `Home 4/10` (live sessions out of its limit; the limit is left
/// out when it was not read). A machine that did not answer is greyed.
class McMachineChips extends StatelessWidget {
  const McMachineChips({super.key, required this.machines});
  final List<McMachineSlot> machines;

  @override
  Widget build(BuildContext context) {
    if (machines.isEmpty) return const SizedBox.shrink();
    final small = Theme.of(context).textTheme.labelMedium;
    return Wrap(
      key: const ValueKey('mc-machine-chips'),
      spacing: 6,
      runSpacing: 4,
      children: [
        for (final m in machines)
          Tooltip(
            message: m.ok ? '${m.working} working' : '${m.name} did not answer',
            child: Chip(
              key: ValueKey('mc-machine-chip-${m.name}'),
              visualDensity: VisualDensity.compact,
              avatar: Icon(Icons.circle, size: 10, color: m.ok ? AppColors.primary : AppColors.onSurfaceDisabled),
              // A machine that did not answer has no count to show: it was never read.
              label: Text(m.ok ? m.label : '${m.name} - no answer',
                  style: small?.copyWith(color: m.ok ? null : AppColors.onSurfaceDisabled)),
            ),
          ),
      ],
    );
  }
}

/// #708 - the words of one machine's freshness chip: `XPS 3 min old`, `Home unreachable - last heard 3 min ago`.
String mcFreshnessWords(McMachineFreshness f, {DateTime? now}) {
  final at = f.heardAt;
  final d = at == null ? null : (now ?? DateTime.now()).difference(at);
  final age = d == null ? null : (d.isNegative ? Duration.zero : d);
  switch (f.state) {
    case McFreshness.old:
      if (age == null) return '${f.name} old';
      return age.inMinutes < 1 ? '${f.name} under 1 min old' : '${f.name} ${mcAge(age)} old';
    case McFreshness.unreachable:
      if (age == null) return '${f.name} unreachable';
      final ago = mcAge(age);
      return '${f.name} unreachable - last heard ${ago == 'just now' ? ago : '$ago ago'}';
  }
}

/// #708 - on Now: one chip per machine whose data is old or missing, saying which and how old. Nothing
/// when every machine was read fresh. Both are amber, like the stale banner they refine (Fault Red is the
/// status vocabulary's alone); the cloud icon marks the one that did not answer, whose cards and rows may be
/// missing (the tooltip says so).
class McFreshnessChips extends StatelessWidget {
  const McFreshnessChips({super.key, required this.machines, this.now});
  final List<McMachineFreshness> machines;
  final DateTime? now;

  @override
  Widget build(BuildContext context) {
    if (machines.isEmpty) return const SizedBox.shrink();
    final small = Theme.of(context).textTheme.labelMedium;
    return Padding(
      padding: const EdgeInsets.only(bottom: 8),
      child: Wrap(
        key: const ValueKey('mc-freshness-chips'),
        spacing: 6,
        runSpacing: 4,
        children: [
          for (final m in machines)
            Tooltip(
              message: m.state == McFreshness.unreachable
                  ? '${m.name} did not answer: its cards and work may be missing'
                  : 'What ${m.name} shows was read some time ago',
              child: Chip(
                key: ValueKey('mc-freshness-${m.name}'),
                visualDensity: VisualDensity.compact,
                avatar: Icon(m.state == McFreshness.unreachable ? Icons.cloud_off : Icons.schedule,
                    size: 14, color: AppColors.caution),
                label: Text(mcFreshnessWords(m, now: now), style: small),
              ),
            ),
        ],
      ),
    );
  }
}

/// "A machine did not answer: an effort that runs there may be missing."
class McIncompleteNote extends StatelessWidget {
  const McIncompleteNote({super.key, required this.silent});
  final List<String> silent;

  @override
  Widget build(BuildContext context) {
    final who = silent.isEmpty ? 'A machine' : silent.join(', ');
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Row(key: const ValueKey('mc-running-incomplete'), crossAxisAlignment: CrossAxisAlignment.start, children: [
        const Icon(Icons.warning_amber_rounded, color: AppColors.caution, size: 16),
        const SizedBox(width: 6),
        Expanded(
          child: Text('$who did not answer: an effort that runs there may be missing.',
              style: Theme.of(context).textTheme.bodySmall?.copyWith(color: AppColors.caution)),
        ),
      ]),
    );
  }
}

/// One effort: its state, name, machines, what it is doing, the verdict on its wait and a strip of
/// its work items. [onTap] opens the effort's page; null: not tappable (the page's own header).
///
/// #588 - everything on it that reads as a control is one: an item chip opens the item's page and `+N` the
/// items list ([onOpenSubject]; null: not tappable), the verdict line opens the why sheet, and a STUCK
/// verdict that has a remedy shows the first one as a single button ([onRemedy], [showRemedy]). The page's
/// own header sets [showVerdict] false when its problem strip says the verdict, and [showRemedy] false
/// since the strip holds the buttons.
class McEffortCard extends StatelessWidget {
  const McEffortCard({
    super.key,
    required this.effort,
    this.onTap,
    this.now,
    this.onOpenSubject,
    this.onOpenSession,
    this.onRemedy,
    this.showVerdict = true,
    this.showRemedy = true,
  });
  final McEffort effort;
  final VoidCallback? onTap;
  final DateTime? now;
  final void Function(String subjectKey)? onOpenSubject;
  final void Function(String sessionId)? onOpenSession;
  final void Function(McVerdict verdict, McVerdictAction action)? onRemedy;
  final bool showVerdict;
  final bool showRemedy;

  static const int _itemChips = 4;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final e = effort;
    final color = mcEffortColor(e.state);
    final last = e.lastActivity;
    final live = e.liveSessions.length;
    final where = [
      if (e.machines.isNotEmpty) e.machines.join(' · '),
      '$live ${live == 1 ? 'session' : 'sessions'}',
    ].join(' · ');
    final v = e.verdict;
    final verdictColor = v == null ? null : workStatusOfBadge(v.kind).color;
    final shown = e.items.take(_itemChips).toList();
    final more = e.items.length - shown.length;
    return Card(
      margin: EdgeInsets.zero,
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: onTap,
        child: Container(
          decoration: BoxDecoration(border: Border(left: BorderSide(color: color, width: 4))),
          padding: const EdgeInsets.fromLTRB(12, 10, 12, 10),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              McTag(mcEffortStateLabel(e.state), key: ValueKey('mc-effort-state-${e.id}'), color: color),
              const SizedBox(width: 8),
              Expanded(
                child: Text(e.name,
                    key: ValueKey('mc-effort-name-${e.id}'),
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600)),
              ),
              if (last != null) ...[
                const SizedBox(width: 8),
                Text(relativeTime(last.millisecondsSinceEpoch, now: now), style: muted),
              ],
            ]),
            const SizedBox(height: 4),
            Text(where, key: ValueKey('mc-effort-where-${e.id}'), style: muted),
            if (e.doing != null) ...[
              const SizedBox(height: 4),
              Text(e.doing!,
                  key: ValueKey('mc-effort-doing-${e.id}'), maxLines: 2, overflow: TextOverflow.ellipsis, style: theme.textTheme.bodyMedium),
            ],
            if (v != null && showVerdict) ...[
              const SizedBox(height: 4),
              InkWell(
                onTap: () => mcOpenVerdictWhy(context, effort: e, verdict: v, onRemedy: onRemedy, onOpenSession: onOpenSession, now: now),
                child: Text(v.line,
                    key: ValueKey('mc-effort-verdict-${e.id}'),
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodySmall?.copyWith(color: verdictColor, fontWeight: v.isSuspect ? FontWeight.w600 : null)),
              ),
            ],
            if (v != null && showRemedy && onRemedy != null && v.isSuspect && v.topAction != null)
              Align(
                alignment: Alignment.centerLeft,
                child: Padding(
                  padding: const EdgeInsets.only(top: 4),
                  child: Tooltip(
                    message: v.topAction!.consequence ?? v.topAction!.label,
                    child: FilledButton.tonal(
                      key: ValueKey('mc-effort-remedy-${e.id}'),
                      style: FilledButton.styleFrom(visualDensity: VisualDensity.compact),
                      onPressed: () => onRemedy!(v, v.topAction!),
                      child: Text(v.topAction!.label),
                    ),
                  ),
                ),
              ),
            if (e.todoCount > 0) ...[
              const SizedBox(height: 4),
              Text(e.todoCount == 1 ? 'One thing for you is on My to-do.' : '${e.todoCount} things for you are on My to-do.',
                  key: ValueKey('mc-effort-todo-${e.id}'), style: theme.textTheme.bodySmall?.copyWith(color: AppColors.caution)),
            ],
            if (e.partial) ...[
              const SizedBox(height: 4),
              Text(
                  e.missing.isEmpty
                      ? 'Its lead may be on a machine that did not answer.'
                      : 'Its lead may be on ${e.missing.join(', ')}, which did not answer.',
                  key: ValueKey('mc-effort-partial-${e.id}'),
                  style: theme.textTheme.bodySmall?.copyWith(color: AppColors.caution)),
            ],
            if (shown.isNotEmpty) ...[
              const SizedBox(height: 6),
              Wrap(key: ValueKey('mc-effort-items-${e.id}'), spacing: 6, runSpacing: 4, children: [
                for (final i in shown)
                  _tappable(
                    ValueKey('mc-effort-chip-${e.id}-${i.key}'),
                    McTag('${i.refLabel} · ${i.stateLabel ?? 'no stage'}', muted: true),
                    onOpenSubject == null ? null : () => onOpenSubject!(i.key),
                  ),
                if (more > 0)
                  _tappable(
                    ValueKey('mc-effort-more-${e.id}'),
                    McTag('+$more', muted: true),
                    onOpenSubject == null ? null : () => mcOpenItemsSheet(context, effort: e, onOpenItem: onOpenSubject!),
                  ),
              ]),
            ],
          ]),
        ),
      ),
    );
  }
}

/// A chip that opens something when [onTap] is set (#588); the chip alone when it is null.
Widget _tappable(Key key, Widget chip, VoidCallback? onTap) =>
    onTap == null ? KeyedSubtree(key: key, child: chip) : InkWell(key: key, borderRadius: BorderRadius.circular(4), onTap: onTap, child: chip);

/// "Not running (N)": the work nobody runs, folded, grouped by line, in the server's order. A line's
/// name opens its page; an item has Start work.
class McNotRunning extends StatefulWidget {
  const McNotRunning(
      {super.key, required this.groups, required this.onOpenLine, required this.onStartWork, this.now, this.forceOpen = false});
  final List<McIdleGroup> groups;

  /// #589 - shown open whatever the person folded (a search on the home that kept some of it).
  final bool forceOpen;
  final void Function(String lineId) onOpenLine;
  final void Function(McIdleItem item, String? projectId) onStartWork;
  final DateTime? now;

  @override
  State<McNotRunning> createState() => _McNotRunningState();
}

class _McNotRunningState extends State<McNotRunning> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    final total = widget.groups.fold<int>(0, (n, g) => n + g.items.length);
    if (total == 0) return const SizedBox.shrink();
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Align(
        alignment: Alignment.centerLeft,
        child: TextButton.icon(
          key: const ValueKey('mc-idle-toggle'),
          onPressed: widget.forceOpen ? null : () => setState(() => _open = !_open),
          icon: Icon(_open || widget.forceOpen ? Icons.expand_less : Icons.expand_more),
          label: Text('Not running ($total)'),
        ),
      ),
      if (_open || widget.forceOpen)
        for (final g in widget.groups)
          Padding(
            key: ValueKey('mc-idle-group-${g.line?.id ?? 'none'}'),
            padding: const EdgeInsets.only(bottom: 10),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              InkWell(
                key: ValueKey('mc-idle-line-${g.line?.id ?? 'none'}'),
                onTap: g.line == null ? null : () => widget.onOpenLine(g.line!.id),
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 4),
                  child: Row(children: [
                    Expanded(
                      child: Text(g.line?.name ?? 'On no line',
                          style: theme.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600), overflow: TextOverflow.ellipsis),
                    ),
                    if (g.line?.project != null) Text(g.line!.project!, style: muted),
                    if (g.line != null) const Icon(Icons.chevron_right, size: 18, color: AppColors.onSurfaceVariant),
                  ]),
                ),
              ),
              for (final i in g.items) _item(context, g, i),
            ]),
          ),
    ]);
  }

  Widget _item(BuildContext context, McIdleGroup g, McIdleItem i) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final state = i.stateLabel;
    return Card(
      key: ValueKey('mc-idle-item-${i.key}'),
      margin: const EdgeInsets.only(bottom: 6),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 6, 4, 6),
        child: Row(children: [
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text('${i.refLabel}${i.title == null ? '' : '  ${i.title}'}', maxLines: 2, overflow: TextOverflow.ellipsis),
              const SizedBox(height: 2),
              Wrap(spacing: 6, runSpacing: 2, crossAxisAlignment: WrapCrossAlignment.center, children: [
                McTag(mcIdleClassLabel(i.cls), key: ValueKey('mc-idle-cls-${i.key}'), muted: true),
                if (state != null) Text(state, style: muted),
                if (i.updatedAt != null) Text(relativeTime(i.updatedAt!.millisecondsSinceEpoch, now: widget.now), style: muted),
              ]),
            ]),
          ),
          // A session-local item (`<key>@<session id>`, lib/mc-subjects.js subjectKeyOf) names nothing
          // the tracker knows: Start work has nothing to bind to.
          if (!i.key.contains('@'))
            TextButton(
              key: ValueKey('mc-idle-start-${i.key}'),
              onPressed: () => widget.onStartWork(i, g.line?.project),
              child: const Text('Start work'),
            ),
        ]),
      ),
    );
  }
}

/// An effort's page: its card, then its PROBLEM first (#588: the verdict with the remedies the server offers, and
/// when the lead has closed, how long ago and where), what waits on the person (the cards to answer, then the
/// to-dos to do - #584: a page that says it needs the person shows what for), its live sessions (each opens),
/// its work items (each opens the item's page) and, folded, the sessions that closed. It reads the feed, so it
/// follows the effort live; an effort that has ended says so. #588: a remedy run from here moves a session
/// to ANOTHER effort (an effort's id is its root session's: take-over makes the orphan a new root, hand-to-lead
/// puts it under another lead), so the page follows that session to the effort that holds it after the refresh.
class McEffortScreen extends StatefulWidget {
  const McEffortScreen({
    super.key,
    required this.feed,
    required this.effortId,
    required this.onAnswer,
    required this.onOpenSession,
    required this.onOpenSubject,
    this.onRemedy,
    this.onStartMission,
    this.now,
  });

  final McFeed feed;
  final String effortId;

  /// #593 - starts a new session in this mission; null: no + on the page.
  final void Function(McEffort effort)? onStartMission;
  final void Function(McCard card) onAnswer;
  final void Function(String sessionId) onOpenSession;
  final void Function(String subjectKey) onOpenSubject;

  /// #588 - runs the remedy of the effort's verdict; null: the problem is shown without buttons.
  final void Function(McVerdict verdict, McVerdictAction action)? onRemedy;
  final DateTime? now;

  @override
  State<McEffortScreen> createState() => _McEffortScreenState();
}

class _McEffortScreenState extends State<McEffortScreen> {
  McFeed get feed => widget.feed;
  void Function(McCard card) get onAnswer => widget.onAnswer;
  void Function(String sessionId) get onOpenSession => widget.onOpenSession;
  void Function(String subjectKey) get onOpenSubject => widget.onOpenSubject;
  DateTime? get now => widget.now;

  /// The remedy the page's buttons run: the caller's, after the page notes which session it is about.
  void Function(McVerdict verdict, McVerdictAction action)? get onRemedy => widget.onRemedy == null ? null : _remedy;

  /// The effort this page shows. It starts as the one opened and moves only to follow [_acting].
  late String _effortId = widget.effortId;

  /// #588 - the session a remedy was last run on from this page (the verdict names it and its server).
  ({String id, String? server})? _acting;
  bool _left = false;

  @override
  void didUpdateWidget(McEffortScreen old) {
    super.didUpdateWidget(old);
    if (old.effortId != widget.effortId) {
      _effortId = widget.effortId;
      _acting = null;
      _left = false;
    }
  }

  void _remedy(McVerdict verdict, McVerdictAction action) {
    final id = verdict.sessionId;
    if (id != null) _acting = (id: id, server: verdict.server);
    widget.onRemedy!(verdict, action);
  }

  static bool _holds(McEffort e, ({String id, String? server}) s) =>
      e.sessions.any((x) => x.id == s.id && (s.server == null || x.server == null || x.server == s.server));

  /// The effort to show. While it still holds the session a remedy was run on, that one. Once it does not
  /// (the remedy moved the session and the efforts were read again), the effort that holds the session now -
  /// the page keeps showing the mission the person acted on. Only when none holds it, on an answer from every
  /// server (a silent one may hold it), the page has nothing left to show and closes.
  McEffort? _resolve() {
    final efforts = feed.efforts;
    final e = efforts?.effort(_effortId);
    final acting = _acting;
    if (efforts == null || acting == null || (e != null && _holds(e, acting))) return e;
    for (final other in efforts.efforts) {
      if (_holds(other, acting)) {
        _effortId = other.id;
        return other;
      }
    }
    if (e == null && efforts.complete && !_left) {
      _left = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) Navigator.of(context).maybePop();
      });
    }
    return e;
  }

  @override
  Widget build(BuildContext context) => UiScreen(name: 'mc-effort', child: _buildUiScreen(context));

  Widget _buildUiScreen(BuildContext context) {
    return ListenableBuilder(
      listenable: feed,
      builder: (context, _) {
        final e = _resolve();
        return Scaffold(
          appBar: AppBar(title: Text(e?.name ?? 'Effort', overflow: TextOverflow.ellipsis), actions: [
            if (e != null && widget.onStartMission != null)
              IconButton(
                key: const ValueKey('mc-effort-start'),
                tooltip: 'New session in this mission',
                icon: const Icon(Icons.add),
                onPressed: () => widget.onStartMission!(e),
              ),
          ]),
          body: e == null
              ? Center(
                  child: Padding(
                    padding: const EdgeInsets.all(24),
                    child: Text('This effort is not running any more.',
                        key: const ValueKey('mc-effort-gone'),
                        style: Theme.of(context).textTheme.bodyMedium?.copyWith(color: AppColors.onSurfaceVariant)),
                  ),
                )
              : _body(context, e),
        );
      },
    );
  }

  /// #588 - whether the page has a PROBLEM to put first: a suspect verdict, or a legit one that names a
  /// remedy (an orphan that runs on its own: a muted note and Take over). Any other verdict stays on the
  /// header card's own line.
  static bool _hasProblem(McVerdict? v) => v != null && (v.isSuspect || v.runnable.isNotEmpty);

  Widget _body(BuildContext context, McEffort e) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final v = e.verdict;
    final problem = _hasProblem(v);
    final live = e.liveSessions;
    final closed = [for (final s in e.sessions) if (s.closed) s];
    return RefreshIndicator(
      onRefresh: () => feed.refresh(show: true),
      child: ListView(
        key: const ValueKey('mc-effort-page'),
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 24),
        children: [
          McEffortCard(
            effort: e,
            now: now,
            onOpenSubject: onOpenSubject,
            onOpenSession: onOpenSession,
            onRemedy: onRemedy,
            showVerdict: !problem,
            showRemedy: false,
          ),
          _leadClosed(context, e),
          if (problem) ...[
            const SizedBox(height: 8),
            McProblemStrip(effort: e, verdict: v!, now: now, onRemedy: onRemedy, onOpenSession: onOpenSession),
          ],
          if (e.needsYou.isNotEmpty) ...[
            const SizedBox(height: 16),
            mcSectionTitle(context, 'Waiting on you (${e.needsYou.length})', key: const ValueKey('mc-effort-waits-title')),
            for (final c in e.needsYou)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: mcWaitCard(context, feed, c, onAnswer: onAnswer, onOpenSession: onOpenSession, now: now),
              ),
          ],
          if (e.todo.isNotEmpty) ...[
            const SizedBox(height: 16),
            mcSectionTitle(context, 'To do (${e.todo.length})', key: const ValueKey('mc-effort-todo-title'), hint: 'also on My to-do'),
            for (final c in e.todo)
              Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: mcWaitCard(context, feed, c, onAnswer: onAnswer, onOpenSession: onOpenSession, now: now),
              ),
          ],
          const SizedBox(height: 16),
          mcSectionTitle(context, 'Live sessions (${live.length})', key: const ValueKey('mc-effort-live-title')),
          for (final s in live) _session(context, s, _baseDepth(live)),
          const SizedBox(height: 16),
          mcSectionTitle(context, 'Items (${e.items.length})', key: const ValueKey('mc-effort-items-title')),
          if (e.items.isEmpty) Text('It names no work item.', key: const ValueKey('mc-effort-no-items'), style: muted),
          for (final i in e.items)
            Card(
              key: ValueKey('mc-effort-item-${i.key}'),
              margin: const EdgeInsets.only(bottom: 6),
              child: ListTile(
                dense: true,
                title: Text('${i.refLabel}${i.title == null ? '' : '  ${i.title}'}', maxLines: 2, overflow: TextOverflow.ellipsis),
                subtitle: Text([?i.stateLabel, if (i.waitsOn != null) 'waits on ${i.waitsOn}'].join(' · ')),
                trailing: const Icon(Icons.chevron_right),
                onTap: () => onOpenSubject(i.key),
              ),
            ),
          if (closed.isNotEmpty) ...[
            const SizedBox(height: 8),
            _ClosedFold(count: closed.length, children: [for (final s in closed) _session(context, s, _baseDepth(closed))]),
          ],
        ],
      ),
    );
  }

  /// #588 - when the effort's lead has closed, the header says so: how long ago, on which machine, and who
  /// leads what runs now (the first live session the server listed). Nothing when the lead is alive.
  Widget _leadClosed(BuildContext context, McEffort e) {
    final root = e.root;
    if (root == null || !root.closed) return const SizedBox.shrink();
    final at = root.closedAt;
    final ago = at == null ? null : mcAge(((now ?? DateTime.now()).difference(at)).abs());
    final top = e.liveSessions.isEmpty ? null : e.liveSessions.first;
    final text = [
      'Lead closed${ago == null ? '' : (ago == 'just now' ? ' just now' : ' $ago ago')}${root.server == null ? '' : ' on ${root.server}'}',
      if (top != null) 'the live top is ${top.label}${top.server == null ? '' : ' (${top.server})'}',
    ].join(' · ');
    return Padding(
      padding: const EdgeInsets.only(top: 6, left: 4),
      child: Text(text,
          key: const ValueKey('mc-effort-lead-closed'),
          style: Theme.of(context).textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant)),
    );
  }

  /// A list of sessions is indented by how far each is under the shallowest of THEM: the live part of an
  /// effort whose lead closed starts at the margin, not under the closed lead that sat above it.
  static int _baseDepth(List<McEffortSession> sessions) =>
      sessions.isEmpty ? 0 : sessions.map((s) => s.depth).reduce((a, b) => a < b ? a : b);

  Widget _session(BuildContext context, McEffortSession s, int base) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final v = s.verdict;
    final line = [
      ?s.server,
      if (s.closed) 'closed' else ?s.status,
      if (s.wait != null) 'waits on ${s.wait!.on}${s.wait!.what == null || s.wait!.what!.isEmpty ? '' : ': ${s.wait!.what}'}',
    ].join(' · ');
    return Padding(
      key: ValueKey('mc-effort-session-${s.id}'),
      padding: EdgeInsets.only(left: 16.0 * (s.depth - base).clamp(0, 6), bottom: 4),
      child: Card(
        margin: EdgeInsets.zero,
        child: InkWell(
          // A closed session has nothing to open on this app's stack.
          onTap: s.closed ? null : () => onOpenSession(s.id),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(s.label,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: theme.textTheme.bodyMedium?.copyWith(color: s.closed ? AppColors.onSurfaceVariant : null)),
              if (line.isNotEmpty) Text(line, style: muted),
              if (v != null)
                Text(v.line,
                    style: theme.textTheme.bodySmall?.copyWith(
                        color: workStatusOfBadge(v.kind).color)),
            ]),
          ),
        ),
      ),
    );
  }
}

/// #588 - the page's PROBLEM, first under its header: the verdict line (a tap opens the why sheet), the
/// session it is about, and one button per remedy the server offered that this app can run, in the server's
/// order. A stuck verdict is amber; a legit one (an orphan that runs on its own) is a muted note with its
/// remedy. The strip decides nothing: which remedies apply is the server's, running one is [onRemedy]'s.
class McProblemStrip extends StatelessWidget {
  const McProblemStrip({super.key, required this.effort, required this.verdict, this.now, this.onRemedy, this.onOpenSession});

  final McEffort effort;
  final McVerdict verdict;
  final DateTime? now;
  final void Function(McVerdict verdict, McVerdictAction action)? onRemedy;
  final void Function(String sessionId)? onOpenSession;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final v = verdict;
    final color = workStatusOfBadge(v.kind).color;
    McEffortSession? about;
    for (final s in effort.sessions) {
      if (v.sessionId != null && s.id == v.sessionId) about = s;
    }
    final who = about == null ? null : [about.label, ?about.server].join(' · ');
    final remedies = onRemedy == null ? const <McVerdictAction>[] : v.runnable;
    return Card(
      key: const ValueKey('mc-effort-strip'),
      margin: EdgeInsets.zero,
      clipBehavior: Clip.antiAlias,
      child: Container(
        decoration: BoxDecoration(border: Border(left: BorderSide(color: color, width: 4))),
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 10),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          InkWell(
            onTap: () => mcOpenVerdictWhy(context, effort: effort, verdict: v, onRemedy: onRemedy, onOpenSession: onOpenSession, now: now),
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 2),
              child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Icon(v.isSuspect ? Icons.warning_amber_rounded : Icons.info_outline, size: 16, color: color),
                const SizedBox(width: 6),
                Expanded(
                  child: Text(v.line,
                      key: const ValueKey('mc-effort-strip-verdict'),
                      style: theme.textTheme.bodyMedium?.copyWith(color: color, fontWeight: v.isSuspect ? FontWeight.w600 : null)),
                ),
                const Icon(Icons.help_outline, size: 16, color: AppColors.onSurfaceVariant),
              ]),
            ),
          ),
          if (who != null) Padding(padding: const EdgeInsets.only(left: 22), child: Text(who, style: theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant))),
          if (remedies.isNotEmpty) ...[
            const SizedBox(height: 8),
            Wrap(spacing: 8, runSpacing: 6, children: [
              for (var i = 0; i < remedies.length; i++)
                Tooltip(
                  message: remedies[i].consequence ?? remedies[i].label,
                  child: i == 0
                      ? FilledButton(
                          key: ValueKey('mc-remedy-${remedies[i].verb}'),
                          onPressed: () => onRemedy!(v, remedies[i]),
                          child: Text(remedies[i].label),
                        )
                      : OutlinedButton(
                          key: ValueKey('mc-remedy-${remedies[i].verb}'),
                          onPressed: () => onRemedy!(v, remedies[i]),
                          child: Text(remedies[i].label),
                        ),
                ),
            ]),
          ],
        ]),
      ),
    );
  }
}

/// #588 - "Closed (N)": the sessions that ended, folded until the person asks for them.
class _ClosedFold extends StatefulWidget {
  const _ClosedFold({required this.count, required this.children});
  final int count;
  final List<Widget> children;

  @override
  State<_ClosedFold> createState() => _ClosedFoldState();
}

class _ClosedFoldState extends State<_ClosedFold> {
  bool _open = false;

  @override
  Widget build(BuildContext context) {
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Align(
        alignment: Alignment.centerLeft,
        child: TextButton.icon(
          key: const ValueKey('mc-effort-closed-toggle'),
          onPressed: () => setState(() => _open = !_open),
          icon: Icon(_open ? Icons.expand_less : Icons.expand_more),
          label: Text('Closed (${widget.count})'),
        ),
      ),
      if (_open) ...widget.children,
    ]);
  }
}
