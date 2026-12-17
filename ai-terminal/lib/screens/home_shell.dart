// #507 - one build runs both homes: the sessions home ([AdaptiveHome]) and
// Mission Control ([MissionControlHome]), side by side.
//
// * Which one opens on launch is the person's setting ([LaunchSettings.restoreHome]); a
//   device that never chose opens on Mission Control ([AppHome.unchosen], #513).
// * Switching keeps state: each home is built the first time it is shown and then kept
//   (an IndexedStack), so its scroll, filters and folds survive a switch either way.
// * "Open to the inbox at launch" (#492) belongs to the sessions home: it runs only when
//   that is the home the app opened on. Mission Control's Now is its own needs-you view.
// * The split's detail pane is the sessions home's: something from OUTSIDE that asks it
//   to show a session or the inbox (a notification tap on a wide window) while Mission
//   Control is on screen brings the sessions home forward, so the answer is seen - also
//   when the pane already shows it ([SessionSelection.asked], not the pane's value).
//   Until the sessions home is first built there is no split: such a tap then opens a
//   route over Mission Control.
// * A notification tap (#702) asks for Mission Control ([McFocus]): it is brought forward,
//   also at launch when the tap cold-started the app, whichever home the person chose.
// * A hidden home keeps its state but not its live parts: the sessions home's detail pane
//   is empty while hidden (no session socket, keyboard hook or 5 s board poll behind
//   Mission Control; the selection itself is kept and shown again), and Mission Control
//   drops its Sessions and Machines tabs while hidden (their pollers stop).

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import '../api/agent_catalog.dart';
import '../api/models.dart' show ServerConfig;
import '../services/app_config.dart';
import '../services/launch_settings.dart';
import '../services/mc_focus.dart';
import '../services/session_selection.dart';
import '../theme/app_theme.dart';
import 'adaptive_home.dart';
import 'mission_control/mc_home.dart';

class HomeShell extends StatefulWidget {
  const HomeShell(
      {super.key, this.launchHome, this.sessionsHomeBuilder, this.missionControlBuilder, this.agentServers, this.focus});

  /// Where a notification tap asks for Mission Control (#702); defaults to [McFocus.instance].
  @visibleForTesting
  final McFocus? focus;

  /// Test seam: the home to open on. Defaults to [LaunchSettings.restoreHome].
  @visibleForTesting
  final Future<AppHome> Function()? launchHome;

  /// Test seam: the servers the agent catalogue is read from. Defaults to [AppConfig.servers].
  @visibleForTesting
  final List<ServerConfig> Function()? agentServers;

  /// Test seam: builds the sessions home, given whether it runs the launch inbox and how
  /// it switches to Mission Control.
  @visibleForTesting
  final Widget Function(
      {required bool launchInbox, required bool visible, required VoidCallback onOpenMissionControl})? sessionsHomeBuilder;

  /// Test seam: builds Mission Control, given how it switches back and whether it is on screen.
  @visibleForTesting
  final Widget Function({required VoidCallback onShowSessionsHome, required ValueListenable<bool> active})?
      missionControlBuilder;

  @override
  State<HomeShell> createState() => HomeShellState();
}

class HomeShellState extends State<HomeShell> {
  AppHome? _launch;
  AppHome? _shown;
  final Set<AppHome> _built = {};
  final ValueNotifier<bool> _mcActive = ValueNotifier<bool>(false);
  final SessionSelection _selection = SessionSelection.instance;

  /// The home on screen, or null until the launch choice is read.
  AppHome? get shown => _shown;

  @override
  void initState() {
    super.initState();
    _selection.asked.addListener(_onAsked);
    _focus.addListener(_onFocus);
    (widget.launchHome ?? LaunchSettings.instance.restoreHome)().then((home) {
      if (!mounted) return;
      setState(() => _launch = home);
      // #702 - a tap that cold-started the app (or came while the setting was read) opens on
      // Mission Control; the sessions home is built later, so its launch inbox runs only if the Questions page is shown.
      final open = _focus.pending != null ? AppHome.missionControl : home;
      show(open);
      // #513 - the sessions list loads the agent catalogue when it is built; opening on
      // Mission Control builds no list, and its session screens need the catalogue too.
      if (open == AppHome.missionControl) {
        unawaited(AgentCatalog.instance.loadFrom(widget.agentServers?.call() ?? AppConfig.servers));
      }
    });
  }

  @override
  void dispose() {
    _selection.asked.removeListener(_onAsked);
    _focus.removeListener(_onFocus);
    _mcActive.dispose();
    super.dispose();
  }

  /// Puts [home] on screen, building it the first time.
  void show(AppHome home) {
    if (!mounted) return;
    setState(() {
      _shown = home;
      _built.add(home);
    });
    _mcActive.value = home == AppHome.missionControl;
  }

  void _onAsked() {
    if (_shown == AppHome.missionControl) show(AppHome.sessions);
  }

  McFocus get _focus => widget.focus ?? McFocus.instance;

  /// #702 - a tap asked for Mission Control. Before the launch choice is read, the launch
  /// above opens on it.
  void _onFocus() {
    if (_shown != null) show(AppHome.missionControl);
  }

  @override
  Widget build(BuildContext context) {
    final shown = _shown;
    // A frame or two while the setting is read: the app's background, nothing else, so
    // neither home starts (and runs its launch steps) before it is known which opens.
    if (shown == null) return const ColoredBox(color: AppColors.background, child: SizedBox.expand());
    final launchInbox = _launch == AppHome.sessions;
    void toMc() => show(AppHome.missionControl);
    void toSessions() => show(AppHome.sessions);
    // The hidden home keeps its state but takes no keys and runs no animations.
    Widget slot(AppHome home, Widget Function() build) => ExcludeFocus(
          excluding: shown != home,
          child: TickerMode(
            enabled: shown == home,
            child: _built.contains(home) ? build() : const SizedBox.shrink(),
          ),
        );
    return IndexedStack(
      index: shown.index,
      sizing: StackFit.expand,
      children: [
        slot(
          AppHome.sessions,
          () => KeyedSubtree(
            key: const ValueKey('home-sessions'),
            child: (widget.sessionsHomeBuilder ??
                ({required bool launchInbox, required bool visible, required VoidCallback onOpenMissionControl}) =>
                    AdaptiveHome(launchInbox: launchInbox, showPane: visible, onOpenMissionControl: onOpenMissionControl))(
                launchInbox: launchInbox, visible: shown == AppHome.sessions, onOpenMissionControl: toMc),
          ),
        ),
        slot(
          AppHome.missionControl,
          () => KeyedSubtree(
            key: const ValueKey('home-mission-control'),
            child: (widget.missionControlBuilder ??
                ({required VoidCallback onShowSessionsHome, required ValueListenable<bool> active}) =>
                    MissionControlHome(onShowSessionsHome: onShowSessionsHome, active: active))(
                onShowSessionsHome: toSessions, active: _mcActive),
          ),
        ),
      ],
    );
  }
}
