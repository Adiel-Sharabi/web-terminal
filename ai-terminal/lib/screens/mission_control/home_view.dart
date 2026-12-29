// #589 / #662 - Mission Control's ONE home, "Now": a minimal view of the current work load.
//
// Top to bottom: a header (Now, and how many cards wait on the person, rows run, rows are stuck); every
// card that waits on the person, flat, in the server's `order` (owed ones first), each answered in place
// with its options and reply box showing; the work in progress, ONE row per live work item (`now.rows`:
// its doing line, its session, its pill); and everything else folded into one line (finished, waiting
// for test, not started, stranded, closed sessions; opened: machines, the work nobody runs, closed
// sessions).
//
// It renders `GET /api/mc/home` (read by [McFeed] beside Now and the efforts) and re-derives nothing:
// the order of the person's debts, the rows, their pills and the counts are the server's
// (`lib/mc-home.js` nowOf / pillOf, `lib/mc-efforts.js`). What is its own: the pill's label and colour,
// what is folded, and the search (a client-side cut of the same answer, [McHome.filtered]).
// #649 - what it draws is HELD ([McHold]): while a card is on screen no card leaves and nothing moves;
// the latest answer shows on Refresh, a pull, the "N new" pill or a notification tap.
// #961 - the first read after opening is held too, and what stands above the cards (the notices, a card
// scrolled past) changes height without moving them ([SteadySliver]).
// A card is the same card every Mission Control screen shows ([mcWaitCard], here `roomy`), and a row
// opens its work item's page, or its mission's ([McEffortScreen]) when it holds no item.
// With no home to draw (an authority without it, or not read) it says why - see [McFeed.home].
// #513 - Missions is a grouping of In progress, not a tab: "Work items" (one row per live work item, above)
// or "Missions" (one row per session the person started, [McMissionRows]). Needs you stays flat and first
// either way: what waits on the person never moves below what runs on its own.

import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart' show defaultTargetPlatform;
import 'package:flutter/material.dart';
import 'card_focus.dart';

import '../../api/mc_models.dart';
import '../../services/mc_feed.dart';
import '../../services/mc_hold.dart';
import '../../theme/app_theme.dart';
import '../../theme/status_vocabulary.dart';
import '../../util/window_layout.dart';
import '../../widgets/empty_state.dart';
import '../../widgets/format_utils.dart';
import '../../widgets/steady_sliver.dart';
import '../../widgets/timed_snack_bar.dart';
import '../../services/mc_sessions_actions.dart';
import '../../services/mc_sessions_feed.dart';
import 'mc_cards.dart';
import 'home_parts.dart';
import 'now_pane.dart';
import 'question_panel.dart' show McQuestionScope;
import 'sessions_home_view.dart' show McMissionRows;
import 'since_strip.dart';
import 'waiting_sends.dart';

/// #662 - what a Now row's pill says ([McNowRow.pill]); a stage is its readable name, a newer word as sent.
String mcNowPillLabel(String pill) => switch (pill) {
      'you' => WorkStatus.you.label,
      'stuck' => WorkStatus.stuck.label,
      'working' => WorkStatus.working.label,
      'waiting' => WorkStatus.waiting.label,
      _ => kMcStageOrder.contains(pill) ? mcStageLabel(pill) : pill,
    };

/// #513 - what Now needs to group In progress by mission. Null on [McHomeView.missions]: the authority does
/// not offer `GET /api/mc/sessions`, and In progress lists work items only.
class McNowMissions {
  const McNowMissions({
    required this.feed,
    required this.actions,
    required this.grouped,
    required this.onGroup,
    this.onNewSession,
  });

  final McSessionsFeed feed;
  final McSessionsActions actions;

  /// Whether In progress is grouped by mission (the person's choice, kept by Mission Control).
  final bool grouped;
  final ValueChanged<bool> onGroup;

  /// "New session", offered under the missions (the sheet's "Part of" lists them); null: none.
  final VoidCallback? onNewSession;
}

/// #513 - what "read Now again and show it" is, ONE rule for the Refresh button and a pull: the home, and the
/// missions too when In progress is grouped by them (else their rows stay up to a poll old).
Future<void> mcRefreshNow(McFeed feed, McNowMissions? missions) => Future.wait([
      feed.refresh(show: true),
      if (missions != null && missions.grouped) missions.feed.refresh(force: true, show: true),
    ]);

/// #793 - what a refresh came to, in one line: `Up to date`, or why not (the stale banner's reason).
String mcRefreshOutcome(McFeed feed) {
  final why = feed.message ?? feed.homeMessage;
  return why == null ? 'Up to date' : 'Not refreshed: $why';
}

