// #507 / #513 - "Open on": what Mission Control, the app's one home, shows at launch - Now, or the
// sessions under Browse. One persisted string, `launch.home` (its values are the ones the two homes
// of #507 stored, so a choice made then still holds); absent (or a value this build does not know)
// means [AppHome.unchosen], Now. A stored choice is never overridden.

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

/// What the app opens on (#507; one home since #513).
enum AppHome {
  /// Browse, Sessions: the session list (with its split pane on a wide window).
  sessions('sessions'),

  /// Now.
  missionControl('mission-control');

  const AppHome(this.wire);

  /// How it is stored.
  final String wire;

  /// What a device that never chose opens on (#513, the owner's choice).
  static const AppHome unchosen = missionControl;

  /// The stored value read back; anything unknown is [unchosen].
  static AppHome fromWire(String? v) => v == sessions.wire ? sessions : unchosen;
}
