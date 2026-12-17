// #507 - Mission Control, the second home one build runs beside the current one.
//
// Desktop (at or above [AdaptiveHome.splitBreakpoint]): a side nav - Now, Lines,
// Sessions, Machines - and an Ask panel beside any of them, opened from the nav (#511).
// Phone: a bottom bar - Now, Lines, Ask, Machines. Lines (#523) is the lines of work, each
// line's page and each subject's (#508, #509; the projects, on a server with no lines), in its own navigator; Sessions is the
// current sessions board; Machines is the board's machines and leases view. Ask (both
// layouts) is one conversation, kept across tabs.
//
// Nothing here touches the current home's split pane: a session opens on the app's one
// session stack and the inbox is pushed as a route, both over Mission Control, so Back
// returns here. A card is answered in place (#531): "Answer" opens the answer sheet, a route
// over Mission Control that sends through the same writers the inbox uses.

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import '../../api/api_client.dart';
import '../../api/mc_ask_models.dart';
import '../../api/mc_models.dart';
import '../../services/mc_analyst.dart';
import '../../services/mc_card_context.dart';
import '../../api/models.dart';
import '../../services/app_config.dart';
import '../../services/mc_board_feed.dart';
import '../../services/mc_feed.dart';
import '../../services/mc_focus.dart';
import '../../services/mc_pick_sender.dart';
import '../../services/mc_remedy.dart';
import '../../services/mc_sessions_actions.dart';
import '../../services/mc_sessions_feed.dart';
import '../../services/needs_you_actions.dart';
import '../../services/session_input.dart';
import '../../services/session_repository.dart';
import '../../widgets/new_session_sheet.dart' show NewSessionMission, showNewSessionSheet;
import '../../widgets/session_action_sheet.dart' show promptAndMoveSession;
import '../../widgets/timed_snack_bar.dart';
import '../../util/open_inbox.dart';
import '../adaptive_home.dart';
import '../session_screen.dart' show openSessionOnStack;
import '../settings_screen.dart';
import '../work_board_screen.dart';
import 'answer_sheet.dart';
import 'ask_reply_dialog.dart';
import 'ask_view.dart';
import 'board_view.dart';
import 'card_context_sheet.dart' show McCardContextPort;
import 'card_focus.dart';
import 'home_view.dart';
import 'machines_view.dart';
import 'now_view.dart';
import 'project_view.dart';
import 'question_panel.dart';
import 'running_view.dart';
import 'sessions_home_view.dart';
import 'start_work_sheet.dart';
import '../../services/ui_events.dart';

/// #702 - how long a notification tap waits for a fresh Now before it opens the session instead.
const Duration kMcFocusReadWait = Duration(seconds: 8);

/// #702 - how long the card a tap asked for stays outlined.
const Duration kMcFocusOutline = Duration(seconds: 4);

/// Every place Mission Control can show. Desktop shows [desktopTabs], a phone [phoneTabs].
enum McTab {
  now('Now', Icons.bolt_outlined, Icons.bolt),
  // #603 - the session list as the home, grouped by mission; offered only when the authority advertises `mc-sessions`.
  missions('Missions', Icons.flag_outlined, Icons.flag),
  board('Board', Icons.view_kanban_outlined, Icons.view_kanban),
  projects('Lines', Icons.account_tree_outlined, Icons.account_tree),
  sessions('Sessions', Icons.view_list_outlined, Icons.view_list),
  ask('Ask', Icons.forum_outlined, Icons.forum),
  machines('Machines', Icons.dns_outlined, Icons.dns);

  const McTab(this.label, this.icon, this.selectedIcon);
  final String label;
  final IconData icon;
  final IconData selectedIcon;

  // No Lines tab (owner, 2026-11-26): the home is what runs. [projects] is still a place - a
  // line or project tapped on Now opens there, over Now, and Back returns to Now.
  static const List<McTab> desktopTabs = [now, missions, board, sessions, machines];
  static const List<McTab> phoneTabs = [now, missions, board, ask, machines];
}

class MissionControlHome extends StatefulWidget {
  const MissionControlHome({
    super.key,
    required this.onShowSessionsHome,
    this.active,
    this.feed,
    this.servers,
    this.clientFactory,
    this.repository,
    this.sessionsBoardBuilder,
    this.analyst,
    this.picks,
    this.focus,
  });

  /// Where a notification tap asks for a session's card (#702); defaults to [McFocus.instance].
  final McFocus? focus;

