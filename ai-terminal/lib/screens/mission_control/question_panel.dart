// #510 - a question card, read before it is answered: three levels of context, a follow-up
// about any option (answered by the Analyst, under that option), options the Analyst
// suggests, and the options compared side by side.
//
// Every word here comes from the server ([McQuestionDesk]); the panel decides nothing. Only
// "Send as answer" on a suggestion reaches the waiting session, through [McPickSender] (the
// existing answer paths), after the person confirms. The card's own options are answered in
// the answer sheet (#531): "Answer" opens it, in Mission Control. The box to ask the Analyst
// about the whole question is always here; [McQuestionPanel.askFirst] opens it ready (the
// card's "Ask about this").

import 'package:flutter/material.dart';

import '../../api/mc_ask_models.dart';
import '../../api/mc_models.dart';
import '../../services/mc_analyst.dart';
import '../../services/mc_card_life.dart';
import '../../services/mc_feed.dart' show McFeed;
import '../../services/mc_question_desk.dart';
import '../../theme/app_theme.dart';
import 'answer_sheet.dart' show McAnswerPort;
import 'card_context_sheet.dart' show McCardContextPort;

/// What a question card needs to open its panel; placed by Mission Control's home above
/// every screen that shows an [McCard] (Now, a subject). Absent: no panel is offered.
class McQuestionScope extends InheritedWidget {
  const McQuestionScope(
      {super.key,
      required this.analyst,
      required this.onSend,
      required this.onAnswer,
      this.answerPort,
      this.contextPort,
      this.lives,
      this.feed,
      required super.child});

  final McAnalyst analyst;

  /// #541 - what a card may do to answer where it is: [McAnswerPort.send] answers an ask or a
  /// decision (an option's text, or the person's words), [McAnswerPort.pendingQuestion] and
  /// [McAnswerPort.answerQuestion] a simple AskUserQuestion. The same port as the answer sheet's.
  /// Null: the cards only explain.
  final McAnswerPort? answerPort;

  /// #571 - what a card's full-context sheet reads and may do; tapping a card opens that sheet.
  /// Null: a tap keeps what it did before the sheet (a card that expands folds, others do nothing).
  final McCardContextPort? contextPort;

  /// #718 - THE card lifecycle ([McFeed.lives]): every card below draws its fold and return from it.
  /// Null: each card keeps one of its own (a test, a screen with no feed).
  final McCardLives? lives;

  /// #792 - the feed Mission Control polls, so a session screen opened from it can show its own cards
  /// ([McSessionCardsChip]). Null: a session opened elsewhere has no cards to show.
  final McFeed? feed;

  /// Sends the person's final pick as the card's answer ([shown]: the ask the panel showed, which
  /// must still be the one asked); true when it went out.
  final Future<bool> Function(McCard card, String text, McQuestionAsk? shown) onSend;

  /// Opens the card's answer sheet (#531), where it is answered.
  final void Function(McCard card) onAnswer;

  static McQuestionScope? maybeOf(BuildContext context) => context.dependOnInheritedWidgetOfExactType<McQuestionScope>();

  /// #513 - this scope again, over [child]: for a page pushed on a navigator above Mission Control's own
  /// tree (a mission's page), whose cards would otherwise find no scope and lose the in-place answer, the
  /// context sheet and the one card lifecycle.
  McQuestionScope carry(Widget child) => McQuestionScope(
      analyst: analyst, onSend: onSend, onAnswer: onAnswer, answerPort: answerPort, contextPort: contextPort, lives: lives, feed: feed, child: child);

  /// Opens [card]'s panel as a page over the current one; [askFirst] opens it with the box
  /// for a question about the whole card ready (#531's "Ask about this").
  void open(BuildContext context, McCard card, {bool askFirst = false}) =>
      openPanel(context, card: card, analyst: analyst, onSend: onSend, onAnswer: onAnswer, askFirst: askFirst);

