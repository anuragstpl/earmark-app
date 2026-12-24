package com.anuragstpl.mobilekit

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import app.tauri.plugin.JSObject

/**
 * Keeps the app running while it records, with the screen off or another app open, and
 * shows the "Recording" notification with Bookmark, Pause/Resume and Stop buttons.
 * The recording itself is done by [Recorder]; this only holds the app awake around it.
 */
class RecorderService : Service() {
    companion object {
        const val ACTION_SHOW = "com.anuragstpl.earmark.SHOW"
        const val ACTION_PAUSE = "com.anuragstpl.earmark.PAUSE"
        const val ACTION_RESUME = "com.anuragstpl.earmark.RESUME"
        const val ACTION_BOOKMARK = "com.anuragstpl.earmark.BOOKMARK"
        const val ACTION_STOP = "com.anuragstpl.earmark.STOP"
        private const val CHANNEL = "recording"
        private const val ID = 4101
    }

    private var wake: PowerManager.WakeLock? = null
    private val listener: (String, JSObject) -> Unit = { event, data ->
        if (event == "recstate") {
            if (data.optString("state") == Recorder.STATE_IDLE) finish() else update()
        }
    }
    private var listening = false

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (Recorder.state == Recorder.STATE_IDLE && intent?.action != ACTION_SHOW) {
            finish()
            return START_NOT_STICKY
        }
        when (intent?.action) {
            ACTION_PAUSE -> Recorder.pause()
            ACTION_RESUME -> Recorder.resume()
            ACTION_BOOKMARK -> Recorder.bookmark()
            ACTION_STOP -> Recorder.stop { }
        }
        if (!listening) {
            Recorder.listeners.add(listener)
            listening = true
        }
        try {
            val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0
            ServiceCompat.startForeground(this, ID, build(), type)
        } catch (e: Exception) {
            // The recording carries on while the app is open; it just can't run in the background.
        }
        if (wake == null) {
            wake = (getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "earmark:recording")
                .apply { setReferenceCounted(false); acquire(12 * 60 * 60 * 1000L) }
        }
        if (Recorder.state == Recorder.STATE_IDLE) finish()
        return START_NOT_STICKY
    }

    private fun action(name: String): PendingIntent = PendingIntent.getService(
        this, name.hashCode(), Intent(this, RecorderService::class.java).setAction(name),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

    private fun build(): Notification {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && nm.getNotificationChannel(CHANNEL) == null) {
            nm.createNotificationChannel(NotificationChannel(CHANNEL, "Recording", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Shown while Earmark is recording"
                setShowBadge(false)
            })
        }
        val open = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT
        }
        val paused = Recorder.state == Recorder.STATE_PAUSED
        val name = Recorder.config?.name ?: "Recording"
        val ms = Recorder.recordedMs
        val b = NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_earmark)
            .setContentTitle(if (paused) "Paused · $name" else "Recording · $name")
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setColor(0xFFFF4D3D.toInt())
            .addAction(0, "Bookmark", action(ACTION_BOOKMARK))
            .addAction(0, if (paused) "Resume" else "Pause", action(if (paused) ACTION_RESUME else ACTION_PAUSE))
            .addAction(0, "Stop", action(ACTION_STOP))
        if (open != null) {
            b.setContentIntent(PendingIntent.getActivity(this, 1, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
        }
        if (paused) {
            b.setContentText("Tap Resume to carry on")
            b.setUsesChronometer(false)
        } else {
            b.setWhen(System.currentTimeMillis() - ms)
            b.setUsesChronometer(true)
            b.setShowWhen(true)
            b.setContentText("Tap Bookmark to mark this moment")
        }
        return b.build()
    }

    private fun update() {
        runCatching {
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(ID, build())
        }
    }

    private fun finish() {
        if (listening) {
            Recorder.listeners.remove(listener)
            listening = false
        }
        runCatching { wake?.release() }
        wake = null
        runCatching { ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE) }
        stopSelf()
    }

    override fun onDestroy() {
        if (listening) Recorder.listeners.remove(listener)
        runCatching { wake?.release() }
        super.onDestroy()
    }
}