  /// Test seam: what sends an answer to a card's session.
  @visibleForTesting
  final McPickSender? picks;

  /// Switches the app to the current sessions home.
  final VoidCallback onShowSessionsHome;

  /// Whether Mission Control is the home on screen: it polls only then. Null: always.
  final ValueListenable<bool>? active;

  /// Injectable for tests; defaults to a feed over [AppConfig.servers].
  final McFeed? feed;

  /// Injectable for tests; defaults to [AppConfig.servers].
  final List<ServerConfig> Function()? servers;

  /// Injectable for tests; defaults to `ApiClient.new`.
  final ApiClient Function(ServerConfig server)? clientFactory;

  /// Injectable for tests; defaults to [SessionRepository.instance].
  final SessionRepository? repository;

  /// Test seam: the Sessions tab's board.
  @visibleForTesting
  final Widget Function(void Function(Session) onOpenSession)? sessionsBoardBuilder;

  /// Injectable for tests; defaults to an [McAnalyst] over [servers] that asks the
  /// feed's server first.
  final McAnalyst? analyst;

  @override
  State<MissionControlHome> createState() => _MissionControlHomeState();
}

class _MissionControlHomeState extends State<MissionControlHome> {
  McTab _tab = McTab.now;
  final GlobalKey<McProjectsNavigatorState> _projects = GlobalKey<McProjectsNavigatorState>();
  // #608 - the body's screen claim moves between the wide and narrow layouts: remounted, it would
  // be newer than the page open inside it and be counted as the screen instead.
  final GlobalKey _bodyScreen = GlobalKey();

  List<ServerConfig> _servers() => (widget.servers ?? () => AppConfig.servers)();
  ApiClient _client(ServerConfig s) => (widget.clientFactory ?? ApiClient.new)(s);
  SessionRepository get _repo => widget.repository ?? SessionRepository.instance;

  late final McFeed _feed = widget.feed ??
      McFeed(servers: _servers, client: _client, isForeground: () => _repo.isForeground);

  // #567 - the work board's feed (read-only): polled only while the Board tab shows.
  // Made on first use (the Board tab), never by dispose: a feed it listens to may be gone by then.
  McBoardFeed? _boardFeed;
  McBoardFeed get _board => _boardFeed ??= McBoardFeed(feed: _feed, client: _client, isForeground: () => _repo.isForeground);

  // #603 - the Missions tab's feed (`GET /api/mc/sessions`): made on first use, polled only while the tab shows.
  McSessionsFeed? _sessionsFeed;
  McSessionsFeed get _sessions =>
      _sessionsFeed ??= McSessionsFeed(feed: _feed, client: _client, isForeground: () => _repo.isForeground);

  late final McSessionsActions _sessionsActions = McSessionsActions(
    client: _client,
    sessions: () => _repo.current,
    authority: () => _feed.servedBy,
    canMove: _repo.canMoveSession,
    changed: () => _sessions.hurry(),
  );

  /// Whether the Missions tab is offered: the server that answers Mission Control advertises `mc-sessions`
  /// (an older one would 404). Kept in state so the bars rebuild when it becomes known.
  bool _missionsShown = false;

  bool get _missionsOn {
    final sv = _feed.servedBy;
    return sv != null && _repo.supportsMcSessions(sv.baseUrl);
  }

  void _syncMissions() {
    final on = _missionsOn;
    if (on != _missionsShown && mounted) setState(() => _missionsShown = on);
  }

  /// Where Back from an item's page opened on the Board returns to (else Now).
  McTab _exitTo = McTab.now;

  void _openBoardSubject(String key) {
    _exitTo = McTab.board;
    _openSubject(key);
  }

  late final McAnalyst _analyst =
      widget.analyst ?? McAnalyst(servers: _servers, client: _client, preferred: () => _feed.servedBy);

  late final McAskThread _ask = McAskThread(_analyst);

  // #510 - a question card's final pick goes out through the existing answer paths (the
  // writers the board and the inbox use); the follow-ups and suggestions never come here.
  late final NeedsYouActions _needs = NeedsYouActions(
      repository: _repo,
      client: _client,
      input: runWithSessionInput,
      say: _say,
      // #718 - a reply the worker reports not taken returns its card, saying so. By session id alone:
      // a card names its server by the server's own name, which this app's configured name need not be.
      onNotTaken: (s) => _feed.lives.notTakenBy(null, s.id));
  late final McPickSender _picks =
      widget.picks ?? McPickSender(actions: _needs, sessions: () => _repo.current, currentAsk: _currentAsk);
  bool _needsMade = false;