  /// The same page, for a caller that is not under a scope (the answer sheet's own route sits
  /// above Mission Control's). A null [onAnswer] leaves "Answer" out of the panel: the person
  /// is already answering.
  static void openPanel(
    BuildContext context, {
    required McCard card,
    required McAnalyst analyst,
    required Future<bool> Function(McCard card, String text, McQuestionAsk? shown) onSend,
    void Function(McCard card)? onAnswer,
    bool askFirst = false,
  }) {
    Navigator.of(context).push(MaterialPageRoute<void>(
      builder: (_) => McQuestionPanel(
          card: card, analyst: analyst, onSend: onSend, onAnswer: onAnswer == null ? null : () => onAnswer(card), askFirst: askFirst),
    ));
  }

  @override
  bool updateShouldNotify(McQuestionScope old) => old.analyst != analyst || old.onSend != onSend || old.onAnswer != onAnswer || old.answerPort != answerPort || old.contextPort != contextPort || old.lives != lives || old.feed != feed;
}

class McQuestionPanel extends StatefulWidget {
  const McQuestionPanel({super.key, required this.card, required this.analyst, required this.onSend, this.onAnswer, this.desk, this.askFirst = false});

  final McCard card;
  final McAnalyst analyst;
  final Future<bool> Function(McCard card, String text, McQuestionAsk? shown) onSend;
  final VoidCallback? onAnswer;

  /// Opens with the box for a question about the whole card open and focused (#531).
  final bool askFirst;

  /// Injectable for tests.
  final McQuestionDesk? desk;

  @override
  State<McQuestionPanel> createState() => _McQuestionPanelState();
}

class _McQuestionPanelState extends State<McQuestionPanel> {
  late final McQuestionDesk _desk = widget.desk ?? McQuestionDesk(analyst: widget.analyst, cardId: widget.card.id);

  /// The option whose follow-up box is open (-1: none; null key: the whole question).
  int? _asking = -1;
  final TextEditingController _followup = TextEditingController();
  bool _compare = false;
  bool _sending = false;

  @override
  void initState() {
    super.initState();
    if (widget.askFirst) _asking = null;
    _desk.show('ask');
  }

  @override
  void dispose() {
    if (widget.desk == null) _desk.dispose();
    _followup.dispose();
    super.dispose();
  }

  Future<void> _send(McSuggestion s) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: const Text('Send this answer?'),
        content: Text('"${s.label}" goes to ${widget.card.sessionName ?? 'the session'} as your answer.'),
        actions: [
          TextButton(onPressed: () => Navigator.of(ctx).pop(false), child: const Text('Cancel')),
          FilledButton(key: const ValueKey('mcq-send-confirm'), onPressed: () => Navigator.of(ctx).pop(true), child: const Text('Send')),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    setState(() => _sending = true);
    var sent = false;
    try {
      sent = await widget.onSend(widget.card, s.label, _desk.ask);
    } finally {
      if (mounted) setState(() => _sending = false);
    }
    if (sent && mounted) Navigator.of(context).pop();
  }

  void _ask(int? option) {
    final q = _followup.text;
    // One follow-up at a time: while one runs, the words stay in the box.
    if (q.trim().isEmpty || _desk.followupBusy) return;
    _followup.clear();
    _desk.followup(option, q);
  }

  @override
  Widget build(BuildContext context) {
    final c = widget.card;
    final heading = [?c.ref, ?c.title].join('  ');
    return Scaffold(
      appBar: AppBar(
        title: Text(heading.isEmpty ? (c.sessionName ?? 'Question') : heading, overflow: TextOverflow.ellipsis),
        actions: [
          if (widget.onAnswer != null && c.answerable)
            TextButton.icon(
              key: const ValueKey('mcq-answer'),
              onPressed: () {
                Navigator.of(context).pop();
                widget.onAnswer!();
              },
              icon: const Icon(Icons.reply),
              label: const Text('Answer'),
            ),
        ],
      ),
      body: ListenableBuilder(
        listenable: _desk,
        builder: (context, _) => ListView(
          key: const ValueKey('mcq-list'),
          padding: const EdgeInsets.fromLTRB(12, 8, 12, 32),
          children: [
            _levels(),
            const SizedBox(height: 8),
            ..._contextView(),
            const Divider(height: 24),
            ..._optionsView(),
            const Divider(height: 24),
            ..._suggestView(),
          ],
        ),
      ),
    );
  }

