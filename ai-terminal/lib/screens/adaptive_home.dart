import 'dart:ui' show DisplayFeature;

import 'package:flutter/foundation.dart' show defaultTargetPlatform;
import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../api/models.dart';
import '../services/session_selection.dart';
import '../util/window_layout.dart';
import '../widgets/split_list_scope.dart';
import 'mission_control/question_panel.dart' show McQuestionScope;
import 'dashboard_screen.dart';
import 'journal_screen.dart';
import 'session_screen.dart';
import 'supervisor_screen.dart';
import 'work_board_screen.dart';

/// Root screen that adapts to the window. On a narrow one (phone, a folded
/// foldable) it is just the [DashboardScreen] and tapping a session pushes a
/// full-screen route. Where [splitsListAndSession] says so (desktop, tablet, an
/// unfolded foldable) it becomes a master-detail split: the
/// session list as a left rail, the selected session live in the right pane.
/// Whenever no session is open, that pane IS the sessions board (#337), beside the
/// list rather than over it, and it is what the app opens on; what the pane shows
/// is [SessionSelection.pane].
///
/// In split mode the rail is user-resizable by dragging the divider; the chosen
/// width is the single source of truth (`_railWidth`), clamped to
/// [railMinWidth]..[railMaxWidth] and persisted so it survives restarts.
///
/// #1025 - on a touch device the person can close the list (the session has the
/// whole window), and a fold or unfold MOVES the session's screen between the
/// pane and a route of its own, so nothing about it starts again.
class AdaptiveHome extends StatefulWidget {
  const AdaptiveHome({
    super.key,
    this.boardBuilder,
    this.journalBuilder,
    this.supervisorBuilder,
    this.showPane = true,
  });

  /// #507 / #513: false while another place of Mission Control is on screen in front of this one
  /// (it is Browse's Sessions): the detail pane is then empty (no session socket, keyboard hook or
  /// board poll behind it). The selection is kept, so it shows again when this comes back.
  final bool showPane;

  /// Test seam: builds the dashboard the pane shows, given the callback that
  /// opens a session. Defaults to a [WorkBoardScreen] on the shared repository;
  /// a test hands one a faked server, which the singletons cannot have.
  @visibleForTesting
  final WorkBoardScreen Function(void Function(Session session) onOpenSession)? boardBuilder;

  /// Test seam: builds the supervisor's journal the pane shows (#466), as [boardBuilder].
  @visibleForTesting
  final JournalScreen Function(void Function(Session session) onOpenSession)? journalBuilder;

  /// Test seam: builds the Supervisor the pane shows (#475), as [journalBuilder].
  final SupervisorScreen Function(void Function(Session session) onOpenSession)? supervisorBuilder;

  /// Default width of the list rail in split mode (used until the user drags
  /// or a persisted width loads).
  static const double railWidth = kRailDefaultWidth;

  /// Drag clamp for the rail so it can't be dragged uselessly narrow or eat the
  /// whole window.
  static const double railMinWidth = kRailMinWidth;
  static const double railMaxWidth = kRailMaxWidth;

  /// SharedPreferences key for the persisted rail width.
  static const String _railWidthPrefKey = 'wt_rail_width';

  @override
  State<AdaptiveHome> createState() => _AdaptiveHomeState();
}

class _AdaptiveHomeState extends State<AdaptiveHome> {
  final SessionSelection _selection = SessionSelection.instance;

  /// The `Session` OBJECT behind the selected id, when we happen to have one.
  ///
  /// Purely an optimisation for [SessionScreen.initialSession] so a list tap
  /// can paint immediately — the **id** in [SessionSelection] is the source of
  /// truth. A notification supplies only an id, which is why this is nullable
  /// and dropped as soon as the selection moves to an id it does not describe.
  Session? _hint;

  /// Single source of truth for the rail width. Seeded from the default, then
  /// overwritten by any persisted value, then by drags.
  double _railWidth = AdaptiveHome.railWidth;

  /// Keeps ONE [DashboardScreen] State across the breakpoint (#286).
  ///
  /// Narrow mounts the dashboard as the whole body and wide mounts it inside
  /// the rail, which are different tree positions, so without a key crossing
  /// the breakpoint disposes the State and builds a new one. A tablet crosses
  /// it on EVERY rotation (landscape is wide, portrait is not), and the new
  /// State lost the server filter, the scroll position and the collapse state,
  /// and showed a loading spinner until the repository next emitted - the list
  /// "reloaded from scratch". A GlobalKey moves the existing State instead.
  final GlobalKey _dashboardKey = GlobalKey(debugLabel: 'dashboard');

  /// #1025 - the list is closed beside the pane's session. Every unfold starts open.
  bool _listClosed = false;

  /// Whether the last build split, to see the window fold.
  bool _wasSplit = false;

  /// The pane's session while the window folds: kept mounted, off stage, until it
  /// can move to a route of its own (a dialog over this screen closes first).
  ({String id, GlobalKey key, Session? hint})? _held;
  bool _pushScheduled = false;

