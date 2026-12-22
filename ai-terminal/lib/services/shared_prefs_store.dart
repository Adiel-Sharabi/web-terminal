import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';
import 'package:shared_preferences_platform_interface/types.dart';

import 'shared_json_file.dart';

/// Issue #845 - what `SharedPreferences` runs on under Windows instead of its own plugin: the same
/// file and format, but every save changes only its own key in the file as it is now, so windows
/// (each a process of its own, #14) stop undoing one another. See [SharedJsonFile] for how.
///
/// `SharedPreferences` keeps its own in-memory copy above this one, read at start. A value another
/// window may change while this one is open must be read through [file]; today that is the server
/// list (`ServerStore`).
class SharedPrefsStore extends SharedPreferencesStorePlatform {
  SharedPrefsStore(this.file);

  final SharedJsonFile file;

  /// The prefix `SharedPreferences` puts before every key in the file.
  static const String keyPrefix = 'flutter.';

  /// Keys whose last save failed, with the value wanted (null = removed). They go in with the next
  /// save that works, whatever it is for; the plugin did the same by rewriting everything it held.
  final Map<String, Object?> _unsaved = {};

  /// What was set while each [getAllWithParameters] in progress was reading the file.
  final List<Map<String, Object?>> _duringRead = [];

  @override
  Future<bool> setValue(String valueType, String key, Object value) async {
    // JSON has no such number: it would fail every save it went along with.
    if (value is double && !value.isFinite) return false;
    return _put(key, value);
  }

  @override
  Future<bool> remove(String key) => _put(key, null);

  Future<bool> _put(String key, Object? value) async {
    for (final seen in _duringRead) {
      seen[key] = value;
    }
    var late = const <String, Object?>{};
    final saved = await file.edit((json) {
      late = Map.of(_unsaved);
      _unsaved.clear();
      final a = _overlay(json, late), b = _overlay(json, {key: value});
      return a || b;
    });
    if (!saved) {
      _unsaved
        ..addAll(late)
        ..[key] = value;
    }
    return saved;
  }

  static bool _overlay(Map<String, Object> json, Map<String, Object?> values) {
    var changed = false;
    values.forEach((key, value) {
      if (value != null) {
        json[key] = value;
        changed = true;
      } else if (json.remove(key) != null) {
        changed = true;
      }
    });
    return changed;
  }

  @override
  Future<bool> clear() =>
      clearWithParameters(ClearParameters(filter: PreferencesFilter(prefix: keyPrefix)));

  @override
  Future<bool> clearWithParameters(ClearParameters parameters) => file.edit((json) {
        _unsaved.removeWhere((key, _) => _matches(parameters.filter, key));
        final before = json.length;
        json.removeWhere((key, _) => _matches(parameters.filter, key));
        return json.length != before;
      });

  @override
  Future<Map<String, Object>> getAll() =>
      getAllWithParameters(GetAllParameters(filter: PreferencesFilter(prefix: keyPrefix)));

  /// The file as it is now, with what this process set but could not save, or set while the file was
  /// being read, on top: `SharedPreferences.reload` replaces its own copy with this answer.
  @override
  Future<Map<String, Object>> getAllWithParameters(GetAllParameters parameters) async {
    final seen = <String, Object?>{};
    _duringRead.add(seen);
    try {
      final all = await file.read();
      _overlay(all, _unsaved);
      _overlay(all, seen);
      return all..removeWhere((key, _) => !_matches(parameters.filter, key));
    } finally {
      _duringRead.remove(seen);
    }
  }

  static bool _matches(PreferencesFilter filter, String key) =>
      key.startsWith(filter.prefix) && (filter.allowList?.contains(key) ?? true);
}
