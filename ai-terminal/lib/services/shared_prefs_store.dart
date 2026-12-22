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

  @override
  Future<bool> setValue(String valueType, String key, Object value) => file.edit((json) {
        json[key] = value;
        return true;
      });

  @override
  Future<bool> remove(String key) => file.edit((json) => json.remove(key) != null);

  @override
  Future<bool> clear() =>
      clearWithParameters(ClearParameters(filter: PreferencesFilter(prefix: keyPrefix)));

  @override
  Future<bool> clearWithParameters(ClearParameters parameters) => file.edit((json) {
        final before = json.length;
        json.removeWhere((key, _) => _matches(parameters.filter, key));
        return json.length != before;
      });

  @override
  Future<Map<String, Object>> getAll() =>
      getAllWithParameters(GetAllParameters(filter: PreferencesFilter(prefix: keyPrefix)));

  @override
  Future<Map<String, Object>> getAllWithParameters(GetAllParameters parameters) async =>
      (await file.read())..removeWhere((key, _) => !_matches(parameters.filter, key));

  static bool _matches(PreferencesFilter filter, String key) =>
      key.startsWith(filter.prefix) && (filter.allowList?.contains(key) ?? true);
}
