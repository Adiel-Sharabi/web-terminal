// #729 - a supervisor recommendation card or escalated case on Now ([mcWaitCard] draws it). What it says and
// does is the server's (lib/supervisor-cases.js cardView, caseOwnerView; [McCard.proposal] / [McCard.supCase]);
// this only shows it and sends the person's word to the supervisor's routes. Its fold and return are the one
// card lifecycle's (#718, [McFeed.lives]): Approve, Dismiss and Nothing needed can be taken back for a moment,
// a refusal opens the card again and says the server's reason, and a card the server stops listing is "no
// longer asked". The server offers no way to end a Later here, so that row only says what was done.

import 'dart:async';

import 'package:flutter/material.dart';

import '../../api/api_client.dart';
import '../../api/mc_models.dart';
import '../../api/models.dart' show BriefItem;
import '../../api/supervisor_models.dart';
import '../../services/mc_card_life.dart';
import '../../services/mc_feed.dart';
import '../../services/mc_hold.dart';
import '../../theme/app_theme.dart';
import '../../util/supervisor_cards.dart';
import '../../widgets/brief_item_row.dart';
import '../../widgets/directional_text.dart';
import '../../widgets/timed_snack_bar.dart';
import 'now_view.dart';

/// What the folded raw text of a proposal is, by what Approve does with it.
String mcSupervisorDetailsLabel(SupervisorCard c) => switch (c.cls) {
      'spawn' => 'The note the new session starts from',
      'close' => 'The supervisor\'s words',
      _ => 'The message it would type',
    };

/// #763 - how long a request can still be approved ("Expires in 42 min"), "Expired" once it cannot; null when unsaid.
String? mcExpiry(DateTime? at, {DateTime? now}) {
  if (at == null) return null;
  final left = at.difference(now ?? DateTime.now());
  if (left <= Duration.zero) return 'Expired';
  return left.inMinutes < 1 ? 'Expires in under a minute' : 'Expires in ${mcAge(left)}';
}

/// #763 - the start of a request's long detail (a task can be thousands of characters of instructions), for a card that
/// opens the rest on a tap; null when [text] is short enough to show whole.
String? mcFactStart(String text) {
  final lines = text.split('\n');
  if (text.length <= 500 && lines.length <= 10) return null;
  return '${String.fromCharCodes(lines.take(6).join('\n').runes.take(280)).trimRight()}...';
}

class McSupervisorCard extends StatefulWidget {
  const McSupervisorCard({
    super.key,
    required this.card,
    required this.feed,
    this.onOpenSession,
    this.state = McHeldState.live,
    this.now,
  });

  final McCard card;
  final McFeed feed;
  final VoidCallback? onOpenSession;
  final McHeldState state;

  /// Injectable for tests: the clock ages are read against.
  final DateTime? now;

  @override
  State<McSupervisorCard> createState() => _McSupervisorCardState();
}

class _McSupervisorCardState extends State<McSupervisorCard> {
  final TextEditingController _reply = TextEditingController();

  /// The long details of a request that are open, by label.
  final Set<String> _openFacts = {};

  McCardLives get _lives => widget.feed.lives;

  McCardLife? get _life => _lives.of(widget.card.id);

  bool get _gone => widget.state == McHeldState.gone;

  /// Why the card is back: the lifecycle's reason, else the server's last refusal (#763).
  String? get _back => _life?.returned == true ? _life!.reason : widget.feed.supervisorRefused[widget.card.id];

  String get _name => widget.card.sessionName ?? 'the session';

  @override
  void initState() {
    super.initState();
    _lives.addListener(_changed);
  }

  @override
  void didUpdateWidget(McSupervisorCard old) {
    super.didUpdateWidget(old);
    if (identical(old.feed.lives, _lives)) return;
    old.feed.lives.removeListener(_changed);
    _lives.addListener(_changed);
  }

  @override
  void dispose() {
    _lives.removeListener(_changed);
    _reply.dispose();
    super.dispose();
  }

