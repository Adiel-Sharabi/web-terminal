import 'dart:async';
import 'dart:convert';
import 'dart:io';

/// Issue #845 - one JSON settings file, several processes.
///
/// A detached session window is a second process on the same settings file. The prefs plugin
/// reads that file once and rewrites ALL of it from that copy on every save, so each window kept
/// putting back whatever the others had changed since it started: a renewed server token, a draft,
/// a font size. Here every save is instead, under a lock the processes share:
///
///   read the file as it is NOW -> change only what this save is about -> replace the file.
///
/// * **The lock** is a file beside the settings file, locked by the OS: a process that dies lets go
///   of it by itself, so there is no stale lock to clean up. It is waited for, never ignored: a save
///   that cannot get it reports failure (as a full disk would) instead of writing over a change it
///   could not see.
/// * **The replace** is a temp file and a rename, so no reader sees half a file and a crash
///   mid-save leaves the previous one (#486 was the plugin's write in place).
/// * **In one process** saves run in the order they were made; those made while one is being written
///   go together in the next, so a fast typist costs one write behind, not a queue of them.
///
/// Pure Dart on purpose: `test/shared_json_file_test.dart` runs it in real second processes.
class SharedJsonFile {
  SharedJsonFile(this.path, {this.lockWait = kLockWait});

  final String path;

  /// How long a save waits for the other processes before it reports failure.
  final Duration lockWait;

  /// The contents at the last successful read or write, and the bytes they came from: an
  /// unchanged file (1 MB on a real install) is compared, not parsed again.
  Map<String, Object>? _known;
  List<int>? _knownBytes;

  /// Edits not yet picked up by a write, and the end of the queue. [_tail] never fails.
  List<_Edit>? _waiting;
  Future<void> _tail = Future<void>.value();

  /// The file as it is now, every edit made before this call included. A missing file reads as
  /// empty, unless this process has read it before (see [_load]). Throws [FormatException] when it
  /// is damaged, and [FileSystemException] when it cannot be read.
  Future<Map<String, Object>> read() {
    final result = _tail.then((_) async {
      // Without the lock a read is still whole (writers rename); the lock only keeps an open
      // read from making a writer's rename fail. So a busy or unwritable folder is no obstacle.
      final lock = File(path).existsSync() ? await SettingsLock.tryTake(path, wait: lockWait) : null;
      try {
        return await _load();
      } finally {
        await lock?.release();
      }
    });
    _tail = result.then((_) {}, onError: (_) {});
    return result;
  }

  /// Runs [change] on the file's current contents and saves them. [change] returns whether it
  /// changed anything; it must be synchronous and quick, the lock is held meanwhile. Completes with
  /// whether the file now holds the result: false means nothing was saved and the file is as it was.
  Future<bool> edit(bool Function(Map<String, Object> json) change) {
    final mine = _Edit(change);
    final waiting = _waiting;
    if (waiting != null) {
      waiting.add(mine);
    } else {
      final batch = _waiting = [mine];
      _tail = _tail.then((_) {
        _waiting = null;
        return _write(batch);
      });
    }
    return mine.done.future;
  }

  Future<void> _write(List<_Edit> batch) async {
    var saved = false;
    SettingsLock? lock;
    try {
      lock = await SettingsLock.tryTake(path, wait: lockWait);
      if (lock != null) {
        final json = await _load();
        var changed = false;
        for (final e in batch) {
          try {
            if (e.change(json)) changed = true;
          } catch (_) {
            e.threw = true; // its own failure, not that of the saves it shares a write with
          }
        }
        if (changed) await _replace(json);
        saved = true;
      }
    } catch (_) {
      // Reported as false below; the caller decides what that means.
    } finally {
      await lock?.release();
    }
    for (final e in batch) {
      e.done.complete(saved && !e.threw);
    }
  }