  @override
  void initState() {
    super.initState();
    _loadRailWidth();
    _selection.pane.addListener(_onSelectionChanged);
  }

  @override
  void dispose() {
    _selection.pane.removeListener(_onSelectionChanged);
    // A torn-down split can no longer show a selection, so the notification
    // path must go back to pushing a route.
    _selection.splitMounted = false;
    _selection.heldId = null;
    super.dispose();
  }

  void _onSelectionChanged() {
    if (!mounted) return;
    setState(() {
      if (_held != null && _held!.id != _selection.selectedId) _held = null;
      if (_hint?.id != _selection.selectedId) _hint = null;
      _selection.heldId = _held?.id;
      // A closed list belongs to the session beside it: with none, the next tap starts open.
      if (_selection.selectedId == null) _listClosed = false;
    });
  }

  /// The session the pane shows, or null: another place in front, the board, the
  /// journal or the Supervisor.
  String? get _paneSessionId => widget.showPane ? _selection.selectedId : null;

  /// #1025 - the folded window's session gets the screen it would have had on a
  /// phone: a route above the list, carrying the same State.
  void _pushHeldAfterFrame() {
    if (_pushScheduled) return;
    _pushScheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _pushScheduled = false;
      final held = _held;
      if (!mounted || held == null || !(ModalRoute.of(context)?.isCurrent ?? true)) return;
      final scope = McQuestionScope.maybeOf(context);
      final navigator = Navigator.of(context);
      setState(() => _held = null);
      _selection.heldId = null;
      navigator.push(SessionRoute(
        sessionId: held.id,
        screenKey: held.key,
        initialSession: held.hint,
        scope: scope,
        instant: true,
      ));
      // A phone's truth is the route: the pane is left on the board.
      _selection.dropPaneKey();
      _selection.clear();
    });
  }

  void _toggleList() => setState(() => _listClosed = !_listClosed);

  Future<void> _loadRailWidth() async {
    final prefs = await SharedPreferences.getInstance();
    final saved = prefs.getDouble(AdaptiveHome._railWidthPrefKey);
    if (saved != null && mounted) {
      setState(() => _railWidth = _clampRail(saved));
    }
  }

  double _clampRail(double w) =>
      w.clamp(AdaptiveHome.railMinWidth, AdaptiveHome.railMaxWidth);

  void _onRailDrag(double dx) {
    setState(() => _railWidth = _clampRail(_railWidth + dx));
  }

  Future<void> _persistRailWidth() async {
    final prefs = await SharedPreferences.getInstance();
    await prefs.setDouble(AdaptiveHome._railWidthPrefKey, _railWidth);
  }

  void _select(Session s) {
    _hint = s;
    _selection.select(s.id);
  }

  static WorkBoardScreen _defaultBoard(void Function(Session) onOpenSession) =>
      WorkBoardScreen(embedded: true, onOpenSession: onOpenSession);

  static JournalScreen _defaultJournal(void Function(Session) onOpenSession) =>
      JournalScreen(embedded: true, onOpenSession: onOpenSession);

  static SupervisorScreen _defaultSupervisor(void Function(Session) onOpenSession) =>
      SupervisorScreen(embedded: true, onOpenSession: onOpenSession);

  @override
  Widget build(BuildContext context) {
    final window = MediaQuery.sizeOf(context);
    final features = MediaQuery.displayFeaturesOf(context);
    final platform = defaultTargetPlatform;
    final touch = isTouchPlatform(platform);
    return LayoutBuilder(
      builder: (context, constraints) {
        final split = splitsListAndSession(window: window, width: constraints.maxWidth, platform: platform);
        // Tell the notification path whether SELECTING is a real alternative to
        // pushing a route (#76). Written during build on purpose: it is the
        // layout decision itself, and a plain field with no listeners cannot
        // trigger the rebuild loop a notifier would.
        _selection.splitMounted = split;
        final shownId = _paneSessionId;
        if (split) {
          _held = null;
        } else {
          if (_wasSplit && touch && shownId != null) {
            _held = (id: shownId, key: _selection.paneKeyFor(shownId), hint: _hint ?? _selection.initialFor(shownId));
          }
          _listClosed = false;
        }
        _wasSplit = split;
        _selection.heldId = _held?.id;
        if (_held != null && (ModalRoute.isCurrentOf(context) ?? true)) _pushHeldAfterFrame();
        // Android Back with a session in a touch split: open the closed list, then
        // close the session. It never leaves the app from a session.
        final backCloses = touch && split && shownId != null;
        return PopScope(
          canPop: !backCloses,
          onPopInvokedWithResult: (didPop, _) {
            if (didPop || !backCloses) return;
            if (_listClosed) {
              _toggleList();
            } else {
              final back = _selection.back;
              _selection.back = null;
              _selection.clear();
              back?.call();
            }
          },
          child: split
              ? _splitView(context, constraints, window: window, features: features, platform: platform)
              : _phoneView(),
        );
      },
    );
  }

  Widget _phoneView() {
    final held = _held;
    return Stack(
      children: [
        // Phone / narrow: the dashboard pushes routes itself.
        Positioned.fill(child: DashboardScreen(key: _dashboardKey)),
        if (held != null)
          Positioned.fill(
            child: Offstage(
              child: SessionScreen(key: held.key, sessionId: held.id, initialSession: held.hint, embedded: true),
            ),
          ),
      ],
    );
  }

  Widget _splitView(
    BuildContext context,
    BoxConstraints constraints, {
    required Size window,
    required List<DisplayFeature> features,
    required TargetPlatform platform,
  }) {
    final selectedId = _selection.selectedId;
    final touch = isTouchPlatform(platform);
    // A side rail to the left of this screen shifts the crease the same way.
    final crease = halfOpenCrease(features)?.shift(Offset(constraints.maxWidth - window.width, 0));
    final rail = railWidthFor(_railWidth, width: constraints.maxWidth, platform: platform, crease: crease);
    // Half open, the divider sits on the crease: a drag there would save a width nobody saw.
    final pinned = crease != null;
    final listHidden = touch && _listClosed && _paneSessionId != null;
    final pane = !widget.showPane
        ? const SizedBox.shrink()
        : _selection.journalShown
        // The supervisor's journal (#466), opened from the rail.
        ? (widget.journalBuilder ?? _defaultJournal)(_select)
        : _selection.supervisorShown
        // The Supervisor (#475), opened from its entry on the rail.
        ? (widget.supervisorBuilder ?? _defaultSupervisor)(_select)
        : selectedId == null
        // No session open: the board (#337). A board card opens its
        // session the way a rail tap does, which is also what replaces
        // the board.
        ? (widget.boardBuilder ?? _defaultBoard)(_select)
        // A key per id rebuilds the pane (new connection) when the
        // selection changes.
        : SessionScreen(
            key: _selection.paneKeyFor(selectedId),
            sessionId: selectedId,
            initialSession: _hint ?? _selection.initialFor(selectedId),
            embedded: true,
          );
    return Row(
      children: [
        // Closed, the list stays mounted: its filter and scroll are kept (#286).
        Offstage(
          offstage: listHidden,
          child: ExcludeFocus(
            excluding: listHidden,
            child: SizedBox(
              width: rail,
              child: DashboardScreen(
                key: _dashboardKey,
                selectedId: selectedId,
                onSelectSession: _select,
                onShowBoard: _selection.showBoard,
                onShowJournal: _selection.showJournal,
                onShowSupervisor: _selection.showSupervisor,
              ),
            ),
          ),
        ),
        if (!listHidden)
          _RailResizeHandle(
            key: const Key('rail-resize-handle'),
            // A drag starts from the width on screen, which the window may have narrowed.
            onDragStart: () {
              if (!pinned) _railWidth = rail;
            },
            onDrag: (dx) {
              if (!pinned) _onRailDrag(dx);
            },
            onDragEnd: () {
              if (!pinned) _persistRailWidth();
            },
          ),
        Expanded(
          child: touch ? SplitListScope(closed: _listClosed, toggle: _toggleList, child: pane) : pane,
        ),
      ],
    );
  }
}