/// #793 - the Refresh button on Now. It used to fire and say nothing, so a press could not be told from no
/// press: it now turns into a spinner while the read is out ([mcRefreshNow]) and then says what came of it.
/// A press while one is out does nothing more.
class McRefreshButton extends StatefulWidget {
  const McRefreshButton({super.key, required this.feed, this.missions});
  final McFeed feed;
  final McNowMissions? missions;

  @override
  State<McRefreshButton> createState() => _McRefreshButtonState();
}

class _McRefreshButtonState extends State<McRefreshButton> {
  bool _busy = false;

  Future<void> _refresh() async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await mcRefreshNow(widget.feed, widget.missions);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
    if (mounted) showTimedSnackBar(context, mcRefreshOutcome(widget.feed), duration: const Duration(seconds: 2));
  }

  @override
  Widget build(BuildContext context) => IconButton(
        key: const ValueKey('mc-refresh'),
        tooltip: _busy ? 'Refreshing' : 'Refresh',
        onPressed: _busy ? null : () => unawaited(_refresh()),
        icon: _busy
            ? const SizedBox(
                key: ValueKey('mc-refresh-busy'), width: 20, height: 20, child: CircularProgressIndicator(strokeWidth: 2))
            : const Icon(Icons.refresh),
      );
}

/// What Now shows while it has no home to draw: loading, or why there is none.
class _McStateView extends StatelessWidget {
  const _McStateView({required this.feed});
  final McFeed feed;

  @override
  Widget build(BuildContext context) {
    final (icon, title) = switch (feed.status) {
      McStatus.loading => (null, ''),
      // Mission Control answered but sent no home. No reason yet: still reading (a cold launch's cache).
      McStatus.ok when feed.homeMessage == null && !feed.askFailed => (null, ''),
      McStatus.ok when feed.homeUnsupported => (Icons.update, 'No Now view yet'),
      McStatus.ok => (Icons.cloud_off, 'Now could not be read'),
      McStatus.noServers => (Icons.dns_outlined, 'No server yet'),
      McStatus.unsupported => (Icons.update, 'No Mission Control yet'),
      McStatus.notListed => (Icons.add_link, 'Mission Control is on another server'),
      McStatus.unreachable => (Icons.cloud_off, 'Mission Control is not reachable'),
    };
    if (icon == null) return const Center(child: CircularProgressIndicator());
    final ok = feed.status == McStatus.ok;
    return RefreshIndicator(
      onRefresh: feed.refresh,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        children: [
          const SizedBox(height: 48),
          EmptyState(
            key: ValueKey('mc-state-${ok ? 'noHome' : feed.status.name}'),
            icon: icon,
            title: title,
            subtitle: ok ? (feed.homeMessage ?? feed.message) : feed.message,
          ),
          if (feed.status == McStatus.unreachable || (ok && !feed.homeUnsupported))
            Center(
              child: TextButton.icon(
                key: const ValueKey('mc-retry'),
                onPressed: feed.refresh,
                icon: const Icon(Icons.refresh),
                label: const Text('Try again'),
              ),
            ),
        ],
      ),
    );
  }
}

/// #662, #705 - a Now row's pill colour is its status's colour (one vocabulary).
Color mcNowPillColor(String pill) => workStatusOfNowPill(pill).color;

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
    this.phone = false,
    this.missions,
    this.selection,
  });

  /// #1028 - the card the pane shows beside the list, kept by whoever owns it across a fold or a tab.
  /// Null: the view keeps its own.
  final McNowSelection? selection;

  final McFeed feed;
  final void Function(McCard card) onAnswer;
  final void Function(String sessionId) onOpenSession;

  /// A mission's page (the effort page, by the mission's id).
  final void Function(String effortId) onOpenEffort;

  /// A work item's page.
  final void Function(String subjectKey) onOpenSubject;
  final void Function(String lineId) onOpenLine;
  final void Function(McIdleItem item, String? projectId) onStartWork;

  /// #593 - a new session in a mission (Start work, opened under the mission's live lead); null: none.
  final void Function(McHomeMission mission)? onStartMission;

  /// Sends a message to a live session of a mission; null: no Message.
  final void Function(McEffortSession session)? onMessage;

  /// #588 - runs the remedy of a mission's verdict (a stuck mission's one button); null: no button.
  final void Function(McVerdict verdict, McVerdictAction action)? onRemedy;

  /// Injectable for tests: the clock ages are read against.
  final DateTime? now;

  /// #662 - Mission Control is narrower than its breakpoint (its own LayoutBuilder): each card shows
  /// the phone face ([McAnswerCard.phone]).
  final bool phone;

  /// #513 - In progress grouped by mission; null: by work item only.
  final McNowMissions? missions;

  @override
  State<McHomeView> createState() => McHomeViewState();
}