  Widget _levels() => SegmentedButton<String>(
        key: const ValueKey('mcq-levels'),
        segments: [for (final (id, label) in kMcContextLevels) ButtonSegment(value: id, label: Text(label, key: ValueKey('mcq-level-$id')))],
        selected: {_desk.level},
        onSelectionChanged: (s) => _desk.show(s.first),
      );

  List<Widget> _contextView() {
    final theme = Theme.of(context);
    final ctx = _desk.context;
    if (_desk.loading && ctx == null) return const [Center(child: Padding(padding: EdgeInsets.all(16), child: CircularProgressIndicator()))];
    if (_desk.contextError != null) {
      return [Text(_desk.contextError!, key: const ValueKey('mcq-context-error'), style: TextStyle(color: theme.colorScheme.error))];
    }
    if (ctx == null) return const [];
    return [
      for (final s in ctx.sections)
        Padding(
          padding: const EdgeInsets.only(bottom: 10),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text(s.title, style: theme.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600)),
            const SizedBox(height: 2),
            SelectableText(s.body, key: ValueKey('mcq-section-${s.title}')),
          ]),
        ),
    ];
  }

  List<Widget> _optionsView() {
    final theme = Theme.of(context);
    final ask = _desk.ask;
    if (ask == null) return const [];
    final options = ask.options;
    return [
      // #531: a question about the whole card, always one tap away (answered by the Analyst;
      // the session never sees it).
      _followupBlock(null, 'Ask about this question'),
      const SizedBox(height: 8),
      Row(children: [
        Expanded(child: Text('Options', style: theme.textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w600))),
        if (options.length > 1)
          TextButton.icon(
            key: const ValueKey('mcq-compare'),
            onPressed: () => setState(() => _compare = !_compare),
            icon: Icon(_compare ? Icons.view_agenda_outlined : Icons.compare_arrows),
            label: Text(_compare ? 'List' : 'Compare'),
          ),
      ]),
      if (options.isEmpty)
        Text('No options: the session waits for your words.', style: theme.textTheme.bodySmall)
      else if (_compare)
        _compareTable(options)
      else
        for (final o in options) _optionTile(o),
    ];
  }

  Widget _optionTile(McAskOption o) {
    final theme = Theme.of(context);
    return Card(
      key: ValueKey('mcq-option-${o.index}'),
      margin: const EdgeInsets.only(bottom: 8),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 8, 8, 4),
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Row(children: [
            if (o.recommended) const Padding(padding: EdgeInsets.only(right: 4), child: Icon(Icons.star, size: 16, color: AppColors.favorite)),
            Expanded(child: Text('${o.index + 1}. ${o.label}', style: theme.textTheme.bodyLarge?.copyWith(fontWeight: FontWeight.w600))),
          ]),
          if (o.detail != null) Text(o.detail!, style: theme.textTheme.bodySmall),
          _followupBlock(o.index, 'Ask about this option'),
        ]),
      ),
    );
  }

  /// The follow-ups about [option] and, when open, the box to ask one.
  Widget _followupBlock(int? option, String label) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final keyPart = option?.toString() ?? 'all';
    final open = _asking == option;
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      for (final f in _desk.followupsFor(option))
        Padding(
          padding: const EdgeInsets.only(top: 6),
          child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Text('You: ${f.question}', style: muted),
            if (f.pending)
              const Padding(padding: EdgeInsets.all(4), child: SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2)))
            else if (f.error != null)
              Text(f.error!, style: TextStyle(color: theme.colorScheme.error))
            else
              SelectableText(f.answer!.answer, key: ValueKey('mcq-followup-answer-$keyPart')),
          ]),
        ),
      if (open)
        Row(children: [
          Expanded(
            child: TextField(
              key: ValueKey('mcq-followup-field-$keyPart'),
              controller: _followup,
              autofocus: true,
              maxLength: 2000,
              decoration: const InputDecoration(hintText: 'Your question - the session does not see it', counterText: ''),
              onSubmitted: (_) => _ask(option),
            ),
          ),
          IconButton(
            key: ValueKey('mcq-followup-send-$keyPart'),
            tooltip: 'Ask the Analyst',
            onPressed: _desk.followupBusy ? null : () => _ask(option),
            icon: const Icon(Icons.send),
          ),
        ])
      else
        TextButton(
          key: ValueKey('mcq-followup-open-$keyPart'),
          onPressed: () => setState(() {
            _asking = option;
            _followup.clear();
          }),
          child: Text(label),
        ),
    ]);
  }

  /// The options side by side: what each does, and the newest follow-up answer about it.
  Widget _compareTable(List<McAskOption> options) {
    final theme = Theme.of(context);
    final suggested = _desk.suggestions?.options ?? const <McSuggestion>[];
    TableRow row(List<String> cells, {bool head = false}) => TableRow(
          decoration: head ? BoxDecoration(color: theme.colorScheme.surfaceContainerHighest) : null,
          children: [
            for (final t in cells)
              Padding(
                padding: const EdgeInsets.all(6),
                child: Text(t, style: head ? theme.textTheme.labelLarge : theme.textTheme.bodySmall),
              ),
          ],
        );
    String lastAnswer(int i) {
      final done = _desk.followupsFor(i).where((f) => f.answer != null).toList();
      return done.isEmpty ? '-' : done.last.answer!.answer;
    }

    return SingleChildScrollView(
      key: const ValueKey('mcq-compare-table'),
      scrollDirection: Axis.horizontal,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minWidth: 560, maxWidth: 900),
        child: Table(
          border: TableBorder.all(color: AppColors.outline.withValues(alpha: 0.5)),
          columnWidths: const {0: FlexColumnWidth(2), 1: FlexColumnWidth(3), 2: FlexColumnWidth(3)},
          children: [
            row(['Option', 'What it does', 'What the Analyst said'], head: true),
            for (final o in options) row(['${o.index + 1}. ${o.label}${o.recommended ? ' (recommended)' : ''}', o.detail ?? 'not said', lastAnswer(o.index)]),
            for (final s in suggested) row(['Suggested: ${s.label}', s.consequence ?? 'not said', '-']),
          ],
        ),
      ),
    );
  }

  List<Widget> _suggestView() {
    final theme = Theme.of(context);
    final ask = _desk.ask;
    final sug = _desk.suggestions;
    final canSend = (sug?.canSend ?? ask?.canSuggest ?? false) && widget.card.kind != 'permission';
    return [
      Row(children: [
        Expanded(child: Text('More options', style: theme.textTheme.titleMedium?.copyWith(fontWeight: FontWeight.w600))),
        TextButton.icon(
          key: const ValueKey('mcq-suggest'),
          onPressed: _desk.suggesting ? null : _desk.suggest,
          icon: _desk.suggesting
              ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
              : const Icon(Icons.lightbulb_outline),
          label: Text(sug == null ? 'Suggest more options' : 'Suggest again'),
        ),
      ]),
      if (_desk.suggestError != null) Text(_desk.suggestError!, key: const ValueKey('mcq-suggest-error'), style: TextStyle(color: theme.colorScheme.error)),
      if (sug != null && !canSend)
        Text('This question takes only its own options here: open it to answer.', key: const ValueKey('mcq-cannot-send'), style: theme.textTheme.bodySmall),
      for (final (i, s) in (sug?.options ?? const <McSuggestion>[]).indexed)
        Card(
          key: ValueKey('mcq-suggestion-$i'),
          margin: const EdgeInsets.only(bottom: 8),
          child: ListTile(
            title: Text(s.label),
            subtitle: s.consequence == null ? null : Text(s.consequence!),
            trailing: canSend
                ? FilledButton.tonal(
                    key: ValueKey('mcq-send-$i'),
                    onPressed: _sending ? null : () => _send(s),
                    child: const Text('Send as answer'),
                  )
                : null,
          ),
        ),
    ];
  }
}
