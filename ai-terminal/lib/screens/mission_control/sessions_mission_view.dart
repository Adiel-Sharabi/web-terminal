// #603 - one mission (artboard 2): its tracker item (change), machine, "Move a session in", what it is
// doing now; below, what waits for the person with its chain, open work counted by stage and "Finished"
// as one closed line; a list of its live sessions by generation (finished ones counted, never listed), and
// a box that writes to the main session. One column on a phone; the sessions beside the page on a desktop.
//
// The server sends the open work as COUNTS per stage (a row's `open`), not item by item: the stage lines
// here are counts, and listing the items under a stage needs a field the server does not send yet.

import 'package:flutter/material.dart';

import '../../api/mc_models.dart';
import '../../services/mc_hold.dart';
import '../../services/mc_sessions_actions.dart';
import '../../theme/app_theme.dart';
import '../../widgets/notify_bell.dart';
import '../adaptive_home.dart' show AdaptiveHome;
import 'sessions_home_view.dart' show mcKidsInTreeOrder;
import 'sessions_parts.dart';

class McMissionView extends StatefulWidget {
  const McMissionView({
    super.key,
    required this.row,
    required this.home,
    required this.actions,
    required this.onBack,
    required this.onOpenSession,
    required this.onOpenMission,
    required this.onAttach,
    required this.onAttachSuggest,
    required this.onMoveIn,
    required this.onSent,
    this.now,
    this.held = _asSent,
  });

  final McSessionRow row;
  final McSessionsHome home;
  final McSessionsActions actions;
  final VoidCallback onBack;
  final void Function(String sessionId) onOpenSession;
  final void Function(String leadId) onOpenMission;

  /// "change" / "Attach a tracker item": the home asks for the ref and attaches it.
  final VoidCallback onAttach;

  /// The suggestion's Attach (the row's own `suggest`).
  final VoidCallback onAttachSuggest;

  /// "Move a session in": the home picks a session of another row and moves it under this mission.
  final VoidCallback onMoveIn;

  /// An answer went out: the home reads again soon.
  final VoidCallback onSent;

  /// #649 - how a card is drawn now (the home holds what it shows, #661); default: as sent.
  final McHeld Function(McCard card) held;
  static McHeld _asSent(McCard card) => McHeld(card, key: card.id);
  final DateTime? now;

  @override
  State<McMissionView> createState() => _McMissionViewState();
}

class _McMissionViewState extends State<McMissionView> {
  final _draft = TextEditingController();
  bool _sending = false;
  String? _sentNote;

  @override
  void dispose() {
    _draft.dispose();
    super.dispose();
  }

  Future<void> _send() async {
    final text = _draft.text.trim();
    if (text.isEmpty || _sending) return;
    final r = widget.row;
    setState(() {
      _sending = true;
      _sentNote = null;
    });
    final res = await widget.actions.send(r.id, r.server, 'the main session', text);
    if (!mounted) return;
    setState(() {
      _sending = false;
      _sentNote = res.delivered ? 'Sent to the main session.' : res.said;
      if (res.delivered) _draft.clear();
    });
  }