  /// #179 for a pick sent as a reply: a CR the agent swallowed is said, as on the board.
  StreamSubscription<List<Session>>? _unconfirmed;

  /// The card's ask as the server reads it now; null once the card no longer waits ([McAnalyst.currentAsk]).
  Future<McQuestionAsk?> _currentAsk(McCard card) => _analyst.currentAsk(card.id);

  void _say(String text) {
    if (mounted) showTimedSnackBar(context, text);
  }

  /// The writers are made on first use (see [_needs]) and a reply's #179 verdict is watched.
  void _writersUsed() {
    _needsMade = true;
    _unconfirmed ??= _repo.sessions.listen(_needs.checkUnconfirmedReplies);
  }

  /// #550 - an answer that went out folds its card at once and is followed by quick re-reads of Now
  /// ([McFeed.answerWentOut]): the card leaves the server's list in a couple of seconds, well
  /// before the next poll. Every way of answering passes here, wherever the answer was typed.
  Future<bool> _sendPick(McCard card, String text, McQuestionAsk? shown) async {
    _writersUsed();
    final ok = await _picks.send(card, text, shown: shown);
    if (ok && mounted) _feed.answerWentOut(card, shown: text);
    return ok;
  }

  /// #531 - what the answer sheet may do: read the question on screen, send the answer panel's
  /// frames, send words, open the session, ask the Analyst. Whatever went out, Now is read again.
  late final McAnswerPort _answerPort = McAnswerPort(
    pendingQuestion: (card) {
      _writersUsed();
      return _picks.pendingQuestion(card);
    },
    answerQuestion: (card, shown, frames) async {
      _writersUsed();
      final ok = await _picks.answerQuestion(card, shown, frames);
      if (ok && mounted) _feed.answerWentOut(card);
      return ok;
    },
    send: (card, text) => _sendPick(card, text, null),
    openSession: (card) {
      if (card.sessionId != null) _openSession(card.sessionId!);
    },
    askAbout: (card) => McQuestionScope.openPanel(context, card: card, analyst: _analyst, onSend: _sendPick, askFirst: true),
    bringBack: (card) => _feed.bringBack(card),
  );

  // #571 - a card tapped opens its full context: the session's own last reply, the items it names
  // with their station, the decision with its options. The readers hold no state of their own; the
  // answer and Open session are the card's own paths ([_answer], [_openSession]).
  late final McCardContextReader _contexts = McCardContextReader(
    sessions: () => _repo.current,
    client: _client,
    subject: (key) => _feed.subject(key),
  );

  late final McCardContextPort _contextPort = McCardContextPort(
    reply: _contexts.reply,
    items: _contexts.items,
    openSubject: _openSubject,
    answer: _answer,
    openSession: (card) {
      if (card.sessionId != null) _openSession(card.sessionId!);
    },
  );

  /// A work item's page (a tap on an item of a card's sheet): through the projects navigator, like
  /// every other way to an item's page, so it sits under [McQuestionScope] and its cards keep the
  /// in-place answer and the context sheet.
  void _openSubject(String key) {
    setState(() => _tab = McTab.projects);
    WidgetsBinding.instance.addPostFrameCallback((_) => _projects.currentState?.openSubject(key));
  }

  /// Desktop: whether the Ask panel is open beside the tab.
  bool _askPanel = false;

  @override
  void initState() {
    super.initState();
    _missionsShown = _missionsOn;
    _feed.addListener(_syncMissions);
    widget.active?.addListener(_onActive);
    _onActive();
    _focus.addListener(_onFocus);
    // A tap that came before Mission Control was built (a cold start, the sessions home) waits here.
    if (_focus.pending != null) WidgetsBinding.instance.addPostFrameCallback((_) => _onFocus());
  }

  McFocus get _focus => widget.focus ?? McFocus.instance;

  /// #702 - the card a tap asked for, handed to every card ([McCardFocus]).
  final ValueNotifier<McCardFocusTarget?> _cardFocus = ValueNotifier<McCardFocusTarget?>(null);
  int _focusSeq = 0;
  Timer? _focusFade;

