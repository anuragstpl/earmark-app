package com.anuragstpl.mobilekit

import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.ApplicationInfo
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.media.MediaRecorder
import android.os.SystemClock
import app.tauri.plugin.JSObject
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.math.log10
import kotlin.math.max
import kotlin.math.sin

/** What the screens ask the recorder for. */
class RecConfig(
    val dir: String,
    val id: String,
    val name: String,
    val startedAt: Long,
    val quality: String,
    val skipSilence: Boolean,
    /** 0–100: how loud sound must be to count as not silent. */
    val silenceLevel: Int,
    /** Debug builds only: mix a tone that comes and goes into the input, for tests. */
    val testTone: Boolean,
    /** Debug builds only: mix a speech-like sound into the input, for store screenshots. */
    val testVoice: Boolean = false,
)

/**
 * The recorder: microphone → AAC encoder → `<id>.m4a`, run on its own thread so it keeps
 * going with the screen off (the [RecorderService] keeps the app alive meanwhile).
 *
 * Alongside the .m4a it writes the same AAC frames as a raw `.aac` stream, which stays
 * playable even if the phone stops the app mid-recording (an .m4a is only readable once it
 * is finished), plus a `.wave` file with one loudness byte per 50 ms of kept sound, and
 * the name and bookmarks as small JSON files. When it finishes properly it writes
 * `<id>.done.json` and removes the raw stream; the app's Rust side then lists it.
 *
 * Skip silence: once the input has been quiet for 1.5 s, quiet stretches aren't recorded
 * until sound comes back, so the file holds no long gaps.
 */
@SuppressLint("MissingPermission")
object Recorder {
    const val STATE_IDLE = "idle"
    const val STATE_RECORDING = "recording"
    const val STATE_PAUSED = "paused"

    /** Called with ("rec", level update) about ten times a second and ("recstate", state) on changes. */
    val listeners = CopyOnWriteArrayList<(String, JSObject) -> Unit>()

    @Volatile var state = STATE_IDLE; private set
    @Volatile var config: RecConfig? = null; private set
    @Volatile private var paused = false
    @Volatile private var stopping = false
    @Volatile var recordedMs = 0L; private set
    @Volatile private var lastLevel = 0
    @Volatile private var skipping = false
    @Volatile private var bytes = 0L
    private val marks = ArrayList<JSONObject>()
    private var thread: Thread? = null
    private val stopWaiters = ArrayList<(JSObject) -> Unit>()
    private var lastResult: JSObject? = null

    private const val CHUNK_MS = 50
    private const val HANG_MS = 1500

    fun rateFor(quality: String) = when (quality) {
        "voice" -> 16000
        "standard" -> 44100
        else -> 48000
    }

    private fun bitrateFor(quality: String) = when (quality) {
        "voice" -> 32000
        "standard" -> 96000
        else -> 128000
    }

    fun status(): JSObject = JSObject().apply {
        put("state", state)
        val c = config
        if (c != null && state != STATE_IDLE) {
            put("id", c.id)
            put("name", c.name)
            put("startedAt", c.startedAt)
            put("sampleRate", rateFor(c.quality))
            put("skipSilence", c.skipSilence)
        }
        put("ms", recordedMs)
        put("level", lastLevel)
        put("skipping", skipping)
        put("bytes", bytes)
        put("bookmarks", synchronized(marks) { JSONArray(marks.map { JSONObject(it.toString()) }) })
    }

    private fun emit(event: String, data: JSObject) {
        for (l in listeners) runCatching { l(event, data) }
    }

