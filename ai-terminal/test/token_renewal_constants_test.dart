// #781 - the numbers the app's token renewal shares with the server that mints the tokens.
//
// `lib/peer-tokens.js` decides when a token is due (RENEW_BEFORE_MS), when the server calls it
// expiring (WARN_BEFORE_MS) and what a token it mints looks like (TOKEN_SHAPE); the app asks and
// warns by the same numbers. They cannot import one another, and a PR confined to ai-terminal/
// cannot extend scripts/check-shared-constants.js, so the gate lives here, reading the server's
// own file the way a few other tests read ../server.js.
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

import 'package:ai_terminal/services/token_renewal.dart';

void main() {
  late String js;
  late String dart;

  setUpAll(() {
    js = File('../lib/peer-tokens.js').readAsStringSync();
    dart = File('lib/api/api_client.dart').readAsStringSync();
  });

  int days(String name) {
    final m = RegExp('const\\s+$name\\s*=\\s*(\\d+)\\s*\\*\\s*DAY_MS;').firstMatch(js);
    expect(m, isNotNull, reason: '$name is not "<n> * DAY_MS" in lib/peer-tokens.js any more - update this gate with it');
    return int.parse(m!.group(1)!);
  }

  test('the app renews at the same point the server\'s own caller side does', () {
    expect(kTokenRenewBeforeDays, days('RENEW_BEFORE_MS'));
  });

  test('the app warns at the same point the server flags tokenExpiring', () {
    expect(kTokenWarnBeforeDays, days('WARN_BEFORE_MS'));
  });

  test('the warning comes before the renewal window closes, never after', () {
    expect(kTokenWarnBeforeDays, lessThan(kTokenRenewBeforeDays));
  });

  test('a renewed token must look like the server\'s: the same hex pattern on both sides', () {
    final server = RegExp(r'const TOKEN_SHAPE = /(.+)/;').firstMatch(js);
    final app = RegExp(r"_serverTokenShape = RegExp\(r'(.+)'\)").firstMatch(dart);
    expect(server, isNotNull, reason: 'TOKEN_SHAPE moved in lib/peer-tokens.js');
    expect(app, isNotNull, reason: '_serverTokenShape moved in api_client.dart');
    expect(app!.group(1), server!.group(1));
  });

  test('pacing: a refresh storm cannot outrun the server\'s own six-hour interval by much', () {
    final m = RegExp(r'const RENEW_INTERVAL_MS = (\d+) \* 60 \* 60 \* 1000;').firstMatch(js);
    expect(m, isNotNull);
    expect(kTokenCheckEvery.inHours, lessThanOrEqualTo(int.parse(m!.group(1)!)));
  });
}