  /// #702 - a notification tap asked for a session's card ([McFocus]): Now is shown and read again,
  /// then ([planMcFocus]) the card is scrolled into view and outlined for a moment - or, with no card
  /// or no answer from the servers, the session opens over Mission Control. A newer tap wins.
  Future<void> _onFocus() async {
    final req = _focus.take();
    if (req == null || !mounted) return;
    final seq = ++_focusSeq;
    _cardFocus.value = null;
    if (_tab != McTab.now) setState(() => _tab = McTab.now);
    final fresh = await _feed.readFresh().timeout(kMcFocusReadWait, onTimeout: () => false);
    if (!mounted || seq != _focusSeq) return;
    switch (planMcFocus(req.sessionId, fresh: fresh, card: fresh ? _feed.cardForSession(req.sessionId) : null)) {
      case McFocusCard(:final card):
        _cardFocus.value = McCardFocusTarget(card.id, seq);
        _focusFade?.cancel();
        _focusFade = Timer(kMcFocusOutline, () {
          if (mounted && _cardFocus.value?.seq == seq) _cardFocus.value = null;
        });
      case McFocusSession(:final sessionId):
        // The read can take 8 s: do not pull the person out of a session they opened, or over the
        // sessions home, meanwhile.
        if (!_isActive || ModalRoute.of(context)?.isCurrent == false) return;
        _openSession(sessionId);
    }
  }

  @override
  void didUpdateWidget(MissionControlHome old) {
    super.didUpdateWidget(old);
    if (old.active != widget.active) {
      old.active?.removeListener(_onActive);
      widget.active?.addListener(_onActive);
      _onActive();
    }
  }

  @override
  void dispose() {
    widget.active?.removeListener(_onActive);
    _feed.active = false;
    _feed.removeListener(_syncMissions);
    _boardFeed?.dispose();
    _sessionsFeed?.dispose();
    if (widget.feed == null) _feed.dispose();
    _ask.dispose();
    _unconfirmed?.cancel();
    _focus.removeListener(_onFocus);
    _focusFade?.cancel();
    _cardFocus.dispose();
    if (_needsMade) _needs.dispose();
    super.dispose();
  }

  bool get _isActive => widget.active?.value ?? true;

  void _onActive() {
    _feed.active = _isActive;
    // The Sessions and Machines tabs poll on their own timers: they are dropped while
    // Mission Control is hidden and built again when it comes back.
    if (mounted) setState(() {});
  }

  void _openSession(String id, {Session? initial}) =>
      openSessionOnStack(Navigator.of(context), id, initialSession: initial);

  /// An ask (#526) is no wait - its session is moving on - so it is answered by a reply typed
  /// from its card, as is a possible unreported question. A wait (#531) is answered in place,
  /// on the answer sheet, never by leaving for the questions inbox.
  void _answer(McCard card) {
    if (card.usesReplyDialog) {
      showDialog<void>(
        context: context,
        builder: (_) => McAskReplyDialog(card: card, onSend: (c, text) => _sendPick(c, text, null)),
      );
    } else {
      McAnswerSheet.open(context, card: card, port: _answerPort);
    }
  }

  /// A project tapped on Now: that project's page, over Now.
  void _openProject(McProject p) {
    setState(() => _tab = McTab.projects);
    WidgetsBinding.instance.addPostFrameCallback((_) => _projects.currentState?.openProject(p.id));
  }

  /// A line tapped on Now: that line's page, over Now (#523).
  void _openLine(McLine l) => _openLineById(l.id);

  void _openLineById(String lineId) {
    setState(() => _tab = McTab.projects);
    WidgetsBinding.instance.addPostFrameCallback((_) => _projects.currentState?.openLine(lineId));
  }

  /// #561 - an effort tapped on the Running home: its page, over Running (Back returns to it).
  void _openEffort(McEffort e) => _openEffortById(e.id);

  /// #589 - a mission opened from the home: the same effort page.
  void _openEffortById(String id) {
    setState(() => _tab = McTab.projects);
    WidgetsBinding.instance.addPostFrameCallback((_) => _projects.currentState?.openEffort(id));
  }

