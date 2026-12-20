// #291 — two wiring rules in session_screen.dart that no unit test of the
// service can see, pinned against the SOURCE (as tests/app-input-path.spec.js
// does for app.html's input funnel). A full SessionScreen needs a live
// ApiClient/SessionRepository stack, which the other session_screen tests
// already note is out of scope for a unit test.
//
// 1. Every programmatic focus of the compose field goes through _focusCompose,
//    which refuses while the mic listens. A bare requestFocus anywhere else
//    ends dictation and raises the keyboard it exists to keep closed — and a new
//    one added next year would leave every behavioural test green.
// 2. _onComposeChanged recognises dictated text BEFORE the typed-keystroke
//    handling, so an armed sticky Ctrl cannot turn a dictated word into a
//    control byte, and a dictated "slash …" cannot enter live mode.
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

void main() {
  final src = File('lib/screens/session_screen.dart').readAsStringSync();

  test('the compose field is focused only through _focusCompose', () {
    final bare = RegExp(r'_composeFocusNode\.requestFocus\(\)').allMatches(src);
    expect(bare.length, 1,
        reason: 'exactly one bare requestFocus: the one inside _focusCompose');
    final helper = RegExp(
      r'void _focusCompose\(\) \{\s*if \(_dictation\?\.isListeningTo\(_composeController\) \?\? false\) return;\s*_composeFocusNode\.requestFocus\(\);',
    );
    expect(helper.hasMatch(src), isTrue,
        reason: '_focusCompose must refuse while dictating, then focus');
  });

  test('dictated text is classified before sticky modifiers and live mode', () {
    final start = src.indexOf('void _onComposeChanged()');
    expect(start, greaterThan(0));
    final body = src.substring(start, src.indexOf('void _streamComposeLive', start));
    final dictation = body.indexOf('isListeningTo(_composeController)');
    final sticky = body.indexOf('resolveStickyModifierInput');
    final live = body.indexOf('slashStartsLiveStream');
    expect(dictation, greaterThan(0), reason: 'the dictation branch must exist');
    expect(dictation, lessThan(sticky));
    expect(dictation, lessThan(live));
  });

  // #301 / #302 — the native half (Dictation.kt) has no Kotlin test harness in
  // this project, so the rules that keep the mic from stranding on "error 11"
  // are pinned against its SOURCE. Each of these was a real failure on the S25:
  // a recognizer reused across sessions stayed bound to a service that was no
  // longer the default; a disconnect was not retried; a refused mic was retried
  // as a formatting failure until it read as error 11; and a retry bound that
  // reset only on heard words could end a long dictation with silent pauses.
  group('Dictation.kt keeps the mic from stranding (#301, #302)', () {
    // Normalised: a Windows checkout (core.autocrlf) has CRLF endings, and the
    // method-body cut below looks for LF-delimited closing braces.
    final kt = File(
      'android/app/src/main/kotlin/net/hilashnet/ai_terminal/Dictation.kt',
    ).readAsStringSync().replaceAll('\r\n', '\n');

    String body(String signature) {
      final at = kt.indexOf(signature);
      expect(at, greaterThanOrEqualTo(0), reason: 'missing: $signature');
      return kt.substring(at, kt.indexOf('\n    }\n', at));
    }

    test('every dictation starts from a fresh recognizer', () {
      final start = body('fun start(lang: String, sessionId: Int)');
      expect(start, contains('recognizer?.destroy()'));
      expect(start, contains('recognizer = null'));
    });

    test('a disconnected service is retried with a rebuilt recognizer', () {
      // The `when` arm that leads to retryOrFail must list SERVER_DISCONNECTED.
      final arm = RegExp(r'SpeechRecognizer\.ERROR_RECOGNIZER_BUSY,([^>]*)-> retryOrFail\(error\)')
          .firstMatch(kt);
      expect(arm, isNotNull, reason: 'the retry arm of onError is missing');
      expect(arm!.group(1), contains('ERROR_SERVER_DISCONNECTED'));
      expect(body('private fun retryOrFail(error: Int)'),
          contains('relisten(delayMs = 300L * failures, recreate = true)'));
    });

    test('a refused microphone is final and reported, never retried', () {
      expect(kt, contains('SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> fail(error)'));
    });

    // #683 — the headset's call link (music drops to call quality while it is up)
    // must come down on EVERY way a dictation ends, and a run's pipe must end
    // with its run. Proven on the phone; pinned here so an edit cannot quietly
    // drop one of them.
    test('#683: every end of a dictation releases the headset', () {
      expect(body('fun start(lang: String, sessionId: Int)'), contains('releaseHeadset()'));
      expect(body('fun stop()'), contains('releaseHeadset()'));
      expect(body('fun cancel()'), contains('releaseHeadset()'));
      expect(body('private fun fail(error: Int)'), contains('releaseHeadset()'));
      expect(body('fun destroy()'), contains('cancel()'));
      expect(body('private fun supersede()'), contains('headset?.detach()'));
    });

    test('#683: a feed that cannot be used falls back, and never in a loop', () {
      expect(body('private fun fail(error: Int)'),
          matches(RegExp(r'if \(fed && !heardSomething\) \{\s*giveUpFeed\(ownMicNext = false\)\s*return')));
      // A lost headset goes to the own mic, a lost own mic to the service's.
      expect(body('private fun onHeadsetLost()'), contains('giveUpFeed(ownMicNext = fromHeadset)'));
      final giveUp = body('private fun giveUpFeed(ownMicNext: Boolean)');
      expect(giveUp, contains('releaseHeadset()'));
      expect(giveUp, contains('if (ownMicNext) feedOwnMic()'));
      // releaseHeadset clears [fed] and [fromHeadset]: each step is taken once.
      expect(body('private fun releaseHeadset()'), contains('fed = false'));
      expect(body('private fun releaseHeadset()'), contains('fromHeadset = false'));
    });

    // #697 - the service's own recording ends at every pause, and the start of the
    // next word is lost while it restarts. The app must record the device's mic too.
    test("#697: with no headset the app records the device's own mic and feeds it", () {
      expect(body('fun start(lang: String, sessionId: Int)'),
          matches(RegExp(r'feedOwnMic\(\)\s*listen\(\)\s*$')));
      expect(body('private fun onHeadsetOpened(report: MicReport?)'), contains('feedOwnMic()'));
      expect(body('private fun feedOwnMic()'), contains('fed = headset?.openOwn() == true'));
    });

    test('#697: a service that never reads the feed gets its own mic back', () {
      final next = body('private fun nextRun()');
      expect(next, contains('headset?.lastRunUnread == true'));
      expect(next, contains('giveUpFeed(ownMicNext = false)'));
      // Every way a run ends by itself: no match / silence, a result, the session's end.
      expect(kt, contains('SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> nextRun()'));
      expect('if (active) nextRun() else emitState(false)'.allMatches(kt).length, 2);
      expect(kt, isNot(contains('if (active) relisten()')));
    });

    test('the retry bound resets whenever a session actually opens', () {
      final at = kt.indexOf('override fun onReadyForSpeech(params: Bundle?)');
      expect(at, greaterThanOrEqualTo(0));
      final ready = kt.substring(at, kt.indexOf('override fun onBeginningOfSpeech', at));
      expect(ready, contains('failures = 0'));
    });
  });

  // #683 — HeadsetMic.kt: the order AOSP needs, and the release.
  group('HeadsetMic.kt (#683)', () {
    final kt = File(
      'android/app/src/main/kotlin/net/hilashnet/ai_terminal/HeadsetMic.kt',
    ).readAsStringSync().replaceAll('\r\n', '\n');

    test('the call link is asked for only once this app is recording', () {
      // AOSP honours setCommunicationDevice only while the asker records or
      // plays (an idle asker is dropped after 6 s).
      final rec = kt.indexOf('val r = startRecord(input) ?: return false');
      final ask = kt.indexOf('am.setCommunicationDevice(out)');
      expect(rec, greaterThan(0));
      expect(ask, greaterThan(rec));
      final at = kt.indexOf('private fun startRecord(');
      expect(kt.substring(at, kt.indexOf('\n    }\n', at)), contains('r.startRecording()'));
      // A refused start does not throw; reading such a recording never returns.
      expect(kt.substring(at, kt.indexOf('\n    }\n', at)),
          contains('r.recordingState != AudioRecord.RECORDSTATE_RECORDING'));
    });

    test('#697: the own mic is recorded without asking for a call link', () {
      final at = kt.indexOf('fun openOwn()');
      expect(at, greaterThan(0));
      final own = kt.substring(at, kt.indexOf('\n    }\n', at));
      expect(own, contains('startRecord(null)'));
      expect(own, isNot(contains('setCommunicationDevice(')));
    });

    test('close clears the call link it set and stops the recording', () {
      final at = kt.indexOf('fun close()');
      final close = kt.substring(at, kt.indexOf('\n    }\n', at));
      expect(close, contains('am.clearCommunicationDevice()'));
      expect(close, contains('r.stop()'));
      // #697 - the own mic adds no communication listener, and Android throws when
      // asked to remove one it does not know. That left the microphone open after a
      // dictation, and the next one mixed two recordings (seen on the tablet).
      expect(close, matches(RegExp(
          r'if \(commListening\) \{[^}]*am\.removeOnCommunicationDeviceChangedListener\(commListener\)')));
      expect(close.indexOf('r.release()'),
          lessThan(close.indexOf('removeOnCommunicationDeviceChangedListener')));
    });

    test('#697: only the recording in use writes to the recognizer', () {
      final at = kt.indexOf('private fun startPump(');
      final pump = kt.substring(at, kt.indexOf('\n    }\n', at));
      expect(pump, contains('while (record === r)'));
      expect(pump, contains('if (record !== r) return@synchronized'));
    });

    test('close releases the recording', () {
      final at = kt.indexOf('fun close()');
      final close = kt.substring(at, kt.indexOf('\n    }\n', at));
      expect(close, contains('r.release()'));
    });

    test('the bar is told what the recording is ROUTED to, not what was asked', () {
      expect(kt, contains('record?.routedDevice'));
    });

    test('the pipe never blocks the recording', () {
      expect(kt, contains('OsConstants.O_NONBLOCK'));
    });
  });
}