  void _changed() {
    if (mounted) setState(() {});
  }

  void _say(String text) {
    if (mounted) showTimedSnackBar(context, text);
  }

  /// One answer to the server; false (with the server's plain words said, after [failed]) when refused.
  Future<bool> _send(String failed, Future<void> Function() ask) async {
    widget.feed.supervisorRefused.remove(widget.card.id);
    try {
      await ask();
      if (widget.feed.supervisorUnconfirmed.contains(widget.card.id)) {
        _say('Not confirmed: no answer came back, so it may not have arrived. Check the session.');
      }
      return true;
    } on ApiException catch (e) {
      widget.feed.supervisorRefused[widget.card.id] = '$failed: ${e.message}';
      _say('$failed: ${e.message}');
    } catch (e) {
      _say('$failed: $e');
    }
    return false;
  }

  /// A one-tap answer: folds into "Answering: [shown]" and can be taken back for a moment.
  void _pick(String shown, String failed, Future<void> Function() ask) =>
      _lives.pick(widget.card, shown, () => _send(failed, ask), say: _say);

  /// Typed words: sent at once.
  Future<bool> _deliver(String shown, String failed, Future<void> Function() ask) =>
      _lives.deliver(widget.card, shown, () => _send(failed, ask), say: _say);

  Future<void> _later(int hours, Future<void> Function() ask) async {
    try {
      await _lives.later(widget.card, hours, ask);
    } on ApiException catch (e) {
      _say('Not put off: ${e.message}');
    } catch (e) {
      _say('Not put off: $e');
    }
  }

  /// Asks for the person's words with [dialog] and sends them with [send]. They are kept until the server
  /// takes them: a refusal (a busy session, too long) offers the same words again.
  Future<void> _typed(String what, McTextDialog Function(({String text, bool checked})? kept) dialog,
      Future<bool> Function(({String text, bool checked}) words) send) async {
    final drafts = widget.feed.supervisorDrafts;
    final key = '$what:${widget.card.id}';
    final words = await showDialog<({String text, bool checked})>(context: context, builder: (_) => dialog(drafts[key]));
    if (words == null) return;
    drafts[key] = words;
    if (!mounted) return;
    if (await send(words)) drafts.remove(key);
  }

  /// Edit, then send: the person's own words typed into the card's session instead of the supervisor's.
  Future<void> _editAndSend(SupervisorCard c) => _typed(
        'edit',
        (kept) => McTextDialog(
          title: c.types ? 'Edit, then send' : 'Write to $_name',
          explain: 'Typed into "$_name" as you write it here, instead of ${c.request == null ? 'what the supervisor proposed' : 'what was asked'}. It is refused if the session is busy or has unsent text in its box.',
          action: 'Send to $_name',
          initial: kept?.text ?? (c.types ? c.text : ''),
          hint: 'Your message to $_name',
        ),
        (words) => _deliver('Sent to $_name', 'Not sent', () => widget.feed.decideSupervisorCard(widget.card, decision: 'send', text: words.text)),
      );

  /// A note that redirects the supervisor, or "do not ask me about cards like this again".
  Future<void> _tellAboutCard() => _typed(
        'tell',
        (kept) => McTextDialog(
          title: 'Tell the supervisor',
          explain: 'Your note goes to the supervisor, which acts on this case again with it. Nothing is typed into the session itself.',
          action: 'Tell the supervisor',
          hint: 'For example: that merge is mine, leave it',
          initial: kept?.text ?? '',
          checkLabel: "Don't ask me about cards like this again",
          initialChecked: kept?.checked ?? false,
          allowEmptyWhenChecked: true,
        ),
        (words) => _deliver('Told the supervisor', 'Not told',
            () => widget.feed.decideSupervisorCard(widget.card, decision: 'tell', note: words.text.isEmpty ? null : words.text, dontAsk: words.checked)),
      );

