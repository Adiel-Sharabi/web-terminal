import 'dart:convert';
import 'dart:io';

import 'package:path_provider_windows/path_provider_windows.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';

import 'shared_json_file.dart';
import 'shared_prefs_store.dart';

/// Issue #486 — a crash must never cost the app its window.
///
/// On Windows, shared_preferences stores everything in ONE JSON file, which
/// its plugin (shared_preferences_windows 2.4.1; replaced by [SharedPrefsStore]
/// since #845, so the file is no longer written that way) rewrites IN PLACE
/// (`writeAsStringSync`, no temp file + rename) and reads back with an
/// unguarded `json.decode`. A hard crash mid-write left that file the right
/// size but entirely NUL bytes; on the next launch `SharedPreferences
/// .getInstance()` threw, `main()` ended before `runApp`, and the runner (which
/// shows its window only after the first frame) stayed alive with nothing on
/// screen — no window, no error, one more invisible process per click.
///
/// A disk or power failure can still damage it, so this guard runs BEFORE
/// anything opens SharedPreferences:
///  * a good file is copied to [lastGoodSuffix] at every launch (temp file +
///    rename, so a crash can never zero the copy as well);
///  * an unusable file is moved aside to `.corrupt-<time>` — never deleted, it
///    is the person's data — and the last good copy is restored, or the app
///    starts fresh when there is none. The caller tells the person which.
///
/// "Usable" is stricter than "does not throw": an empty file or a non-object
/// makes the plugin silently start from nothing, which is the same loss of
/// settings, so both are recovered too.

/// The file name the plugin uses (`_defaultFileName` + `.json`).
const String prefsFileName = 'shared_preferences.json';

/// Suffix of the last-good copy kept beside the live file.
const String lastGoodSuffix = '.lastgood';

/// What [guardPrefsFile] did.
enum PrefsRecovery {
  /// The file was usable, or absent (first run). Nothing to tell anyone.
  none,

  /// The file was unusable; the last good copy was put back.
  restoredFromBackup,

  /// The file was unusable and no usable backup existed; the app starts with
  /// default settings.
  startedFresh,
}

class PrefsGuardResult {
  const PrefsGuardResult(this.recovery, {this.corruptCopy, this.backupTime});

  final PrefsRecovery recovery;

  /// Where the unusable file was moved (kept for the person, never deleted).
  final String? corruptCopy;

  /// When the restored copy was saved (its modification time).
  final DateTime? backupTime;

  /// One sentence for the person, or null when nothing happened.
  String? get message {
    switch (recovery) {
      case PrefsRecovery.none:
        return null;
      case PrefsRecovery.restoredFromBackup:
        return 'The settings file was damaged, probably by a crash or power '
            'loss. AiTerminal restored the copy saved ${_when(backupTime)}; '
            'changes made after that are lost. The damaged file was kept as '
            '$corruptCopy.';
      case PrefsRecovery.startedFresh:
        return 'The settings file was damaged, probably by a crash or power '
            'loss, and no saved copy existed, so AiTerminal started with '
            'default settings. Add your servers again. The damaged file was '
            'kept as $corruptCopy.';
    }
  }
}

String _when(DateTime? t) {
  if (t == null) return 'earlier';
  String two(int n) => n.toString().padLeft(2, '0');
  return 'on ${t.year}-${two(t.month)}-${two(t.day)} at ${two(t.hour)}:${two(t.minute)}';
}

/// The file's text when it is what the plugin needs (UTF-8 that decodes to a
/// JSON object), else null. One read: the caller writes THESE bytes, so a
/// writer in another window cannot slip a half-written file in between the
/// check and the copy.
///
/// Only CONTENT counts as damage. A read that fails (a sharing violation
/// while backup or antivirus holds the file, a permission error) throws: a
/// good file that is merely locked must never be moved aside.
String? readUsablePrefs(File file) {
  final bytes = file.readAsBytesSync();
  return decodeJsonObject(bytes) == null ? null : utf8.decode(bytes);
}

