import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:ai_terminal/util/whats_new.dart';

void main() {
  const e = [
    WhatsNewEntry('1.116.0', ['c']),
    WhatsNewEntry('1.115.0', ['b']),
    WhatsNewEntry('1.9.0', ['a']),
  ];

  test('every shipped version has notes: newest entry == pubspec version', () {
    final pub = File('pubspec.yaml').readAsStringSync();
    final v = RegExp(r'^version:\s*(\d+\.\d+\.\d+)', multiLine: true)
        .firstMatch(pub)!
        .group(1);
    expect(kWhatsNew.first.version, v,
        reason: 'prepend a kWhatsNew entry for $v (lib/util/whats_new.dart)');
  });

  test('already seen shows nothing', () {
    expect(whatsNewToShow('1.116.0', '1.116.0', entries: e), isEmpty);
  });

  test('first run shows only the newest', () {
    expect(whatsNewToShow(null, '1.116.0', entries: e).map((x) => x.version),
        ['1.116.0']);
  });

  test('an update shows every entry since, numerically ordered', () {
    expect(whatsNewToShow('1.9.0', '1.116.0', entries: e).map((x) => x.version),
        ['1.116.0', '1.115.0']);
  });

  test('a downgrade or an entry-less build shows nothing', () {
    expect(whatsNewToShow('1.200.0', '1.116.0', entries: e), isEmpty);
    expect(whatsNewToShow('1.116.0', '1.117.0', entries: e), isEmpty);
  });
}
