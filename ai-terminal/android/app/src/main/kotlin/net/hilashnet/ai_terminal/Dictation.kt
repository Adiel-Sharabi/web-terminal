package net.hilashnet.ai_terminal

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioManager
import android.media.MediaRecorder
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import io.flutter.plugin.common.EventChannel

// --- #291: dictate into the compose bar without opening the keyboard ----------
// The keyboard's own mic already dictates, but only from inside a keyboard that
// takes ~330 dp of the screen. This is the same recognizer the keyboard mic
// reaches (Android's SpeechRecognizer, i.e. the device's speech service), so
// recognition quality is unchanged - only the button moves. #70 dropped building
// our OWN speech-to-text; this builds none. #683: with a Bluetooth headset
// connected, the audio comes from its microphone (HeadsetMic.kt).
//
// Kotlin under android/ only, for the same reason as read-aloud (MainActivity.kt):
// a Flutter plugin would reach the Windows desktop build, which this cannot.
//
// CONTINUOUS until the user stops it: SpeechRecognizer ends a session at the
// first pause, so every end-of-utterance (a result, or a no-match / silence
// timeout) starts the next RUN while [active] is set. Text is reported as
// events; what to DO with it (where it lands in the field) is decided in Dart
// (lib/services/dictation_service.dart), which is unit-testable off-device.
class Dictation(private val activity: Activity) : EventChannel.StreamHandler {
    private var sink: EventChannel.EventSink? = null
    private var recognizer: SpeechRecognizer? = null
    private val handler = Handler(Looper.getMainLooper())

    /** The user wants to be listened to. Cleared only by stop/cancel or a hard error. */
    private var active = false
    private var language = "en-US"
    private var awaitingPermission = false

    /**
     * Chosen by Dart per start and echoed on every event, so Dart can tell which
     * of ITS sessions a report belongs to.
     */
    private var session = 0

    /**
     * Numbers every startListening. Each run gets its own listener that knows its
     * number and goes silent once a newer run exists. Stamping events with
     * [session] at emit time was not enough: a result the binder had already
     * queued for a cancelled run (a stop, a language switch, a quick restart)
     * would be emitted under the NEW session and append words twice (#292 review).
     */
    private var run = 0

    /** Consecutive restarts that produced nothing; bounds a recognizer that keeps failing. */
    private var failures = 0

    /**
     * The app's own recording, on API 33+ (feeding the recognizer our own audio
     * needs RecognizerIntent.EXTRA_AUDIO_SOURCE): a headset's microphone (#683) or
     * the device's (#697). [fed] = this session's runs read from it; false = the
     * speech service records for itself. [fromHeadset] = which of the two it is.
     */
    private val headset: HeadsetMic? =
        if (Build.VERSION.SDK_INT >= 33) {
            HeadsetMic(activity, { onHeadsetMoved(it) }, { onHeadsetLost() })
        } else null
    private var fed = false
    private var fromHeadset = false

    /** The headset's call link is coming up; listening starts when it settles. */
    private var opening = false

    /** Punctuation/capitalisation request (API 33+). Dropped for one start if the service rejects it. */
    private var formatting = FORMATTING_SUPPORTED
    private var heardSomething = false

    override fun onListen(arguments: Any?, events: EventChannel.EventSink?) { sink = events }
    override fun onCancel(arguments: Any?) { sink = null }

    fun available(): Boolean = SpeechRecognizer.isRecognitionAvailable(activity)