  /// A note about a case: it is the supervisor's again.
  Future<void> _tellAboutCase() => _typed(
        'tell',
        (kept) => McTextDialog(
          title: 'Tell the supervisor',
          explain: 'Your note goes to the supervisor, and the case is its to act on again. Nothing is typed into the session itself.',
          action: 'Tell the supervisor',
          hint: 'For example: CI is green now, let it carry on',
          initial: kept?.text ?? '',
        ),
        (words) => _deliver('Told the supervisor', 'Not told', () => widget.feed.decideSupervisorCase(widget.card, action: 'tell', note: words.text)),
      );

  Future<void> _writeToCase() async {
    final words = _reply.text.trim();
    if (words.isEmpty) return;
    final ok = await _deliver('Sent to $_name', 'Not sent', () => widget.feed.decideSupervisorCase(widget.card, action: 'write', text: words));
    if (ok && mounted) _reply.clear();
  }

  /// A tap on a folded row (the Every Fold Opens Rule): what was asked, and what was done about it.
  void _openRecord(String done) {
    showDialog<void>(
      context: context,
      builder: (dialog) => AlertDialog(
        key: const ValueKey('sup-record'),
        title: Text(widget.card.title ?? 'The supervisor'),
        content: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            if (widget.card.what != null) DirectionalText(widget.card.what!),
            const SizedBox(height: 8),
            Text(done, style: Theme.of(dialog).textTheme.bodySmall),
          ]),
        ),
        actions: [TextButton(onPressed: () => Navigator.of(dialog).pop(), child: const Text('Close'))],
      ),
    );
  }

  Widget? _foldedRow(BuildContext context) {
    final life = _life;
    if (life == null) return null;
    final w = life.shown ?? '';
    final c = widget.card;
    // #763 - approved, and the server says how it goes from there: its own words, never a folded "Answered".
    if (life.state == McLife.answered && c.proposal?.request?.closing == true) return null;
    switch (life.state) {
      case McLife.answered:
        return mcFoldedRow(context, c,
            icon: Icons.check_circle_outline,
            label: '${w.isEmpty ? 'Answered' : 'Answered: $w'}${widget.feed.supervisorUnconfirmed.contains(c.id) ? ' (not confirmed)' : ''}',
            labelKey: const ValueKey('mc-card-answered'),
            onTap: () => _openRecord('You answered: $w'));
      case McLife.answering:
        return mcFoldedRow(context, c,
            icon: Icons.schedule_send_outlined,
            label: 'Answering: $w',
            labelKey: const ValueKey('mc-card-answering'),
            trailing: TextButton(
              key: const ValueKey('mc-card-undo'),
              onPressed: () => _lives.undo(c, life.pick),
              child: const Text('Take it back'),
            ));
      case McLife.sending:
        return mcFoldedRow(context, c,
            icon: Icons.schedule_send_outlined, label: 'Sending: $w', labelKey: const ValueKey('mc-card-answering'));
      case McLife.later:
        final said = life.hours == 1 ? 'Later: hidden for an hour' : 'Later: hidden for ${life.hours} hours';
        return mcFoldedRow(context, c,
            icon: Icons.snooze,
            label: said,
            labelKey: const ValueKey('mc-card-put-off'),
            onTap: () => _openRecord('$said; it comes back by itself if it still applies.'));
      case McLife.open:
      case McLife.todo:
      case McLife.donePending:
        return null;
    }
  }

  @override
  Widget build(BuildContext context) {
    final row = _foldedRow(context);
    final busy = _life?.state == McLife.answering || _life?.state == McLife.sending;
    return McFold(
      folded: row != null,
      row: row ?? const SizedBox.shrink(),
      face: Opacity(key: const ValueKey('mc-card-dim'), opacity: _gone && !busy ? 0.5 : 1, child: _face(context)),
    );
  }

  /// One detail of a request: whole, or its start with a button that opens the rest in place, above Approve.
  Widget _factValue(({String label, String value}) f, TextStyle? style) {
    final start = mcFactStart(f.value);
    if (start == null) return DirectionalText(f.value, style: style);
    final open = _openFacts.contains(f.label);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
      DirectionalText(open ? f.value : start, key: ValueKey('req-fact-${f.label}'), style: style),
      TextButton(
        key: ValueKey('req-fact-more-${f.label}'),
        style: TextButton.styleFrom(padding: EdgeInsets.zero),
        onPressed: () => setState(() => open ? _openFacts.remove(f.label) : _openFacts.add(f.label)),
        child: Text(open ? 'Show less' : 'Read all of it (${f.value.length} characters)'),
      ),
    ]);
  }

  /// #763 - a request that waits for the person's Approve: framed and tagged as what it is, never as the
  /// supervisor's proposal; who asks for what, on which machine and project, and until when, all in view.
  Widget _requestFace(BuildContext context, SupervisorCard c, OwnerRequest r) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final returned = _back;
    final heldTag = mcHeldTag(widget.state, widget.card);
    final takes = r.decisions.contains;
    return Card(
      key: ValueKey('sup-card-${widget.card.id}'),
      margin: EdgeInsets.zero,
      color: AppColors.cautionContainer,
      shape: RoundedRectangleBorder(
        side: const BorderSide(color: AppColors.caution, width: 2),
        borderRadius: BorderRadius.circular(AppShape.medium),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(14, 12, 14, 10),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            Icon(r.closing ? Icons.hourglass_top : Icons.front_hand_outlined, size: 18, color: AppColors.caution),
            const SizedBox(width: 6),
            Expanded(
              child: Wrap(spacing: 6, runSpacing: 4, children: [
                Text(r.closing ? 'Approved, closing' : r.stopped ? 'Not closed yet' : 'Waiting for your approval', style: theme.textTheme.labelLarge?.copyWith(color: AppColors.caution)),
                ?heldTag,
              ]),
            ),
            if (mcExpiry(widget.card.expiresAt, now: widget.now) case final left?)
              Text(left, key: const ValueKey('req-expiry'), style: theme.textTheme.bodySmall?.copyWith(color: AppColors.caution)),
          ]),
          // What the server says of a close it took comes before what this app remembers of the press.
          if ((r.closing ? returned ?? r.said : r.said ?? returned) case final words?)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: DirectionalText(words, key: const ValueKey('mc-card-status'), style: theme.textTheme.bodyMedium?.copyWith(color: AppColors.caution)),
            ),
          Padding(
            padding: const EdgeInsets.only(top: 8, bottom: 2),
            child: DirectionalText(r.title,
                key: const ValueKey('sup-title'), style: theme.textTheme.titleLarge?.copyWith(fontWeight: FontWeight.w600)),
          ),
          for (final f in r.facts)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
                SizedBox(width: 76, child: Text(f.label, style: muted)),
                Expanded(child: _factValue(f, theme.textTheme.bodyLarge)),
              ]),
            ),
          if (r.note.isNotEmpty) Padding(padding: const EdgeInsets.only(top: 8), child: DirectionalText(r.note, style: muted)),
          if ((c.why ?? '').isNotEmpty)
            Padding(padding: const EdgeInsets.only(top: 4), child: DirectionalText(c.why!, key: const ValueKey('sup-why'), style: muted)),
          const SizedBox(height: 10),
          Row(children: [
            if (takes('approve')) ...[
              Expanded(
                child: FilledButton(
                  key: const ValueKey('sup-approve'),
                  style: FilledButton.styleFrom(minimumSize: const Size.fromHeight(48)),
                  onPressed: _gone ? null : (r.anyway == null ? _approve : () => _closeAnyway(r.anyway!)),
                  child: Text(r.anyway != null ? 'Close anyway' : r.stopped ? 'Try again' : 'Approve'),
                ),
              ),
              const SizedBox(width: 10),
            ],
            Expanded(
              child: OutlinedButton(
                key: const ValueKey('sup-dismiss'),
                style: OutlinedButton.styleFrom(minimumSize: const Size.fromHeight(48)),
                onPressed: _gone ? null : (r.closing ? _keepOpen : _dismiss),
                child: Text(r.closing || r.stopped ? 'Keep it open' : 'Dismiss'),
              ),
            ),
          ]),
          Wrap(alignment: WrapAlignment.end, crossAxisAlignment: WrapCrossAlignment.center, spacing: 4, children: [
            if (takes('send'))
              TextButton(
                key: const ValueKey('sup-edit'),
                onPressed: _gone ? null : () => unawaited(_editAndSend(c)),
                child: const Text('Edit, then send'),
              ),
            ?_openButton,
            if (takes('later')) _laterCard(),
          ]),
        ]),
      ),
    );
  }

  Widget _face(BuildContext context) {
    final request = widget.card.proposal?.request;
    if (request != null) return _requestFace(context, widget.card.proposal!, request);
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final c = widget.card;
    final proposal = c.proposal;
    final supCase = c.supCase;
    final age = mcCardAge(c, now: widget.now);
    final returned = _back;
    final heldTag = mcHeldTag(widget.state, c);
    final why = proposal?.why ?? supCase?.whyYou;
    final session = [?c.sessionName, ?c.server].join(' · ');
    Widget words(String text, {Key? key, TextStyle? style}) => Padding(
          padding: const EdgeInsets.only(top: 6),
          child: DirectionalText(text, key: key, style: style ?? theme.textTheme.bodyMedium),
        );
    return Card(
      key: ValueKey('sup-card-${c.id}'),
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 10, 12, 6),
        child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Row(children: [
            Expanded(
              child: Wrap(spacing: 6, runSpacing: 4, children: [
                const McTag('supervisor', muted: true),
                ?heldTag,
              ]),
            ),
            if (age != null) Text(age, style: muted),
          ]),
          if (returned != null)
            Padding(
              padding: const EdgeInsets.only(top: 4),
              child: Text(returned, key: const ValueKey('mc-card-status'), style: theme.textTheme.bodySmall?.copyWith(color: AppColors.caution)),
            ),
          words(
            proposal != null ? supervisorProposalTitle(proposal) : supervisorCaseTitle(supCase!),
            key: const ValueKey('sup-title'),
            style: theme.textTheme.titleMedium,
          ),
          if (c.what != null) words(c.what!, key: const ValueKey('sup-what'), style: theme.textTheme.bodyLarge),
          if (supCase != null && supCase.ownerKind != 'question' && supCase.line.isNotEmpty && supCase.line != c.what)
            words('What it saw: ${supCase.line}', style: muted),
          if (why != null && why.isNotEmpty) words('Why you are asked: $why', key: const ValueKey('sup-why'), style: muted),
          if (proposal != null)
            for (final i in proposal.targetItems)
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: BriefItemRow(BriefItem(ref: i.ref ?? '', key: i.ref ?? '', title: i.title ?? '', state: i.state)),
              ),
          if ((proposal?.targetHeadline ?? '').isNotEmpty) words(proposal!.targetHeadline!, style: muted),
          if (proposal != null && proposal.does != null) _details(context, proposal),
          if (supCase != null && supCase.sessionId != null) _replyRow(context),
          if (session.isNotEmpty)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(session, key: const ValueKey('mc-card-session'), maxLines: 1, overflow: TextOverflow.ellipsis, style: muted),
            ),
          Wrap(
            alignment: WrapAlignment.end,
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: 4,
            children: proposal != null ? _proposalActions(proposal) : _caseActions(supCase!),
          ),
        ]),
      ),
    );
  }

  /// The raw line, folded until asked for: selectable, whole.
  Widget _details(BuildContext context, SupervisorCard c) {
    final theme = Theme.of(context);
    return Theme(
      // The tile draws no dividers of its own: the card's own edges frame it.
      data: theme.copyWith(dividerColor: Colors.transparent),
      child: ExpansionTile(
        key: const ValueKey('sup-details'),
        tilePadding: EdgeInsets.zero,
        childrenPadding: const EdgeInsets.only(bottom: 8),
        expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
        title: Text('Details: ${mcSupervisorDetailsLabel(c).toLowerCase()}', style: theme.textTheme.labelLarge),
        children: [SelectableText(c.text, style: theme.textTheme.bodyMedium)],
      ),
    );
  }

  Widget _replyRow(BuildContext context) => Padding(
        padding: const EdgeInsets.only(top: 8),
        child: Row(children: [
          Expanded(
            child: TextField(
              key: const ValueKey('sup-reply'),
              controller: _reply,
              enabled: !_gone,
              textInputAction: TextInputAction.send,
              onSubmitted: (_) => unawaited(_writeToCase()),
              decoration: InputDecoration(
                  isDense: true, border: const OutlineInputBorder(), hintText: 'Write to $_name (closes the case)'),
            ),
          ),
          IconButton(
            key: const ValueKey('sup-reply-send'),
            tooltip: 'Send to $_name',
            onPressed: _gone ? null : () => unawaited(_writeToCase()),
            icon: const Icon(Icons.send),
          ),
        ]),
      );

  Widget _laterMenu(void Function(int hours) onSelected) => PopupMenuButton<int>(
        key: const ValueKey('sup-later'),
        enabled: !_gone,
        tooltip: 'Later: hide it for a while; it comes back only if it still applies',
        onSelected: onSelected,
        itemBuilder: (_) => [
          for (final h in kMcLaterHours)
            PopupMenuItem(key: ValueKey('sup-later-$h'), value: h, child: Text(h == 1 ? 'In an hour' : 'In $h hours')),
        ],
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 14),
          child: Text('Later', style: TextStyle(color: _gone ? AppColors.onSurfaceVariant : AppColors.primary)),
        ),
      );

  Widget? get _openButton => widget.onOpenSession == null
      ? null
      : TextButton.icon(
          key: const ValueKey('mc-card-open'),
          onPressed: widget.onOpenSession,
          icon: const Icon(Icons.open_in_new, size: 18),
          label: const Text('Open session'),
        );

  void _approve() => _pick('Approved', 'Not approved', () => widget.feed.decideSupervisorCard(widget.card, decision: 'approve'));

  /// #763 - the close goes ahead although something is left: [read] is the reason the card showed.
  void _closeAnyway(int read) =>
      _pick('Close anyway', 'Not closed', () => widget.feed.decideSupervisorCard(widget.card, decision: 'approve', anyway: read));

  /// #763 - takes an approved close back while it is under way. Sent at once, past the fold: this card's Approve
  /// is already answered, and the session may close any moment.
  void _keepOpen() =>
      unawaited(_send('Not taken back', () => widget.feed.decideSupervisorCard(widget.card, decision: 'dismiss')));

  void _dismiss() => _pick('Dismissed', 'Not dismissed', () => widget.feed.decideSupervisorCard(widget.card, decision: 'dismiss'));

  Widget _laterCard() =>
      _laterMenu((h) => unawaited(_later(h, () => widget.feed.decideSupervisorCard(widget.card, decision: 'later', hours: h))));

  List<Widget> _proposalActions(SupervisorCard c) {
    final gone = _gone;
    return [
      FilledButton.tonal(key: const ValueKey('sup-approve'), onPressed: gone ? null : _approve, child: const Text('Approve')),
      TextButton(key: const ValueKey('sup-dismiss'), onPressed: gone ? null : _dismiss, child: const Text('Dismiss')),
      TextButton(
        key: const ValueKey('sup-edit'),
        onPressed: gone ? null : () => unawaited(_editAndSend(c)),
        child: Text(c.types ? 'Edit, then send' : 'Write to it'),
      ),
      ?_openButton,
      _laterCard(),
      PopupMenuButton<String>(
        key: const ValueKey('sup-more'),
        tooltip: 'More',
        icon: const Icon(Icons.more_vert),
        onSelected: (_) => unawaited(_tellAboutCard()),
        itemBuilder: (_) => [PopupMenuItem(key: const ValueKey('sup-tell'), value: 'tell', enabled: !gone, child: const Text('Tell the supervisor...'))],
      ),
    ];
  }

  List<Widget> _caseActions(SupervisorCase c) {
    final gone = _gone;
    return [
      FilledButton.tonal(
        key: const ValueKey('sup-resolve'),
        onPressed: gone
            ? null
            : () => _pick('Nothing needed', 'Not closed',
                () => widget.feed.decideSupervisorCase(widget.card, action: 'resolve', how: 'the owner: nothing needed')),
        child: const Text('Nothing needed'),
      ),
      ?_openButton,
      _laterMenu((h) => unawaited(_later(h, () => widget.feed.decideSupervisorCase(widget.card, action: 'later', hours: h)))),
      PopupMenuButton<String>(
        key: const ValueKey('sup-more'),
        tooltip: 'More',
        icon: const Icon(Icons.more_vert),
        onSelected: (_) => unawaited(_tellAboutCase()),
        itemBuilder: (_) => [PopupMenuItem(key: const ValueKey('sup-tell'), value: 'tell', enabled: !gone, child: const Text('Tell the supervisor...'))],
      ),
    ];
  }
}

