// A second process on the settings file, for shared_json_file_test.dart (#845). Plain Dart, run as:
//   dart --packages=.dart_tool/package_config.json test/support/settings_window.dart <mode> <file> [n]
import 'dart:io';

import 'package:ai_terminal/services/shared_json_file.dart';

Future<void> main(List<String> args) async {
  final path = args[1];
  switch (args[0]) {
    case 'count': // n saves, each reading what every process wrote before it
      final file = SharedJsonFile(path, lockWait: const Duration(seconds: 30));
      for (var i = 0; i < int.parse(args[2]); i++) {
        final saved = await file.edit((json) {
          json['count'] = ((json['count'] as int?) ?? 0) + 1;
          return true;
        });
        if (!saved) exit(3);
      }
    case 'hold': // takes the lock and keeps it until it is killed
      final lock = await SettingsLock.tryTake(path);
      stdout.writeln(lock == null ? 'busy' : 'held');
      await stdout.flush();
      await Future<void>.delayed(const Duration(minutes: 1));
  }
}
