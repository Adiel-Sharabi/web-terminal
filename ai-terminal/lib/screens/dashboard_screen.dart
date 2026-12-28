/// Landing screen — spec §2. `LargeTopAppBar('Sessions')` with an
/// offline-count warning badge, a settings gear, server filter chips,
/// pull-to-refresh session list, a pinned Favorites group, and a `+` FAB for
/// creating a session. Tapping a card opens the terminal directly
/// ([SessionScreen]) per the owner's pivot; tapping a session's
/// [AttentionChip] opens the [showAttentionDetailSheet] instead.
///
/// Sessions are grouped: a pinned, cross-server Favorites group, then one
/// group per server (name + online dot + count), mirroring the web
/// sidebar's collapsible groups. Each group's collapsed/expanded state is
/// per-device and persisted in [SharedPreferences] under
/// `wt.collapsed.<key>` (`__favorites__`, or the server's base URL); a
/// session's folded sub-sessions (#377) under `wt.collapsed.tree.<id>`.
///
/// Per-server group ORDER follows the user's configured server order
/// ([AppConfig.servers]) rather than session recency — owner: "the server
/// order always changes, it's confusing". See [groupSessionsByServer].
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api/agent_catalog.dart';
import '../api/api_client.dart';
import '../api/cloud_models.dart';
import '../api/models.dart';
import '../services/app_config.dart';
import '../services/cloud_feed.dart';
import '../services/server_store.dart';
import '../services/cluster_discovery.dart';
import '../services/favorite_toggle.dart';
import '../services/favorites_order.dart';
import '../services/favorites_service.dart';
import '../services/resource_monitor.dart';
import '../services/session_repository.dart';
import '../services/token_renewal.dart';
import '../theme/app_theme.dart';
import '../theme/status_colors.dart';
import '../services/supervisor_lookup.dart' show SupervisorFeed;
import '../util/listed_sessions.dart';
import '../util/open_supervisor.dart';
import '../util/session_tree.dart';
import '../widgets/app_version_label.dart';
import '../widgets/attention_detail_sheet.dart';
import '../widgets/cloud_row.dart';
import '../widgets/empty_state.dart';
import '../widgets/favorites_group.dart';
import '../widgets/new_session_sheet.dart';
import '../widgets/offline_banner.dart';
import '../widgets/recap_sheet.dart';
import '../widgets/token_expiry_banner.dart';
import '../widgets/notify_bell.dart' show openNotifyLevelAt;
import '../widgets/session_action_sheet.dart';
import '../widgets/resource_stats.dart';
import '../widgets/server_badge.dart';
import '../widgets/session_card.dart';
import 'mission_control/session_cards_chip.dart' show McSessionCardsBadge;
import '../widgets/session_family.dart';
import '../widgets/status_dot.dart';
import 'cloud_archived_screen.dart';
import 'cloud_session_screen.dart';
import 'journal_screen.dart';
import 'supervisor_screen.dart' show supervisorStateLine;
import 'session_screen.dart';
import 'settings_screen.dart';
import 'work_board_screen.dart';
import '../services/ui_events.dart';

// #180 — `favoriteToggleAllowed` and the toggle itself moved to
// `services/favorite_toggle.dart` when the session's own meta bar became a SECOND
// place to star a session. Re-exported here so existing importers — and the tests
// that pin the gate — keep resolving it from where it has always lived.
export '../services/favorite_toggle.dart'
    show favoriteToggleAllowed, canToggleFavorite, toggleSessionFavorite;

const String _kAllServers = 'All';

/// #975 - the machine filter's "Cloud" choice: a value no server name can be.
const String _kCloudFilter = '\u0000cloud';

/// #975 - the collapse-state key of the Cloud group.
const String kCloudGroupKey = '__cloud__';

/// #1003 - the collapse-state key of the Cloud group's finished sessions, closed until opened.
const String kCloudFinishedKey = '__cloud_finished__';

/// The [SharedPreferences] key prefix for a group's persisted collapse state
/// (`wt.collapsed.<key>`). Exposed for tests.
const String kCollapsedKeyPrefix = 'wt.collapsed.';

/// The collapse-state key for the pinned Favorites group.
const String kFavoritesGroupKey = '__favorites__';

/// The collapse-state key prefix for a session whose children are folded away
/// (#377): `wt.collapsed.tree.<session id>`.
const String kTreeFoldKeyPrefix = 'tree.';

/// Room the Sessions bar keeps for the build's version label ([AppVersionBadge]).
const double kBarVersionReserve = 96;

/// #466 - whether the Sessions bar folds Journal and Settings into one More menu.
///
/// The bar holds the version label, five buttons and, while a server is down, the
/// #402 badge - the only place that names down servers when every one is. A bar too
/// narrow for all of it (the split's rail at its 240 px minimum, a 360 dp phone)
/// clipped its last items, so below that width the two least-used buttons become
/// one: folded, the bar is never wider than it was before the Journal existed.
/// A button is 48 px at standard density, 4 px less per density step (40 on desktop).
bool dashboardFoldsActions(double width, VisualDensity density) {
  final button = 48 + 4 * density.horizontal;
  return width < kBarVersionReserve + 6 * button;
}

class DashboardScreen extends StatefulWidget {
  const DashboardScreen({
    super.key,
    this.selectedId,
    this.onSelectSession,
    this.onShowBoard,
    this.onShowJournal,
    this.onShowSupervisor,
  });

  /// When set (split view), the Supervisor entry shows the Supervisor in the detail pane
  /// (#475) instead of pushing it as a full-screen route.
  final VoidCallback? onShowSupervisor;

  /// In the wide-screen split view, the id of the session shown in the detail
  /// pane — its row is highlighted. `null` in normal (phone) mode.
  final String? selectedId;

  /// When set (split view), tapping a session selects it in the detail pane
  /// instead of pushing a full-screen route.
  final void Function(Session session)? onSelectSession;

  /// When set (split view), the dashboard button shows the sessions dashboard
  /// in the detail pane, beside this list (#337), instead of pushing it as a
  /// full-screen route over everything.
  final VoidCallback? onShowBoard;

  /// When set (split view), the journal button shows the supervisor's journal in the
  /// detail pane (#466) instead of pushing it as a full-screen route.
  final VoidCallback? onShowJournal;

  @override
  State<DashboardScreen> createState() => _DashboardScreenState();
}

class _DashboardScreenState extends State<DashboardScreen> with SupervisorListWatch<DashboardScreen> {
  String _filter = _kAllServers;

  /// #327 - the title filter. While it holds text the list is one flat, unordered set
  /// of matches: favorites and server groups are reorderable, and a drag inside a
  /// filtered subset would rewrite ranks against rows the user cannot see.
  String _query = '';

  /// Per-group collapse state, keyed by [kFavoritesGroupKey] or a server's
  /// base URL, and per-session folds keyed `tree.<id>` (#377). Loaded from
  /// (and persisted to) [SharedPreferences].
  Map<String, bool> _collapsed = const <String, bool>{};

  /// Asks the supervisor for its state: the Supervisor entry and the lists it hides read
  /// [SupervisorFeed].
  Timer? _supFirst;
  Timer? _supTick;

  void _askSupervisor() =>
      unawaited(SupervisorFeed.instance.refresh(AppConfig.servers, ApiClient.new).catchError((Object _) {}));

  /// #975 - cloud lists are read as often as the supervisor's state; the states behind them
  /// are only checked every few minutes by the server.
  Timer? _cloudTick;

  List<ServerConfig> _cloudServers(List<ServerConfig> servers) => servers
      .where((s) => SessionRepository.instance.supportsCloud(s.baseUrl))
      .toList(growable: false);

