// #608 - which screen is on view, and what the app sends about it. The server owns the
// record grammar (lib/usage-log.js); here: the device, the header, the screen tracker and
// the batch.
import 'package:ai_terminal/services/ui_events.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  group('device', () {
    test('a phone OS under 600 dp is a phone, at 600 or more a tablet; the rest is desktop', () {
      expect(uiDeviceOf(web: false, os: 'android', shortestSideDp: 411).kind, 'phone');
      expect(uiDeviceOf(web: false, os: 'android', shortestSideDp: 800).kind, 'tablet');
      final w = uiDeviceOf(web: false, os: 'windows', shortestSideDp: 300, app: '1.121.0');
      expect([w.kind, w.platform, w.app], ['desktop', 'windows', '1.121.0']);
      expect(uiDeviceOf(web: false, os: 'fuchsia', shortestSideDp: 0).platform, 'linux');
      expect(uiDeviceOf(web: true, os: 'web', shortestSideDp: 0).platform, 'web');
    });
  });

  test('the header names what it knows and leaves out the rest', () {
    const d = UiDevice(kind: 'phone', platform: 'android', app: '1.121.0');
    expect(uiHeaderValue(screen: 'mc-now', device: d, card: 'action'),
        'screen=mc-now&card=action&kind=phone&platform=android&app=1.121.0');
    expect(uiHeaderValue(), '');
  });

  group('tracker', () {
    late DateTime now;
    late UiEvents ev;
    setUp(() {
      now = DateTime.utc(2026, 12, 7, 10);
      // Going to the background flushes: a sender that never takes it keeps the queue to read.
      ev = UiEvents(clock: () => now, send: (_) async => false)
        ..deviceOverride = const UiDevice(kind: 'desktop', platform: 'windows', app: '1.121.0');
    });

    test('the newest live claim is the screen; a visit is sent when it changes, with its length', () {
      final home = ev.claim('mc-now');
      ev.update(home, name: 'mc-now', live: true);
      expect(ev.current, 'mc-now');
      now = now.add(const Duration(seconds: 30));
      final page = ev.claim('mc-effort');
      ev.update(page, name: 'mc-effort', live: true);
      ev.update(home, name: 'mc-now', live: false); // covered by the page
      expect(ev.current, 'mc-effort');
      now = now.add(const Duration(seconds: 5));
      ev.release(page); // popped
      ev.update(home, name: 'mc-now', live: true);
      expect(ev.current, 'mc-now');
      expect(ev.pending.map((e) => '${e['screen']}:${e['ms']}'), ['mc-now:30000', 'mc-effort:5000']);
      expect(ev.headerValue(card: 'action'), 'screen=mc-now&card=action&kind=desktop&platform=windows&app=1.121.0');
    });

    test('a passing glimpse is not a visit; the background ends one and never counts', () {
      final a = ev.claim('journal');
      ev.update(a, name: 'journal', live: true);
      now = now.add(const Duration(milliseconds: 300));
      final b = ev.claim('supervisor');
      ev.update(b, name: 'supervisor', live: true);
      expect(ev.pending, isEmpty);
      now = now.add(const Duration(minutes: 2));
      ev.setForeground(false);
      now = now.add(const Duration(hours: 3));
      ev.setForeground(true);
      now = now.add(const Duration(seconds: 10));
      ev.setForeground(false);
      expect(ev.pending.map((e) => '${e['screen']}:${e['ms']}'), ['supervisor:120000', 'supervisor:10000']);
    });

    test('a renamed claim (the session lens) is a new visit', () {
      final s = ev.claim('session-terminal');
      ev.update(s, name: 'session-terminal', live: true);
      now = now.add(const Duration(seconds: 4));
      ev.update(s, name: 'session-chat', live: true);
      expect(ev.current, 'session-chat');
      expect(ev.pending.single['screen'], 'session-terminal');
    });

    test('a push open is queued by kind; a flush sends the device and keeps the queue on a failure', () async {
      final sent = <Map<String, Object?>>[];
      var ok = false;
      final e2 = UiEvents(clock: () => now, send: (b) async {
        sent.add(b);
        return ok;
      })
        ..deviceOverride = const UiDevice(kind: 'phone', platform: 'android');
      e2.pushOpened('owner-wait', via: 'push');
      await e2.flush();
      expect(e2.pending, hasLength(1)); // refused: kept
      ok = true;
      await e2.flush();
      expect(e2.pending, isEmpty);
      expect(sent.last, {
        'device': {'kind': 'phone', 'platform': 'android'},
        'events': [
          {'type': 'push-open', 'kind': 'owner-wait', 'via': 'push', 'at': now.millisecondsSinceEpoch},
        ],
      });
    });

    test('the queue keeps the newest events when it overflows', () {
      for (var i = 0; i < kUiQueueMax + 10; i++) {
        ev.pushOpened('k$i', via: 'toast');
      }
      expect(ev.pending, hasLength(kUiQueueMax));
      expect(ev.pending.first['kind'], 'k10');
    });
  });

  test('beside the session list the open pane is the screen, whichever of the two woke last', () {
    final ev = UiEvents(send: (_) async => false);
    final list = ev.claim('sessions', fallback: true);
    final pane = ev.claim('session-terminal');
    ev.update(pane, name: 'session-terminal', live: true);
    ev.update(list, name: 'sessions', live: true);
    expect(ev.current, 'session-terminal');
    // a page covers both and is popped: the framework wakes the two in no set order
    for (final order in [
      [list, pane],
      [pane, list]
    ]) {
      for (final c in order) {
        ev.update(c, name: c == list ? 'sessions' : 'session-terminal', live: false);
      }
      for (final c in order) {
        ev.update(c, name: c == list ? 'sessions' : 'session-terminal', live: true);
      }
      expect(ev.current, 'session-terminal');
    }
    ev.release(pane);
    expect(ev.current, 'sessions');
  });

  test('a minimised desktop window is the background; a lost focus is not', () {
    expect(uiForegroundFor(AppLifecycleState.resumed), isTrue);
    expect(uiForegroundFor(AppLifecycleState.hidden), isFalse);
    expect(uiForegroundFor(AppLifecycleState.paused), isFalse);
    expect(uiForegroundFor(AppLifecycleState.detached), isFalse);
    expect(uiForegroundFor(AppLifecycleState.inactive), isNull);
  });

  testWidgets('a pushed page takes over, a dialog does not, a hidden home never counts', (tester) async {
    final ev = UiEvents()..deviceOverride = const UiDevice(kind: 'desktop', platform: 'windows');
    final nav = GlobalKey<NavigatorState>();
    await tester.pumpWidget(MaterialApp(
      navigatorKey: nav,
      home: IndexedStack(index: 0, children: [
        UiScreen(name: 'sessions', events: ev, child: const Text('home')),
        TickerMode(enabled: false, child: UiScreen(name: 'mc-now', events: ev, child: const Text('hidden'))),
      ]),
    ));
    expect(ev.current, 'sessions');
    nav.currentState!.push(MaterialPageRoute<void>(builder: (_) => UiScreen(name: 'journal', events: ev, child: const Text('page'))));
    await tester.pumpAndSettle();
    expect(ev.current, 'journal');
    showDialog<void>(context: nav.currentContext!, builder: (_) => const AlertDialog(content: Text('sheet')));
    await tester.pumpAndSettle();
    expect(ev.current, 'journal', reason: 'an answer given in a dialog belongs to the screen under it');
    nav.currentState!.pop();
    await tester.pumpAndSettle();
    nav.currentState!.pop();
    await tester.pumpAndSettle();
    expect(ev.current, 'sessions');
  });
}