  /// #589 - a message to a live session of a mission, typed only when the session can take a prompt
  /// (the server's gated prompt, on the session's own server). What became of it is said.
  Future<void> _message(McEffortSession s) async {
    final text = await showDialog<String>(context: context, builder: (_) => McMessageDialog(to: s.label));
    if (text == null || !mounted) return;
    final target = mcSessionById(_repo.current, s.id, s.server);
    if (target == null) {
      _say('This app does not know ${s.label}${s.server == null ? '' : ' on ${s.server}'}: nothing was sent');
      return;
    }
    try {
      final r = await _client(target.server).promptSession(s.id, text, card: 'say');
      _say(r.delivered ? 'Sent to ${s.label}' : '${s.label}: ${r.text}');
    } on ApiException catch (e) {
      _say('Not sent to ${s.label}: ${e.message}');
    } catch (e) {
      _say('Not sent to ${s.label}: $e');
    }
  }

  /// #588 - runs the remedy of a verdict (the server names it; [McRemedyRunner] turns a verb into the #558 route
  /// or the shared "Move under..." picker). What became of it is said, and the efforts are read again.
  late final McRemedyRunner _remedies = McRemedyRunner(
    sessions: () => _repo.current,
    client: _client,
    say: _say,
    refresh: () => _feed.refresh(show: true),
    moveUnderPicked: (session, api) => promptAndMoveSession(context, session, onChanged: () {}, api: api, sessions: _repo.current),
  );

  void _remedy(McVerdict verdict, McVerdictAction action) => unawaited(_remedies.run(verdict, action));

  Widget _body(McTab tab) => !_isActive && (tab == McTab.sessions || tab == McTab.machines || tab == McTab.board || tab == McTab.missions)
      ? const SizedBox.shrink()
      : switch (tab) {
        // #589 - the one home when the authority sends it; else (#561) the Running home when it sends
        // efforts; an older one keeps the Now screen.
        McTab.now => ListenableBuilder(
            listenable: _feed,
            builder: (context, _) => _feed.home != null
                ? McHomeView(
                    feed: _feed,
                    onAnswer: _answer,
                    onOpenSession: _openSession,
                    onOpenEffort: _openEffortById,
                    onOpenSubject: _openSubject,
                    onOpenLine: _openLineById,
                    onStartWork: (item, projectId) => _startWork(projectId: projectId, subjectKeys: [item.key]),
                    onStartMission: (m) => _startMission(m.effort),
                    onMessage: _message,
                    onRemedy: _remedy)
                : _feed.efforts == null
                ? McNowView(
                    feed: _feed,
                    onAnswer: _answer,
                    onOpenSession: _openSession,
                    onOpenProject: _openProject,
                    onOpenLine: _openLine)
                : McRunningView(
                    feed: _feed,
                    onAnswer: _answer,
                    onOpenSession: _openSession,
                    onOpenEffort: _openEffort,
                    onOpenLine: _openLineById,
                    onStartWork: (item, projectId) => _startWork(projectId: projectId, subjectKeys: [item.key]),
                    onOpenSubject: _openSubject,
                    onRemedy: _remedy),
          ),
        McTab.projects => McProjectsNavigator(
            key: _projects,
            feed: _feed,
            onAnswer: _answer,
            onOpenSession: _openSession,
            onStartWork: (projectId) => _startWork(projectId: projectId),
            onStartMission: _startMission,
            onRemedy: _remedy,
            actions: _actions(McTab.projects),
            active: _isActive,
            // Late by a frame: only while that page is still what shows (a rail tap may have moved on).
            onExit: () {
              if (mounted && _tab == McTab.projects) {
                setState(() => _tab = _exitTo);
                _exitTo = McTab.now;
              }
            },
          ),
        McTab.sessions => (widget.sessionsBoardBuilder ??
            (open) => WorkBoardScreen(
                  embedded: true,
                  onOpenSession: open,
                  onOpenInbox: questionsPageShown ? () => pushInbox(Navigator.of(context)) : null,
                ))((s) => _openSession(s.id, initial: s)),
        McTab.missions => McSessionsHomeView(
            feed: _sessions,
            actions: _sessionsActions,
            onOpenSession: _openSession,
          ),
        McTab.board => McBoardView(feed: _board, onOpenSession: _openSession, onOpenSubject: _openBoardSubject),
        McTab.ask => KeyedSubtree(key: const ValueKey('mc-ask-tab'), child: _askView()),
        McTab.machines => McMachinesView(
            servers: _servers,
            client: _client,
            repository: widget.repository,
            onOpenSession: (s) => _openSession(s.id, initial: s),
          ),
      };

  /// The one conversation, as the phone's tab or the desktop panel.
  Widget _askView() => ListenableBuilder(
        listenable: _feed,
        builder: (context, _) => McAskView(
          thread: _ask,
          projects: _feed.now?.projects ?? const [],
          onOpenSession: (id) => _openSession(id),
        ),
      );

