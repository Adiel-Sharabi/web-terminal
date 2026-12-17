// #588 - the two sheets an effort's page and cards open.
//
//  - the WHY sheet ([McVerdictSheet]): a tap on a verdict line reads what the supervisor read - the rule,
//    since when, the words, the session it is about (its place, status and wait, from the effort's own
//    session list) - and says what each remedy does before it is tapped. It opens the same way as the
//    card's context sheet (#571, [mcOpenSheet]: full screen on a phone, a dialog on a desktop) and
//    decides nothing: a remedy goes back to the screen that owns it ([McVerdictSheet.onRemedy]).
//  - the ITEMS sheet ([McItemsSheet]): the `+N` on a card opens every work item of the effort, each one
//    opening its page.
// Both are renderings of what the server sent (`lib/mc-efforts.js`); nothing is re-derived here.

import 'package:flutter/material.dart';

import '../../api/mc_models.dart';
import '../../theme/app_theme.dart';
import '../../theme/status_vocabulary.dart';
import '../../widgets/app_bottom_sheet.dart';
import 'card_context_sheet.dart' show McSheetSection, mcOpenSheet;
import 'now_view.dart' show McTag, mcAge;

/// What the verdict line of [effort] opens. [onRemedy] is null when the screen runs no remedies (the
/// buttons are then not drawn); [onOpenSession] opens the session the verdict is about.
void mcOpenVerdictWhy(
  BuildContext context, {
  required McEffort effort,
  required McVerdict verdict,
  void Function(McVerdict verdict, McVerdictAction action)? onRemedy,
  void Function(String sessionId)? onOpenSession,
  DateTime? now,
}) {
  McEffortSession? session;
  for (final s in effort.sessions) {
    if (verdict.sessionId != null && s.id == verdict.sessionId) session = s;
  }
  mcOpenSheet(
    context,
    (_) => McVerdictSheet(effortName: effort.name, verdict: verdict, session: session, onRemedy: onRemedy, onOpenSession: onOpenSession, now: now),
  );
}

class McVerdictSheet extends StatelessWidget {
  const McVerdictSheet({super.key, required this.effortName, required this.verdict, this.session, this.onRemedy, this.onOpenSession, this.now});

  final String effortName;
  final McVerdict verdict;

  /// The session the verdict is about, as the effort lists it (its status, its wait); null for a verdict
  /// that names none.
  final McEffortSession? session;
  final void Function(McVerdict verdict, McVerdictAction action)? onRemedy;
  final void Function(String sessionId)? onOpenSession;

  /// Injectable for tests: the clock ages are read against.
  final DateTime? now;

