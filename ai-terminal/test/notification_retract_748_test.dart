// #748: a clear names the kind of alert that ended; the phone retracts its notification
// only while it shows that kind, and never a summary that speaks for other sessions.
import 'package:flutter_test/flutter_test.dart';
import 'package:ai_terminal/services/notification_service.dart';

void main() {
  test('a clear applies only to the kind it names', () {
    final idle = NotificationService.payloadFor('idle', 's1', 'Office');
    expect(NotificationService.clearApplies('idle', idle), isTrue);
    expect(NotificationService.clearApplies('owner-wait', idle), isFalse,
        reason: 'a late "waits on you" clear must not remove a newer "finished"');
    final approval = NotificationService.payloadFor('approval', 's1', 'Office');
    expect(NotificationService.clearApplies('owner-wait', approval), isFalse);
    expect(NotificationService.clearApplies('approval', approval), isTrue);
  });

  test('a summary is never retracted by one session\'s clear', () {
    final summary = NotificationService.payloadFor('owner-wait', 's1', 'Office', count: 3);
    expect(NotificationService.clearApplies('owner-wait', summary), isFalse);
    final single = NotificationService.payloadFor('owner-wait', 's1', 'Office', count: 1);
    expect(NotificationService.clearApplies('owner-wait', single), isTrue);
  });

  test('nothing shown, or a payload it cannot read, is kept', () {
    expect(NotificationService.clearApplies('idle', null), isFalse);
    expect(NotificationService.clearApplies('idle', 'not json'), isFalse);
    expect(NotificationService.clearApplies('idle', '[1,2]'), isFalse);
    expect(NotificationService.clearApplies('idle', '{"sessionId":"s1"}'), isFalse,
        reason: 'a payload from before the kind was carried');
  });

  test('the payload carries a count only for a summary', () {
    expect(NotificationService.payloadFor('idle', 's1', 'A'), isNot(contains('count')));
    expect(NotificationService.payloadFor('idle', 's1', 'A', count: 1), isNot(contains('count')));
    expect(NotificationService.payloadFor('idle', 's1', 'A', count: 2), contains('"count":2'));
    expect(NotificationService.tapFromPayload(NotificationService.payloadFor('idle', 's1', 'A', count: 2)),
        const NotificationTap('s1', 'idle'));
  });
}