/// The person's words for "Edit, then send" and "Tell the supervisor": one line (the gated prompt takes no
/// line breaks), with an optional checkbox. Pops `({String text, bool checked})`, or null on Cancel.
class McTextDialog extends StatefulWidget {
  const McTextDialog({
    super.key,
    required this.title,
    required this.explain,
    required this.action,
    this.initial = '',
    this.hint,
    this.checkLabel,
    this.initialChecked = false,
    this.allowEmptyWhenChecked = false,
  });
  final String title;

  /// One sentence on what happens when sent.
  final String explain;
  final String action;
  final String initial;
  final String? hint;

  /// A checkbox under the field, when set.
  final String? checkLabel;
  final bool initialChecked;

  /// Sending with an empty field is allowed once the box is ticked.
  final bool allowEmptyWhenChecked;

  @override
  State<McTextDialog> createState() => _McTextDialogState();
}

class _McTextDialogState extends State<McTextDialog> {
  late final TextEditingController _c = TextEditingController(text: widget.initial);
  late bool _checked = widget.initialChecked;

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  /// A line break is refused and explained, never rewritten behind the person's back.
  bool get _multiLine => _c.text.contains(RegExp(r'[\r\n]'));

  bool get _ready => !_multiLine && (_c.text.trim().isNotEmpty || (widget.allowEmptyWhenChecked && _checked));