  @override
  Widget build(BuildContext context) {
    final r = widget.row;
    final cards = [
      for (final w in widget.home.waiting)
        if (w.mission.id == r.id) w,
    ];
    final ordered = [...cards.where((w) => w.owed), ...cards.where((w) => !w.owed)];
    return LayoutBuilder(builder: (context, box) {
      final wide = box.maxWidth >= AdaptiveHome.splitBreakpoint;
      final page = Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
        _head(r),
        const SizedBox(height: 28),
        for (final w in ordered)
          mcHeldSessionsCard(w, widget.held(w.card), now: widget.now, onOpenMission: widget.onOpenMission, onSent: widget.onSent),
        if (ordered.isNotEmpty) const SizedBox(height: 28),
        _progress(r),
        const SizedBox(height: 28),
        _write(r),
      ]);
      final tree = _tree(r);
      return ListView(
        key: ValueKey('mc-mission-${r.id}'),
        padding: EdgeInsets.symmetric(horizontal: wide ? 40 : 16, vertical: wide ? 24 : 12),
        children: [
          Center(
            child: ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: 1280),
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Wrap(spacing: 12, runSpacing: 4, crossAxisAlignment: WrapCrossAlignment.center, children: [
                  TextButton.icon(
                    key: const ValueKey('mc-mission-back'),
                    style: TextButton.styleFrom(minimumSize: const Size(0, 44)),
                    onPressed: widget.onBack,
                    icon: const Icon(Icons.chevron_left, size: 20),
                    label: const Text('All missions', style: TextStyle(fontSize: 15)),
                  ),
                  OutlinedButton(
                    key: const ValueKey('mc-mission-open-main'),
                    style: OutlinedButton.styleFrom(minimumSize: const Size(0, 44), foregroundColor: AppColors.onSurface, side: const BorderSide(color: AppColors.outline)),
                    onPressed: () => widget.onOpenSession(r.id),
                    child: const Text('Open the main session', style: TextStyle(fontSize: 15)),
                  ),
                ]),
                const SizedBox(height: 16),
                if (wide)
                  Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                    Expanded(flex: 3, child: page),
                    const SizedBox(width: 48),
                    SizedBox(width: 340, child: tree),
                  ])
                else ...[
                  page,
                  const SizedBox(height: 28),
                  tree,
                ],
              ]),
            ),
          ),
        ],
      );
    });
  }

  Widget _head(McSessionRow r) {
    final waits = r.waitsYou?.count ?? 0;
    final where = r.machines.isNotEmpty ? r.machines.join(', ') : r.server;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Wrap(spacing: 12, runSpacing: 4, crossAxisAlignment: WrapCrossAlignment.center, children: [
        Text(r.label, key: const ValueKey('mc-mission-title'), style: McSessText.page),
        if (waits > 0)
          Container(
            key: const ValueKey('mc-mission-waits'),
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 3),
            decoration: BoxDecoration(color: AppColors.caution, borderRadius: BorderRadius.circular(999)),
            child: Text(waits == 1 ? '1 waits on you' : '$waits wait on you', style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600, color: AppColors.onPrimary)),
          ),
      ]),
      const SizedBox(height: 8),
      Wrap(spacing: 8, runSpacing: 0, crossAxisAlignment: WrapCrossAlignment.center, children: [
        Text(
          r.item == null ? 'No tracker item' : [r.item!.name, r.item!.title].whereType<String>().join(' '),
          key: const ValueKey('mc-mission-item'),
          style: McSessText.meta,
        ),
        _link(r.item == null ? 'Attach a tracker item' : 'change', 'mc-mission-attach', widget.onAttach),
        if (r.item == null && r.suggest != null) ...[
          Text('It reported ${r.suggest!.name}.', style: McSessText.meta),
          _link('Attach', 'mc-mission-attach-suggest', widget.onAttachSuggest),
        ],
        Text('· ${r.single ? 'single session' : 'main session'}${where == null ? '' : ' on $where'} ·', style: McSessText.meta),
        _link('Move a session in', 'mc-mission-move-in', widget.onMoveIn),
      ]),
      if (r.doing != null) ...[
        const SizedBox(height: 10),
        Text.rich(
          TextSpan(children: [
            TextSpan(text: 'Now · ', style: McSessText.body.copyWith(fontWeight: FontWeight.w600)),
            TextSpan(text: r.doing, style: McSessText.body.copyWith(color: const Color(0xFFAEBBC8))),
          ]),
          key: const ValueKey('mc-mission-now'),
        ),
      ],
    ]);
  }

  Widget _link(String text, String key, VoidCallback onTap) => InkWell(
        key: ValueKey(key),
        onTap: onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 6),
          child: Text(text, style: McSessText.meta.copyWith(color: AppColors.primary)),
        ),
      );

  Widget _progress(McSessionRow r) {
    final finished = mcFinishedLine(r.finished);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Wrap(spacing: 12, crossAxisAlignment: WrapCrossAlignment.center, children: [
        Text('PROGRESS', style: McSessText.meta.copyWith(fontWeight: FontWeight.w600, letterSpacing: 1.1)),
        const Text('open work items; finished ones only counted', style: McSessText.meta),
      ]),
      const SizedBox(height: 12),
      Container(
        decoration: const BoxDecoration(border: Border(top: kMcHairline)),
        child: Column(children: [
          if (r.open.isEmpty)
            Container(
              height: 48,
              alignment: Alignment.centerLeft,
              decoration: const BoxDecoration(border: Border(bottom: kMcHairline)),
              child: const Text('No open work items', style: McSessText.body),
            ),
          for (final o in r.open)
            Container(
              key: ValueKey('mc-mission-stage-${o.stage}'),
              height: 48,
              decoration: const BoxDecoration(border: Border(bottom: kMcHairline)),
              child: Row(children: [
                Container(width: 10, height: 10, decoration: BoxDecoration(color: AppColors.caution, borderRadius: BorderRadius.circular(2))),
                const SizedBox(width: 12),
                Text(_stageWord(o.stage), style: McSessText.body.copyWith(fontWeight: FontWeight.w600)),
                const SizedBox(width: 12),
                Text('${o.count}', style: McSessText.body.copyWith(color: AppColors.onSurfaceVariant)),
              ]),
            ),
          if (finished != null)
            Container(
              key: const ValueKey('mc-mission-finished'),
              height: 48,
              decoration: const BoxDecoration(border: Border(bottom: kMcHairline)),
              child: Row(children: [
                Container(width: 10, height: 10, decoration: BoxDecoration(color: AppColors.primary, borderRadius: BorderRadius.circular(2))),
                const SizedBox(width: 12),
                Text('Finished · ${r.finished.total}', style: McSessText.body.copyWith(fontWeight: FontWeight.w600)),
                const SizedBox(width: 12),
                if (mcFinishedBreakdown(r.finished) != null) Flexible(child: Text(mcFinishedBreakdown(r.finished)!, style: McSessText.meta)),
              ]),
            ),
        ]),
      ),
    ]);
  }

  /// "In review", "PR open", "Fixing", "To start".
  String _stageWord(String stage) => mcStageLabel(stage == 'to-start' ? 'to start' : stage);

  Widget _write(McSessionRow r) {
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text('WRITE TO THE MAIN SESSION', style: McSessText.meta.copyWith(fontWeight: FontWeight.w600, letterSpacing: 1.1)),
      const SizedBox(height: 8),
      Text('Typed into ${r.label}, as if you were in its terminal', style: McSessText.meta),
      const SizedBox(height: 6),
      Row(crossAxisAlignment: CrossAxisAlignment.end, children: [
        Expanded(
          child: TextField(
            key: const ValueKey('mc-mission-draft'),
            controller: _draft,
            minLines: 2,
            maxLines: 5,
            style: McSessText.body,
            decoration: const InputDecoration(hintText: 'For example: also open a child for the battery report'),
          ),
        ),
        const SizedBox(width: 10),
        FilledButton(
          key: const ValueKey('mc-mission-send'),
          style: FilledButton.styleFrom(minimumSize: const Size(0, 44)),
          onPressed: _sending ? null : _send,
          child: const Text('Send'),
        ),
      ]),
      if (_sentNote != null) Padding(padding: const EdgeInsets.only(top: 6), child: Text(_sentNote!, key: const ValueKey('mc-mission-sent'), style: McSessText.meta.copyWith(color: AppColors.primary))),
    ]);
  }

  Widget _tree(McSessionRow r) {
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Text('SESSIONS', style: McSessText.meta.copyWith(fontWeight: FontWeight.w600, letterSpacing: 1.1)),
      const SizedBox(height: 8),
      _treeLine(id: r.id, server: r.server, name: r.label, meta: 'main session · ${r.status ?? 'idle'}', depth: 0, dot: mcRowDot(r.state), bold: true),
      for (final k in mcKidsInTreeOrder(r))
        _treeLine(id: k.id, server: k.server ?? r.server, name: k.label, meta: mcKidMeta(k), depth: k.depth, dot: mcKidDot(k), warn: k.asksYou),
      if (r.closedCount > 0)
        Padding(padding: const EdgeInsets.only(top: 8), child: Text(mcClosedNote(r.closedCount), key: const ValueKey('mc-mission-closed'), style: McSessText.meta)),
    ]);
  }

  Widget _treeLine({required String id, required String? server, required String name, required String meta, required int depth, required Color dot, bool bold = false, bool warn = false}) {
    return Padding(
      padding: EdgeInsets.only(left: depth.clamp(0, 6) * 22.0),
      child: InkWell(
        key: ValueKey('mc-mission-session-$id'),
        onTap: () => widget.onOpenSession(id),
        onLongPress: () => openNotifyControl(context, sessionId: id, serverName: server),
        onSecondaryTapDown: (d) => openNotifyControl(context, sessionId: id, serverName: server, at: d.globalPosition),
        child: Container(
          constraints: const BoxConstraints(minHeight: 44),
          decoration: const BoxDecoration(border: Border(bottom: BorderSide(color: AppColors.surfaceContainerHigh))),
          child: Row(children: [
            McDot(dot, size: 8),
            const SizedBox(width: 10),
            Expanded(
              child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(name, overflow: TextOverflow.ellipsis, style: McSessText.body.copyWith(fontWeight: bold ? FontWeight.w700 : FontWeight.w400)),
                Text(meta, style: McSessText.meta.copyWith(color: warn ? AppColors.caution : AppColors.onSurfaceVariant)),
              ]),
            ),
            NotifyBell(sessionId: id, serverName: server),
          ]),
        ),
      ),
    );
  }
}
