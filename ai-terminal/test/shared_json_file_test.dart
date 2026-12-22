// Issue #845: the settings file is shared by every window, each a process of its own.
import 'dart:convert';
import 'dart:io';

import 'package:ai_terminal/services/prefs_file_guard.dart';
import 'package:ai_terminal/services/shared_json_file.dart';
import 'package:ai_terminal/services/shared_prefs_store.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:path_provider_windows/path_provider_windows.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:shared_preferences_platform_interface/shared_preferences_platform_interface.dart';
import 'package:shared_preferences_platform_interface/types.dart';
import 'package:shared_preferences_windows/shared_preferences_windows.dart';

class _TempPath extends PathProviderWindows {
  _TempPath(this.dir);
  final String dir;
  @override
  Future<String?> getApplicationSupportPath() async => dir;
}

/// Only Windows locks keep two handles of ONE process apart, and refuse to replace an open file.
final Object _windowsOnly = Platform.isWindows ? false : 'Windows file semantics';

final String _dart = [
  Platform.environment['FLUTTER_ROOT']!, 'bin', 'cache', 'dart-sdk', 'bin',
  Platform.isWindows ? 'dart.exe' : 'dart',
].join(Platform.pathSeparator);

Future<Process> _window(List<String> args) => Process.start(
    _dart, ['--packages=.dart_tool/package_config.json', 'test/support/settings_window.dart', ...args]);