  Widget _askPanelView(BuildContext context) => SizedBox(
        key: const ValueKey('mc-ask-panel'),
        width: 440,
        child: Scaffold(
          appBar: AppBar(
            automaticallyImplyLeading: false,
            title: const Text('Ask'),
            actions: [
              IconButton(
                key: const ValueKey('mc-ask-panel-close'),
                tooltip: 'Close Ask',
                icon: const Icon(Icons.close),
                onPressed: () => setState(() => _askPanel = false),
              ),
            ],
          ),
          body: _askView(),
        ),
      );

  /// #512 - the one Start work entry point; [projectId] preselects a project.
  void _startWork({String? projectId, List<String> subjectKeys = const [], McStartMission? mission}) =>
      showStartWorkSheet(context,
          feed: _feed,
          projectId: projectId,
          subjectKeys: subjectKeys,
          mission: mission,
          onSay: _say,
          onOpenSession: (id, initial) => _openSession(id, initial: initial));

  /// #593 - a new session for a mission: Start work with the mission's project and items, opened
  /// under its live lead. The project is the home's (#589); off the home, the sheet's first.
  void _startMission(McEffort e) {
    String? project;
    for (final p in _feed.home?.projects ?? const <McHomeProject>[]) {
      for (final x in p.missions) {
        if (x.id == e.id) project = x.project;
      }
    }
    _startWork(
        projectId: project == null || project == 'other' ? null : project,
        subjectKeys: mcMissionPrefill([for (final i in e.items) i.key]),
        mission: McStartMission(id: e.id, name: e.name));
  }

  /// #603 - New session from the Missions tab: the sheet offers "Part of" a mission for every row.
  void _newSession() {
    final servers = _servers();
    if (servers.isEmpty) {
      _say('Add a server first');
      return;
    }
    final served = _feed.servedBy;
    final initial = servers.firstWhere((s) => s.baseUrl == served?.baseUrl, orElse: () => servers.first);
    showNewSessionSheet(
      context,
      servers: servers,
      initialServer: initial,
      missions: [for (final r in _sessions.home?.rows ?? const <McSessionRow>[]) NewSessionMission(id: r.id, name: r.label)],
      onCreated: (s) {
        _sessions.hurry();
        _openSession(s.id, initial: s);
      },
    );
  }

