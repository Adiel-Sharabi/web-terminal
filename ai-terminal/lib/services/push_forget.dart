/// #930 - a server removed from the app still has this phone registered for push, and only the app
/// can take it off. Removal is remembered on disk until the server answers, so one that is offline
/// is told at a later start.
library;

import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

import '../api/api_client.dart';
import '../api/models.dart';

class PushForget {
  PushForget._();

  static const String storageKey = 'wt_push_forget';

  /// A server token lives no longer than this, so a later attempt cannot succeed.
  static const Duration keepFor = Duration(days: 90);

  static Future<void> _unregister(ServerConfig server, String fcmToken) async {
    final client = ApiClient(server);
    try {
      // Short: registration at app start waits for this, and an offline server is tried again later.
      await client.unregisterDevice(fcmToken).timeout(const Duration(seconds: 3));
    } finally {
      client.close();
    }
  }

  static Future<List<Map<String, dynamic>>> _read(SharedPreferences prefs) async {
    try {
      final decoded = jsonDecode(prefs.getString(storageKey) ?? '[]');
      return [
        for (final e in decoded as List)
          if (e is Map) Map<String, dynamic>.from(e),
      ];
    } catch (_) {
      return [];
    }
  }

  static Future<void> _write(SharedPreferences prefs, List<Map<String, dynamic>> list) async {
    if (list.isEmpty) {
      await prefs.remove(storageKey);
    } else {
      await prefs.setString(storageKey, jsonEncode(list));
    }
  }

  /// Remembers that [server] has to drop this device.
  static Future<void> add(ServerConfig server, {DateTime? now}) async {
    final prefs = await SharedPreferences.getInstance();
    final list = await _read(prefs)..removeWhere((e) => e['baseUrl'] == server.baseUrl);
    list.add({
      'baseUrl': server.baseUrl,
      'bearerToken': server.bearerToken,
      'at': (now ?? DateTime.now()).millisecondsSinceEpoch,
    });
    await _write(prefs, list);
  }

  /// Tries every remembered server and keeps the ones that did not answer. One that is
  /// [configured] again is dropped untried: it is to stay registered.
  static Future<void> run(
    String fcmToken, {
    required List<ServerConfig> configured,
    Future<void> Function(ServerConfig, String)? unregister,
    DateTime? now,
  }) async {
    final prefs = await SharedPreferences.getInstance();
    final pending = await _read(prefs);
    if (pending.isEmpty) return;
    final kept = {for (final s in configured) s.baseUrl};
    final oldest = (now ?? DateTime.now()).subtract(keepFor).millisecondsSinceEpoch;
    final done = <String>{};
    await Future.wait(pending.map((e) async {
      final url = '${e['baseUrl']}';
      final at = e['at'];
      if (kept.contains(url) || at is! int || at < oldest) {
        done.add(jsonEncode(e));
        return;
      }
      final server = ServerConfig(name: '', baseUrl: url, bearerToken: '${e['bearerToken']}');
      try {
        await (unregister ?? _unregister)(server, fcmToken);
        done.add(jsonEncode(e));
      } on ApiException catch (error) {
        // 404: it does not know this device. 401: it never will take this token again.
        if (error.status == 404 || error.status == 401) done.add(jsonEncode(e));
      } catch (_) {/* not reached: a later run tries again */}
    }));
    // Read again: another removal may have been added while these were being tried.
    final latest = await _read(prefs)..removeWhere((e) => done.contains(jsonEncode(e)));
    await _write(prefs, latest);
  }
}