void main() {
  late Directory dir;
  late File live;

  setUp(() {
    dir = Directory.systemTemp.createTempSync('shared_json_');
    live = File('${dir.path}${Platform.pathSeparator}$prefsFileName');
  });
  tearDown(() => dir.deleteSync(recursive: true));

  SharedJsonFile open({Duration wait = const Duration(milliseconds: 200)}) =>
      SharedJsonFile(live.path, lockWait: wait);
  Map<String, dynamic> onDisk() => jsonDecode(live.readAsStringSync()) as Map<String, dynamic>;
  bool Function(Map<String, Object>) put(String key, Object value) => (json) {
        json[key] = value;
        return true;
      };

  group('two windows', () {
    test('premise: the plugin puts back what another window changed', () async {
      live.writeAsStringSync('{"flutter.token":"old"}');
      SharedPreferencesWindows plugin() => SharedPreferencesWindows()..pathProvider = _TempPath(dir.path);
      final main = plugin(), detached = plugin();
      await detached.getAll();
      await main.setValue('String', 'flutter.token', 'new');
      await detached.setValue('String', 'flutter.draft', 'x');
      expect(onDisk()['flutter.token'], 'old', reason: 'if this fails the plugin learned to share');
    });

    test('a save changes its own key only, in the file as it is now', () async {
      live.writeAsStringSync('{"token":"old","gone":1}');
      final main = open(), detached = open();
      await detached.read();
      await main.edit((json) {
        json['token'] = 'new';
        json.remove('gone');
        return true;
      });
      expect(await detached.edit(put('draft', 'x')), isTrue);
      expect(onDisk(), {'token': 'new', 'draft': 'x'});
      expect(await main.read(), {'token': 'new', 'draft': 'x'});
    });

    test('real processes saving at once lose nothing, and a reader never sees half a file', () async {
      live.writeAsStringSync(jsonEncode({'count': 0, 'big': 'x' * 300000}));
      final windows = await Future.wait([for (var i = 0; i < 3; i++) _window(['count', live.path, '40'])]);
      var running = true;
      final codes = Future.wait(windows.map((p) => p.exitCode)).whenComplete(() => running = false);
      final reader = open(wait: const Duration(seconds: 30));
      while (running) {
        expect((await reader.read())['big'], hasLength(300000));
        await Future<void>.delayed(const Duration(milliseconds: 5));
      }
      expect(await codes, [0, 0, 0]);
      expect(onDisk()['count'], 120);
    }, timeout: const Timeout(Duration(minutes: 2)));

    test('while another window holds the lock a save waits, then reports failure and writes nothing;'
        ' a window that dies lets go', () async {
      live.writeAsStringSync('{"token":"new"}');
      final holder = await _window(['hold', live.path]);
      try {
        expect(await holder.stdout.transform(utf8.decoder).transform(const LineSplitter()).first, 'held');
        expect(await open().edit(put('token', 'old')), isFalse);
        expect(onDisk(), {'token': 'new'});
        expect(await open().read(), {'token': 'new'}, reason: 'reading needs no lock');
      } finally {
        holder.kill(ProcessSignal.sigkill);
        await holder.exitCode;
      }
      expect(await open(wait: const Duration(seconds: 5)).edit(put('draft', 'x')), isTrue);
      expect(onDisk(), {'token': 'new', 'draft': 'x'});
    }, timeout: const Timeout(Duration(minutes: 1)));
  });

  group('one window', () {
    test('saves land in the order they were made, and a read sees those before it', () async {
      final f = open();
      final saves = [for (var i = 0; i < 50; i++) f.edit(put('k', i))];
      expect((await f.read())['k'], 49);
      expect(await Future.wait(saves), everyElement(isTrue));
      expect(onDisk(), {'k': 49});
    });

    test('an edit that changes nothing does not touch the file', () async {
      live.writeAsStringSync('{ "a": 1 }');
      expect(await open().edit((_) => false), isTrue);
      expect(live.readAsStringSync(), '{ "a": 1 }');
    });

    test('an edit that throws reports failure and later saves still work', () async {
      final f = open();
      final bad = f.edit((_) => throw StateError('bug'));
      final beside = f.edit(put('b', 2)); // in the same write
      expect(await bad, isFalse);
      expect(await beside, isTrue);
      expect(await f.edit(put('a', 1)), isTrue);
      expect(onDisk(), {'b': 2, 'a': 1});
    });

    test('first run: no file reads as empty and creates nothing; a save creates the folder', () async {
      final f = SharedJsonFile('${dir.path}/new/$prefsFileName');
      expect(await f.read(), isEmpty);
      expect(dir.listSync(), isEmpty);
      expect(await f.edit(put('a', 1)), isTrue);
      expect(await f.read(), {'a': 1});
    });

    test('what a crash mid-save leaves behind is ignored and written over', () async {
      live.writeAsStringSync('{"a":1}');
      File('${live.path}.tmp').writeAsStringSync('{"a":');
      final f = open();
      expect(await f.read(), {'a': 1});
      expect(await f.edit(put('b', 2)), isTrue);
      expect(onDisk(), {'a': 1, 'b': 2});
      expect(File('${live.path}.tmp').existsSync(), isFalse);
    });
  });

  group('a file that went bad while the app runs', () {
    for (final (what, spoil) in <(String, void Function(File))>[
      ('gone', (f) => f.deleteSync()),
      ('zero-filled', (f) => f.writeAsBytesSync(List.filled(64, 0))),
      ('empty', (f) => f.writeAsStringSync('')),
    ]) {
      test('$what: the next save restores everything last seen', () async {
        live.writeAsStringSync('{"servers":"s","a":1}');
        final f = open();
        await f.read();
        spoil(live);
        expect(await f.edit(put('a', 2)), isTrue);
        expect(onDisk(), {'servers': 's', 'a': 2});
      });
    }

    test('damaged and never read: an error, and never a file with one key in it', () async {
      live.writeAsStringSync('{"servers":');
      final f = open();
      await expectLater(f.read(), throwsFormatException);
      expect(await f.edit(put('a', 1)), isFalse);
      expect(live.readAsStringSync(), '{"servers":');
    });

    test('merely unreadable is not damaged: nothing is saved from memory over it', () async {
      live.writeAsStringSync('{"token":"old"}');
      final f = open();
      await f.read();
      live.writeAsStringSync('{"token":"new"}');
      final other = live.openSync(mode: FileMode.append)..lockSync();
      try {
        expect(await f.edit(put('a', 1)), isFalse);
      } finally {
        other
          ..unlockSync()
          ..closeSync();
      }
      expect(onDisk(), {'token': 'new'});
    }, skip: _windowsOnly);
  });

  test('a scanner with the file open only delays a save; one that never lets go fails it', () async {
    live.writeAsStringSync('{"a":1}');
    final f = open();
    var scanner = live.openSync();
    Future<void>.delayed(const Duration(milliseconds: 120), scanner.closeSync);
    expect(await f.edit(put('a', 2)), isTrue);
    expect(onDisk(), {'a': 2});

    scanner = live.openSync();
    try {
      expect(await f.edit(put('a', 3)), isFalse);
      expect(File('${live.path}.tmp').existsSync(), isFalse);
    } finally {
      scanner.closeSync();
    }
    expect(onDisk(), {'a': 2});
    expect(await f.read(), {'a': 2}, reason: 'a failed save is not remembered as the contents');
  }, skip: _windowsOnly);

  test('the start-up guard keeps out of another window\'s save', () async {
    live.writeAsStringSync('{"a":1}');
    final lock = await SettingsLock.tryTake(live.path);
    await expectLater(
        guardPrefsFile(dir, lockWait: const Duration(milliseconds: 100)), throwsA(isA<FileSystemException>()));
    expect(File('${live.path}$lastGoodSuffix').existsSync(), isFalse);
    await lock!.release();
    expect((await guardPrefsFile(dir)).recovery, PrefsRecovery.none);
    expect(File('${live.path}$lastGoodSuffix').readAsStringSync(), '{"a":1}');
  }, skip: _windowsOnly);

  group('under SharedPreferences', () {
    late SharedPreferencesStorePlatform before;
    setUp(() {
      before = SharedPreferencesStorePlatform.instance;
      SharedPreferencesStorePlatform.instance = SharedPrefsStore(open());
      SharedPreferences.resetStatic();
    });
    tearDown(() {
      SharedPreferencesStorePlatform.instance = before;
      SharedPreferences.resetStatic();
    });

    test('every type survives, in the plugin\'s own format, both ways', () async {
      final p = await SharedPreferences.getInstance();
      await p.setString('s', 'x');
      await p.setBool('b', true);
      await p.setInt('i', 3);
      await p.setDouble('d', 1.5);
      await p.setStringList('l', ['a', 'b']);
      await p.setString('r', 'x');
      expect(await p.remove('r'), isTrue);

      final want = {'flutter.s': 'x', 'flutter.b': true, 'flutter.i': 3, 'flutter.d': 1.5, 'flutter.l': ['a', 'b']};
      expect(onDisk(), want);
      expect(await (SharedPreferencesWindows()..pathProvider = _TempPath(dir.path)).getAll(), want);
      SharedPreferences.resetStatic();
      final again = await SharedPreferences.getInstance();
      expect(again.getStringList('l'), ['a', 'b']);
      expect(again.getDouble('d'), 1.5);
    });

    test('reload while a value is being set keeps the value', () async {
      live.writeAsStringSync('{"flutter.draft":"old"}');
      final p = await SharedPreferences.getInstance();
      final reload = p.reload();
      final set = p.setString('draft', 'typed');
      await reload;
      expect(p.getString('draft'), 'typed');
      await set;
      expect(onDisk(), {'flutter.draft': 'typed'});
    });

    test('reload shows what another window saved', () async {
      live.writeAsStringSync('{"flutter.a":1}');
      final p = await SharedPreferences.getInstance();
      await SharedPrefsStore(open()).setValue('Int', 'flutter.a', 2);
      await p.reload();
      expect(p.getInt('a'), 2);
    });

    test('a value that could not be saved goes in with the next save, unless it was set again', () async {
      live.writeAsStringSync('{"flutter.gone":1}');
      final p = await SharedPreferences.getInstance();
      final lock = await SettingsLock.tryTake(live.path);
      expect(await Future.wait([p.setString('a', '1'), p.setString('b', '1'), p.remove('gone')]),
          everyElement(isFalse));
      await p.reload();
      expect(p.getString('a'), '1', reason: 'still what the app works with');
      expect(p.containsKey('gone'), isFalse);
      await lock!.release();
      expect(await p.setString('b', '2'), isTrue);
      expect(onDisk(), {'flutter.a': '1', 'flutter.b': '2'});
      await SharedPrefsStore(open()).setValue('String', 'flutter.a', 'other window');
      await p.setString('b', '3');
      expect(onDisk()['flutter.a'], 'other window', reason: 'saved once, not put back for ever');
    }, skip: _windowsOnly);

    test('it is still kept when the save it went along with fails too', () async {
      live.writeAsStringSync('{}');
      final p = await SharedPreferences.getInstance();
      final scanner = live.openSync(); // can be read, cannot be replaced
      try {
        expect(await p.setString('a', '1'), isFalse);
        expect(await p.setString('b', '1'), isFalse);
      } finally {
        scanner.closeSync();
      }
      expect(await p.setString('c', '1'), isTrue);
      expect(onDisk(), {'flutter.a': '1', 'flutter.b': '1', 'flutter.c': '1'});
    }, skip: _windowsOnly);

    test('clear also drops what was waiting to be saved', () async {
      final p = await SharedPreferences.getInstance();
      final lock = await SettingsLock.tryTake(live.path);
      expect(await p.setString('a', '1'), isFalse);
      await lock!.release();
      await p.clear();
      await p.setString('b', '1');
      expect(onDisk(), {'flutter.b': '1'});
    }, skip: _windowsOnly);

    test('a number JSON cannot hold is refused alone', () async {
      final p = await SharedPreferences.getInstance();
      expect(await Future.wait([p.setDouble('d', double.nan), p.setInt('i', 1)]), [false, true]);
      expect(await p.setInt('i', 2), isTrue);
      expect(onDisk(), {'flutter.i': 2});
    });

    test('clear and getAll keep to their prefix and allow list', () async {
      live.writeAsStringSync('{"flutter.a":1,"flutter.b":2,"other":3}');
      final store = SharedPreferencesStorePlatform.instance;
      expect(await store.getAll(), {'flutter.a': 1, 'flutter.b': 2});
      final onlyA = PreferencesFilter(prefix: 'flutter.', allowList: {'flutter.a'});
      expect(await store.getAllWithParameters(GetAllParameters(filter: onlyA)), {'flutter.a': 1});
      expect(await store.clearWithParameters(ClearParameters(filter: onlyA)), isTrue);
      expect(onDisk(), {'flutter.b': 2, 'other': 3});
      expect(await store.clear(), isTrue);
      expect(onDisk(), {'other': 3});
    });
  });

  test('the production start puts this store in place, even when the guard then throws', () async {
    final before = SharedPreferencesStorePlatform.instance;
    try {
      for (final locked in [false, true]) {
        SharedPreferencesStorePlatform.instance = before;
        live.writeAsStringSync('{"a":1}');
        final scanner = locked ? (live.openSync(mode: FileMode.append)..lockSync()) : null;
        try {
          await openPrefsFileForPlatform(provider: _TempPath(dir.path));
        } on FileSystemException {
          expect(locked, isTrue);
        }
        scanner?.closeSync();
        final store = SharedPreferencesStorePlatform.instance;
        expect(store, isA<SharedPrefsStore>());
        expect((store as SharedPrefsStore).file.path, live.path);
      }
    } finally {
      SharedPreferencesStorePlatform.instance = before;
    }
  }, skip: _windowsOnly);
}
