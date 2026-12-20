// #507 / #513 - the app's one home: Mission Control ([MissionControlHome]). The sessions home that
// used to run beside it is Browse's Sessions inside it; nothing swaps homes any more.
//
// * What it opens on is the person's setting ([LaunchSettings.restoreHome]): Now, unless they chose
//   Sessions. A notification tap (#702) asks Mission Control for Now itself ([McFocus]).
// * The agent catalogue is loaded here at launch: Mission Control's session screens need it, and the
//   session list that also loads it is built only when Sessions is first shown.

import 'dart:async';

import 'package:flutter/material.dart';

import '../api/agent_catalog.dart';
import '../api/models.dart' show ServerConfig;
import '../services/app_config.dart';
import '../services/launch_settings.dart';
import '../theme/app_theme.dart';
import 'mission_control/mc_home.dart';

class HomeShell extends StatefulWidget {
  const HomeShell({super.key, this.launchHome, this.missionControlBuilder, this.agentServers});

  /// Test seam: what to open on. Defaults to [LaunchSettings.restoreHome].
  @visibleForTesting
  final Future<AppHome> Function()? launchHome;

  /// Test seam: the servers the agent catalogue is read from. Defaults to [AppConfig.servers].
  @visibleForTesting
  final List<ServerConfig> Function()? agentServers;

  /// Test seam: builds Mission Control, given whether it opens on Sessions.
  @visibleForTesting
  final Widget Function({required bool startOnSessions})? missionControlBuilder;

  @override
  State<HomeShell> createState() => HomeShellState();
}

class HomeShellState extends State<HomeShell> {
  AppHome? _launch;

  /// What the app opened on, or null until the setting is read.
  AppHome? get launch => _launch;

  @override
  void initState() {
    super.initState();
    (widget.launchHome ?? LaunchSettings.instance.restoreHome)().then((home) {
      if (!mounted) return;
      setState(() => _launch = home);
    });
    unawaited(AgentCatalog.instance.loadFrom(widget.agentServers?.call() ?? AppConfig.servers));
  }

  @override
  Widget build(BuildContext context) {
    final launch = _launch;
    // A frame or two while the setting is read: the app's background, nothing else, so Mission
    // Control does not start (and run its launch steps) on the wrong place.
    if (launch == null) return const ColoredBox(color: AppColors.background, child: SizedBox.expand());
    final sessions = launch == AppHome.sessions;
    return (widget.missionControlBuilder ??
        ({required bool startOnSessions}) => MissionControlHome(startOnSessions: startOnSessions))(startOnSessions: sessions);
  }
}