  void _askCloud() => unawaited(CloudFeed.instance.refresh(_cloudServers(AppConfig.servers)));

  /// #1009 - both reads stop in the background, and run once when the app comes back.
  AppLifecycleListener? _lifecycle;

  void _whileForeground(void Function() ask) {
    if (SessionRepository.instance.isForeground) ask();
  }

  void _onCloudChanged() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    _supFirst?.cancel();
    _supTick?.cancel();
    _cloudTick?.cancel();
    _lifecycle?.dispose();
    CloudFeed.instance.removeListener(_onCloudChanged);
    super.dispose();
  }

  @override
  void initState() {
    super.initState();
    _supFirst = Timer(const Duration(seconds: 2), _askSupervisor);
    _supTick = Timer.periodic(const Duration(seconds: 30), (_) => _whileForeground(_askSupervisor));
    CloudFeed.instance.addListener(_onCloudChanged);
    _cloudTick = Timer.periodic(const Duration(seconds: 30), (_) => _whileForeground(_askCloud));
    _lifecycle = AppLifecycleListener(onRestart: () {
      _askSupervisor();
      _askCloud();
    });
    _loadCollapsed();
    _loadAgentCatalog();
    // #152 — restore the remembered resources view. With it off (the default)
    // this starts no timer and issues no request: the readings cost a process
    // query on every server, so nothing is asked for until someone looks.
    unawaited(ResourceMonitor.instance.restore(AppConfig.servers));
    unawaited(_migrateFavoritesOnce());
  }

  /// One-shot push of any pre-#60 local favorites up to the server that owns
  /// each session (see [FavoritesService]). Fire-and-forget: waits for
  /// whatever session list is/becomes available (the cached instant-paint
  /// list if one's already loaded, otherwise the first live fetch), then
  /// migrates and — only if anything was actually pushed — triggers one more
  /// refresh so the pinned group reflects the newly-server-side favorites.
  Future<void> _migrateFavoritesOnce() async {
    var sessions = SessionRepository.instance.current;
    if (sessions.isEmpty) {
      sessions = await SessionRepository.instance.sessions.first;
    }
    final migrated = await FavoritesService.migrateOnce(
      sessions,
      supportsFavorites: SessionRepository.instance.supportsFavorites,
    );
    if (migrated) await SessionRepository.instance.refresh();
  }

  /// Seed the agent catalogue so each session row can chip its agent. Every server
  /// runs the same provider registry, so the first reachable one answers for all;
  /// a failure is silent (ApiClient.agents never throws) and simply leaves rows
  /// unchipped until the next load.
  Future<void> _loadAgentCatalog() async {
    await AgentCatalog.instance.loadFrom(AppConfig.servers);
    if (mounted && !AgentCatalog.instance.isEmpty) setState(() {});
  }

  Future<void> _loadCollapsed() async {
    final prefs = await SharedPreferences.getInstance();
    final loaded = <String, bool>{};
    for (final key in prefs.getKeys()) {
      if (!key.startsWith(kCollapsedKeyPrefix)) continue;
      loaded[key.substring(kCollapsedKeyPrefix.length)] =
          prefs.getBool(key) ?? false;
    }
    if (mounted) setState(() => _collapsed = loaded);
  }

  bool _isCollapsed(String key, {bool byDefault = false}) => _collapsed[key] ?? byDefault;

  Future<void> _toggleCollapsed(String key, {bool byDefault = false}) async {
    final next = !_isCollapsed(key, byDefault: byDefault);
    setState(() => _collapsed = {..._collapsed, key: next});
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool('$kCollapsedKeyPrefix$key', next);
  }

  /// Folds or unfolds [row]'s children (#377). Folding stores the session's own
  /// id; unfolding clears every id it is folded under ([SessionTree.foldIds]),
  /// so a fold made before a hand-off can still be undone on the successor.
  /// Expanded is the default, so it is stored as no key at all.
  Future<void> _toggleFold(SessionTreeRow row) async {
    final keys = [
      for (final id in SessionTree.foldIds(row.session)) '$kTreeFoldKeyPrefix$id',
    ];
    final fold = !row.isFolded;
    setState(() => _collapsed = {
          ..._collapsed,
          if (fold) keys.first: true else for (final k in keys) k: false,
        });
    final prefs = await SharedPreferences.getInstance();
    if (fold) {
      await prefs.setBool('$kCollapsedKeyPrefix${keys.first}', true);
    } else {
      for (final k in keys) {
        await prefs.remove('$kCollapsedKeyPrefix$k');
      }
    }
  }

  /// The sessions whose children are folded away in the session list (#377),
  /// stored beside the groups' collapse state under [kTreeFoldKeyPrefix].
  Set<String> get _foldedSessions => {
        for (final e in _collapsed.entries)
          if (e.value && e.key.startsWith(kTreeFoldKeyPrefix))
            e.key.substring(kTreeFoldKeyPrefix.length),
      };

  List<Session> _filtered(List<Session> sessions) {
    if (_filter == _kAllServers) return sessions;
    if (_filter == _kCloudFilter) return const <Session>[];
    return sessions
        .where((s) => s.server.name == _filter)
        .toList(growable: false);
  }

  void _openSession(Session session) {
    // Split view: select into the detail pane. Phone: push a full-screen route.
    final onSelect = widget.onSelectSession;
    if (onSelect != null) {
      onSelect(session);
      return;
    }
    pushSessionScreen(context, session.id, initialSession: session);
  }

  void _openWorkBoard() {
    // Split view: show it in the detail pane. Phone: push a full-screen route.
    final onShow = widget.onShowBoard;
    if (onShow != null) {
      onShow();
      return;
    }
    Navigator.of(context).push(
      MaterialPageRoute(
        builder: (ctx) => WorkBoardScreen(
          // Close the board, then open the session exactly as a tap on its row
          // here would: selected in the split, or pushed on a phone.
          onOpenSession: (s) {
            Navigator.of(ctx).pop();
            _openSession(s);
          },
        ),
      ),
    );
  }

  /// The Supervisor (#475), placed and opened as the journal is.
  void _openSupervisor() => openSupervisor(context, showInPane: widget.onShowSupervisor, openSession: _openSession);

  /// The supervisor's journal (#466): the detail pane in a split, a pushed route on a phone.
  void _openJournal() {
    final onShow = widget.onShowJournal;
    if (onShow != null) {
      onShow();
      return;
    }
    Navigator.of(context).push(
      MaterialPageRoute(
        builder: (ctx) => JournalScreen(
          onOpenSession: (s) {
            Navigator.of(ctx).pop();
            _openSession(s);
          },
        ),
      ),
    );
  }

  void _openSettings() {
    Navigator.of(context).push(
      MaterialPageRoute(builder: (_) => SettingsScreen()),
    );
  }

  /// #975 - one row per cloud session, newest first, whichever servers list it (#988); [query] as the title filter.
  List<Widget> _cloudRows(List<ServerConfig> cloudServers, [String query = '']) {
    final q = query.trim().toLowerCase();
    return [
      for (final row in CloudFeed.instance.rows(cloudServers))
        if (q.isEmpty || row.session.title.toLowerCase().contains(q))
          _cloudRow(row, cloudServers, key: 'cloud-${row.session.id}'),
    ];
  }

  Widget _cloudRow(CloudListRow row, List<ServerConfig> cloudServers, {required String key, int? reorderIndex}) {
    final (:server, :session, :alone) = row;
    final several = cloudServers.length > 1;
    final writable = _usableServers(cloudServers);
    return CloudRow(
      key: ValueKey(key),
      session: session,
      // Named only when it matters: no other server can open it.
      serverName: several && alone ? server.name : null,
      onTap: () => _openCloud(server, session, showServer: several),
      // #992 - offered as a terminal session's star is: a server that can save it, and answers.
      onToggleFavorite: CloudFeed.instance.writeTo(writable, session) == null
          ? null
          : () => _toggleCloudFavorite(writable, session),
      dragHandle: buildReorderDragHandle(context, reorderIndex),
    );
  }

  List<ServerConfig> _usableServers(List<ServerConfig> servers) {
    final usable = SessionRepository.instance.serverUsable;
    return servers.where((s) => usable[s.baseUrl] != false).toList(growable: false);
  }

  /// #992 - the starred cloud rows. One whose servers are all away leaves Favorites, as in #66.
  List<CloudListRow> _cloudFavorites(List<ServerConfig> cloudServers) {
    final usable = _usableServers(cloudServers);
    return [
      for (final row in CloudFeed.instance.rows(cloudServers))
        if (row.session.favorite == true && CloudFeed.instance.holders(usable, row.session).isNotEmpty) row,
    ];
  }

  Future<void> _toggleCloudFavorite(List<ServerConfig> servers, CloudSession session) async {
    final refused = await CloudFeed.instance.mark(servers, session, favorite: session.favorite != true);
    if (refused == null || !mounted) return;
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text('Favorite failed on ${refused.server}: ${refused.why}')),
    );
  }

  /// The Cloud group: its header, then what each server's list holds or why it could not be read.
  /// #1003 - sessions finished more than a day ago are folded under "Finished", and the ones
  /// claude.ai archived are only counted.
  List<Widget> _cloudGroup(List<ServerConfig> cloudServers) {
    final feed = CloudFeed.instance;
    final all = feed.rows(cloudServers);
    final oldBefore = DateTime.now().subtract(kCloudFinishedRecent).millisecondsSinceEpoch;
    final current = <CloudListRow>[], finished = <CloudListRow>[];
    for (final row in all) {
      final since = feed.finishedSince(row.session);
      (since != null && since <= oldBefore ? finished : current).add(row);
    }
    final archived = feed.archived(cloudServers).length;
    final finishedCollapsed = _isCollapsed(kCloudFinishedKey, byDefault: true);
    Widget rowOf(CloudListRow row) => _cloudRow(row, cloudServers, key: 'cloud-${row.session.id}');
    final collapsed = _isCollapsed(kCloudGroupKey);
    final theme = Theme.of(context);
    Widget note(String text) => Padding(
          padding: const EdgeInsets.symmetric(horizontal: AppSpacing.screenPadding, vertical: 4),
          child: Text(text, style: theme.textTheme.bodySmall?.copyWith(color: theme.colorScheme.onSurfaceVariant)),
        );
    return [
      CloudGroupHeader(count: all.length, collapsed: collapsed, onToggle: () => _toggleCollapsed(kCloudGroupKey)),
      if (!collapsed) ...[
        for (final s in cloudServers)
          if (CloudFeed.instance.errorFor(s.baseUrl) case final error?)
            note(cloudServers.length > 1
                ? 'Could not read the list of ${s.name}: $error'
                : 'Could not read the list: $error'),
        ...current.map(rowOf),
        if (finished.isNotEmpty) ...[
          CloudFinishedHeader(
            key: const ValueKey('cloud-finished'),
            count: finished.length,
            collapsed: finishedCollapsed,
            onToggle: () => _toggleCollapsed(kCloudFinishedKey, byDefault: true),
          ),
          if (!finishedCollapsed) ...finished.map(rowOf),
        ],
        if (all.isEmpty && cloudServers.every((s) => feed.listingFor(s.baseUrl) != null))
          note('No cloud sessions. Start one from the + button.'),
        if (archived > 0)
          CloudArchivedLine(
            key: const ValueKey('cloud-archived-line'),
            count: archived,
            onTap: () => Navigator.of(context).push(cloudArchivedRoute(cloudServers)),
          ),
      ],
    ];
  }

  /// A full-screen route in the split view too: the pane selects terminal sessions only.
  void _openCloud(ServerConfig server, CloudSession session, {required bool showServer}) =>
      Navigator.of(context).push(cloudSessionRoute(server, session, showServer: showServer));

  Future<void> _createSession(List<ServerConfig> servers) async {
    if (servers.isEmpty) return;
    final defaultServer = servers.firstWhere(
      (s) => s.name == _filter,
      orElse: () => servers.first,
    );
    await showNewSessionSheet(
      context,
      servers: servers,
      initialServer: defaultServer,
      onCreated: _openSession,
      startOnCloud: _filter == _kCloudFilter,
    );
  }

  /// Builds one session row. Used for both the pinned favorites group and
  /// the main per-server list so both get identical status/api-error
  /// treatment and actions — [favoriteRow] only distinguishes the two
  /// groups' widget keys (a favorited session renders in BOTH at once).
  /// `isFavorite`/the star's PATCH both come straight off [Session.favorite]
  /// (server truth, #60) — there is no local list to fall back to.
  Widget _buildCard(
    BuildContext context,
    Session session, {
    required bool favoriteRow,
    required SessionTree tree,
    int? reorderIndex,
  }) {
    // #380 - its relatives on ANY machine, which the per-machine groups cannot draw.
    final family = hasFamily(tree, session) ? familySummary(tree, session) : null;
    final attentionKind =
        SessionRepository.instance.isAttentionDismissed(session.id)
        ? null
        : attentionKindForStatus(session.status);
    void openActions() => showSessionActionsSheet(
      context,
      session,
      onChanged: SessionRepository.instance.refresh,
      onForked: _openSession,
      canClearWait: SessionRepository.instance.canClearWait(session),
      canMove: SessionRepository.instance.canMoveSession(session),
    );
    return SessionCard(
      key: ValueKey('${favoriteRow ? 'fav' : 'main'}-${session.id}'),
      session: session,
      selected: widget.selectedId == session.id,
      attentionKind: attentionKind,
      apiError: SessionRepository.instance.apiErrorFor(session.id),
      isFavorite: session.favorite,
      onTap: () => _openSession(session),
      onLongPress: openActions,
      onMoreTap: openActions,
      // Peek at what this session was doing WITHOUT opening it — the whole point
      // is to keep the session you are already in.
      onRecapTap: () => showRecapSheet(
        context,
        client: ApiClient(session.server),
        sessionId: session.id,
        sessionName: session.name,
      ),
      onAttentionTap: attentionKind == null
          ? null
          : () => showAttentionDetailSheet(
              context,
              session,
              onOpenTerminal: () => _openSession(session),
            ),
      onAttentionDismiss: attentionKind == null
          ? null
          : () => SessionRepository.instance.dismissAttention(session),
      // #60/#66: the star is offered only when this session's OWNING server
      // both advertises `favorites-sync` AND is currently reachable — an
      // older server without the route, or one that's simply offline right
      // now, never receives a PATCH it can't handle (`onToggleFavorite: null`
      // hides the star entirely, same treatment SessionCard already gives a
      // caller that omits it).
      onToggleFavorite: canToggleFavorite(session)
          ? () => toggleSessionFavorite(context, session)
          : null,
      // #137 — the wait chip doubles as the cancel. Offered only when this session
      // actually carries a usageLimit: a server too old to send one has no route
      // to PATCH, so the chip never renders and this is never reachable.
      onAutoResumeTap: session.usageLimit == null
          ? null
          : () => _toggleAutoResume(context, session),
      // #765: on a wide window (the desktop rail) the anchored menu, on a phone the sheet.
      onBellTap: (anchor) => openNotifyLevelAt(
        anchor,
        session,
        onChanged: SessionRepository.instance.refresh,
      ),
      familyLabel: family,
      onFamilyTap: family == null
          ? null
          : () => showFamilySheet(context, sessionId: session.id, onOpen: _openSession),
      dragHandle: buildReorderDragHandle(context, reorderIndex),
      // #805 - the Mission Control cards count: from the same filter as the session header's chip.
      cardsBadge: McSessionCardsBadge(sessionId: session.id, server: session.server),
    );
  }

  /// #137 — flips this session's 5-hour auto-resume. Same shape as
  /// [toggleSessionFavorite]: write to the OWNING server, then refresh so the chip
  /// re-renders from the server's answer rather than an optimistic local guess.
  Future<void> _toggleAutoResume(BuildContext context, Session session) async {
    final next = !(session.usageLimit?.enabled ?? true);
    try {
      await ApiClient(session.server).setAutoResume(session.id, next);
      await SessionRepository.instance.refresh();
    } catch (e) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text('Auto-resume change failed: $e')),
        );
      }
    }
  }

  /// Persists a dragged favorites order (#124). Unlike the per-server session
  /// reorder next door, this group spans SERVERS: the repository writes each moved
  /// session's new rank to the server that owns it and reports any that refused, so
  /// a partial failure names the box rather than silently leaving the cluster
  /// half-renumbered.
  Future<void> _onReorderFavorites(
    List<FavoriteItem> ordered,
    int oldIndex,
    int newIndex,
  ) async {
    final changes = permutedRanks(ordered, oldIndex, newIndex, (i) => i.rank);
    final cloudServers = _usableServers(_cloudServers(AppConfig.servers));
    // #992 - a cloud row nobody can save refuses the whole order: saving the others would leave equal ranks.
    final unsavable = {
      for (final c in changes)
        if (c.item case CloudFavorite(:final session))
          if (CloudFeed.instance.writeTo(cloudServers, session) == null)
            for (final e in CloudFeed.instance.holders(cloudServers, session)) e.server.name,
    };
    if (unsavable.isNotEmpty) {
      _showOrderRefused(unsavable);
      return;
    }
    final sessions = SessionRepository.instance.saveFavoriteRanks([
      for (final c in changes)
        if (c.item case SessionFavorite(:final session)) FavoriteRankChange(session, c.rank),
    ]);
    final cloud = Future.wait([
      for (final c in changes)
        if (c.item case CloudFavorite(:final session))
          CloudFeed.instance.mark(cloudServers, session, favorite: true, rank: c.rank),
    ]);
    final refused = {...await sessions, for (final r in await cloud) ?r?.server};
    if (refused.isNotEmpty && mounted) _showOrderRefused(refused);
  }

  void _showOrderRefused(Set<String> servers) {
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          'Could not save the new order on ${servers.join(', ')} — '
          'showing what the servers hold',
        ),
      ),
    );
  }

  /// A server group's rows as a reorderable sliver (issue #22). Rows are dragged
  /// by their handle (see [_buildCard]); [onReorder] persists the new order.
  ///
  /// #374 - the rows arrive as a tree ([SessionTree.flatten]): a session another
  /// session opened sits under it, indented. Dragging still writes the order as
  /// shown, and the next build puts a child back under its parent.
  Widget _reorderableGroup(
    List<SessionTreeRow> rows,
    ServerConfig server,
    SessionTree tree,
  ) {
    return SliverReorderableList(
      itemCount: rows.length,
      // onReorderItem delivers newIndex already adjusted for the removed item,
      // so no manual `if (newIndex > oldIndex) newIndex--` dance.
      onReorderItem: (oldIndex, newIndex) =>
          _onReorderGroup(server, rows, oldIndex, newIndex),
      itemBuilder: (context, i) => _treeRow(
        context,
        rows[i],
        _buildCard(context, rows[i].session, favoriteRow: false, tree: tree, reorderIndex: i),
      ),
    );
  }

  /// [card] placed for its row in the session tree (#374). A child under its
  /// parent says so by its place: indented, with an arrow in the indent. A child
  /// whose parent is listed elsewhere (another server's group) is not indented -
  /// that would hang it under an unrelated row - and its card's family line
  /// (#380) names the parent instead.
  Widget _treeRow(
    BuildContext context,
    SessionTreeRow row,
    Widget card,
  ) {
    final s = row.session;
    final muted = Theme.of(context).colorScheme.onSurfaceVariant;
    if (row.depth == 0 && row.descendants == 0) return card;
    // The indent gives way to the card on a narrow row (a phone), where the
    // arrow alone - in the card's own margin - marks the row as a child.
    return LayoutBuilder(
      // The reorderable list needs the key on the row it is handed.
      key: ValueKey('tree-${s.id}'),
      builder: (context, box) {
        final indent = row.indentWithin(box.maxWidth);
        Widget body = card;
        if (row.depth > 0) {
          body = Stack(
            children: [
              Padding(
                padding: EdgeInsetsDirectional.only(start: indent),
                child: card,
              ),
              PositionedDirectional(
                start: AppSpacing.screenPadding + indent - 15,
                top: 18,
                child: Icon(
                  Icons.subdirectory_arrow_right,
                  size: 14,
                  color: muted,
                  semanticLabel: 'Opened by the session above',
                ),
              ),
            ],
          );
        }
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            body,
            if (row.descendants > 0)
              _ChildrenToggle(
                key: ValueKey('tree-fold-${s.id}'),
                row: row,
                start: AppSpacing.screenPadding + indent,
                onTap: () => _toggleFold(row),
              ),
          ],
        );
      },
    );
  }

  void _onReorderGroup(
    ServerConfig server,
    List<SessionTreeRow> rows,
    int oldIndex,
    int newIndex,
  ) {
    if (newIndex == oldIndex) return;
    SessionRepository.instance
        .reorderServerSessions(server, reorderedGroupIds(rows, oldIndex, newIndex));
  }

  @override
  Widget build(BuildContext context) => UiScreen(name: 'sessions', fallback: true, child: _buildUiScreen(context));

  Widget _buildUiScreen(BuildContext context) {
    return StreamBuilder<List<ServerConfig>>(
      stream: AppConfig.serversStream,
      initialData: AppConfig.servers,
      builder: (context, serverSnapshot) {
        final servers = serverSnapshot.data ?? const <ServerConfig>[];
        // Keep the resources poll aimed at the CURRENT server list — cluster
        // discovery can add a peer after the view is already running. Cheap and
        // notifies nothing, so it is safe on the build path.
        ResourceMonitor.instance.updateServers(servers);
        return Scaffold(
          // #466 - how wide the bar is decides whether Journal and Settings fold
          // into one More menu ([dashboardFoldsActions]).
          body: LayoutBuilder(builder: (context, box) {
          final foldActions = dashboardFoldsActions(box.maxWidth, Theme.of(context).visualDensity);
          return RefreshIndicator(
            // #97: a pull also re-checks the cluster, so a server added on ANY
            // box shows up here without reinstalling or retyping it. Sessions
            // are refreshed first and awaited — that is what the user pulled
            // for; discovery runs alongside and updates the list when it lands.
            onRefresh: () async {
              unawaited(ClusterDiscovery(store: ServerStore.instance).refresh());
              unawaited(CloudFeed.instance.refresh(_cloudServers(servers)));
              await SessionRepository.instance.refresh();
            },
            child: StreamBuilder<List<Session>>(
              stream: SessionRepository.instance.sessions,
              builder: (context, snapshot) {
                // #475 - the Supervisor's dispatcher is not one of the listed sessions:
                // the Supervisor entry below the bar opens it.
                final all = snapshot.data;
                final sessions = all == null ? null : listedSessions(all, find: SupervisorFeed.instance.find);
                final needsAuth = SessionRepository.instance.serverNeedsAuth;
                final offlineConfirmed =
                    SessionRepository.instance.serverOfflineConfirmed;
                // What the UI should TREAT as usable. #66 hides a favorite
                // whose server is down (its star is wired to a PATCH that would
                // fail), but keying that on a single missed poll made pinned
                // rows vanish and come back on a merely slow link.
                //
                // Read from the repository rather than re-derived here: this
                // same question is asked by `canToggleFavorite`, and while the
                // two were computed separately they disagreed by one round -
                // the row stayed SHOWN while its star went away.
                // `visibleFavoriteSessions` keeps its plain boolean contract
                // and its own tests.
                final usable = SessionRepository.instance.serverUsable;
                // A 401 server is in BOTH maps (it is not reachable for our
                // purposes), so the offline list excludes it to stop one server
                // being named twice in the banner.
                final needsAuthNames = servers
                    .where((s) => needsAuth[s.baseUrl] == true)
                    .map((s) => s.name)
                    .toList(growable: false);
                // CONFIRMED offline, not "failed once". A server that misses a
                // single poll is usually a slow link, not an outage, and
                // reporting it immediately is what made the banner flip on and
                // off while nothing was down. `online` stays the per-round
                // truth and still drives the filter below.
                final offlineNames = servers
                    .where((s) =>
                        offlineConfirmed[s.baseUrl] == true &&
                        needsAuth[s.baseUrl] != true)
                    .map((s) => s.name)
                    .toList(growable: false);
                // Both kinds count here: a 401 server hands us no data either,
                // so "nothing is answering" must stay true when every server is
                // merely refusing us. Splitting the lists above must not turn
                // the all-down state off.
                final downCount = offlineNames.length + needsAuthNames.length;
                final allOffline = servers.isNotEmpty && downCount == servers.length;
                // #975 - "Cloud" exists only while some server advertises it.
                final cloudServers = _cloudServers(servers);
                CloudFeed.instance.askNew(cloudServers);
                if (_filter == _kCloudFilter && cloudServers.isEmpty) _filter = _kAllServers;
                final showCloud =
                    cloudServers.isNotEmpty && (_filter == _kAllServers || _filter == _kCloudFilter);
                final visible = sessions == null ? null : _filtered(sessions);
                // #374 - built over EVERY session, not the filtered ones: a
                // parent on a server the chips hide is still a parent.
                final tree = SessionTree(sessions ?? const <Session>[]);
                final matches = visible == null || _query.trim().isEmpty
                    ? null
                    : sessionsMatchingTitle(visible, _query);
                final cloudMatches =
                    matches != null && showCloud ? _cloudRows(cloudServers, _query) : const <Widget>[];

                return CustomScrollView(
                  slivers: [
                    SliverAppBar.large(
                      title: const Text('Sessions'),
                      actions: [
                        // The running build's version (issue #40) — muted, so
                        // the deployed build is identifiable at a glance.
                        const AppVersionBadge(),
                        // #152 — CPU/memory per server and per session. A
                        // toggle rather than always-on because each refresh
                        // costs every server a whole-machine process query;
                        // the choice is remembered per device.
                        ListenableBuilder(
                          listenable: ResourceMonitor.instance,
                          builder: (context, _) {
                            final on = ResourceMonitor.instance.enabled;
                            return IconButton(
                              icon: Icon(on ? Icons.memory : Icons.memory_outlined),
                              color: on ? Theme.of(context).colorScheme.primary : null,
                              tooltip: on
                                  ? 'Hide CPU / memory (stops polling for it)'
                                  : 'Show CPU / memory per server and session',
                              onPressed: () => unawaited(
                                ResourceMonitor.instance.setEnabled(!on),
                              ),
                            );
                          },
                        ),
                        // #466 - the supervisor's journal: who needs you, what is
                        // live, what is ready to close, and what ended.
                        if (!foldActions)
                          IconButton(
                            key: const ValueKey('open-journal'),
                            icon: const Icon(Icons.menu_book_outlined),
                            tooltip: 'Journal: needs you, live, ready to close, history',
                            onPressed: _openJournal,
                          ),
                        // #306 — what every session is working on.
                        IconButton(
                          key: const ValueKey('open-work-board'),
                          icon: const Icon(Icons.dashboard_outlined),
                          tooltip: 'Dashboard: what every session is working on',
                          onPressed: _openWorkBoard,
                        ),
                        if (!foldActions)
                          IconButton(
                            icon: const Icon(Icons.settings_outlined),
                            tooltip: 'Settings',
                            onPressed: _openSettings,
                          )
                        else
                          PopupMenuButton<VoidCallback>(
                            key: const ValueKey('dashboard-more'),
                            tooltip: 'More',
                            icon: const Icon(Icons.more_vert),
                            onSelected: (open) => open(),
                            itemBuilder: (_) => [
                              PopupMenuItem(
                                key: const ValueKey('open-journal'),
                                value: _openJournal,
                                child: const ListTile(
                                  leading: Icon(Icons.menu_book_outlined),
                                  title: Text('Journal'),
                                ),
                              ),
                              PopupMenuItem(
                                value: _openSettings,
                                child: const ListTile(
                                  leading: Icon(Icons.settings_outlined),
                                  title: Text('Settings'),
                                ),
                              ),
                            ],
                          ),
                        if (downCount > 0)
                          Padding(
                            padding: const EdgeInsets.only(right: 12),
                            child: Center(
                              // #402 - the count alone cannot say WHO is down.
                              // The banner's own words, reasons included: when
                              // every server is down the banner is hidden and
                              // this is the only place that names them.
                              child: Tooltip(
                                key: const ValueKey('servers-down-badge'),
                                message: OfflineBanner.messageFor(
                                  offline: offlineNames,
                                  needsAuth: needsAuthNames,
                                ),
                                triggerMode: TooltipTriggerMode.tap,
                                showDuration: const Duration(seconds: 8),
                                child: Badge(
                                  label: Text('$downCount'),
                                  backgroundColor: StatusColor.serverOffline,
                                  child: const Icon(Icons.cloud_off),
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                    // #475 - the Supervisor: its dispatcher is no row among the sessions,
                    // and never hidden either - this one entry opens it.
                    SliverToBoxAdapter(child: SupervisorEntry(onTap: _openSupervisor)),
                    SliverToBoxAdapter(
                      child: _TitleFilter(
                        value: _query,
                        onChanged: (v) => setState(() => _query = v),
                      ),
                    ),
                    if (servers.length > 1)
                      SliverToBoxAdapter(
                        child: DashboardMachineFilter(
                          servers: servers,
                          value: _filter,
                          showCloud: cloudServers.isNotEmpty,
                          onChanged: (v) => setState(() => _filter = v),
                        ),
                      ),
                    if (downCount > 0 && !allOffline)
                      SliverToBoxAdapter(
                        child: OfflineBanner(
                          offlineServerNames: offlineNames,
                          needsAuthServerNames: needsAuthNames,
                        ),
                      ),
                    // #781: the warning AHEAD of "needs sign-in" - a token with under two weeks left
                    // that the renewal could not replace.
                    SliverToBoxAdapter(
                      child: ListenableBuilder(
                        listenable: TokenRenewal.instance,
                        builder: (context, _) => TokenExpiryBanner(
                          expiring: TokenRenewal.instance.expiringAmong(servers),
                        ),
                      ),
                    ),
                    if (sessions == null)
                      const SliverFillRemaining(
                        hasScrollBody: false,
                        child: Center(child: CircularProgressIndicator()),
                      )
                    else if (allOffline)
                      // The banner above is suppressed in this state, so this
                      // is the ONLY thing the user is told - which made it the
                      // one place the advice had to be right. When every server
                      // is refusing our token (the single-server case reaches
                      // this on the first 401) "pull down to retry" is advice
                      // that cannot work: a pull re-runs the same rejected
                      // credential forever.
                      SliverFillRemaining(
                        hasScrollBody: false,
                        child: needsAuthNames.length == servers.length
                            ? const EmptyState(
                                icon: Icons.lock_outline,
                                title: 'Sign in again',
                                subtitle: 'Your saved access has expired',
                              )
                            : const EmptyState(
                                icon: Icons.cloud_off,
                                title: 'No servers reachable',
                                subtitle: 'Pull down to retry',
                              ),
                      )
                    else if (matches != null) ...[
                      if (matches.isEmpty && cloudMatches.isEmpty)
                        const SliverFillRemaining(
                          hasScrollBody: false,
                          child: EmptyState(
                            icon: Icons.search_off,
                            title: 'No session matches',
                            subtitle: 'Try another part of its title',
                          ),
                        )
                      else
                        SliverList.list(children: [
                          for (final s in matches) _buildCard(context, s, favoriteRow: false, tree: tree),
                          ...cloudMatches,
                          const SizedBox(height: 96),
                        ]),
                    ]
                    else ...[
                      // Pinned favorites — cross-server, unaffected by the
                      // server filter chips above (mirrors the web sidebar,
                      // where the favorites group always spans every server).
                      // Membership + order are server truth (#60,
                      // Session.favorite/favoriteRank) — no local stream to
                      // wrap this in. #66: a favorite whose owning server is
                      // currently offline is dropped rather than rendered
                      // stranded (see [visibleFavoriteSessions]).
                      SliverToBoxAdapter(
                        child: FavoritesGroup(
                          sessions: visibleFavoriteSessions(sessions, usable),
                          cloud: _cloudFavorites(cloudServers),
                          cloudBuilder: (context, row, reorderIndex) => _cloudRow(
                            row,
                            cloudServers,
                            key: 'fav-cloud-${row.session.id}',
                            reorderIndex: reorderIndex,
                          ),
                          // #169: the group decides whether a pinned row carries
                          // its own handle (touch) or is grabbed whole (pointer)
                          // and says so with the index — the handle itself is
                          // still built in exactly one place,
                          // [buildReorderDragHandle]. Dropping `reorderIndex`
                          // here silently un-reorders the whole group on a
                          // phone: `dashboard_favorites_handle_test.dart` is the
                          // only test that goes red for it.
                          cardBuilder: (context, s, reorderIndex) => _buildCard(
                            context,
                            s,
                            favoriteRow: true,
                            tree: tree,
                            reorderIndex: reorderIndex,
                          ),
                          collapsed: _isCollapsed(kFavoritesGroupKey),
                          onToggleCollapsed: () =>
                              _toggleCollapsed(kFavoritesGroupKey),
                          onReorder: _onReorderFavorites,
                        ),
                      ),
                      if (visible!.isEmpty && !showCloud)
                        const SliverFillRemaining(
                          hasScrollBody: false,
                          child: EmptyState(
                            icon: Icons.terminal,
                            title: 'No sessions running',
                            subtitle: 'Start a session from the + button',
                          ),
                        )
                      else ...[
                        const SliverToBoxAdapter(child: SizedBox(height: 4)),
                        for (final group in groupSessionsByServer(visible, servers)) ...[
                          SliverToBoxAdapter(
                            child: _ServerGroupHeader(
                              name: group.server.name,
                              baseUrl: group.server.baseUrl,
                              count: group.sessions.length,
                              // Three states, not two. A server that answered
                              // 401 is REACHABLE and unusable, and drawing it
                              // green next to a banner saying its token expired
                              // was the one combination guaranteed to be wrong.
                              // `needsAuth` is deliberately NOT smoothed: a 401
                              // arrives instantly and never accumulates a
                              // failure streak, so hysteresis would never
                              // report it at all.
                              status: needsAuth[group.server.baseUrl] == true
                                  ? ServerStatus.needsAuth
                                  : (offlineConfirmed[group.server.baseUrl] == true
                                      ? ServerStatus.offline
                                      : ServerStatus.online),
                              collapsed: _isCollapsed(group.server.baseUrl),
                              onToggle: () =>
                                  _toggleCollapsed(group.server.baseUrl),
                            ),
                          ),
                          if (!_isCollapsed(group.server.baseUrl))
                            // Issue #22: render each group in the server's
                            // persisted (drag) order and let the user reorder by
                            // the per-row handle. Order comes from the server,
                            // so it's consistent across devices and survives
                            // reconnect.
                            _reorderableGroup(
                              tree.flatten(
                                orderedSessionsFor(group, SessionRepository.instance),
                                folded: _foldedSessions,
                              ),
                              group.server,
                              tree,
                            ),
                        ],
                        if (showCloud) SliverList.list(children: _cloudGroup(cloudServers)),
                        const SliverToBoxAdapter(child: SizedBox(height: 96)),
                      ],
                    ],
                  ],
                );
              },
            ),
          );
          }),
          floatingActionButton: FloatingActionButton(
            key: const ValueKey('dashboard-new-session'),
            heroTag: null,
            tooltip: 'New session',
            onPressed: () => _createSession(servers),
            child: const Icon(Icons.add),
          ),
        );
      },
    );
  }
}

/// The reorder grab affordance for a row at [index], or `null` when the row is
/// not reorderable (`index == null`) — **the one and only place this app builds
/// a drag handle** (#22, #169). Both the per-server main list and, on touch, the
/// pinned Favorites group hand their index here, so the affordance can never
/// drift between the two.
///
/// [SessionCard] renders it in a trailing strip that is a SIBLING of the card's
/// `InkWell` — painted OVER it, never inserted beside it — see
/// [SessionCard.dragHandle] and `SessionCard._withDragHandle`. That is what
/// makes an IMMEDIATE drag recognizer safe here: with no long-press armed on the
/// handle's own pixels, press-and-move drags AND press-hold-then-move drags,
/// because [ImmediateMultiDragGestureRecognizer] has no deadline of its own — it
/// simply waits for the first movement, whenever it comes.
///
/// The [SessionCard.dragHandleInset] padding lives INSIDE the listener on
/// purpose: `Listener` defers hit-testing to its child, so padding placed
/// outside would look like a bigger target and behave like an 18dp one. The
/// transparent [ColoredBox] is what makes that padded box hit-testable at all
/// (it is `HitTestBehavior.opaque` and paints nothing) — together they give the
/// glyph a 48dp-tall touch target without moving it or growing the row.
///
/// Built to [SessionCard.dragHandleGap] + [SessionCard.dragHandleGlyph] rather
/// than to two literals, because the card's title row reserves exactly that sum
/// ([SessionCard.dragHandleWidth]) for the strip this is painted into. The
/// inset is `EdgeInsetsDirectional`: the strip follows text direction, so the
/// gap has to sit between the glyph and the ⋮ in RTL as well as LTR.
Widget? buildReorderDragHandle(BuildContext context, int? index) {
  if (index == null) return null;
  return ReorderableDragStartListener(
    index: index,
    child: ColoredBox(
      color: Colors.transparent,
      child: Padding(
        padding: const EdgeInsetsDirectional.only(
          start: SessionCard.dragHandleGap,
          top: SessionCard.dragHandleInset,
          bottom: SessionCard.dragHandleInset,
        ),
        child: Icon(
          Icons.drag_handle,
          size: SessionCard.dragHandleGlyph,
          color: Theme.of(context).colorScheme.onSurfaceVariant,
        ),
      ),
    ),
  );
}

/// The pinned Favorites group's session list with any session whose owning
/// server is currently offline dropped (#66). [SessionRepository] re-emits
/// an offline peer's last-known stale sessions on purpose (so a group
/// doesn't blank out the instant one server drops) — but a favorite that
/// peer owns would otherwise render pinned with a star wired to an
/// always-failing PATCH. Mirrors the web sidebar, which excludes an offline
/// peer's contribution from the favorites union entirely. Pulled out (and
/// taking [serverUsable] explicitly) so it's unit-testable without pumping
/// the dashboard, matching [groupSessionsByServer].
///
/// Named [serverUsable], not `serverOnline`: the caller passes
/// [SessionRepository.serverUsable], which is false for a CONFIRMED-offline
/// server and for one refusing our token. The parameter name is the only thing
/// stopping a future caller handing back the raw per-round map, which is the
/// divergence this pair already had once.
@visibleForTesting
List<Session> visibleFavoriteSessions(
  List<Session> sessions,
  Map<String, bool> serverUsable,
) =>
    sessions
        .where((s) => serverUsable[s.server.baseUrl] != false)
        .toList(growable: false);

/// Orders a server group's sessions by the server's persisted (drag) order
/// (issue #22) instead of the flat attention/recency sort, so a user-set order
/// is honored and consistent across devices. [repo.serverOrderIndex] returns
/// each session's position in the server's last-received list; unknown ids sort
/// last (a freshly-created session appends). Pulled out (and taking [repo]
/// explicitly) so it's unit-testable without pumping the dashboard.
@visibleForTesting
List<Session> orderedSessionsFor(ServerGroup group, SessionRepository repo) {
  final out = [...group.sessions];
  out.sort((a, b) => repo
      .serverOrderIndex(group.server.baseUrl, a.id)
      .compareTo(repo.serverOrderIndex(group.server.baseUrl, b.id)));
  return out;
}

/// One server's bucket of sessions, in their incoming (attention-sorted)
/// order — see [groupSessionsByServer].
class ServerGroup {
  const ServerGroup({required this.server, required this.sessions});

  final ServerConfig server;
  final List<Session> sessions;
}

/// Buckets [sessions] by their server, preserving each session's relative
/// (already attention-sorted) order, and orders the resulting groups by each
/// server's position in [orderedServers] (i.e. [AppConfig.servers]) — NOT by
/// session recency or first appearance, so the dashboard's server groups
/// don't reshuffle on every refresh (owner: "the server order always
/// changes, it's confusing").
///
/// A session whose server no longer appears in [orderedServers] (e.g. it was
/// just removed from Settings) still gets a group — appended after the
/// configured ones, in first-appearance order — so it doesn't silently
/// disappear.
///
/// Exposed at library level (not a private method) so it's directly unit
/// testable without standing up the whole [DashboardScreen] widget tree.
@visibleForTesting
List<ServerGroup> groupSessionsByServer(
  List<Session> sessions,
  List<ServerConfig> orderedServers,
) {
  final byBaseUrl = <String, List<Session>>{};
  for (final s in sessions) {
    byBaseUrl.putIfAbsent(s.server.baseUrl, () => <Session>[]).add(s);
  }

  final groups = <ServerGroup>[];
  final seen = <String>{};
  for (final server in orderedServers) {
    final bucket = byBaseUrl[server.baseUrl];
    if (bucket == null) continue;
    seen.add(server.baseUrl);
    groups.add(ServerGroup(server: server, sessions: bucket));
  }
  for (final entry in byBaseUrl.entries) {
    if (seen.contains(entry.key)) continue;
    groups.add(ServerGroup(server: entry.value.first.server, sessions: entry.value));
  }
  return groups;
}

/// Tappable, collapsible header for one server's session group: a
/// reachability dot, the server name, the session count, and a chevron —
/// mirrors [FavoritesGroup]'s header but keyed off server reachability
/// instead of the gold favorites star.
class _ServerGroupHeader extends StatelessWidget {
  const _ServerGroupHeader({
    required this.name,
    required this.baseUrl,
    required this.count,
    required this.status,
    required this.collapsed,
    required this.onToggle,
  });

  final String name;

  /// Keys this server's resource reading (#152). The name is a display label
  /// and two servers may share one; the base URL is the identity.
  final String baseUrl;
  final int count;

  /// Three-valued on purpose - see the call site. `online` as a bool could not
  /// say "reachable but refusing our token", which is the state a 401 leaves a
  /// server in and the one the dot was getting wrong.
  final ServerStatus status;
  final bool collapsed;
  final VoidCallback onToggle;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    return InkWell(
      onTap: onToggle,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(
          AppSpacing.screenPadding,
          12,
          AppSpacing.screenPadding,
          4,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
          children: [
            ServerStatusDot(status: status),
            const SizedBox(width: 8),
            // #315: the machine's colour as a square; the round dot is reachability.
            ServerSwatch(color: colorFromHex(SessionRepository.instance.serverColor(baseUrl))),
            Text(
              name.toUpperCase(),
              style: theme.textTheme.labelSmall?.copyWith(
                fontWeight: FontWeight.w700,
                letterSpacing: 0.08,
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            const Spacer(),
            Text(
              '$count',
              style: theme.textTheme.labelSmall?.copyWith(
                color: theme.colorScheme.onSurfaceVariant,
              ),
            ),
            Icon(
              collapsed ? Icons.chevron_right : Icons.expand_more,
              size: 18,
              color: theme.colorScheme.onSurfaceVariant,
            ),
          ],
        ),
            // #152 levels 1 and 2 — the box's own load, and what web-terminal
            // costs on it. Under the name rather than beside it: the answer to
            // "start it here or there" is read while scanning servers, and it is
            // too long to share the row. Renders nothing while the view is off.
            ServerResourceLine(baseUrl: baseUrl),
          ],
        ),
      ),
    );
  }
}

/// #377 - the session ids of a server group after its row [oldIndex] is dragged
/// to [newIndex], for [SessionRepository.reorderServerSessions]. [rows] are the
/// rows as SHOWN, so a folded row's hidden sessions are written straight after
/// it: leaving them out would send them to the end of the server's order.
List<String> reorderedGroupIds(List<SessionTreeRow> rows, int oldIndex, int newIndex) {
  final order = [...rows];
  order.insert(newIndex, order.removeAt(oldIndex));
  return [
    for (final r in order) ...[r.session.id, for (final f in r.folded) f.id],
  ];
}

/// #377 - the line under a session that opened others: how many sessions hang
/// under it (at any depth), and a tap to fold them away or bring them back.
/// Folded, it carries one status dot per hidden session, so a child waiting on
/// an answer still shows.
class _ChildrenToggle extends StatelessWidget {
  const _ChildrenToggle({
    super.key,
    required this.row,
    required this.start,
    required this.onTap,
  });

  final SessionTreeRow row;
  final double start;
  final VoidCallback onTap;

  static const int _maxDots = 8;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = theme.colorScheme.onSurfaceVariant;
    final style = theme.textTheme.labelSmall?.copyWith(color: muted);
    final n = row.descendants;
    final label = n == 1 ? '1 sub-session' : '$n sub-sessions';
    return Padding(
      padding: EdgeInsetsDirectional.only(start: start, end: AppSpacing.screenPadding),
      child: Semantics(
        button: true,
        expanded: !row.isFolded,
        label: row.isFolded ? 'Show $label' : 'Fold $label',
        // excludeSemantics drops the InkWell's own tap action, so it is given
        // back here - or a screen reader announces a button it cannot press.
        onTap: onTap,
        excludeSemantics: true,
        child: InkWell(
          onTap: onTap,
          borderRadius: BorderRadius.circular(8),
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 40),
            child: Row(
              children: [
                Icon(
                  row.isFolded ? Icons.chevron_right : Icons.expand_more,
                  size: 18,
                  color: muted,
                ),
                const SizedBox(width: 4),
                Flexible(
                  child: Text(label, maxLines: 1, overflow: TextOverflow.ellipsis, style: style),
                ),
                if (row.isFolded) ...[
                  for (final f in row.folded.take(_maxDots))
                    Padding(
                      padding: const EdgeInsetsDirectional.only(start: 6),
                      child: StatusDot(
                        status: sessionDotStatus(f, SessionRepository.instance.apiErrorFor(f.id)),
                        size: 8,
                      ),
                    ),
                  if (row.folded.length > _maxDots)
                    Padding(
                      padding: const EdgeInsetsDirectional.only(start: 4),
                      child: Text('+${row.folded.length - _maxDots}', style: style),
                    ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

/// #327 - the sessions whose title contains [query], ignoring case and surrounding
/// spaces, in the order given. A blank query matches everything.
List<Session> sessionsMatchingTitle(List<Session> sessions, String query) {
  final q = query.trim().toLowerCase();
  if (q.isEmpty) return sessions;
  return sessions.where((s) => s.name.toLowerCase().contains(q)).toList(growable: false);
}

class _TitleFilter extends StatefulWidget {
  const _TitleFilter({required this.value, required this.onChanged});
  final String value;
  final ValueChanged<String> onChanged;

  @override
  State<_TitleFilter> createState() => _TitleFilterState();
}

class _TitleFilterState extends State<_TitleFilter> {
  late final TextEditingController _c = TextEditingController(text: widget.value);
  final FocusNode _focus = FocusNode(debugLabel: 'session-title-filter');

  @override
  void dispose() {
    _c.dispose();
    _focus.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(AppSpacing.screenPadding, 4, AppSpacing.screenPadding, 4),
      child: TextField(
        key: const ValueKey('session-title-filter'),
        controller: _c,
        onChanged: widget.onChanged,
        focusNode: _focus,
        // #347 - a touch anywhere else lets go of the field. Flutter's own tap-outside
        // does that for a mouse only, so on a phone the filter stayed focused under
        // every row tap, sheet and screen the list opened, its route remembered it, and
        // the pop that came back refocused it and opened the keyboard. Letting go HERE,
        // before whatever the touch opens, also clears that memory.
        onTapOutside: (_) => _focus.unfocus(),
        textInputAction: TextInputAction.search,
        decoration: InputDecoration(
          isDense: true,
          prefixIcon: const Icon(Icons.search),
          hintText: 'Filter by title',
          border: const OutlineInputBorder(),
          suffixIcon: widget.value.isEmpty
              ? null
              : IconButton(
                  tooltip: 'Clear filter',
                  icon: const Icon(Icons.clear),
                  onPressed: () {
                    _c.clear();
                    widget.onChanged('');
                  },
                ),
        ),
      ),
    );
  }
}

/// The machine filter row (#487). It WRAPS instead of scrolling sideways: with seven
/// machines a phone-width row hid half of them off screen. The chips are compact so the
/// whole set fits in two rows at the S25's 384 dp, and nothing changes width on select
/// (no checkmark), so picking a chip can never reflow the row onto a third line. A long
/// machine name is capped and ellipsised (the full name is the tooltip) - one
/// mDNS-style host name was as wide as three ordinary chips.
@visibleForTesting
class DashboardMachineFilter extends StatelessWidget {
  const DashboardMachineFilter({
    super.key,
    required this.servers,
    required this.value,
    required this.onChanged,
    this.showCloud = false,
  });

  /// #975 - adds the "Cloud" choice after the machines.
  final bool showCloud;

  /// Widest a machine name may draw before it is ellipsised.
  static const double maxLabelWidth = 120;

  final List<ServerConfig> servers;
  final String value;
  final ValueChanged<String> onChanged;

  @override
  Widget build(BuildContext context) {
    final labels = [_kAllServers, ...servers.map((s) => s.name)];
    return Padding(
      padding: const EdgeInsets.fromLTRB(
        AppSpacing.screenPadding,
        4,
        AppSpacing.screenPadding,
        4,
      ),
      child: Wrap(
        spacing: 6,
        runSpacing: 6,
        children: [
          for (var i = 0; i < labels.length; i++)
            _chip(labels[i], i == 0 ? null : servers[i - 1]),
          if (showCloud)
            ChoiceChip(
              key: const ValueKey('cloud-filter-chip'),
              label: const Text('Cloud'),
              showCheckmark: false,
              visualDensity: VisualDensity.compact,
              materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
              padding: const EdgeInsets.symmetric(horizontal: 4),
              labelPadding: const EdgeInsets.symmetric(horizontal: 4),
              selected: value == _kCloudFilter,
              onSelected: (_) => onChanged(_kCloudFilter),
            ),
        ],
      ),
    );
  }

  Widget _chip(String label, ServerConfig? sv) {
    return Tooltip(
      message: label,
      excludeFromSemantics: true,
      child: ChoiceChip(
        key: ValueKey('machine-filter-chip-$label'),
        // The swatch rides inside the label, not in `avatar`: the avatar slot costs
        // 32 dp per chip for an 8 dp square (measured), which alone made a third row.
        // An unknown colour still reserves the swatch's space, so the colours
        // arriving later never reflow the row.
        label: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (sv != null)
              ServerSwatch(
                color: colorFromHex(SessionRepository.instance.serverColor(sv.baseUrl)) ??
                    Colors.transparent,
              ),
            ConstrainedBox(
              constraints: const BoxConstraints(maxWidth: maxLabelWidth),
              child: Text(label, maxLines: 1, overflow: TextOverflow.ellipsis, softWrap: false),
            ),
          ],
        ),
        showCheckmark: false,
        visualDensity: VisualDensity.compact,
        materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
        padding: const EdgeInsets.symmetric(horizontal: 4),
        labelPadding: const EdgeInsets.symmetric(horizontal: 4),
        selected: value == label,
        onSelected: (_) => onChanged(label),
      ),
    );
  }
}

/// #475 - the way to the Supervisor from the session list: one slim row under the bar, shown
/// while the cluster has a supervisor ([SupervisorFeed], which the list asks every 30 s). Its
/// line is the dispatcher's state, as the Supervisor page says it.
class SupervisorEntry extends StatelessWidget {
  const SupervisorEntry({super.key, required this.onTap});
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: SupervisorFeed.instance,
      builder: (context, _) {
        final find = SupervisorFeed.instance.find;
        final state = find?.state;
        if (find == null || !find.found || state == null || state.dispatcher == null) return const SizedBox.shrink();
        final theme = Theme.of(context);
        final open = state.cases.where((c) => c.open).length;
        return ListTile(
          key: const ValueKey('open-supervisor'),
          dense: true,
          visualDensity: VisualDensity.compact,
          leading: Icon(Icons.shield_outlined, color: theme.colorScheme.primary),
          title: const Text('Supervisor'),
          subtitle: Text(supervisorStateLine(state.dispatcher, open), maxLines: 1, overflow: TextOverflow.ellipsis),
          trailing: const Icon(Icons.chevron_right),
          onTap: onTap,
        );
      },
    );
  }
}
