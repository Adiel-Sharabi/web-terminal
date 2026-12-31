// #507 / #513 - Mission Control, the app's one home.
//
// Three places, the same on a desktop (a side nav, at or above [kDesktopSplitWidth]) and on a
// phone (a bottom bar): Now, Browse, Resources.
//  - Now: every card that waits on the person, then the work in progress, by work item or by mission
//    (#513: Missions is a grouping inside Now, no tab).
//  - Browse: Sessions - the session list with its split pane on a wide window (the sessions home that used
//    to be a second home, [AdaptiveHome]) - and Board, the work items' board. Sessions is built the first
//    time it is shown and then kept, so its list, filters and pane survive a switch.
//  - Resources: the Claude accounts, the machines and the leases (#1034).
// Lines (#523) is the lines of work, each line's page and each subject's (#508, #509; the projects, on a
// server with no lines), in its own navigator, over Now.
//
// A session opens on the app's one session stack over Mission Control (or in the Sessions split's pane),
// so Back returns here. A card is answered in place (#531): "Answer" opens the answer sheet, a route over
// Mission Control.

import 'dart:async';

import 'package:flutter/foundation.dart' show defaultTargetPlatform;
import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart' show ScrollDirection;
import 'package:shared_preferences/shared_preferences.dart';

import '../../api/api_client.dart';
import '../../api/mc_ask_models.dart';
import '../../api/mc_models.dart';
import '../../services/mc_analyst.dart';
import '../../services/mc_card_context.dart';
import '../../api/models.dart';
import '../../services/app_config.dart';
import '../../services/mc_board_feed.dart';
import '../../services/mc_card_life.dart';
import '../../services/mc_hold.dart';
import '../../services/mc_feed.dart';
import '../../services/mc_focus.dart';
import '../../services/mc_pick_sender.dart';
import '../../services/mc_remedy.dart';
import '../../services/mc_sessions_actions.dart';
import '../../services/mc_sessions_feed.dart';
import '../../services/needs_you_actions.dart';
import '../../services/request_popup.dart';
import '../../services/session_input.dart';
import '../../services/session_repository.dart';
import '../../services/session_selection.dart';
import '../../widgets/new_session_sheet.dart' show NewSessionMission, showNewSessionSheet;
import '../../widgets/session_action_sheet.dart' show promptAndMoveSession;
import '../../widgets/timed_snack_bar.dart';
import '../adaptive_home.dart';
import '../session_screen.dart' show SessionRoute, openSessionOnStack;
import '../settings_screen.dart';
import 'answer_sheet.dart';
import 'ask_reply_dialog.dart';
import 'board_view.dart';
import 'card_context_sheet.dart' show McCardContextPort;
import 'card_focus.dart';
import 'card_route.dart';
import 'home_view.dart';
import 'now_pane.dart';
import 'project_view.dart';
import 'question_panel.dart';
import 'resources_view.dart';
import 'start_work_sheet.dart';
import '../../services/ui_events.dart';
import '../../util/window_layout.dart';
import '../../theme/app_theme.dart';

/// #702 - how long a notification tap waits for a fresh Now before it opens the session instead.
const Duration kMcFocusReadWait = Duration(seconds: 8);

/// #702 - how long the card a tap asked for stays outlined.
const Duration kMcFocusOutline = Duration(seconds: 4);

/// Every place Mission Control can show; [tabs] are the ones in the nav, on a desktop and a phone alike.
enum McTab {
  now('Now', Icons.bolt_outlined, Icons.bolt),
  // #513 - Sessions and Board, one place ([McBrowse]).
  browse('Browse', Icons.view_list_outlined, Icons.view_list),
  projects('Lines', Icons.account_tree_outlined, Icons.account_tree),
  resources('Resources', Icons.speed_outlined, Icons.speed);

  const McTab(this.label, this.icon, this.selectedIcon);
  final String label;
  final IconData icon;
  final IconData selectedIcon;