/// Checks the prefs file in [dir] and repairs it (see the library comment).
///
/// A detached session window (#14) is a second process on the same file, so
/// an unusable read may be the main window mid-write: the file is judged
/// damaged only after [attempts] reads [retryDelay] apart all fail (a write
/// takes milliseconds; a zero-filled file never heals). [now] names the
/// `.corrupt-<time>` copy; tests pass a fixed one.
///
/// Every step that can fail runs BEFORE the damaged file is moved, and the
/// move is undone if putting the restored copy in place fails: a guard that
/// throws leaves the damaged file where it was, so the startup error screen
/// shows and the next launch tries again, and the next launch can never
/// mistake an empty default file for a good one and overwrite [lastGoodSuffix].
///
/// It holds the [SettingsLock] throughout (#845): it moves the file aside and
/// puts another in its place, and a window saving in between would lose one of
/// the two. A lock that stays taken for [lockWait] throws like any other step.
Future<PrefsGuardResult> guardPrefsFile(
  Directory dir, {
  DateTime? now,
  int attempts = 3,
  Duration retryDelay = const Duration(milliseconds: 250),
  Duration lockWait = kLockWait,
}) async {
  final live = _prefsFileIn(dir);
  if (!live.existsSync()) return const PrefsGuardResult(PrefsRecovery.none);
  final lock = await SettingsLock.tryTake(live.path, wait: lockWait);
  if (lock == null) {
    throw FileSystemException('the settings file stayed locked by another window', live.path);
  }
  try {
    return await _guardLocked(live, now: now, attempts: attempts, retryDelay: retryDelay);
  } finally {
    await lock.release();
  }
}

File _prefsFileIn(Directory dir) => File('${dir.path}${Platform.pathSeparator}$prefsFileName');

Future<PrefsGuardResult> _guardLocked(
  File live, {
  required DateTime? now,
  required int attempts,
  required Duration retryDelay,
}) async {
  final lastGood = File('${live.path}$lastGoodSuffix');

  for (var i = 0; i < attempts; i++) {
    if (!live.existsSync()) return const PrefsGuardResult(PrefsRecovery.none);
    final text = readUsablePrefs(live);
    if (text != null) {
      await replaceFile(lastGood.path, utf8.encode(text));
      return const PrefsGuardResult(PrefsRecovery.none);
    }
    if (i < attempts - 1) await Future<void>.delayed(retryDelay);
  }

  // Stage the restore first: nothing below the move may fail un-undone.
  final saved = lastGood.existsSync() ? readUsablePrefs(lastGood) : null;
  final staged = File('${live.path}.tmp');
  DateTime? savedAt;
  if (saved != null) {
    savedAt = lastGood.lastModifiedSync();
    try {
      staged.writeAsStringSync(saved, flush: true);
    } catch (_) {
      if (staged.existsSync()) staged.deleteSync(); // no stale old copy left
      rethrow;
    }
  }

  final t = now ?? DateTime.now();
  String pad(int n, [int w = 2]) => n.toString().padLeft(w, '0');
  final stamp = '${t.year}${pad(t.month)}${pad(t.day)}-'
      '${pad(t.hour)}${pad(t.minute)}${pad(t.second)}${pad(t.millisecond, 3)}';
  final File corrupt;
  try {
    corrupt = live.renameSync('${live.path}.corrupt-$stamp');
  } catch (_) {
    if (staged.existsSync()) staged.deleteSync(); // no stale old copy left
    rethrow;
  }

  if (saved == null) {
    return PrefsGuardResult(PrefsRecovery.startedFresh, corruptCopy: corrupt.path);
  }
  try {
    staged.renameSync(live.path);
  } catch (_) {
    corrupt.renameSync(live.path); // undo: back to "damaged, nothing lost"
    rethrow;
  }
  return PrefsGuardResult(PrefsRecovery.restoredFromBackup,
      corruptCopy: corrupt.path, backupTime: savedAt);
}

/// Where the plugin keeps the file on this platform, or null where it does
/// not use one (Android and iOS store preferences natively). The same
/// `getApplicationSupportPath` call the plugin makes, so the two can never
/// disagree on where the file is.
Future<Directory?> prefsDirForPlatform({PathProviderWindows? provider}) async {
  if (!Platform.isWindows) return null;
  final path = await (provider ?? PathProviderWindows()).getApplicationSupportPath();
  return path == null ? null : Directory(path);
}

/// The production entry point, before anything opens SharedPreferences: puts
/// [SharedPrefsStore] in place of the plugin (#845) and guards the file in
/// [prefsDirForPlatform]. In that order: a guard that throws is survived, and
/// the app must not then run on the plugin. [provider] is for tests.
Future<PrefsGuardResult> openPrefsFileForPlatform({PathProviderWindows? provider}) async {
  final dir = await prefsDirForPlatform(provider: provider);
  if (dir == null) return const PrefsGuardResult(PrefsRecovery.none);
  SharedPreferencesStorePlatform.instance = SharedPrefsStore(SharedJsonFile(_prefsFileIn(dir).path));
  return guardPrefsFile(dir);
}