/// Draggable divider between the rail and the detail pane. Shows a resize
/// cursor, a hairline divider, and a discoverable grip; forwards horizontal
/// drag deltas to the parent (which owns the width SSOT) and signals drag-end
/// so the width can be persisted.
class _RailResizeHandle extends StatefulWidget {
  const _RailResizeHandle({
    super.key,
    required this.onDragStart,
    required this.onDrag,
    required this.onDragEnd,
  });

  final VoidCallback onDragStart;
  final ValueChanged<double> onDrag;
  final VoidCallback onDragEnd;

  @override
  State<_RailResizeHandle> createState() => _RailResizeHandleState();
}

class _RailResizeHandleState extends State<_RailResizeHandle> {
  bool _hovering = false;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final active = _hovering;
    return MouseRegion(
      cursor: SystemMouseCursors.resizeLeftRight,
      onEnter: (_) => setState(() => _hovering = true),
      onExit: (_) => setState(() => _hovering = false),
      child: GestureDetector(
        behavior: HitTestBehavior.translucent,
        onHorizontalDragStart: (_) => widget.onDragStart(),
        onHorizontalDragUpdate: (d) => widget.onDrag(d.delta.dx),
        onHorizontalDragEnd: (_) => widget.onDragEnd(),
        child: SizedBox(
          width: kRailHandleWidth,
          child: Center(
            child: Container(
              width: active ? 3 : 1,
              height: active ? 36 : double.infinity,
              decoration: BoxDecoration(
                color: active
                    ? theme.colorScheme.primary
                    : theme.dividerColor,
                borderRadius: active ? BorderRadius.circular(2) : null,
              ),
            ),
          ),
        ),
      ),
    );
  }
}