  // No Lines tab (owner, 2026-11-26): the home is what runs. [projects] is still a place - a
  // line or project tapped on Now opens there, over Now, and Back returns to Now.
  static const List<McTab> tabs = [now, browse, resources];
}

/// #513 - what Browse shows: the sessions (the session list, with its split pane on a wide window) or the
/// work items' board.
enum McBrowse {
  sessions('Sessions'),
  board('Board');

  const McBrowse(this.label);
  final String label;
}

/// #513 - how Now's In progress is grouped, kept on the device: by mission when this holds `missions`.
const String kMcNowGroupPrefsKey = 'mc.now.group';

class MissionControlHome extends StatefulWidget {
  const MissionControlHome({
    super.key,
    this.startOnSessions = false,
    this.feed,
    this.servers,
    this.clientFactory,
    this.repository,
    this.sessionsHomeBuilder,
    this.analyst,
    this.picks,
    this.focus,
  });

  /// #513 - open on Browse, Sessions (the person chose it, [LaunchSettings]); else on Now.
  final bool startOnSessions;

  /// Where a notification tap asks for a session's card (#702); defaults to [McFocus.instance].
  final McFocus? focus;

  /// Test seam: what sends an answer to a card's session.
  @visibleForTesting
  final McPickSender? picks;

  /// Injectable for tests; defaults to a feed over [AppConfig.servers].
  final McFeed? feed;

  /// Injectable for tests; defaults to [AppConfig.servers].
  final List<ServerConfig> Function()? servers;

  /// Injectable for tests; defaults to `ApiClient.new`.
  final ApiClient Function(ServerConfig server)? clientFactory;

  /// Injectable for tests; defaults to [SessionRepository.instance].
  final SessionRepository? repository;

  /// Test seam: Browse's Sessions, given whether it is on screen. Defaults to [AdaptiveHome].
  @visibleForTesting
  final Widget Function({required bool visible})? sessionsHomeBuilder;

  /// Injectable for tests; defaults to an [McAnalyst] over [servers] that asks the
  /// feed's server first.
  final McAnalyst? analyst;

  @override
  State<MissionControlHome> createState() => _MissionControlHomeState();
}

class _MissionControlHomeState extends State<MissionControlHome> with WidgetsBindingObserver {
  late McTab _tab = widget.startOnSessions ? McTab.browse : McTab.now;

  /// #513 - what Browse shows; kept while another tab is on screen.
  late McBrowse _browse = McBrowse.sessions;

  /// #513 - Browse's Sessions is built the first time it is shown, then kept (hidden, its pane empty).
  late bool _sessionsBuilt = widget.startOnSessions;
  final GlobalKey _sessionsSlot = GlobalKey(debugLabel: 'mc-browse-sessions');

  /// #513 - Now's In progress grouped by mission ([kMcNowGroupPrefsKey]).
  bool _groupByMission = false;

  /// The person chose a grouping this run: the saved one, still loading, must not overwrite it.
  bool _groupChosen = false;

  /// What Now needs to group by mission; null when the authority does not offer missions.
  McNowMissions? get _nowMissions => _missionsShown
      ? McNowMissions(
          feed: _sessions,
          actions: _sessionsActions,
          grouped: _groupByMission,
          onGroup: _setGroup,
          onNewSession: _newSession)
      : null;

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

  // #603 - the missions' feed (`GET /api/mc/sessions`): made on first use, polled only while Now's In progress
  // is grouped by mission or a mission's page is open (#513).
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

  /// Whether Now offers grouping by mission: the server that answers Mission Control advertises `mc-sessions`
  /// (an older one would 404). Kept in state so Now rebuilds when it becomes known.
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