class McHomeViewState extends State<McHomeView> {
  final TextEditingController _search = TextEditingController();
  String _query = '';
  bool _searchOpen = false;

  /// Everything else (finished, waiting for test, not started, stranded, closed sessions): folded.
  bool _restOpen = false;

  /// #649 - the home on screen, held while it shows a card.
  late final McHold<McHome> _hold =
      // A card put away (Later, the to-do list) is spent like an answered one: its folded row keeps its slot.
      McHold(
          cards: (h) => h.allCards,
          silent: (h) => h.silent,
          answered: (id) =>
              widget.feed.wasAnswered(id) || mcPutAway(widget.feed.lives, id) || mcInFlight(widget.feed.lives, id),
          renamed: (from, to) => widget.feed.lives.moveDraft(from, to));

  /// #961 - how often the person closed the since strip: its place closes with it.
  int _dismissed = 0;

  int? _clearedFor;

  /// #1028 - a notification tap's card, to select once the list is beside its pane.
  String? _focusWanted;

  McNowSelection? _ownSelection;
  McNowSelection get _selection => widget.selection ?? (_ownSelection ??= McNowSelection());

  /// The selection met this view's first read ([_forgetSpent]).
  bool _checkedSelection = false;

  /// The list is closed beside the pane. Every unfold starts open.
  bool _listClosed = false;

  /// The list's own state (scroll, the strips) moves with it between one column and two.
  final GlobalKey _listKey = GlobalKey(debugLabel: 'mc-now-list');