  void _send() {
    if (!_ready) return;
    Navigator.of(context).pop((text: _c.text.trim(), checked: _checked));
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return AlertDialog(
      title: Text(widget.title),
      content: SizedBox(
        width: 520,
        child: SingleChildScrollView(
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Text(widget.explain, style: theme.textTheme.bodyMedium?.copyWith(color: AppColors.onSurfaceVariant)),
            const SizedBox(height: 12),
            TextField(
              key: const ValueKey('sup-dialog-text'),
              controller: _c,
              autofocus: true,
              minLines: 2,
              maxLines: 6,
              keyboardType: TextInputType.text,
              textInputAction: TextInputAction.send,
              onChanged: (_) => setState(() {}),
              onSubmitted: (_) => _send(),
              decoration: InputDecoration(
                hintText: widget.hint,
                border: const OutlineInputBorder(),
                errorText: _multiLine ? 'One line only: it is typed as a single prompt. Remove the line breaks.' : null,
              ),
            ),
            if (widget.checkLabel != null)
              CheckboxListTile(
                key: const ValueKey('sup-dialog-check'),
                value: _checked,
                contentPadding: EdgeInsets.zero,
                controlAffinity: ListTileControlAffinity.leading,
                title: Text(widget.checkLabel!),
                onChanged: (v) => setState(() => _checked = v ?? false),
              ),
          ]),
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.of(context).pop(), child: const Text('Cancel')),
        FilledButton(key: const ValueKey('sup-dialog-send'), onPressed: _ready ? _send : null, child: Text(widget.action)),
      ],
    );
  }
}