  /// #513 - something asked the Sessions split's pane to show a session or the Supervisor
  /// ([SessionSelection.asked]): Browse's Sessions comes forward, so the answer is seen - also when the pane
  /// already shows it. Only once Sessions is built: until then there is no split to ask.
  void _onAsked() {
    if (!mounted || !_sessionsBuilt) return;
    if (_tab == McTab.browse && _browse == McBrowse.sessions) return;
    setState(() {
      _exitTo = McTab.now;
      _tab = McTab.browse;
      _browse = McBrowse.sessions;
    });
  }

  Future<void> _loadGroup() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      final on = prefs.getString(kMcNowGroupPrefsKey) == 'missions';
      if (mounted && !_groupChosen && on != _groupByMission) setState(() => _groupByMission = on);
    } catch (_) {
      // Unread is the default grouping.
    }
  }

  void _setGroup(bool missions) {
    _groupChosen = true;
    setState(() => _groupByMission = missions);
    unawaited(() async {
      try {
        final prefs = await SharedPreferences.getInstance();
        await prefs.setString(kMcNowGroupPrefsKey, missions ? 'missions' : 'items');
      } catch (_) {
        // Unsaved: it holds for this run only.
      }
    }());
  }

  /// #1028 - the card beside Now's list: kept across a fold and a tab away.
  final McNowSelection _nowSelection = McNowSelection();

  /// #707 - the phone's New session button hides while a list scrolls down.
  final ValueNotifier<bool> _fabShown = ValueNotifier<bool>(true);

  void _openBoardSubject(String key) {
    _exitTo = McTab.browse;
    _openSubject(key);
  }

  late final McAnalyst _analyst =
      widget.analyst ?? McAnalyst(servers: _servers, client: _client, preferred: () => _feed.servedBy);

  // #510 - a question card's final pick goes out through the existing answer paths (the
  // writers the board uses); the follow-ups and suggestions never come here.
  late final NeedsYouActions _needs = NeedsYouActions(
      repository: _repo,
      client: _client,
      input: runWithSessionInput,
      say: _say,
      // #718 - a reply the worker reports not taken returns its card, saying so. By session id alone:
      // a card names its server by the server's own name, which this app's configured name need not be.
      onNotTaken: (s) => _feed.lives.notTakenBy(null, s.id));
  late final McPickSender _picks =
      widget.picks ??
      McPickSender(
          actions: _needs,
          sessions: () => _repo.current,
          currentAsk: _currentAsk,
          // #780 - a refused answer leaves its reason on the card and in the card log, the sheet's too.
          onRefused: (card, slug, words) => _feed.lives.sendRefused(card, slug, words));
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
    offersBringBack: () => _feed.canBringBack,
    lives: _feed.lives,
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

  @override
  void initState() {
    super.initState();
    _missionsShown = _missionsOn;
    _feed.addListener(_syncMissions);
    _feed.active = true;
    _popup.attach(_feed);
    unawaited(_loadGroup());
    SessionSelection.instance.asked.addListener(_onAsked);
    WidgetsBinding.instance.addObserver(this);
    _focus.addListener(_onFocus);
    // A tap that came before Mission Control was built (a cold start, the sessions home) waits here.
    if (_focus.pending != null) WidgetsBinding.instance.addPostFrameCallback((_) => _onFocus());
  }

  McFocus get _focus => widget.focus ?? McFocus.instance;

  /// #829 - the request pop-up reads this screen's feed.
  RequestPopup get _popup => RequestPopup.instance;

  /// #702 - the card a tap asked for, handed to every card ([McCardFocus]).
  final ValueNotifier<McCardFocusTarget?> _cardFocus = ValueNotifier<McCardFocusTarget?>(null);
  int _focusSeq = 0;

  /// The newest tap wins; apart from [_focusSeq], so a fold never drops a tap still being read.
  int _tapSeq = 0;
  Timer? _focusFade;

  /// #702 - a notification tap asked for a session's card ([McFocus]): Now is shown and read again,
  /// then ([planMcFocus]) the card is scrolled into view and outlined for a moment - or, with no card
  /// or no answer from the servers, the session opens over Mission Control. A newer tap wins.
  Future<void> _onFocus() async {
    final req = _focus.take();
    if (req == null || !mounted) return;
    final seq = ++_tapSeq;
    _cardFocus.value = null;
    if (req.toSession) {
      _openSession(req.sessionId); // #830 - no wait for a read of Now
      return;
    }
    // #1025 - another session's screen, held after a fold, must not come up over the answer.
    final selection = SessionSelection.instance;
    if (selection.heldId != req.sessionId) selection.releaseHeld(req.sessionId);
    if (_tab != McTab.now) setState(() => _tab = McTab.now);
    final fresh = await _feed.readFresh().timeout(kMcFocusReadWait, onTimeout: () => false);
    if (!mounted || seq != _tapSeq) return;
    switch (planMcFocus(req.sessionId, fresh: fresh, card: fresh ? _feed.cardForSession(req.sessionId) : null)) {
      case McFocusCard(:final card):
        _outline(card.id);
      case McFocusSession(:final sessionId):
        // The read can take 8 s: do not pull the person out of a session they opened meanwhile.
        if (ModalRoute.of(context)?.isCurrent == false) return;
        _openSession(sessionId);
      case McFocusNow():
        break; // #763 - no session to open, and no request waits any more: Now is on screen.
    }
  }

  /// Scrolls the list to card [cardId] and outlines it for a moment; [open]: opens it too.
  void _outline(String cardId, {bool open = false}) {
    final seq = ++_focusSeq;
    _cardFocus.value = McCardFocusTarget(cardId, seq, open: open);
    _focusFade?.cancel();
    _focusFade = Timer(kMcFocusOutline, () {
      if (mounted && _cardFocus.value?.seq == seq) _cardFocus.value = null;
    });
  }

  @override
  void dispose() {
    _fabShown.dispose();
    _nowSelection.dispose();
    WidgetsBinding.instance.removeObserver(this);
    SessionSelection.instance.asked.removeListener(_onAsked);
    _feed.active = false;
    _feed.removeListener(_syncMissions);
    _popup.detach(_feed);
    _boardFeed?.dispose();
    _sessionsFeed?.dispose();
    if (widget.feed == null) _feed.dispose();
    _unconfirmed?.cancel();
    _focus.removeListener(_onFocus);
    _focusFade?.cancel();
    _cardFocus.dispose();
    if (_needsMade) _needs.dispose();
    super.dispose();
  }

  /// A page the person drills into: a session opened from it goes over it, so Back keeps the place.
  bool get _onDeepPage =>
      _tab == McTab.projects || _tab == McTab.resources || (_tab == McTab.browse && _browse == McBrowse.board);

  /// Every session Mission Control opens (a card, a sheet, New session, a tapped notification):
  /// beside the list while a touch window is split (#76, #1025), else - and from a project page,
  /// the board or the resources - over Mission Control.
  void _openSession(String id, {Session? initial}) {
    if (!_touchSplit || _onDeepPage) {
      // #792 - the session screen is pushed above Mission Control's tree: it carries the scope, so it can show
      // this session's cards. Taken now, so the pushed route never reads this State after it is gone.
      openSessionOnStack(context, id, initialSession: initial, scope: _scope(const SizedBox.shrink()));
      return;
    }
    Navigator.of(context).popUntil((r) => r.isFirst);
    _showInPane(id, initial: initial);
  }

  /// Puts session [id] beside the list; Back returns to the tab it was opened from.
  void _showInPane(String id, {Session? initial}) {
    final from = _tab;
    final browse = _browse;
    final fromList = from == McTab.browse && browse == McBrowse.sessions;
    _showSessions();
    SessionSelection.instance.select(id,
        initial: initial,
        back: fromList
            ? null
            : () {
                if (mounted) {
                  setState(() {
                    _tab = from;
                    _browse = browse;
                  });
                }
              });
  }

  /// Whether this window now shows the list beside the session, on a touch device (#1025).
  bool get _touchSplit {
    if (!isTouchPlatform(defaultTargetPlatform)) return false;
    final view = View.of(context);
    final size = view.physicalSize / view.devicePixelRatio;
    return splitsListAndSession(window: size, width: size.width, platform: defaultTargetPlatform);
  }

  bool _wasTouchSplit = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _wasTouchSplit = _touchSplit;
  }

  /// #1025 - the window changed shape (a fold, an unfold, split screen). Watched here and not in the
  /// split, which is covered by the pushed session or not built yet.
  @override
  void didChangeMetrics() {
    if (!mounted) return;
    final split = _touchSplit;
    final was = _wasTouchSplit;
    _wasTouchSplit = split;
    if (split && !was) {
      // #1028 - a session over the list comes first; else a card opened on Now.
      if (SessionRoute.allOn(Navigator.of(context)).isNotEmpty) {
        _moveSessionIntoPane();
      } else {
        _moveCardIntoPane();
      }
    } else if (!split && was) {
      _moveCardOutOfPane();
    }
  }

  static Route<dynamic>? _topRoute(NavigatorState navigator) {
    Route<dynamic>? top;
    navigator.popUntil((r) {
      top = r;
      return true;
    });
    return top;
  }

  /// #1028 - unfolding with a card's page open on Now: it becomes the pane's card. The page goes; what was
  /// typed or picked on it is the card's draft, and a send it started runs on. Nothing is sent here.
  void _moveCardIntoPane() {
    if (!mounted || !_touchSplit || _tab != McTab.now) return;
    final navigator = Navigator.of(context);
    final routes = McCardRoute.allOn(navigator);
    if (routes.isEmpty) return;
    final top = _topRoute(navigator);
    if (top is! McCardRoute) {
      // A page or dialog over the card stays: try again when it goes.
      if (top != null) unawaited(top.popped.then((_) => _moveCardIntoPane()));
      return;
    }
    _nowSelection.select(top.card);
    for (final r in routes) {
      navigator.removeRoute(r);
    }
  }

  /// #1028 - folding with a card the person chose beside the list: its answer sheet when words or picks wait
  /// on a question or a wait, else its place in the list. Nothing is sent, picked or approved.
  void _moveCardOutOfPane() {
    final card = _nowSelection.card;
    // Under a page or dialog nothing is pushed or scrolled.
    if (!mounted || _tab != McTab.now || card == null || ModalRoute.of(context)?.isCurrent == false) return;
    final lives = _feed.lives;
    final typed = !(lives.peekDraft(card)?.isBlank ?? true);
    if (!_nowSelection.chosen && !typed) return;
    final open = _nowSelection.state != McHeldState.gone && (lives.of(card.id)?.state ?? McLife.open) == McLife.open;
    if (open && typed && (card.kind == 'question' || card.kind == 'wait')) {
      McAnswerSheet.open(context, card: card, port: _answerPort);
    } else {
      _outline(card.id, open: open);
    }
  }

  /// Unfolding with a session open over the list: it becomes the pane's session, same State.
  void _moveSessionIntoPane() {
    if (!mounted || !_touchSplit) return;
    final navigator = Navigator.of(context);
    final routes = SessionRoute.allOn(navigator);
    if (routes.isEmpty) return;
    final route = routes.last;
    // A page under a session cannot stay over the split and must not be lost: the session
    // keeps its route, and the person goes back the way they came.
    if (routes.any((r) => !(r.below?.isFirst ?? true) && r.below is! SessionRoute)) return;
    // A page over the session (Settings, a full-screen sheet) stays: try again when it goes.
    final top = _topRoute(navigator);
    // Both the route right over the session and the top one: a dialog may hide the page under it.
    for (final over in [route.above, top]) {
      if (over is PageRoute && over is! SessionRoute) {
        unawaited(over.popped.then((_) => _moveSessionIntoPane()));
        return;
      }
    }
    SessionSelection.instance.adoptPaneKey(route.sessionId, route.screenKey);
    _showInPane(route.sessionId);
    // Gone in this same frame, so the pane can take the screen's key.
    for (final r in routes) {
      navigator.removeRoute(r);
    }
  }

  void _showSessions() => setState(() {
        _exitTo = McTab.now;
        _tab = McTab.browse;
        _browse = McBrowse.sessions;
        _sessionsBuilt = true;
      });

  /// An ask (#526) is no wait - its session is moving on - so it is answered by a reply typed
  /// from its card, as is a possible unreported question. A wait (#531) is answered in place,
  /// on the answer sheet, without leaving.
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

  /// A line tapped on Now: that line's page, over Now (#523).
  void _openLineById(String lineId) {
    setState(() => _tab = McTab.projects);
    WidgetsBinding.instance.addPostFrameCallback((_) => _projects.currentState?.openLine(lineId));
  }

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
    // #961 - no `show`: a remedy changes the rows (drawn live); the cards above them hold still.
    refresh: () => _feed.refresh(),
    moveUnderPicked: (session, api) => promptAndMoveSession(context, session, onChanged: () {}, api: api, sessions: _repo.current),
  );

  void _remedy(McVerdict verdict, McVerdictAction action) => unawaited(_remedies.run(verdict, action));

  /// [wide]: Mission Control is at least [kDesktopSplitWidth] wide; narrower, Now's cards show
  /// the phone face (#662).
  Widget _body(McTab tab, {bool wide = true}) => switch (tab) {
        McTab.now => ListenableBuilder(
            listenable: _feed,
            builder: (context, _) => McHomeView(
                feed: _feed,
                onAnswer: _answer,
                onOpenSession: _openSession,
                onOpenEffort: _openEffortById,
                onOpenSubject: _openSubject,
                onOpenLine: _openLineById,
                onStartWork: (item, projectId) => _startWork(projectId: projectId, subjectKeys: [item.key]),
                onStartMission: (m) => _startMission(m.effort),
                onMessage: _message,
                onRemedy: _remedy,
                phone: !wide,
                missions: _nowMissions,
                selection: _nowSelection),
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
            // Late by a frame: only while that page is still what shows (a rail tap may have moved on).
            onExit: () {
              if (mounted && _tab == McTab.projects) {
                setState(() => _tab = _exitTo);
                _exitTo = McTab.now;
              }
            },
          ),
        // Browse's Sessions is not built here: it is kept apart ([_sessionsHome]).
        McTab.browse => _browse == McBrowse.board
            ? McBoardView(feed: _board, onOpenSession: _openSession, onOpenSubject: _openBoardSubject)
            : const SizedBox.shrink(),
        McTab.resources => McResourcesView(
            servers: _servers,
            client: _client,
            repository: widget.repository,
            onOpenSession: (s) => _openSession(s.id, initial: s),
          ),
      };

  /// #512 - Start work, from something shown (an idle item, a mission, a project): [projectId] preselects it.
  /// The button on every tab is [_newSession] (#970).
  void _startWork({required String? projectId, List<String> subjectKeys = const [], McStartMission? mission}) =>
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

  /// #603, #970 - New session: the button on every tab, and the one under Now's missions. The sheet
  /// offers "Part of" a mission for every row while the missions are on screen: off it their list is not
  /// read, and an old one would offer a mission that has closed.
  void _newSession() {
    final servers = _servers();
    if (servers.isEmpty) {
      _say('Add a server first');
      return;
    }
    final served = _feed.servedBy;
    final initial = servers.firstWhere((s) => s.baseUrl == served?.baseUrl, orElse: () => servers.first);
    final rows = _sessions.active ? _sessions.home?.rows : null;
    showNewSessionSheet(
      context,
      servers: servers,
      initialServer: initial,
      missions: [for (final r in rows ?? const <McSessionRow>[]) NewSessionMission(id: r.id, name: r.label)],
      onCreated: (s) {
        _sessions.hurry();
        _openSession(s.id, initial: s);
      },
    );
  }

  /// The bar's buttons for the tab SHOWN; [newSession]: New session is one of them (#1028).
  List<Widget> _actions(McTab shown, {bool newSession = false}) => [
        if (newSession)
          IconButton(
            key: const ValueKey('mc-new-session'),
            tooltip: 'New session',
            icon: const Icon(Icons.add),
            onPressed: _newSession,
          ),
        if (shown == McTab.browse && _browse == McBrowse.board)
          IconButton(
            key: const ValueKey('mc-board-refresh'),
            tooltip: 'Refresh (reads the trackers again)',
            icon: const Icon(Icons.refresh),
            onPressed: () => _board.refresh(candidates: true, force: true),
          ),
        if (shown == McTab.now) McRefreshButton(feed: _feed, missions: _nowMissions),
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
    return _scope(McCardFocus(notifier: _cardFocus, child: _layout()));
  }

  /// The scope every card below reads. A session opened from here carries it too ([_openSession]).
  McQuestionScope _scope(Widget child) => McQuestionScope(
      analyst: _analyst,
      onSend: _sendPick,
      onAnswer: _answer,
      answerPort: _answerPort,
      contextPort: _contextPort,
      lives: _feed.lives,
      feed: _feed,
      child: child);

  /// #513 - Browse's switch between Sessions and Board: the title of its bar.
  Widget _browseSwitch() => SegmentedButton<McBrowse>(
        key: const ValueKey('mc-browse-switch'),
        showSelectedIcon: false,
        segments: [
          for (final b in McBrowse.values)
            ButtonSegment(value: b, label: Text(b.label, key: ValueKey('mc-browse-${b.name}'))),
        ],
        selected: {_browse},
        onSelectionChanged: (v) => setState(() {
          _browse = v.first;
          _fabShown.value = true;
        }),
      );

  /// #513 - Browse's Sessions: the session list (with its split pane on a wide window) under Browse's bar.
  /// Built once and then kept: hidden, it takes no keys, runs no animations and empties its pane (no
  /// session socket, keyboard hook or board poll behind another tab); its selection is kept.
  Widget _sessionsHome({required bool visible}) {
    final home = (widget.sessionsHomeBuilder ??
        ({required bool visible}) => AdaptiveHome(showPane: visible))(visible: visible);
    return ExcludeFocus(
      excluding: !visible,
      child: TickerMode(
        enabled: visible,
        child: Column(key: _sessionsSlot, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          // Sessions brings its own bar (the list's); Browse's switch sits above it.
          Material(
            color: AppColors.surface,
            child: SafeArea(
              bottom: false,
              child: SizedBox(
                height: 56,
                child: Row(children: [const SizedBox(width: 16), _browseSwitch(), const Spacer()]),
              ),
            ),
          ),
          // The Builder is load-bearing (#815): this State's own context sits ABOVE Mission Control's Scaffold,
          // so its MediaQuery still carries the keyboard that Scaffold already made room for. Read from there,
          // the list's Scaffold took the keyboard off a second time and nothing of the list was left on a phone.
          Expanded(
            child: Builder(
              builder: (inner) => MediaQuery.removePadding(context: inner, removeTop: true, child: home),
            ),
          ),
        ]),
      ),
    );
  }

  Widget _layout() {
    return LayoutBuilder(builder: (context, box) {
      final wide = box.maxWidth >= kDesktopSplitWidth;
      const tabs = McTab.tabs;
      // A line or project opened from Now (or an item from the Board) shows over it, which stays lit in the bar.
      final shown = _tab;
      final index = tabs.indexOf(shown == McTab.projects ? _exitTo : shown);
      final sessionsShown = shown == McTab.browse && _browse == McBrowse.sessions;
      if (sessionsShown) _sessionsBuilt = true;
      // #1028 - beside Now's pane a floating button would cover its Send: it is in the bar instead.
      final barNew = !wide &&
          shown == McTab.now &&
          splitsNow(window: MediaQuery.sizeOf(context), width: box.maxWidth, platform: defaultTargetPlatform);
      // The Projects navigator brings its own bars; Browse's bar is its switch.
      final page = sessionsShown
          ? const SizedBox.shrink()
          : shown == McTab.projects
          ? _body(shown, wide: wide)
          : Scaffold(
              appBar: AppBar(
                automaticallyImplyLeading: false,
                title: shown == McTab.now
                    ? const Text('Mission Control')
                    : shown == McTab.browse
                    ? _browseSwitch()
                    : Text(shown.label),
                actions: _actions(shown, newSession: barNew),
              ),
              body: _body(shown, wide: wide),
            );
      // #608 - named by the place on screen (Board keeps its name). Browse's Sessions claims none of its own:
      // the list, the board in its pane or a session in it each claims its own name.
      final named = sessionsShown
          ? page
          : UiScreen(key: _bodyScreen, name: shown == McTab.browse ? 'mc-${_browse.name}' : 'mc-${shown.name}', child: page);
      final body = IndexedStack(
        index: sessionsShown ? 1 : 0,
        sizing: StackFit.expand,
        children: [
          named,
          if (_sessionsBuilt) _sessionsHome(visible: sessionsShown) else const SizedBox.shrink(),
        ],
      );
      void select(int i) => setState(() {
            _exitTo = McTab.now;
            _fabShown.value = true;
            _tab = tabs[i];
          });
      if (wide) {
        return Scaffold(
          key: const ValueKey('mc-home-wide'),
          body: Row(children: [
            NavigationRail(
              key: const ValueKey('mc-rail'),
              selectedIndex: index,
              labelType: NavigationRailLabelType.all,
              // #707, #970 - New session is one persistent button on every tab, Browse's Sessions (which
              // has its own bar) too: starting work is half of supervising.
              leading: FloatingActionButton(
                key: const ValueKey('mc-new-session'),
                heroTag: null,
                tooltip: 'New session',
                elevation: 0,
                onPressed: _newSession,
                child: const Icon(Icons.add),
              ),
              onDestinationSelected: select,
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
          ]),
        );
      }
      return Scaffold(
        key: const ValueKey('mc-home-narrow'),
        // #707, #970 - one New session button on every tab. It steps aside while a list scrolls down
        // (so it never covers the last card's buttons) and returns on a scroll up. Browse's Sessions
        // has the list's own in the same corner: never two.
        floatingActionButton: sessionsShown || barNew ? null : ValueListenableBuilder<bool>(
          valueListenable: _fabShown,
          builder: (_, shown, child) => ExcludeSemantics(
            excluding: !shown,
            child: ExcludeFocus(
              excluding: !shown,
              child: AnimatedScale(scale: shown ? 1 : 0, duration: const Duration(milliseconds: 150), child: child),
            ),
          ),
          child: FloatingActionButton(
            key: const ValueKey('mc-new-session'),
            heroTag: null,
            tooltip: 'New session',
            onPressed: _newSession,
            child: const Icon(Icons.add),
          ),
        ),
        body: NotificationListener<UserScrollNotification>(
          onNotification: (n) {
            if (n.depth == 0 && n.metrics.axis == Axis.vertical) {
              if (n.direction == ScrollDirection.reverse) _fabShown.value = false;
              if (n.direction == ScrollDirection.forward) _fabShown.value = true;
            }
            return false;
          },
          child: body,
        ),
        bottomNavigationBar: NavigationBar(
          key: const ValueKey('mc-bottom-bar'),
          selectedIndex: index,
          onDestinationSelected: select,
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
