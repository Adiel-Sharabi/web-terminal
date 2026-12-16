package net.hilashnet.ai_terminal

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.util.Log
import androidx.annotation.RequiresApi
import java.io.ByteArrayOutputStream
import java.io.FileInputStream
import java.io.IOException

/** What Android reports a dictation recording comes from (#683). */
data class MicReport(val kind: String, val name: String?) {
    companion object {
        const val HEADSET = "headset"
        const val PHONE = "phone"
        const val OTHER = "other"
        /** Routed to the headset, but its call link is down: nothing is heard. */
        const val NO_LINK = "nolink"

        val HEADSET_TYPES = setOf(AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET)

        /** A device as the bar names it: the phone's own mic, a headset, or other. */
        fun of(dev: AudioDeviceInfo): MicReport = when (dev.type) {
            AudioDeviceInfo.TYPE_BUILTIN_MIC -> MicReport(PHONE, null)
            in HEADSET_TYPES -> MicReport(HEADSET, dev.productName?.toString())
            else -> MicReport(OTHER, dev.productName?.toString())
        }
    }
}

/** Dictation's logcat lines (`adb logcat -s WtDictation`): how a device proof is read. */
object DictationLog {
    fun i(msg: String) { Log.i("WtDictation", msg) }
}

// --- #683: dictate through a Bluetooth headset's microphone -------------------
// Android's recognizer records in the SPEECH SERVICE's process, not ours (seen on
// the S25: `rec ... src:VOICE_RECOGNITION pack:com.google.android.tts`, the
// earbuds left on the music link). Asking Android for the headset's call link on
// the service's behalf does not work: AOSP's AudioDeviceBroker honours a
// communication-route request (setCommunicationDevice) only while the asking app
// itself plays or records (`CommunicationRouteClient.isActive`), and drops an idle
// asker after 6 s. So, while a headset with a microphone is connected, the APP
// records - its own uid is then recording, so its request for the headset holds -
// and the same recognizer is fed that audio through
// RecognizerIntent.EXTRA_AUDIO_SOURCE (API 33). Recognition quality and service
// are unchanged; only where the audio comes from moves.
//
// Report, don't predict: what the bar shows is AudioRecord.getRoutedDevice() of
// this recording, i.e. what Android reports it actually records from, never the
// device that was asked for.
//
// #697: the device's OWN microphone is recorded here too ([openOwn]). Left to
// record for itself, the speech service ends its session at every pause, and the
// ~0.2 s until the next one listens cost the start of the first word after it
// ("weird" came out "beard", "irrelevant" came out "relevant"). Fed by us, one
// segmented session hears through the pauses, as it already did for a headset.
//
// Owns everything about the recording for one dictation session: the microphone,
// a headset's call link, and the pipe each recognizer run reads. Dictation.kt
// decides when.
@RequiresApi(33)
class HeadsetMic(
    context: Context,
    /** The recording moved to another device mid-session (a headset taken off). */
    private val onRouteChanged: (MicReport) -> Unit,
    /** The recording failed after [open] succeeded; everything is already released. */
    private val onLost: () -> Unit,
) {
    private val am = context.getSystemService(AudioManager::class.java)
    private val handler = Handler(Looper.getMainLooper())

    /** The one recording in use. The pump of any other one stops and writes nothing. */
    @Volatile private var record: AudioRecord? = null
    private var pump: Thread? = null
    private var routeSet = false
    private var commListening = false
    private var settled = false
    private var last: MicReport? = null

    /** Bumped by every open and close, so a callback from an earlier one is ignored. */
    private var generation = 0

    // The recognizer run currently reading, and what was heard while none was.
    // Guarded by [lock]: the pump thread writes, the main thread swaps runs.
    private val lock = Any()
    private var sink: ParcelFileDescriptor? = null
    private var sinkRead: ParcelFileDescriptor? = null
    private val backlog = ByteArrayOutputStream()
    private var delivered = 0L
    private var dropped = 0L

    /**
     * The last run read none of its audio: all that went into the pipe was still in
     * it at the end. That speech service does not take an app's audio.
     */
    var lastRunUnread = false
        private set

    private val routeListener = AudioRecord.OnRoutingChangedListener { onRouting() }
    private val commListener = AudioManager.OnCommunicationDeviceChangedListener { onRouting() }

    /**
     * Opens the headset microphone and asks for its call link. Returns false at
     * once when no headset with a microphone is connected (or the recording cannot
     * start): the caller keeps today's path. Otherwise [onOpened] runs later on the
     * main thread, exactly once unless [close] comes first: with the report once
     * the link is up and the recording comes from the headset, or null when that
     * did not happen within [OPEN_TIMEOUT_MS] - everything is already released then.
     */
    fun open(onOpened: (MicReport?) -> Unit): Boolean {
        close()
        val gen = generation
        val out = pickHeadset()
        if (out == null) {
            DictationLog.i("headset: none among communication devices " +
                am.availableCommunicationDevices.joinToString { "${it.type}/${it.productName}" })
            return false
        }
        val inputs = am.getDevices(AudioManager.GET_DEVICES_INPUTS).filter { it.type == out.type }
        val input = inputs.firstOrNull { it.address == out.address } ?: inputs.firstOrNull()
        if (input == null) {
            DictationLog.i("headset: ${out.productName} has no input device")
            return false
        }
        val r = startRecord(input) ?: return false
        record = r
        startPump(r) {
            // The recording died (its reads fail): a run fed from it would wait for
            // audio for ever while the bar says it is listening.
            if (record === r) {
                val wasOpen = settled
                DictationLog.i("headset: recording failed")
                close()
                if (wasOpen) onLost() else onOpened(null)
            }
        }
        r.addOnRoutingChangedListener(routeListener, handler)
        am.addOnCommunicationDeviceChangedListener(handler::post, commListener)
        commListening = true
        // After the recording started: an asker that is not recording counts only
        // for its first 6 s (AOSP); this one already is.
        routeSet = try {
            am.setCommunicationDevice(out)
        } catch (e: IllegalArgumentException) {
            // The headset went away since it was picked.
            DictationLog.i("headset: ${out.productName} refused as the call device: $e")
            close()
            return false
        }
        DictationLog.i("headset: asked for ${out.productName} (type ${out.type}) -> $routeSet; " +
            "input ${input.productName} (type ${input.type})")

        val began = SystemClock.elapsedRealtime()
        val check = object : Runnable {
            override fun run() {
                if (gen != generation || settled) return
                val rep = report()
                val waited = SystemClock.elapsedRealtime() - began
                if (rep?.kind == MicReport.HEADSET) {
                    settled = true
                    last = rep
                    // What was recorded before the link came up is not the headset.
                    synchronized(lock) { backlog.reset() }
                    DictationLog.i("headset: link up after $waited ms, recording from ${rep.name}")
                    onOpened(rep)
                } else if (waited >= OPEN_TIMEOUT_MS) {
                    DictationLog.i("headset: link not up after $waited ms " +
                        "(routed ${record?.routedDevice?.type}, communication ${am.communicationDevice?.type})")
                    close()
                    onOpened(null)
                } else {
                    handler.postDelayed(this, POLL_MS)
                }
            }
        }
        handler.post(check)
        return true
    }

    /**
     * #697 - records from the device's own microphone (whatever Android routes a
     * voice recording to), with no call link to wait for. Returns false when the
     * recording cannot start: the caller lets the speech service record.
     */
    fun openOwn(): Boolean {
        close()
        val r = startRecord(null) ?: return false
        record = r
        startPump(r) {
            if (record === r) {
                DictationLog.i("mic: recording failed")
                close()
                onLost()
            }
        }
        settled = true
        r.addOnRoutingChangedListener(routeListener, handler)
        onRouting()
        DictationLog.i("mic: recording from ${last?.kind ?: "(not routed yet)"}")
        return true
    }

    /** A running 16 kHz mono recording, from [input] if given; null if refused. */
    private fun startRecord(input: AudioDeviceInfo?): AudioRecord? {
        val r = try {
            AudioRecord.Builder()
                .setAudioSource(MediaRecorder.AudioSource.VOICE_RECOGNITION)
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setSampleRate(SAMPLE_RATE)
                        .setChannelMask(AudioFormat.CHANNEL_IN_MONO)
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .build(),
                )
                .setBufferSizeInBytes(maxOf(MIN_BUFFER, AudioRecord.getMinBufferSize(
                    SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)))
                .build()
        } catch (e: Exception) {
            DictationLog.i("mic: AudioRecord refused: $e")
            return null
        }
        if (r.state != AudioRecord.STATE_INITIALIZED) {
            r.release()
            DictationLog.i("mic: AudioRecord not initialised")
            return null
        }
        if (input != null) r.setPreferredDevice(input)
        try {
            r.startRecording()
        } catch (e: IllegalStateException) {
            r.release()
            DictationLog.i("mic: startRecording failed: $e")
            return null
        }
        // A start the system refuses does not throw: the state just stays stopped,
        // and reading such a recording blocks for ever.
        if (r.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
            r.release()
            DictationLog.i("mic: the recording did not start")
            return null
        }
        return r
    }

    /**
     * A pipe for the next recognizer run: the read end goes into its intent, and
     * the recording is written into the other until [detach]. What was heard
     * since the last run ended (at most [BACKLOG_MS]) is written first, so words
     * spoken while the recognizer restarts are not lost.
     */
    fun attach(): ParcelFileDescriptor? {
        detach()
        lastRunUnread = false
        if (record == null) return null
        val (read, write) = try {
            ParcelFileDescriptor.createPipe().let { it[0] to it[1] }
        } catch (e: IOException) {
            DictationLog.i("headset: pipe failed: $e")
            return null
        }
        try {
            // Never block the recording on a recognizer that stopped reading.
            Os.fcntlInt(write.fileDescriptor, OsConstants.F_SETFL, OsConstants.O_NONBLOCK)
        } catch (e: ErrnoException) {
            read.close()
            write.close()
            DictationLog.i("headset: non-blocking pipe failed: $e")
            return null
        }
        synchronized(lock) {
            sink = write
            sinkRead = read
            delivered = 0
            dropped = 0
            if (backlog.size() > 0) {
                val held = backlog.toByteArray()
                backlog.reset()
                writeLocked(held, held.size)
            }
        }
        return read
    }

    /** End the current run's audio: the recognizer reads end-of-stream. */
    fun detach() {
        synchronized(lock) {
            val s = sinkRead ?: return
            DictationLog.i("mic: run got ${delivered / BYTES_PER_MS} ms of audio" +
                if (dropped > 0) ", ${dropped / BYTES_PER_MS} ms dropped (not read in time)" else "")
            try { sink?.close() } catch (_: IOException) {}
            lastRunUnread = delivered >= MIN_JUDGED_BYTES && unread(s) >= delivered
            sink = null
            try { s.close() } catch (_: IOException) {}
            sinkRead = null
        }
    }

    /** Bytes written to a run's pipe that nobody has read yet. */
    private fun unread(read: ParcelFileDescriptor): Int =
        try { FileInputStream(read.fileDescriptor).available() } catch (_: IOException) { 0 }

    /** Stop recording and release the call link. Safe to call at any time. */
    fun close() {
        generation += 1
        settled = false
        last = null
        val r = record ?: return
        record = null
        handler.removeCallbacksAndMessages(null)
        // The microphone first: nothing below may leave it open.
        try { r.stop() } catch (_: IllegalStateException) {}
        detach()
        pump?.join(500)
        pump = null
        r.removeOnRoutingChangedListener(routeListener)
        r.release()
        if (commListening) {
            // Only what was added: Android throws on a listener it does not know,
            // and the own mic ([openOwn]) adds none.
            commListening = false
            am.removeOnCommunicationDeviceChangedListener(commListener)
        }
        synchronized(lock) { backlog.reset() }
        if (routeSet) {
            am.clearCommunicationDevice()
            routeSet = false
        }
        DictationLog.i("mic: released")
    }

    /**
     * The headset to record from. With several connected (earbuds and a car kit),
     * the one sound is played to now; otherwise the first Android lists.
     */
    private fun pickHeadset(): AudioDeviceInfo? {
        val headsets = am.availableCommunicationDevices.filter { it.type in MicReport.HEADSET_TYPES }
        if (headsets.size < 2) return headsets.firstOrNull()
        val playing = am.getAudioDevicesForAttributes(
            AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).build(),
        ).map { it.address }.filter { it.isNotEmpty() }
        return headsets.firstOrNull { it.address in playing } ?: headsets.first()
    }

    /** The device this recording comes from, as Android reports it. */
    private fun report(): MicReport? {
        val dev = record?.routedDevice ?: return null
        // A recording routed to the headset before its call link is up hears
        // nothing: it counts as the headset only once the link is the route.
        val linkUp = am.communicationDevice?.type?.let { it in MicReport.HEADSET_TYPES } == true
        val rep = MicReport.of(dev)
        return if (rep.kind == MicReport.HEADSET && !linkUp) MicReport(MicReport.NO_LINK, rep.name) else rep
    }

    private fun onRouting() {
        if (!settled || record == null) return
        val rep = report() ?: return
        if (rep == last) return
        last = rep
        DictationLog.i("mic: recording moved to ${rep.kind} ${rep.name}")
        onRouteChanged(rep)
    }

    /** [onFailed] runs on the main thread if the recording can no longer be read. */
    private fun startPump(r: AudioRecord, onFailed: () -> Unit) {
        pump = Thread({
            val buf = ByteArray(CHUNK_BYTES)
            while (record === r) {
                val n = r.read(buf, 0, buf.size)
                if (n < 0) {
                    if (record === r) handler.post(onFailed)
                    break
                }
                if (n == 0) continue
                synchronized(lock) {
                    if (record !== r) return@synchronized
                    if (sink != null) {
                        writeLocked(buf, n)
                    } else {
                        backlog.write(buf, 0, n)
                        if (backlog.size() > BACKLOG_BYTES) {
                            val keep = backlog.toByteArray()
                            backlog.reset()
                            backlog.write(keep, keep.size - BACKLOG_BYTES, BACKLOG_BYTES)
                        }
                    }
                }
            }
        }, "wt-headset-mic").also { it.start() }
    }

    /** Write without blocking; what the pipe cannot take now is dropped. Holds [lock]. */
    private fun writeLocked(data: ByteArray, len: Int) {
        val fd = sink?.fileDescriptor ?: return
        var off = 0
        try {
            while (off < len) {
                val w = Os.write(fd, data, off, len - off)
                if (w <= 0) break
                off += w
            }
        } catch (e: ErrnoException) {
            // EAGAIN: the recognizer is not reading. Anything else (EPIPE: it
            // closed its end): this run takes no more audio.
            if (e.errno != OsConstants.EAGAIN) {
                try { sink?.close() } catch (_: IOException) {}
                sink = null
            }
        }
        delivered += off
        dropped += (len - off)
    }

    companion object {
        const val SAMPLE_RATE = 16000
        private const val BYTES_PER_MS = SAMPLE_RATE * 2 / 1000
        private const val CHUNK_BYTES = BYTES_PER_MS * 20
        private const val MIN_BUFFER = BYTES_PER_MS * 200
        private const val BACKLOG_MS = 1500
        // Below a pipe's 64 KiB, so a whole backlog fits a fresh pipe.
        private const val BACKLOG_BYTES = BYTES_PER_MS * BACKLOG_MS
        /** A run shorter than this says nothing about whether the service reads. */
        private const val MIN_JUDGED_BYTES = BYTES_PER_MS * 200
        const val OPEN_TIMEOUT_MS = 3000L
        private const val POLL_MS = 100L
    }
}