    /** Starts recording; returns null, or why it couldn't start. */
    @Synchronized
    fun start(context: Context, cfg: RecConfig): String? {
        if (state != STATE_IDLE) return "busy"
        val rate = rateFor(cfg.quality)
        val dir = File(cfg.dir).apply { mkdirs() }
        val minBuf = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (minBuf <= 0) return "This phone can't record at that quality"
        val record = try {
            AudioRecord(MediaRecorder.AudioSource.MIC, rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, max(minBuf, rate / 2))
        } catch (e: Exception) {
            return "The microphone isn't available"
        }
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            record.release()
            return "The microphone isn't available"
        }
        val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, rate, 1).apply {
            setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
            setInteger(MediaFormat.KEY_BIT_RATE, bitrateFor(cfg.quality))
            setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, rate * 2 / 5)
        }
        val codec = try {
            MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC).apply {
                configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                start()
            }
        } catch (e: Exception) {
            record.release()
            return "This phone's AAC encoder couldn't start"
        }
        val muxer = try {
            MediaMuxer(File(dir, "${cfg.id}.m4a").path, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        } catch (e: Exception) {
            codec.release(); record.release()
            return "Couldn't create the recording file"
        }
        try {
            record.startRecording()
        } catch (e: Exception) {
            codec.release(); muxer.release(); record.release()
            return "The microphone isn't available"
        }
        if (record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
            codec.release(); muxer.release(); record.release()
            return "Another app is using the microphone"
        }
        File(dir, "${cfg.id}.meta.json").writeText(JSONObject().put("name", cfg.name).put("startedAt", cfg.startedAt).toString())
        synchronized(marks) { marks.clear() }
        config = cfg
        paused = false
        stopping = false
        recordedMs = 0
        bytes = 0
        skipping = false
        lastResult = null
        val debuggable = (context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
        val tone = cfg.testTone && debuggable
        val voice = cfg.testVoice && debuggable
        state = STATE_RECORDING
        thread = Thread({ run(cfg, dir, rate, record, codec, muxer, tone, voice) }, "earmark-recorder").apply {
            priority = Thread.MAX_PRIORITY
            start()
        }
        emit("recstate", status())
        return null
    }

    fun pause() {
        if (state != STATE_RECORDING) return
        paused = true
        state = STATE_PAUSED
        emit("recstate", status())
    }

    fun resume() {
        if (state != STATE_PAUSED) return
        paused = false
        state = STATE_RECORDING
        emit("recstate", status())
    }

    /** Adds a bookmark at the current point; returns it, or null when not recording. */
    fun bookmark(label: String = ""): JSONObject? {
        val c = config ?: return null
        if (state == STATE_IDLE) return null
        val mark = JSONObject().put("ms", recordedMs).put("label", label)
        val all = synchronized(marks) {
            marks.add(mark)
            JSONArray(marks.map { JSONObject(it.toString()) })
        }
        runCatching { File(c.dir, "${c.id}.marks.json").writeText(all.toString()) }
        emit("recstate", status())
        return mark
    }

    /** Renames a bookmark made in this recording (by its position). */
    fun labelBookmark(index: Int, label: String) {
        val c = config ?: return
        val all = synchronized(marks) {
            if (index !in marks.indices) return
            marks[index].put("label", label)
            JSONArray(marks.map { JSONObject(it.toString()) })
        }
        runCatching { File(c.dir, "${c.id}.marks.json").writeText(all.toString()) }
    }

    /** Stops and finishes the file; `done` gets { id, durationMs, empty } once it is written. */
    fun stop(done: (JSObject) -> Unit) {
        synchronized(this) {
            if (state == STATE_IDLE) {
                done(lastResult ?: JSObject().apply { put("empty", true) })
                return
            }
            synchronized(stopWaiters) { stopWaiters.add(done) }
            stopping = true
        }
    }

    private fun adtsHeader(len: Int, rateIndex: Int): ByteArray {
        val full = len + 7
        return byteArrayOf(
            0xFF.toByte(), 0xF1.toByte(),
            ((1 shl 6) or (rateIndex shl 2) or 0).toByte(),
            ((1 shl 6) or ((full shr 11) and 0x03)).toByte(),
            ((full shr 3) and 0xFF).toByte(),
            (((full and 0x07) shl 5) or 0x1F).toByte(),
            0xFC.toByte(),
        )
    }

    private fun rateIndex(rate: Int) = intArrayOf(96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350)
        .indexOf(rate).let { if (it < 0) 3 else it }

    private fun run(cfg: RecConfig, dir: File, rate: Int, record: AudioRecord, codec: MediaCodec, muxer: MediaMuxer, tone: Boolean, voice: Boolean) {
        val chunk = rate * CHUNK_MS / 1000
        val pcm = ShortArray(chunk)
        val bytesBuf = ByteArray(chunk * 2)
        val raw = BufferedOutputStream(FileOutputStream(File(dir, "${cfg.id}.aac")), 32 * 1024)
        val wave = BufferedOutputStream(FileOutputStream(File(dir, "${cfg.id}.wave")), 1024)
        val info = MediaCodec.BufferInfo()
        val ri = rateIndex(rate)
        var track = -1
        var samples = 0L // kept samples fed to the encoder
        var written = 0 // frames written to the muxer
        var quietMs = 0
        var chunks = 0L
        var toneSamples = 0L
        val vrnd = java.util.Random(7)
        var lp = 0.0
        var hp = 0.0
        var phraseLeft = 0L
        var gapLeft = 0L
        var phraseGain = 1.0
        var lastFlush = SystemClock.elapsedRealtime()
        var error: String? = null

        fun drain(endOfStream: Boolean) {
            var waits = 0
            while (true) {
                val out = codec.dequeueOutputBuffer(info, if (endOfStream) 10_000 else 0)
                when {
                    out == MediaCodec.INFO_TRY_AGAIN_LATER -> if (!endOfStream || ++waits > 300) return
                    out == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        track = muxer.addTrack(codec.outputFormat)
                        muxer.start()
                    }
                    out >= 0 -> {
                        val buf = codec.getOutputBuffer(out)
                        val config = info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0
                        if (buf != null && info.size > 0 && !config && track >= 0) {
                            buf.position(info.offset)
                            buf.limit(info.offset + info.size)
                            muxer.writeSampleData(track, buf, info)
                            written++
                            val frame = ByteArray(info.size)
                            buf.position(info.offset)
                            buf.get(frame)
                            raw.write(adtsHeader(info.size, ri))
                            raw.write(frame)
                            bytes += info.size + 7
                        }
                        codec.releaseOutputBuffer(out, false)
                        if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) return
                    }
                }
            }
        }

        fun feed(data: ByteArray, size: Int, eos: Boolean) {
            var off = 0
            do {
                val inIndex = codec.dequeueInputBuffer(10_000)
                if (inIndex < 0) {
                    drain(false)
                    continue
                }
                val inBuf: ByteBuffer = codec.getInputBuffer(inIndex) ?: continue
                inBuf.clear()
                val n = minOf(size - off, inBuf.remaining())
                inBuf.put(data, off, n)
                val pts = samples * 1_000_000L / rate
                samples += n / 2
                off += n
                val last = eos && off >= size
                codec.queueInputBuffer(inIndex, 0, n, pts, if (last) MediaCodec.BUFFER_FLAG_END_OF_STREAM else 0)
                drain(false)
            } while (off < size)
        }

        try {
            while (!stopping) {
                var got = 0
                while (got < chunk && !stopping) {
                    val n = record.read(pcm, got, chunk - got)
                    if (n < 0) throw IllegalStateException("The microphone stopped (error $n)")
                    got += n
                }
                if (got < chunk) break
                if (tone) {
                    // 1 s of a 440 Hz tone, then 4 s of quiet, again and again.
                    for (i in 0 until chunk) {
                        val t = toneSamples + i
                        val on = (t / rate) % 5 == 0L
                        if (on) pcm[i] = (pcm[i] + (sin(2.0 * Math.PI * 440.0 * t / rate) * 9000).toInt()).coerceIn(-32768, 32767).toShort()
                    }
                    toneSamples += chunk
                }
                if (voice) {
                    // Speech-like: filtered noise shaped into ~4 syllables a second, in phrases
                    // of 1.5–4 s with short pauses between them.
                    for (i in 0 until chunk) {
                        if (phraseLeft <= 0 && gapLeft <= 0) {
                            phraseLeft = (rate * (1.5 + vrnd.nextDouble() * 2.5)).toLong()
                            gapLeft = (rate * (0.25 + vrnd.nextDouble() * 0.9)).toLong()
                            phraseGain = 0.45 + vrnd.nextDouble() * 0.55
                        }
                        var v = 0.0
                        if (phraseLeft > 0) {
                            phraseLeft--
                            val t = toneSamples + i
                            val syl = 0.5 - 0.5 * Math.cos(2.0 * Math.PI * t * 4.3 / rate + Math.sin(t * 0.7 / rate) * 3)
                            val n = vrnd.nextGaussian()
                            lp += 0.25 * (n - lp)
                            hp += 0.02 * (lp - hp)
                            v = (lp - hp) * syl * syl * phraseGain * 14000
                        } else gapLeft--
                        pcm[i] = (pcm[i] + v.toInt()).coerceIn(-32768, 32767).toShort()
                    }
                    toneSamples += chunk
                }
                var peak = 0
                for (s in pcm) {
                    val a = if (s < 0) -s.toInt() else s.toInt()
                    if (a > peak) peak = a
                }
                val db = if (peak <= 0) -90.0 else 20.0 * log10(peak / 32767.0)
                val level = (((db + 60.0) / 60.0).coerceIn(0.0, 1.0) * 255).toInt()
                lastLevel = level
                chunks++

                var keep = !paused
                if (keep && cfg.skipSilence) {
                    val loud = level >= cfg.silenceLevel * 255 / 100
                    if (loud) {
                        quietMs = 0
                        skipping = false
                    } else {
                        quietMs += CHUNK_MS
                        if (quietMs > HANG_MS) skipping = true
                    }
                    keep = !skipping
                } else if (!cfg.skipSilence) {
                    skipping = false
                }
                if (keep) {
                    for (i in 0 until chunk) {
                        val v = pcm[i].toInt()
                        bytesBuf[2 * i] = (v and 0xFF).toByte()
                        bytesBuf[2 * i + 1] = ((v shr 8) and 0xFF).toByte()
                    }
                    feed(bytesBuf, chunk * 2, false)
                    wave.write(level)
                    recordedMs = samples * 1000 / rate
                }
                if (chunks % 2 == 0L) {
                    emit("rec", JSObject().apply {
                        put("ms", recordedMs)
                        put("level", level)
                        put("db", Math.round(db))
                        put("kept", keep)
                        put("skipping", skipping)
                        put("bytes", bytes)
                        put("state", state)
                    })
                }
                val now = SystemClock.elapsedRealtime()
                if (now - lastFlush > 1000) {
                    raw.flush(); wave.flush()
                    lastFlush = now
                }
            }
            runCatching { record.stop() }
            // Finish the stream: an empty buffer marked end-of-stream, then everything left.
            if (track >= 0 || samples > 0) {
                feed(ByteArray(0), 0, true)
                drain(true)
            }
        } catch (e: Exception) {
            error = e.message ?: "Recording stopped"
        }
        runCatching { record.release() }
        runCatching { raw.flush(); raw.close() }
        runCatching { wave.flush(); wave.close() }
        runCatching { codec.stop() }
        runCatching { codec.release() }
        var finished = false
        if (written > 0 && track >= 0) {
            finished = runCatching { muxer.stop() }.isSuccess
        }
        runCatching { muxer.release() }
        val duration = samples * 1000 / rate
        val result = JSObject().apply {
            put("id", cfg.id)
            put("durationMs", duration)
            put("empty", written == 0)
            if (error != null) put("error", error)
        }
        if (finished) {
            val bm = synchronized(marks) { JSONArray(marks.map { JSONObject(it.toString()) }) }
            val done = JSONObject()
                .put("name", cfg.name)
                .put("startedAt", cfg.startedAt)
                .put("durationMs", duration)
                .put("sampleRate", rate)
                .put("file", "${cfg.id}.m4a")
                .put("bookmarks", bm)
            File(dir, "${cfg.id}.done.json.tmp").writeText(done.toString())
            File(dir, "${cfg.id}.done.json.tmp").renameTo(File(dir, "${cfg.id}.done.json"))
            File(dir, "${cfg.id}.aac").delete()
        } else if (written == 0) {
            for (ext in listOf("m4a", "aac", "wave", "meta.json", "marks.json")) File(dir, "${cfg.id}.$ext").delete()
        }
        // If the .m4a couldn't be finished, the raw .aac is left for the app to rescue.
        synchronized(this) {
            state = STATE_IDLE
            paused = false
            stopping = false
            lastResult = result
            thread = null
        }
        val waiters = synchronized(stopWaiters) { val w = stopWaiters.toList(); stopWaiters.clear(); w }
        for (w in waiters) runCatching { w(result) }
        emit("recstate", status().apply { put("finished", cfg.id); put("empty", written == 0); if (error != null) put("error", error) })
    }

    /**
     * Copies the part of an audio file between two times into a new .m4a without
     * re-encoding. Returns the copy's length in ms.
     */
    fun trim(src: String, dest: String, startMs: Long, endMs: Long): Long {
        val ex = MediaExtractor()
        ex.setDataSource(src)
        var trackIndex = -1
        for (i in 0 until ex.trackCount) {
            if (ex.getTrackFormat(i).getString(MediaFormat.KEY_MIME)?.startsWith("audio/") == true) {
                trackIndex = i
                break
            }
        }
        if (trackIndex < 0) {
            ex.release()
            throw IllegalStateException("No sound in that file")
        }
        ex.selectTrack(trackIndex)
        val fmt = ex.getTrackFormat(trackIndex)
        val muxer = MediaMuxer(dest, MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4)
        val out = muxer.addTrack(fmt)
        muxer.start()
        val size = if (fmt.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) fmt.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE) else 64 * 1024
        val buf = ByteBuffer.allocate(max(size, 16 * 1024))
        val info = MediaCodec.BufferInfo()
        val start = startMs * 1000
        val end = endMs * 1000
        ex.seekTo(start, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
        var first = -1L
        var last = 0L
        var count = 0
        try {
            while (true) {
                buf.clear()
                val n = ex.readSampleData(buf, 0)
                if (n < 0) break
                val t = ex.sampleTime
                if (t > end) break
                if (t >= start - 1000) {
                    if (first < 0) first = t
                    info.set(0, n, t - first, MediaCodec.BUFFER_FLAG_KEY_FRAME)
                    muxer.writeSampleData(out, buf, info)
                    last = t - first
                    count++
                }
                if (!ex.advance()) break
            }
            if (count == 0) throw IllegalStateException("Nothing is left after trimming")
            muxer.stop()
        } catch (e: Exception) {
            runCatching { muxer.release() }
            ex.release()
            File(dest).delete()
            throw e
        }
        muxer.release()
        ex.release()
        val rate = if (fmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE) else 48000
        return (last + 1024L * 1_000_000L / rate) / 1000
    }
}