  /// The bar's buttons for the tab SHOWN (a tab gone from the bar shows Now: its buttons go with it).
  List<Widget> _actions(McTab shown) => [
        if (shown == McTab.now || shown == McTab.projects)
          IconButton(
            key: const ValueKey('mc-start-work'),
            tooltip: 'Start work',
            icon: const Icon(Icons.play_circle_outline),
            onPressed: _startWork,
          ),
        if (shown == McTab.missions) ...[
          IconButton(
            key: const ValueKey('mc-sessions-new'),
            tooltip: 'New session',
            icon: const Icon(Icons.add),
            onPressed: _newSession,
          ),
          IconButton(
            key: const ValueKey('mc-sessions-refresh'),
            tooltip: 'Refresh',
            icon: const Icon(Icons.refresh),
            onPressed: () => _sessions.refresh(force: true, show: true),
          ),
        ],
        if (_tab == McTab.board)
          IconButton(
            key: const ValueKey('mc-board-refresh'),
            tooltip: 'Refresh (reads the trackers again)',
            icon: const Icon(Icons.refresh),
            onPressed: () => _board.refresh(candidates: true, force: true),
          ),
        if (_tab == McTab.now)
          IconButton(
            key: const ValueKey('mc-refresh'),
            tooltip: 'Refresh',
            icon: const Icon(Icons.refresh),
            onPressed: () => _feed.refresh(show: true),
          ),
        IconButton(
          key: const ValueKey('mc-to-sessions-home'),
          tooltip: 'Back to the sessions home',
          icon: const Icon(Icons.swap_horiz),
          onPressed: widget.onShowSessionsHome,
        ),
        IconButton(
          tooltip: 'Settings',
          icon: const Icon(Icons.settings_outlined),
          onPressed: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => SettingsScreen())),
        ),
      ];

  @override
  Widget build(BuildContext context) => _buildUiScreen(context);

  Widget _buildUiScreen(BuildContext context) {
    // #510 - every question card below (Now, a subject) opens its panel through this.
    return McQuestionScope(
        analyst: _analyst,
        onSend: _sendPick,
        onAnswer: _answer,
        answerPort: _answerPort,
        contextPort: _contextPort,
        lives: _feed.lives,
        child: McCardFocus(notifier: _cardFocus, child: _layout()));
  }

  Widget _layout() {
    return LayoutBuilder(builder: (context, box) {
      final wide = box.maxWidth >= AdaptiveHome.splitBreakpoint;
      final tabs = [
        for (final t in wide ? McTab.desktopTabs : McTab.phoneTabs)
          if (t != McTab.missions || _missionsShown) t,
      ];
      // A tab the other layout has (Sessions on a phone, Ask on desktop) shows Now: the
      // choice is kept, so turning back shows it again.
      // A line or project opened from Now shows over Now, which stays lit in the bar.
      final shown = _tab == McTab.projects || tabs.contains(_tab) ? _tab : McTab.now;
      final index = tabs.indexOf(shown == McTab.projects ? _exitTo : shown);
      // The Sessions board and the Projects navigator bring their own bars.
      final page = shown == McTab.sessions || shown == McTab.projects
          ? _body(shown)
          : Scaffold(
              appBar: AppBar(
                automaticallyImplyLeading: false,
                title: Text(shown == McTab.now ? 'Mission Control' : shown.label),
                actions: _actions(shown),
              ),
              body: _body(shown),
            );
      // #608 - named by the tab on screen, which is not always the one chosen (above).
      final body = UiScreen(key: _bodyScreen, name: 'mc-${shown.name}', child: page);
      if (wide) {
        return Scaffold(
          key: const ValueKey('mc-home-wide'),
          body: Row(children: [
            NavigationRail(
              key: const ValueKey('mc-rail'),
              selectedIndex: index,
              labelType: NavigationRailLabelType.all,
              // Reachable from every tab, the Sessions board (which has its own bar) too.
              trailing: Column(mainAxisSize: MainAxisSize.min, children: [
                IconButton(
                  key: const ValueKey('mc-ask-panel-toggle'),
                  tooltip: _askPanel ? 'Close Ask' : 'Ask a question',
                  isSelected: _askPanel,
                  icon: const Icon(Icons.forum_outlined),
                  selectedIcon: const Icon(Icons.forum),
                  onPressed: () => setState(() => _askPanel = !_askPanel),
                ),
                IconButton(
                  key: const ValueKey('mc-rail-to-sessions-home'),
                  tooltip: 'Back to the sessions home',
                  icon: const Icon(Icons.swap_horiz),
                  onPressed: widget.onShowSessionsHome,
                ),
              ]),
              onDestinationSelected: (i) => setState(() {
                _exitTo = McTab.now;
                _tab = tabs[i];
              }),
              destinations: [
                for (final t in tabs)
                  NavigationRailDestination(
                    icon: Icon(t.icon, key: ValueKey('mc-nav-${t.name}')),
                    selectedIcon: Icon(t.selectedIcon),
                    label: Text(t.label),
                  ),
              ],
            ),
            const VerticalDivider(width: 1),
            Expanded(child: body),
            if (_askPanel) ...[const VerticalDivider(width: 1), _askPanelView(context)],
          ]),
        );
      }
      return Scaffold(
        key: const ValueKey('mc-home-narrow'),
        body: body,
        bottomNavigationBar: NavigationBar(
          key: const ValueKey('mc-bottom-bar'),
          selectedIndex: index,
          onDestinationSelected: (i) => setState(() {
            _exitTo = McTab.now;
            _tab = tabs[i];
          }),
          destinations: [
            for (final t in tabs)
              NavigationDestination(
                icon: Icon(t.icon, key: ValueKey('mc-nav-${t.name}')),
                selectedIcon: Icon(t.selectedIcon),
                label: t.label,
              ),
          ],
        ),
      );
    });
  }
}

/// Says which later issue fills a place that is not built yet.
class McPlaceholderNote extends StatelessWidget {
  const McPlaceholderNote(this.text, {super.key});
  final String text;

  @override
  Widget build(BuildContext context) {
    return Card(
      margin: EdgeInsets.zero,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          const Icon(Icons.construction_outlined, size: 18),
          const SizedBox(width: 8),
          Expanded(child: Text(text, style: Theme.of(context).textTheme.bodySmall)),
        ]),
      ),
    );
  }
}
