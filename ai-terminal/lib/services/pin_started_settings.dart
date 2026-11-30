// #595 - "Pin sessions I start". A session a PERSON starts from the app (the New session
// sheet, Fork, Resume on the work board) is pinned to the favorites by default; this is the
// switch. One persisted bool, `session.pinStarted`: absent means ON, so nobody has to opt in.
// Sessions an agent starts through the API never go through the app, so this never touches them.

import 'package:shared_preferences/shared_preferences.dart';

class PinStartedSettings {
  PinStartedSettings._();

  static final PinStartedSettings instance = PinStartedSettings._();

  /// The SharedPreferences key.
  static const String prefsKey = 'session.pinStarted';

  /// ON unless the person turned it off (also ON when storage fails).
  Future<bool> restore() async {
    try {
      final prefs = await SharedPreferences.getInstance();
      return prefs.getBool(prefsKey) ?? true;
    } catch (_) {
      return true;
    }
  }

  Future<void> setEnabled(bool value) async {
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setBool(prefsKey, value);
    } catch (_) {
      // Unsaved is not a reason to refuse the switch; it holds for this run only.
    }
  }
}
