// #748: a clear names the kind of alert that ended; the phone keeps its own record of what
// it shows (Android cannot read a notification's payload back) and orders a clear against an
// alert by the server's ts, so either may arrive first.
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:ai_terminal/services/notification_service.dart';
import 'package:ai_terminal/util/notif_ledger.dart';

void main() {
  const s = 'sess-1';

  test('a clear removes the alert it names, and only that kind', () {
    final l = NotifLedger.empty()..shown(s, 'idle', 100);
    expect(l.clear(s, 'owner-wait', 200), isFalse,
        reason: 'a "waits on you" clear must not remove a "finished"');
    expect(l.shownKind(s), 'idle');
    expect(l.clear(s, 'idle', 200), isTrue);
    expect(l.shownKind(s), isNull);
  });

  test('an approval answered is removed (the pre-#748 auto-dismiss still works)', () {
    final l = NotifLedger.empty()..shown(s, 'approval', 100);
    expect(l.clear(s, 'approval', 150), isTrue);
  });

  test('an older clear that arrives late never removes a newer alert of its kind', () {
    // finished at 100, working (clear) at 200, finished again at 300; the clear lands last
    final l = NotifLedger.empty()..shown(s, 'idle', 300);
    expect(l.clear(s, 'idle', 200), isFalse);
    expect(l.shownKind(s), 'idle');
  });

  test('an alert that arrives after the clear of its kind is not shown', () {
    // approval at 100, answered (clear) at 150; the clear lands first
    final l = NotifLedger.empty();
    expect(l.clear(s, 'approval', 150), isFalse, reason: 'nothing shown yet');
    expect(l.alertIsStale(s, 'approval', 100), isTrue);
    expect(l.alertIsStale(s, 'approval', 160), isFalse, reason: 'a NEW approval is news');
    expect(l.alertIsStale(s, 'idle', 100), isFalse, reason: 'another kind is untouched');
  });

  test('a clear naming no kind (opened, closed) removes any kind, whatever its clock says', () {
    // it may come from another server than the alert (the supervisor's "waits on you"),
    // and FCM already orders it on the alerts' own collapse key
    final l = NotifLedger.empty()..shown(s, 'owner-wait', 400);
    expect(l.clear(s, '', 300), isTrue);
    expect(l.shownKind(s), isNull);
    expect(l.alertIsStale(s, 'owner-wait', 350), isFalse, reason: 'it records nothing');
  });

  test('a summary speaking for several sessions is never removed by one session\'s clear', () {
    final l = NotifLedger.empty()..shown(s, 'owner-wait', 100, count: 3);
    expect(l.clear(s, 'owner-wait', 200), isFalse);
    expect(l.clear(s, '', 200), isFalse);
  });

  test('with no record of what is shown, only a clear naming no kind cancels', () {
    expect(NotifLedger.empty().clear(s, '', 100), isTrue, reason: 'as every clear did before');
    expect(NotifLedger.empty().clear(s, 'idle', 100), isFalse);
  });

  test('a push without a ts (an older server) is never stale and its clear still applies', () {
    final l = NotifLedger.empty()..clear(s, 'idle', 500);
    expect(l.alertIsStale(s, 'idle', null), isFalse);
    l.shown(s, 'idle', null);
    expect(l.clear(s, 'idle', null), isTrue);
  });

  test('opening the session forgets what was shown', () {
    final l = NotifLedger.empty()..shown(s, 'idle', 100);
    l.cancelled(s);
    expect(l.shownKind(s), isNull);
  });

  test('the record survives a save and a reload, and old entries are pruned', () {
    final l = NotifLedger.empty()
      ..shown(s, 'idle', 100, count: 2)
      ..clear('other', 'approval', 100);
    final back = NotifLedger.fromJson(jsonDecode(jsonEncode(l.toJson())));
    expect(back.shownKind(s), 'idle');
    expect(back.alertIsStale('other', 'approval', 50), isTrue);
    // far later: the old clear is dropped
    back.clear('third', 'idle', 100 + NotifLedger.keepMs + 1);
    expect(back.alertIsStale('other', 'approval', 50), isFalse);
    expect(NotifLedger.fromJson('garbage').shownKind(s), isNull);
  });

  test('the payload carries a count only for a summary', () {
    expect(NotificationService.payloadFor('idle', 's1', 'A'), isNot(contains('count')));
    expect(NotificationService.payloadFor('idle', 's1', 'A', count: 1), isNot(contains('count')));
    expect(NotificationService.payloadFor('idle', 's1', 'A', count: 2), contains('"count":2'));
    expect(NotificationService.tapFromPayload(NotificationService.payloadFor('idle', 's1', 'A', count: 2)),
        const NotificationTap('s1', 'idle', summary: true));
  });
}