    fun start(lang: String, sessionId: Int) {
        // A new session supersedes whatever was running.
        supersede()
        // #302 - and starts from a FRESH recognizer. A SpeechRecognizer stays bound to
        // whichever service was the system default when it was created; reusing one
        // across sessions stranded the mic on ERROR_SERVER_DISCONNECTED (11) after the
        // voice-input service was changed, until the app was force-stopped.
        recognizer?.destroy()
        recognizer = null
        releaseHeadset()
        session = sessionId
        language = lang
        if (!available()) {
            emitError("unavailable")
            return
        }
        if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED
        ) {
            awaitingPermission = true
            activity.requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), PERMISSION_REQUEST)
            return
        }
        active = true
        failures = 0
        heardSomething = false
        // One offline attempt must not cost punctuation for the rest of the day.
        formatting = FORMATTING_SUPPORTED
        // #683 - a connected headset with a microphone is the input. Listening
        // starts once its call link is up, or on the device's own mic if that does
        // not happen in time.
        val mic = headset
        if (mic != null && mic.open { onHeadsetOpened(it) }) {
            opening = true
            return
        }
        feedOwnMic()
        listen()
    }

    /**
     * #697 - record the device's own mic ourselves, so a pause does not end the
     * run. If that is refused, the speech service records for itself, as before.
     */
    private fun feedOwnMic() {
        fromHeadset = false
        // Before [openOwn]: it reports the microphone while it opens.
        fed = true
        fed = headset?.openOwn() == true
    }

    private fun onHeadsetOpened(report: MicReport?) {
        opening = false
        if (!active) return
        if (report != null) {
            fed = true
            fromHeadset = true
            emitMic(report)
        } else {
            emit(mapOf("type" to "mic", "headsetMissed" to true))
            feedOwnMic()
        }
        listen()
    }

    private fun onHeadsetMoved(report: MicReport) {
        if (active && fed) emitMic(report)
    }

    private fun onHeadsetLost() {
        if (active && fed) giveUpFeed(ownMicNext = fromHeadset)
    }

    /**
     * The microphone being fed cannot be used for this dictation after all: go on
     * with the next one, keeping the words already shown. A failed headset recording
     * goes to the device's own mic ([ownMicNext]); anything else goes to the speech
     * service's own recording, and stays there to the end of the session.
     */
    private fun giveUpFeed(ownMicNext: Boolean) {
        val missed = fromHeadset
        DictationLog.i("mic: feed given up, next: ${if (ownMicNext) "own mic" else "service mic"}")
        supersede()
        releaseHeadset()
        failures = 0
        formatting = FORMATTING_SUPPORTED
        emit(mapOf("type" to "boundary"))
        if (missed) emit(mapOf("type" to "mic", "headsetMissed" to true))
        if (ownMicNext) feedOwnMic()
        relisten(recreate = true)
    }

    /** Stop recording from the headset and release its call link. */
    private fun releaseHeadset() {
        fed = false
        fromHeadset = false
        opening = false
        headset?.close()
    }

    /**
     * Switch language mid-dictation. The run in flight is abandoned (Dart keeps
     * what it already showed as partial text) and listening resumes in the new
     * language.
     */
    fun setLanguage(lang: String) {
        language = lang
        // While the headset link comes up nothing runs yet: the first run will
        // start in the new language.
        if (active && !opening) {
            supersede()
            relisten()
        }
    }

    /** Stop and FLUSH: the run in flight still delivers its final text. */
    fun stop() {
        if (!active) {
            // Stopped while the permission prompt is up: nothing is listening,
            // but Dart is still waiting to hear that.
            if (awaitingPermission) {
                awaitingPermission = false
                emitState(false)
            }
            return
        }
        active = false
        handler.removeCallbacksAndMessages(null)
        recognizer?.stopListening()
        // The fed run reads end-of-stream and finishes with what it heard; the
        // headset's call link goes down now, not after the final words arrive.
        releaseHeadset()
        if (recognizer == null) {
            // Stopped while the headset link was still coming up: nothing ran.
            emitState(false)
            return
        }
        // A recognizer that never answers must not leave the button stuck on.
        handler.postDelayed({ emitState(false) }, 1500)
    }

    /**
     * Stop and DISCARD (send, leaving the screen, typing). Reports nothing: Dart
     * has already closed its side before asking.
     */
    fun cancel() {
        active = false
        awaitingPermission = false
        supersede()
        releaseHeadset()
    }

    fun destroy() {
        cancel()
        recognizer?.destroy()
        recognizer = null
    }

    fun onPermissionResult(requestCode: Int, granted: Boolean): Boolean {
        if (requestCode != PERMISSION_REQUEST) return false
        val wanted = awaitingPermission
        awaitingPermission = false
        if (!wanted) return true
        if (granted) start(language, session) else emitError("permission")
        return true
    }

    /** End the current run so nothing it still has queued can speak. */
    private fun supersede() {
        handler.removeCallbacksAndMessages(null)
        run += 1
        recognizer?.cancel()
        headset?.detach()
    }

    private fun listen() {
        val r = recognizer ?: SpeechRecognizer.createSpeechRecognizer(activity).also {
            recognizer = it
        }
        run += 1
        r.setRecognitionListener(RunListener(run))
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, language)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            if (formatting && Build.VERSION.SDK_INT >= 33) {
                putExtra(RecognizerIntent.EXTRA_ENABLE_FORMATTING, RecognizerIntent.FORMATTING_OPTIMIZE_QUALITY)
            }
        }
        // #683 - a fed run reads our recording instead of opening a mic.
        // No pipe (it failed) means this run uses the service's own mic.
        val source = if (fed && Build.VERSION.SDK_INT >= 33) headset?.attach() else null
        if (source != null && Build.VERSION.SDK_INT >= 33) {
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE, source)
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, AudioFormat.ENCODING_PCM_16BIT)
            intent.putExtra(RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, HeadsetMic.SAMPLE_RATE)
            // A fed run does not end at a pause, it ends at end-of-stream: one run
            // holds many utterances. Segmented, each arrives as onSegmentResults
            // (measured on the S25: unsegmented, five utterances came back as ONE
            // empty result at stop, and only the last partial was on screen).
            intent.putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_AUDIO_SOURCE)
        }
        DictationLog.i("run $run: ${if (source == null) "service mic" else if (fromHeadset) "fed from the headset" else "fed from the own mic"}, $language")
        r.startListening(intent)
    }

    /** Next run after a pause. The delay avoids ERROR_RECOGNIZER_BUSY on a back-to-back start. */
    private fun relisten(delayMs: Long = RESTART_DELAY_MS, recreate: Boolean = false) {
        handler.postDelayed({
            if (!active) return@postDelayed
            if (recreate) {
                recognizer?.destroy()
                recognizer = null
            }
            listen()
        }, delayMs)
    }

    /** One run's callbacks. Silent the moment a newer run (or a cancel) exists. */
    private inner class RunListener(private val id: Int) : RecognitionListener {
        private val current get() = id == run

        override fun onReadyForSpeech(params: Bundle?) {
            // The mic is actually open now. Dart shows "Listening" from here, not
            // from the tap: words spoken before this are not heard.
            if (!current || !active) return
            // A run that opened proves the connection is healthy, so the retry bound
            // counts only CONSECUTIVE failures to connect. Resetting on heard words
            // alone let silent pauses accumulate disconnect retries until a long,
            // healthy dictation died with "disconnected" (#304 review).
            failures = 0
            reportRecordings()
            emit(mapOf("type" to "ready"))
        }
        override fun onBeginningOfSpeech() {
            // #683 - a new utterance: Dart keeps the words of the one before, even
            // when it ended without a final (its next partials start over).
            if (current) emit(mapOf("type" to "boundary"))
        }
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onEvent(eventType: Int, params: Bundle?) {}

        override fun onPartialResults(partialResults: Bundle?) {
            if (!current) return
            // Some services send a blank partial at speech onset; it is not words.
            val text = firstResult(partialResults)
            if (text.isNullOrBlank()) return
            heardSomething = true
            failures = 0
            emit(mapOf("type" to "partial", "text" to text))
        }

        override fun onResults(results: Bundle?) {
            if (!current) return
            headset?.detach()
            val text = firstResult(results)
            DictationLog.i("run $id: result, ${text?.length ?: 0} chars")
            if (!text.isNullOrBlank()) {
                heardSomething = true
                failures = 0
                emit(mapOf("type" to "final", "text" to text))
            } else {
                // Ended with no words of its own: what was shown stays (#683).
                emit(mapOf("type" to "boundary"))
            }
            if (active) relisten() else emitState(false)
        }

        // #683 - a segmented (headset-fed) run: one final per utterance.
        override fun onSegmentResults(segmentResults: Bundle) {
            if (!current) return
            val text = firstResult(segmentResults)
            DictationLog.i("run $id: segment, ${text?.length ?: 0} chars")
            if (!text.isNullOrBlank()) {
                heardSomething = true
                failures = 0
                emit(mapOf("type" to "final", "text" to text))
            } else {
                emit(mapOf("type" to "boundary"))
            }
        }

        // The segmented run is over (end-of-stream, or the service's own limit).
        override fun onEndOfSegmentedSession() {
            if (!current) return
            headset?.detach()
            DictationLog.i("run $id: segmented session ended")
            emit(mapOf("type" to "boundary"))
            if (active) relisten() else emitState(false)
        }

        override fun onError(error: Int) {
            if (!current) return
            headset?.detach()
            DictationLog.i("run $id: error $error")
            // Whatever ends this run, the words already shown stay (#683).
            emit(mapOf("type" to "boundary"))
            if (!active) {
                // stop() flushed and the service had nothing more to say.
                emitState(false)
                return
            }
            when (error) {
                // A pause with no words, or a silence timeout: the normal end of a
                // run in continuous dictation, not a failure.
                SpeechRecognizer.ERROR_NO_MATCH,
                SpeechRecognizer.ERROR_SPEECH_TIMEOUT ->
                    // #697 - unless the service never read our audio: it is recording
                    // for itself, and hears nothing while we hold the microphone.
                    if (fed && !heardSomething && headset?.lastRunUnread == true) {
                        giveUpFeed(ownMicNext = false)
                    } else {
                        relisten()
                    }
                // #302 - SERVER_DISCONNECTED is the speech service dropping its
                // connection: the service changed or restarted under us, or (seen on
                // the S25 with FILE-fed sessions, not with the mic) it closes between
                // sessions. A fresh recognizer rebinds, so it is retried like a busy
                // or client-side failure.
                SpeechRecognizer.ERROR_RECOGNIZER_BUSY,
                SpeechRecognizer.ERROR_SERVER_DISCONNECTED,
                SpeechRecognizer.ERROR_CLIENT -> retryOrFail(error)
                // #301 - a refusal of the microphone is final and must be reported as
                // what it is. Retrying it as a formatting failure is what turned it
                // into an unexplained "error 11".
                SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> fail(error)
                else -> {
                    // A service that rejects the formatting request fails before it
                    // has produced anything. Retry once without it before giving up.
                    if (formatting && !heardSomething) {
                        formatting = false
                        relisten(recreate = true)
                    } else {
                        fail(error)
                    }
                }
            }
        }
    }

    private fun retryOrFail(error: Int) {
        failures += 1
        if (failures > MAX_RETRIES) {
            fail(error)
        } else {
            // Silence the failing run first, so a second callback from it inside
            // the delay cannot post another recreate over the fresh recognizer.
            supersede()
            relisten(delayMs = 300L * failures, recreate = true)
        }
    }

    private fun fail(error: Int) {
        // A speech service that cannot take the app's audio fails before any word.
        // Its own mic worked before #683, so that is tried before giving up.
        if (fed && !heardSomething) {
            giveUpFeed(ownMicNext = false)
            return
        }
        active = false
        supersede()
        releaseHeadset()
        emitError(error.toString())
    }

    /**
     * #683 - which microphone the recognition is heard through, as Android REPORTS
     * it (getActiveRecordingConfigurations), never as asked. A fed session's report
     * is the headset recording's own (HeadsetMic); this one names the device the
     * speech service records from. Every active recording is logged for the proof.
     */
    private fun reportRecordings() {
        val am = activity.getSystemService(AudioManager::class.java) ?: return
        val configs = am.activeRecordingConfigurations
        DictationLog.i("ready: ${configs.size} recording(s) " + configs.joinToString {
            "src ${it.clientAudioSource} dev ${it.audioDevice?.type}/${it.audioDevice?.productName}" +
                if (Build.VERSION.SDK_INT >= 29 && it.isClientSilenced) " silenced" else ""
        })
        if (fed) return
        val c = configs.firstOrNull { it.clientAudioSource == MediaRecorder.AudioSource.VOICE_RECOGNITION }
            ?: configs.singleOrNull()
            ?: return
        val dev = c.audioDevice ?: return
        emitMic(MicReport.of(dev))
    }

    private fun emitMic(report: MicReport) {
        emit(mapOf("type" to "mic", "kind" to report.kind, "name" to report.name))
    }

    private fun firstResult(b: Bundle?): String? =
        b?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()

    private fun emitState(listening: Boolean) {
        handler.removeCallbacksAndMessages(null)
        emit(mapOf("type" to "state", "listening" to listening))
    }

    private fun emitError(code: String) {
        emit(mapOf("type" to "error", "code" to code))
        emit(mapOf("type" to "state", "listening" to false))
    }

    private fun emit(event: Map<String, Any?>) {
        sink?.success(event + ("session" to session))
    }

    companion object {
        const val PERMISSION_REQUEST = 2910
        private const val RESTART_DELAY_MS = 150L
        private const val MAX_RETRIES = 3
        private val FORMATTING_SUPPORTED = Build.VERSION.SDK_INT >= 33
    }
}