  /// #702 - a notification tap looks its card up in the whole home, so a search left in the box would
  /// hide it: the search is cleared for the tap.
  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final t = McCardFocus.of(context);
    if (t != null && t.seq != _clearedFor) {
      _clearedFor = t.seq;
      _focusWanted = t.cardId;
      if (_query.isNotEmpty) {
        _query = '';
        _search.clear();
        _searchOpen = false;
      }
    }
  }

  @override
  void dispose() {
    _ownSelection?.dispose();
    _search.dispose();
    super.dispose();
  }

  bool get _searching => _query.trim().isNotEmpty;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: Listenable.merge([widget.feed, _selection]),
      builder: (context, _) {
        final latest = widget.feed.home;
        final nowData = widget.feed.now;
        final sent = latest == null ? null : _hold.take(latest, widget.feed.seenEpoch);
        if (sent == null || nowData == null) return _McStateView(feed: widget.feed);
        return LayoutBuilder(builder: (context, box) => _page(context, latest, sent, box.maxWidth));
      },
    );
  }

  /// #1028 - one column, or on an open touch screen the list beside the selected card.
  Widget _page(BuildContext context, McHome? latest, McHome sent, double width) {
    _forgetSpent(sent, latest ?? sent);
    final window = MediaQuery.sizeOf(context);
    final platform = defaultTargetPlatform;
    final splits = splitsNow(window: window, width: width, platform: platform);
    final selected = splits ? _selected(sent, latest ?? sent) : null;
    // Spent here: a later unfold must not pull the pane back to an old tap.
    _focusWanted = null;
    final split = selected != null;
    if (!split) _listClosed = false;
    final list = KeyedSubtree(key: _listKey, child: _list(context, latest, sent, selected: selected));
    // A side rail to the left of this view shifts the crease the same way.
    final crease = halfOpenCrease(MediaQuery.displayFeaturesOf(context))?.shift(Offset(width - window.width, 0));
    final rail = split ? railWidthFor(kRailDefaultWidth, width: width, platform: platform, crease: crease) : 0.0;
    return PopScope(
      // Android Back opens a closed list before it does anything else.
      canPop: !_listClosed,
      onPopInvokedWithResult: (didPop, _) {
        if (!didPop && _listClosed) _toggleList();
      },
      child: !split
          ? list
          : Row(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
              // Closed, the list stays mounted: its scroll is kept.
              Offstage(
                offstage: _listClosed,
                child: ExcludeFocus(excluding: _listClosed, child: SizedBox(width: rail, child: list)),
              ),
              if (!_listClosed) const VerticalDivider(width: kRailHandleWidth),
              Expanded(child: _pane(context, sent, latest ?? sent, selected)),
            ]),
    );
  }

  void _toggleList() => setState(() => _listClosed = !_listClosed);

  /// Left on a card since dealt with, with nothing typed: start afresh. Judged once, when this view first
  /// reads, so a card an unfold brings with it later is never dropped (its answer may still be going out).
  void _forgetSpent(McHome sent, McHome latest) {
    if (_checkedSelection) return;
    _checkedSelection = true;
    final card = _selection.card;
    if (card == null || !(widget.feed.lives.peekDraft(card)?.isBlank ?? true)) return;
    final held = mcSelectedCard(_selection, shown: sent.cardsInOrder, latest: latest, held: _hold.held);
    if (!mcStillOpen(held, widget.feed.lives)) _selection.forget();
  }

  /// The card the pane shows: a tapped notification's, the one already selected, else the first still open.
  McHeld? _selected(McHome sent, McHome latest) {
    final selection = _selection;
    final lives = widget.feed.lives;
    final shown = sent.cardsInOrder;
    final wanted = _focusWanted;
    if (wanted != null) {
      for (final c in shown) {
        if (_hold.held(c).card.id == wanted) selection.pick(_hold.held(c).card, slot: c.id, chosen: true);
      }
    }
    if (selection.card == null) {
      for (final c in shown) {
        final held = _hold.held(c);
        if (!mcStillOpen(held, lives)) continue;
        selection.pick(held.card, slot: c.id);
        break;
      }
    }
    if (selection.card == null) return null;
    final held = mcSelectedCard(selection, shown: shown, latest: latest, held: _hold.held);
    selection.follow(held);
    return held;
  }

  Widget _pane(BuildContext context, McHome sent, McHome latest, McHeld held) {
    final lives = widget.feed.lives;
    final shown = sent.cardsInOrder;
    // Offered from the lives as they are when it is drawn and tapped.
    McCard? next() => mcNextCard(shown, _selection, (c) {
          final h = _hold.held(c);
          return h.state.listed && mcStillOpen(h, lives) || h.state == McHeldState.unread && mcStillOpen(h, lives);
        });
    return ListenableBuilder(
      listenable: lives,
      builder: (context, _) => McNowPane(
        held: held,
        lives: lives,
        listClosed: _listClosed,
        onToggleList: _toggleList,
        next: next(),
        onNext: () {
          final n = next();
          if (n != null) _selection.select(_hold.held(n).card, slot: n.id);
        },
        onOpenSubject: widget.onOpenSubject,
        contextPort: McQuestionScope.maybeOf(context)?.contextPort,
        now: widget.now,
        card: (height) => mcWaitCard(context, widget.feed, held.card,
            onAnswer: widget.onAnswer,
            onOpenSession: widget.onOpenSession,
            now: widget.now,
            slotKey: held.key,
            state: held.state,
            old: held.old,
            held: true,
            pane: true,
            paneHeight: height),
      ),
    );
  }

  /// The list: the whole of Now in one column, or with [selected] the left column, its cards as short rows.
  Widget _list(BuildContext context, McHome? latest, McHome sent, {McHeld? selected}) {
    final nowData = widget.feed.now!;
    final home = sent.filtered(_query);
    // Only the cards are held (#649): the counts, the In progress rows and the rest sit beside or
    // below them and are drawn from the latest answer, so nothing there waits behind the pill.
    final live = latest ?? sent;
    final liveHome = live.filtered(_query);
    final phone = widget.phone || selected != null;
    final cards = selected == null ? _needsYou(context, home) : _rows(home, selected);
    final todo = !_searching && nowData.todo.isNotEmpty;
    return Stack(children: [
          Positioned.fill(
            child: RefreshIndicator(
              onRefresh: () => mcRefreshNow(widget.feed, widget.missions),
              // #961 - a warning that came scrolled the header away: one pull still refreshes.
              triggerMode: _warned ? RefreshIndicatorTriggerMode.anywhere : RefreshIndicatorTriggerMode.onEdge,
              child: CustomScrollView(
                key: const ValueKey('mc-home-list'),
                // Clamping: what [SteadySlackSliver] needs.
                physics: const AlwaysScrollableScrollPhysics(parent: ClampingScrollPhysics()),
                slivers: [
                  SliverToBoxAdapter(
                    child: _across(top: 8, [
                      _header(context, live),
                      if (_searchOpen) _searchField(),
                    ]),
                  ),
                  SteadySliver.always(
                    key: const ValueKey('mc-home-notices'),
                    resetOn: (widget.feed.seenEpoch, _dismissed),
                    child: _across([
                      // #709: what changed since the person last looked (one strip; shown only after a while away).
                      McSinceStrip(
                          feed: widget.feed,
                          now: widget.now,
                          hold: _pillLabel(latest) != null,
                          onDismiss: () => setState(() => _dismissed++)),
                      // The saved answer still being re-read is said in the header's line ([_header]).
                      if (widget.feed.message != null && !_rereading)
                        McStaleBanner(message: widget.feed.message!, at: widget.feed.receivedAt),
                      if (widget.feed.homeMessage != null)
                        McStaleBanner(message: widget.feed.homeMessage!, at: widget.feed.homeReceivedAt ?? widget.feed.receivedAt),
                      if (widget.feed.supervisorMessage != null)
                        McStaleBanner(message: widget.feed.supervisorMessage!),
                      // #708: which machine is old or unreachable, one chip each (the generic note it replaces).
                      McFreshnessChips(machines: widget.feed.freshness, now: widget.now),
                      const SizedBox(height: 8),
                    ]),
                  ),
                  if (cards.isNotEmpty || todo)
                    SliverToBoxAdapter(
                      key: const ValueKey('mc-home-needs'),
                      child: _across([mcSectionTitle(context, 'Needs you', key: const ValueKey('mc-home-needs-title'))]),
                    ),
                  for (final (id, card) in cards)
                    SteadySliver(key: ValueKey('mc-home-slot-$id'), child: _across([card])),
                  SliverToBoxAdapter(
                    key: const ValueKey('mc-home-below'),
                    child: _across(bottom: 24, [
                      // The person's own held to-dos.
                      if (todo) ...[
                        McTodoSection(feed: widget.feed, todos: nowData.todo, onOpenSession: widget.onOpenSession, now: widget.now),
                        const SizedBox(height: 8),
                      ],
                      // #1023 - messages that only wait for their session: below all that needs the person, so that
                      // the line coming and going moves no to-do's button. Keyed: it stays open when the to-dos go.
                      if (!_searching) McWaitingSends(key: const ValueKey('mc-home-sends'), feed: widget.feed),
                      if (cards.isNotEmpty || todo) const SizedBox(height: 8),
                      ..._inProgress(context, live, liveHome, phone: phone),
                      const SizedBox(height: 12),
                      _rest(context, live, liveHome),
                    ]),
                  ),
                  SteadySlackSliver(resetOn: (widget.feed.seenEpoch, _dismissed, _query)),
                ],
              ),
            ),
          ),
          // Floats over the list: a pill in the flow would push every card down.
          Positioned(top: 4, left: 0, right: 0, child: _latestPill(latest)),
    ]);
  }

  /// #1028 - the cards as short rows beside the pane, in the same slots.
  List<(String, Widget)> _rows(McHome home, McHeld selected) => [
        for (final c in home.cardsInOrder)
          (
            c.id,
            Padding(
              padding: const EdgeInsets.only(bottom: 6),
              child: McFocusable(
                cardId: _hold.held(c).card.id,
                child: ListenableBuilder(
                  listenable: widget.feed.lives,
                  builder: (context, _) {
                    final held = _hold.held(c);
                    return McPickRow(
                      key: ValueKey('mc-pick-${c.id}'),
                      held: held,
                      life: widget.feed.lives.of(held.card.id),
                      selected: held.card.id == selected.card.id,
                      now: widget.now,
                      onTap: () => _selection.select(held.card, slot: c.id),
                    );
                  },
                ),
              ),
            ),
          )
      ];

  /// One stretch of the page: its side padding and its widest width.
  static Widget _across(List<Widget> children, {double top = 0, double bottom = 0}) => Padding(
        padding: EdgeInsets.fromLTRB(12, top, 12, bottom),
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 900),
            child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: children),
          ),
        ),
      );

  /// #961 - the saved answer is on screen and its first re-read is still out: news for the header's own
  /// line, not for a banner that would come and go above the cards at every start.
  bool get _rereading => widget.feed.message != null && !widget.feed.askFailed;

  /// #961 - a warning stands above the cards: what is shown is old, or a machine did not answer.
  bool get _warned =>
      widget.feed.askFailed ||
      widget.feed.homeMessage != null ||
      widget.feed.supervisorMessage != null ||
      widget.feed.freshness.isNotEmpty;

  String? _pillLabel(McHome? latest) => mcHoldPillLabel(_hold.fresh(latest), _hold.done(latest));

  /// #649 - the cards that arrived or left since the screen last took the latest: one tap shows them.
  /// Only cards: what is around them is drawn live, so a pill with no new or done card would promise
  /// news that is not there.
  Widget _latestPill(McHome? latest) {
    final label = _pillLabel(latest);
    if (label == null) return const SizedBox.shrink();
    // #763 - a request that arrived while the list holds still says what it is: it expires.
    final asks = _hold.fresh(latest, where: (c) => c.isOpenRequest) > 0;
    return Center(
      child: ActionChip(
        key: const ValueKey('mc-home-latest'),
        elevation: 4,
        // #961 - the pill may float over a warning that came: it carries the sign itself.
        avatar: _warned
            ? const Icon(Icons.warning_amber_rounded, key: ValueKey('mc-home-latest-warned'), size: 16, color: AppColors.caution)
            : const Icon(Icons.arrow_upward, size: 16),
        backgroundColor: asks ? AppColors.cautionContainer : null,
        label: Text(asks ? 'A request waits for your approval - show it' : '$label - show the latest'),
        tooltip: 'The list holds still while you answer; this shows what changed',
        onPressed: widget.feed.showLatest,
      ),
    );
  }

  /// "Now", what waits and runs in one line, and the search toggle. Counted on the latest home: a
  /// search cuts the lists, not the totals.
  Widget _header(BuildContext context, McHome sent) {
    final theme = Theme.of(context);
    // #729 - the supervisor's cards wait on the person too; the server's count knows nothing of them.
    final owed = (sent.now?.counts.owed ?? sent.order.length) + sent.supervisor.length;
    final rows = sent.now?.rows.length ?? 0;
    final stuck = sent.now?.counts.stuck ?? 0;
    final parts = [
      if (_rereading) 'Saved ${relativeTime((widget.feed.homeReceivedAt ?? widget.feed.receivedAt ?? DateTime.now()).millisecondsSinceEpoch)}, reading the latest',
      if (owed > 0) '$owed waiting on you',
      if (rows > 0) '$rows in progress',
      if (stuck > 0) '$stuck stuck',
    ];
    return Row(children: [
      Expanded(
        child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
          Text('Now', key: const ValueKey('mc-home-title'), style: theme.textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.bold)),
          // One line: the counts are live while the cards below are held, so a wrap must not push them.
          Text(parts.isEmpty ? 'Nothing waits on you' : parts.join(' · '),
              key: const ValueKey('mc-home-counts'),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodyMedium?.copyWith(color: owed > 0 ? AppColors.caution : AppColors.onSurfaceVariant)),
        ]),
      ),
      IconButton(
        key: const ValueKey('mc-home-search-toggle'),
        tooltip: _searchOpen ? 'Close the search' : 'Search',
        icon: Icon(_searchOpen ? Icons.search_off : Icons.search),
        onPressed: () => setState(() {
          _searchOpen = !_searchOpen;
          if (!_searchOpen) {
            _search.clear();
            _query = '';
          }
        }),
      ),
    ]);
  }

  Widget _searchField() {
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: TextField(
        key: const ValueKey('mc-home-search'),
        controller: _search,
        autofocus: true,
        onChanged: (v) => setState(() => _query = v),
        textInputAction: TextInputAction.search,
        decoration: InputDecoration(
          isDense: true,
          prefixIcon: const Icon(Icons.search),
          hintText: 'Search work items, sessions, questions',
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
    );
  }

  /// Every card of the home, flat and each once ([McHome.cardsInOrder]).
  List<(String, Widget)> _needsYou(BuildContext context, McHome home) =>
      [for (final c in home.cardsInOrder) (c.id, _card(context, c))];

  Widget _card(BuildContext context, McCard c) {
    // #661 - the place is the held answer's; what it draws follows the latest.
    final held = _hold.held(c);
    return Padding(
      key: ValueKey('mc-home-cardbox-${c.id}'),
      padding: const EdgeInsets.only(bottom: 10),
      child: mcWaitCard(context, widget.feed, held.card,
          onAnswer: widget.onAnswer,
          onOpenSession: widget.onOpenSession,
          now: widget.now,
          slotKey: held.key,
          state: held.state,
          old: held.old,
          held: true,
          roomy: true,
          phone: widget.phone,
          // #1028 - a card opened on the closed screen is the one an unfold shows.
          onOpened: () => _selection.select(held.card, slot: c.id)),
    );
  }

  /// The mission [id] of the home as sent (a search may have cut it from [McHome.filtered]'s).
  static McHomeMission? _mission(McHome sent, String? id) {
    if (id == null) return null;
    for (final p in sent.projects) {
      for (final m in p.missions) {
        if (m.id == id) return m;
      }
    }
    return null;
  }

  List<Widget> _inProgress(BuildContext context, McHome sent, McHome home, {required bool phone}) {
    final muted = Theme.of(context).textTheme.bodyMedium?.copyWith(color: AppColors.onSurfaceVariant);
    final now = home.now;
    final ids = <String>{};
    final remedied = <String>{};
    final missions = widget.missions;
    final title = mcSectionTitle(context, 'In progress', key: const ValueKey('mc-home-progress-title'));
    final group = missions == null
        ? null
        : SegmentedButton<bool>(
            key: const ValueKey('mc-home-group'),
            showSelectedIcon: false,
            // Pointer density on a desktop; a phone keeps the 48 dp targets (DESIGN.md, Layout).
            style: phone ? null : const ButtonStyle(visualDensity: VisualDensity.compact),
            segments: const [
              ButtonSegment(value: false, label: Text('Work items', key: ValueKey('mc-home-group-items'))),
              ButtonSegment(value: true, label: Text('Missions', key: ValueKey('mc-home-group-missions'))),
            ],
            selected: {missions.grouped},
            onSelectionChanged: (v) => missions.onGroup(v.first),
          );
    return [
      if (group == null)
        title
      // A phone has no room for both on one line: the switch goes under the title.
      else if (phone) ...[
        title,
        Align(alignment: Alignment.centerLeft, child: group),
        const SizedBox(height: 8),
      ] else
        Row(crossAxisAlignment: CrossAxisAlignment.start, children: [Expanded(child: title), group]),
      if (missions != null && missions.grouped) ...[
        McMissionRows(
          feed: missions.feed,
          actions: missions.actions,
          onOpenSession: widget.onOpenSession,
          query: _query,
          now: widget.now,
        ),
        if (missions.onNewSession != null)
          Align(
            alignment: Alignment.centerLeft,
            child: TextButton.icon(
              key: const ValueKey('mc-sessions-new'),
              onPressed: missions.onNewSession,
              icon: const Icon(Icons.add),
              label: const Text('New session'),
            ),
          ),
      ] else if (now == null)
        Text('This server is too old to list the work in progress; update it.', key: const ValueKey('mc-home-now-old'), style: muted)
      else if (now.rows.isEmpty)
        Text(_searching ? 'Nothing in progress matches "${_query.trim()}".' : 'Nothing is running.',
            key: const ValueKey('mc-home-now-empty'), style: muted)
      else
        for (final r in now.rows) _row(context, sent, r, ids, remedied),
    ];
  }

  /// One Now row; [ids] keeps each row's key unique, [remedied] shows a mission's remedy once.
  Widget _row(BuildContext context, McHome sent, McNowRow r, Set<String> ids, Set<String> remedied) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    var id = r.key ?? 'mission:${r.mission?.id}';
    if (!ids.add(id)) {
      id = '$id@${r.mission?.id}';
      ids.add(id);
    }
    final missionId = r.mission?.id;
    final m = _mission(sent, missionId);
    final s = r.session;
    final where = [?s?.name, ?s?.server].join(' · ');
    final color = mcNowPillColor(r.pill);
    final VoidCallback? open = r.key != null
        ? () => widget.onOpenSubject(r.key!)
        : (missionId == null ? null : () => widget.onOpenEffort(missionId));
    McEffortSession? live;
    for (final x in m?.effort.sessions ?? const <McEffortSession>[]) {
      if (x.id == s?.id && !x.closed) live = x;
    }
    final menu = <(String, String, VoidCallback)>[
      if (s?.id != null) ('open', 'Open session', () => widget.onOpenSession(s!.id!)),
      if (missionId != null) ('mission', 'Mission page', () => widget.onOpenEffort(missionId)),
      if (live != null && widget.onMessage != null) ('message', 'Message', () => widget.onMessage!(live!)),
      if (m != null && widget.onStartMission != null) ('start', 'New session in this mission', () => widget.onStartMission!(m)),
    ];
    // #588 - a stuck mission's top remedy, ONE button, under its first row.
    final v = m?.effort.verdict;
    final remedy = v != null && widget.onRemedy != null && v.isSuspect && v.topAction != null && remedied.add(m!.id);
    return Column(key: ValueKey('mc-home-row-$id'), crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      InkWell(
        key: ValueKey('mc-home-row-tap-$id'),
        borderRadius: BorderRadius.circular(8),
        onTap: open,
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 6),
          child: LayoutBuilder(builder: (context, box) => Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
            Padding(
              padding: const EdgeInsets.only(top: 6, left: 2, right: 10),
              child: Container(width: 9, height: 9, decoration: BoxDecoration(color: color, shape: BoxShape.circle)),
            ),
            Expanded(
              child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                Text(r.heading,
                    key: ValueKey('mc-home-row-title-$id'),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: theme.textTheme.bodyLarge?.copyWith(fontWeight: FontWeight.w600)),
                if (r.doing != null)
                  Text(r.doing!, key: ValueKey('mc-home-row-doing-$id'), maxLines: 1, overflow: TextOverflow.ellipsis),
                if (where.isNotEmpty)
                  Text(where, key: ValueKey('mc-home-row-where-$id'), maxLines: 1, overflow: TextOverflow.ellipsis, style: muted),
              ]),
            ),
            const SizedBox(width: 8),
            Padding(
              padding: const EdgeInsets.only(top: 3),
              // #1028 - in the narrow list with large text the pill shortens, so the row never overflows.
              child: ConstrainedBox(
                constraints: BoxConstraints(maxWidth: math.max(48, box.maxWidth - 140)),
                child: McTag(mcNowPillLabel(r.pill), key: ValueKey('mc-home-row-pill-$id'), color: color),
              ),
            ),
            if (menu.isNotEmpty)
              PopupMenuButton<int>(
                key: ValueKey('mc-home-row-menu-$id'),
                tooltip: 'More',
                icon: const Icon(Icons.more_vert, size: 20),
                onSelected: (i) => menu[i].$3(),
                itemBuilder: (_) => [
                  for (var i = 0; i < menu.length; i++)
                    PopupMenuItem(key: ValueKey('mc-home-row-${menu[i].$1}-$id'), value: i, child: Text(menu[i].$2)),
                ],
              )
            else
              const SizedBox(width: 40),
          ])),
        ),
      ),
      if (remedy)
        Padding(
          padding: const EdgeInsets.only(left: 21, bottom: 6),
          child: Align(
            alignment: Alignment.centerLeft,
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
        ),
    ]);
  }

  /// Everything else, folded into one line; opened: the machines, the work nobody runs (per project, with
  /// Start work) and the closed sessions. A search shows it open (a match there is not hidden).
  Widget _rest(BuildContext context, McHome sent, McHome home) {
    final theme = Theme.of(context);
    final muted = theme.textTheme.bodySmall?.copyWith(color: AppColors.onSurfaceVariant);
    final r = sent.now?.rest;
    final parts = [
      if (r != null && r.finished > 0) '${r.finished} finished',
      if (r != null && r.waitsTest > 0) '${r.waitsTest} wait for test',
      if (r != null && r.notStarted > 0) '${r.notStarted} not started',
      if (r != null && r.stranded > 0) '${r.stranded} stranded',
      if (r != null && r.closedSessions > 0) '${r.closedSessions} closed sessions',
    ];
    final open = _restOpen || _searching;
    final closed = [
      for (final p in home.projects)
        for (final m in p.missions)
          for (final s in m.effort.sessions)
            if (s.closed) s,
    ];
    return Column(key: const ValueKey('mc-home-rest'), crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Row(children: [
        Expanded(
          child: Text(parts.isEmpty ? 'Everything else' : parts.join(' · '),
              key: const ValueKey('mc-home-rest-line'), maxLines: 2, overflow: TextOverflow.ellipsis, style: muted),
        ),
        TextButton(
          key: const ValueKey('mc-home-rest-toggle'),
          onPressed: _searching ? null : () => setState(() => _restOpen = !_restOpen),
          child: Text(open ? 'Hide' : 'Show'),
        ),
      ]),
      if (open) ...[
        McMachineChips(machines: sent.machines),
        const SizedBox(height: 8),
        for (final p in home.projects)
          if (p.notRunning.isNotEmpty)
            Padding(
              key: ValueKey('mc-home-project-${p.id}'),
              padding: const EdgeInsets.only(bottom: 4),
              child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
                Text(p.name, key: ValueKey('mc-home-project-name-${p.id}'), style: theme.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600)),
                McNotRunning(
                  key: ValueKey('mc-home-idle-${p.id}'),
                  groups: p.notRunning,
                  forceOpen: _searching,
                  onOpenLine: widget.onOpenLine,
                  onStartWork: widget.onStartWork,
                  now: widget.now,
                ),
              ]),
            ),
        if (closed.isNotEmpty) ...[
          Text('Closed sessions', style: theme.textTheme.titleSmall?.copyWith(fontWeight: FontWeight.w600)),
          for (final s in closed)
            Padding(
              key: ValueKey('mc-home-closed-${s.id}'),
              padding: const EdgeInsets.only(top: 2),
              child: Text([s.label, ?s.server].join(' · '), maxLines: 1, overflow: TextOverflow.ellipsis, style: muted),
            ),
        ],
      ],
    ]);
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