  /// A fresh, modifiable copy of the contents.
  ///
  /// When the file is gone or damaged while the app runs, the contents this process last saw stand
  /// in for it (what the plugin's cache did): the alternative is a save that leaves a file with one
  /// key in it, every server and setting lost. A file that merely cannot be READ throws instead -
  /// it may well hold something newer.
  Future<Map<String, Object>> _load() async {
    final file = File(path);
    var damaged = false;
    if (file.existsSync()) {
      final bytes = await file.readAsBytes();
      final known = _knownBytes;
      if (known == null || !_sameBytes(known, bytes)) {
        final json = decodeJsonObject(bytes);
        if (json != null) {
          _known = json;
          _knownBytes = bytes;
        } else {
          damaged = true;
        }
      }
    }
    if (_known == null && damaged) throw FormatException('not a JSON object', path);
    return Map<String, Object>.of(_known ?? const <String, Object>{});
  }

  Future<void> _replace(Map<String, Object> json) async {
    final bytes = utf8.encode(jsonEncode(json));
    await replaceFile(path, bytes);
    _known = Map<String, Object>.of(json);
    _knownBytes = bytes;
  }

  static bool _sameBytes(List<int> a, List<int> b) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] != b[i]) return false;
    }
    return true;
  }
}

class _Edit {
  _Edit(this.change);
  final bool Function(Map<String, Object> json) change;
  final Completer<bool> done = Completer<bool>();
  bool threw = false;
}

/// How long to wait for another window's save (milliseconds, normally).
const Duration kLockWait = Duration(seconds: 5);

/// The object [bytes] hold as UTF-8 JSON, or null when they are damaged: not UTF-8, not JSON, empty,
/// or not an object. A null value is dropped (prefs cannot hold one).
Map<String, Object>? decodeJsonObject(List<int> bytes) {
  try {
    final json = jsonDecode(utf8.decode(bytes));
    if (json is! Map<String, dynamic>) return null;
    return {
      for (final e in json.entries)
        if (e.value != null) e.key: e.value as Object,
    };
  } on FormatException {
    return null;
  }
}

/// Puts [bytes] at [path] whole or not at all. Hold the [SettingsLock]: the temp file has one name.
///
/// Windows refuses the rename while anyone has the old file open (a backup or virus scanner; our own
/// readers take the lock), so it is tried again for half a second.
Future<void> replaceFile(String path, List<int> bytes) async {
  final tmp = File('$path.tmp');
  await tmp.writeAsBytes(bytes, flush: true);
  for (var left = 10; ; left--) {
    try {
      await tmp.rename(path);
      return;
    } on FileSystemException {
      if (left == 0) {
        try {
          await tmp.delete();
        } catch (_) {/* the next save writes over it */}
        rethrow;
      }
      await Future<void>.delayed(const Duration(milliseconds: 50));
    }
  }
}

/// The right to change the settings file at a path, among all processes.
class SettingsLock {
  SettingsLock._(this._file);
  final RandomAccessFile _file;

  static const Duration _retry = Duration(milliseconds: 10);

  /// Takes the lock, waiting up to [wait]; null when it stayed taken or cannot be had at all.
  static Future<SettingsLock?> tryTake(String path, {Duration wait = kLockWait}) async {
    final RandomAccessFile file;
    try {
      await File(path).parent.create(recursive: true);
      file = await File('$path.lock').open(mode: FileMode.append);
    } on FileSystemException {
      return null;
    }
    final waited = Stopwatch()..start();
    while (true) {
      try {
        await file.lock(FileLock.exclusive);
        return SettingsLock._(file);
      } on FileSystemException {
        if (waited.elapsed >= wait) {
          await file.close();
          return null;
        }
        await Future<void>.delayed(_retry);
      }
    }
  }

  /// Never throws: the work is done by now, and the queue behind it must go on.
  Future<void> release() async {
    try {
      await _file.unlock();
    } catch (_) {/* closing lets go too */}
    try {
      await _file.close();
    } catch (_) {/* nothing left to do; the OS lets go when the process ends */}
  }
}