  /// Closes the sheet, then runs [then]: the remedy and the session open over what was under it.
  void _leaveTo(BuildContext context, VoidCallback then) {
    Navigator.of(context).pop();
    then();
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final v = verdict;
    final at = v.at;
    final since = at == null ? null : mcAge(((now ?? DateTime.now()).difference(at)).abs());
    final color = workStatusOfBadge(v.kind).color;
    final s = session;
    final where = s == null
        ? null
        : [
            ?s.server,
            if (s.closed) 'closed' else ?s.status,
            if (s.wait != null) 'waits on ${s.wait!.on}${s.wait!.what == null || s.wait!.what!.isEmpty ? '' : ': ${s.wait!.what}'}',
          ].join(' · ');
    final remedies = onRemedy == null ? const <McVerdictAction>[] : v.runnable;
    final canOpen = v.sessionId != null && onOpenSession != null && !(s?.closed ?? false);
    return Scaffold(
      key: const ValueKey('mc-verdict-sheet'),
      appBar: AppBar(
        automaticallyImplyLeading: false,
        title: Text(effortName, maxLines: 2, overflow: TextOverflow.ellipsis),
        actions: [
          IconButton(
            key: const ValueKey('mc-verdict-close'),
            tooltip: 'Close',
            icon: const Icon(Icons.close),
            onPressed: () => Navigator.of(context).pop(),
          ),
        ],
      ),
      body: SelectionArea(
        child: ListView(
          padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
          children: [
            Wrap(
              spacing: 6,
              runSpacing: 4,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                McTag(v.kind, color: color),
                if (v.rule != null) McTag('Rule ${v.rule}', muted: true),
                if (since != null) Text(since == 'just now' ? 'since just now' : 'since $since ago', style: muted),
              ],
            ),
            const SizedBox(height: 12),
            McSheetSection(
              title: 'What the supervisor read',
              child: Text(
                v.text == null || v.text!.isEmpty ? 'It reads nothing it can say in words.' : v.text!,
                key: const ValueKey('mc-verdict-text'),
                style: theme.textTheme.titleSmall,
              ),
            ),
            if (s != null)
              McSheetSection(
                title: 'The session',
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(s.label, style: theme.textTheme.bodyMedium?.copyWith(fontWeight: FontWeight.w600)),
                    if (where != null && where.isNotEmpty) Text(where, key: const ValueKey('mc-verdict-where'), style: muted),
                  ],
                ),
              ),
            if (remedies.isNotEmpty)
              McSheetSection(
                title: 'What you can do',
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    for (final a in remedies)
                      Padding(
                        padding: const EdgeInsets.only(bottom: 10),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            FilledButton.tonal(
                              key: ValueKey('mc-verdict-remedy-${a.verb}'),
                              onPressed: () => _leaveTo(context, () => onRemedy!(v, a)),
                              child: Text(a.label),
                            ),
                            if (a.consequence != null)
                              Padding(
                                padding: const EdgeInsets.only(top: 4),
                                child: Text(a.consequence!, style: muted),
                              ),
                          ],
                        ),
                      ),
                  ],
                ),
              ),
          ],
        ),
      ),
      bottomNavigationBar: canOpen
          ? SafeArea(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 8, 16, 8),
                // A Wrap, not an Align: an Align would fill the bottom bar's whole height and leave the body none.
                child: Wrap(
                  alignment: WrapAlignment.end,
                  children: [
                    OutlinedButton.icon(
                      key: const ValueKey('mc-verdict-open'),
                      onPressed: () => _leaveTo(context, () => onOpenSession!(v.sessionId!)),
                      icon: const Icon(Icons.open_in_new, size: 18),
                      label: const Text('Open session'),
                    ),
                  ],
                ),
              ),
            )
          : null,
    );
  }
}

/// Opens every work item of [effort]; a tap on one closes the sheet and opens that item's page.
Future<void> mcOpenItemsSheet(BuildContext context, {required McEffort effort, required void Function(String subjectKey) onOpenItem}) {
  // showAppBottomSheet (#285): the one owner of a bottom sheet, so its buttons never sit under the nav bar.
  return showAppBottomSheet<void>(
    context: context,
    isScrollControlled: true,
    builder: (sheet) {
      final theme = Theme.of(sheet);
      final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
      return ConstrainedBox(
        key: const ValueKey('mc-items-sheet'),
        constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(sheet).height * 0.7),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Padding(
              padding: const EdgeInsets.fromLTRB(16, 14, 16, 6),
              child: Text('Items (${effort.items.length})', style: theme.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600)),
            ),
            Flexible(
              child: ListView(
                shrinkWrap: true,
                children: [
                  for (final i in effort.items)
                    ListTile(
                      key: ValueKey('mc-items-sheet-item-${i.key}'),
                      dense: true,
                      title: Text('${i.refLabel}${i.title == null ? '' : '  ${i.title}'}', maxLines: 2, overflow: TextOverflow.ellipsis),
                      subtitle: Text([?i.stateLabel, if (i.waitsOn != null) 'waits on ${i.waitsOn}'].join(' · '), style: muted),
                      trailing: const Icon(Icons.chevron_right),
                      onTap: () {
                        Navigator.of(sheet).pop();
                        onOpenItem(i.key);
                      },
                    ),
                ],
              ),
            ),
          ],
        ),
      );
    },
  );
}
