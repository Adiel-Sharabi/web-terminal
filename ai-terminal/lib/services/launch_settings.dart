// #507 - "Home on launch": which home the app opens on, the sessions home or Mission
// Control. One persisted string, `launch.home`; absent (or a value this build does not
// know) means [AppHome.unchosen] - Mission Control since #513, on every platform. A
// stored choice is never overridden.

import 'package:shared_preferences/shared_preferences.dart';

class LaunchSettings {
  LaunchSettings._();

  static final LaunchSettings instance = LaunchSettings._();

  /// The SharedPreferences key of the launch home (#507).
  static const String homePrefsKey = 'launch.home';

  /// The stored launch home, or [AppHome.unchosen] when none (or storage fails).
  Future<AppHome> restoreHome() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      return AppHome.fromWire(prefs.getString(homePrefsKey));
    } catch (_) {
      return AppHome.unchosen;
    }
  }

  Future<void> setHome(AppHome home) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(homePrefsKey, home.wire);
    } catch (_) {
      // Unsaved is not a reason to refuse the switch; it holds for this run only.
    }
  }
}

/// The two homes one build runs side by side (#507).
enum AppHome {
  /// The session list and the board.
  sessions('sessions'),

  /// Mission Control: Now, Missions, Board, Machines.
  missionControl('mission-control');

  const AppHome(this.wire);

  /// How it is stored.
  final String wire;

  /// What a device that never chose opens on (#513, the owner's choice).
  static const AppHome unchosen = missionControl;

  /// The stored value read back; anything unknown is [unchosen].
  static AppHome fromWire(String? v) => v == sessions.wire ? sessions : unchosen;
}
