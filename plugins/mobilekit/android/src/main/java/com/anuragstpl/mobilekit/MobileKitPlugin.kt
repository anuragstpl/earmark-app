package com.anuragstpl.mobilekit

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import androidx.core.content.ContextCompat
import android.content.ClipData
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.android.gms.ads.AdRequest
import com.google.android.gms.ads.AdSize
import com.google.android.gms.ads.AdView
import com.google.android.gms.ads.MobileAds
import com.google.android.play.core.review.ReviewManagerFactory
import java.io.File

@InvokeArg
class RecStartArgs {
    var dir: String = ""
    var id: String = ""
    var name: String = ""
    var startedAt: Long = 0
    var quality: String = "high"
    var skipSilence: Boolean = false
    var silenceLevel: Int = 12
    var testTone: Boolean = false
    var testVoice: Boolean = false
}

@InvokeArg
class LabelArgs {
    var index: Int = 0
    var label: String = ""
}

@InvokeArg
class TrimArgs {
    var src: String = ""
    var dest: String = ""
    var startMs: Long = 0
    var endMs: Long = 0
}

@InvokeArg
class BannerArgs {
    var adUnitId: String = ""
    var background: String? = null
}

@InvokeArg
class BarsArgs {
    var dark: Boolean = false
}

@InvokeArg
class AwakeArgs {
    var on: Boolean = false
}

@InvokeArg
class ShareArgs {
    var paths: Array<String> = arrayOf()
    var uris: Array<String> = arrayOf()
    var mime: String = "*/*"
    var title: String = ""
}

/**
 * Native helpers for the app's web screens.
 *
 * Layout and banner: the app draws edge to edge, so the screens need to know how much
 * room the status bar, navigation bar and banner take: that is the `layout` object
 * (`top`, `bottom`, `banner`, in CSS pixels), sent as an event whenever it changes.
 */
@TauriPlugin(
    permissions = [
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone"),
        Permission(strings = ["android.permission.POST_NOTIFICATIONS"], alias = "notifications")
    ]
)
class MobileKitPlugin(private val activity: Activity) : Plugin(activity) {
    private var bannerBox: FrameLayout? = null
    private var adView: AdView? = null
    private var adsStarted = false
    private var insetTop = 0
    private var insetBottom = 0
    private var bannerHeight = 0

    private val density: Float
        get() = activity.resources.displayMetrics.density

    private val recListener: (String, JSObject) -> Unit = { event, data -> trigger(event, data) }

    override fun load(webView: WebView) {
        super.load(webView)
        Recorder.listeners.add(recListener)
        ViewCompat.setOnApplyWindowInsetsListener(webView) { _, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            insetTop = bars.top
            insetBottom = bars.bottom
            bannerBox?.let { box ->
                (box.layoutParams as? FrameLayout.LayoutParams)?.let {
                    it.bottomMargin = insetBottom
                    box.layoutParams = it
                }
            }
            sendLayout()
            insets
        }
        webView.post { ViewCompat.requestApplyInsets(webView) }
    }

    // ---- Layout and banner ----------------------------------------------------------

    private fun layout(): JSObject {
        val d = density
        val showing = bannerBox?.visibility == View.VISIBLE
        return JSObject().apply {
            put("top", insetTop / d)
            put("bottom", insetBottom / d)
            put("banner", if (showing) bannerHeight / d else 0f)
        }
    }

    private fun sendLayout() = trigger("layout", layout())

    @Command
    fun getLayout(invoke: Invoke) {
        activity.runOnUiThread { invoke.resolve(layout()) }
    }

    @Command
    fun showBanner(invoke: Invoke) {
        val args = invoke.parseArgs(BannerArgs::class.java)
        activity.runOnUiThread {
            try {
                if (!adsStarted) {
                    MobileAds.initialize(activity) {}
                    adsStarted = true
                }
                var box = bannerBox
                if (box == null) {
                    box = FrameLayout(activity)
                    val lp = FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                        Gravity.BOTTOM
                    )
                    lp.bottomMargin = insetBottom
                    activity.findViewById<ViewGroup>(android.R.id.content).addView(box, lp)

                    val widthDp = (activity.resources.displayMetrics.widthPixels / density).toInt()
                    val size = AdSize.getCurrentOrientationAnchoredAdaptiveBannerAdSize(activity, widthDp)
                    val ad = AdView(activity)
                    ad.adUnitId = args.adUnitId
                    ad.setAdSize(size)
                    box.addView(
                        ad,
                        FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.WRAP_CONTENT,
                            ViewGroup.LayoutParams.WRAP_CONTENT,
                            Gravity.CENTER_HORIZONTAL
                        )
                    )
                    bannerHeight = size.getHeightInPixels(activity)
                    box.minimumHeight = bannerHeight
                    ad.loadAd(AdRequest.Builder().build())
                    bannerBox = box
                    adView = ad
                }
                args.background?.let { c -> runCatching { box.setBackgroundColor(Color.parseColor(c)) } }
                box.visibility = View.VISIBLE
                adView?.resume()
                sendLayout()
                invoke.resolve(layout())
            } catch (e: Exception) {
                invoke.reject(e.message ?: "Could not show the banner")
            }
        }
    }

    @Command
    fun hideBanner(invoke: Invoke) {
        activity.runOnUiThread {
            bannerBox?.visibility = View.GONE
            adView?.pause()
            sendLayout()
            invoke.resolve(layout())
        }
    }

    @Command
    fun setSystemBars(invoke: Invoke) {
        val args = invoke.parseArgs(BarsArgs::class.java)
        activity.runOnUiThread {
            val c = WindowCompat.getInsetsController(activity.window, activity.window.decorView)
            c.isAppearanceLightStatusBars = !args.dark
            c.isAppearanceLightNavigationBars = !args.dark
            invoke.resolve()
        }
    }

    /**
     * Google Play's in-app review card. Google decides whether it actually appears
     * (it caps how often a person sees it), so this always resolves, shown or not.
     */
    @Command
    fun requestReview(invoke: Invoke) {
        activity.runOnUiThread {
            try {
                val manager = ReviewManagerFactory.create(activity)
                manager.requestReviewFlow().addOnCompleteListener { request ->
                    if (request.isSuccessful) {
                        manager.launchReviewFlow(activity, request.result)
                            .addOnCompleteListener { invoke.resolve() }
                    } else {
                        invoke.resolve()
                    }
                }
            } catch (e: Exception) {
                invoke.resolve()
            }
        }
    }

    @Command
    fun keepAwake(invoke: Invoke) {
        val args = invoke.parseArgs(AwakeArgs::class.java)
        activity.runOnUiThread {
            if (args.on) {
                activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            } else {
                activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
            invoke.resolve()
        }
    }

    @Command
    fun deviceInfo(invoke: Invoke) {
        invoke.resolve(JSObject().apply {
            put("sdk", Build.VERSION.SDK_INT)
            put("model", "${Build.MANUFACTURER} ${Build.MODEL}")
        })
    }

    /** Opens the share sheet for files in the app's folders and/or content URIs. */
    @Command
    fun shareFiles(invoke: Invoke) {
        val args = invoke.parseArgs(ShareArgs::class.java)
        activity.runOnUiThread {
            try {
                val list = ArrayList<Uri>()
                val authority = activity.packageName + ".fileprovider"
                for (p in args.paths) list.add(FileProvider.getUriForFile(activity, authority, File(p)))
                for (u in args.uris) list.add(Uri.parse(u))
                if (list.isEmpty()) {
                    invoke.reject("Nothing to share")
                    return@runOnUiThread
                }
                val intent = if (list.size == 1) {
                    Intent(Intent.ACTION_SEND).apply { putExtra(Intent.EXTRA_STREAM, list[0]) }
                } else {
                    Intent(Intent.ACTION_SEND_MULTIPLE).apply { putParcelableArrayListExtra(Intent.EXTRA_STREAM, list) }
                }
                intent.type = args.mime
                val clip = ClipData.newUri(activity.contentResolver, "files", list[0])
                list.drop(1).forEach { clip.addItem(ClipData.Item(it)) }
                intent.clipData = clip
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                activity.startActivity(Intent.createChooser(intent, args.title.ifBlank { null }))
                invoke.resolve()
            } catch (e: Exception) {
                invoke.reject(e.message ?: "Could not share")
            }
        }
    }

    /** Opens this app's page in the phone's settings. */
    @Command
    fun openSettings(invoke: Invoke) {
        activity.runOnUiThread {
            val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", activity.packageName, null))
            try {
                activity.startActivity(intent)
                invoke.resolve()
            } catch (e: Exception) {
                invoke.reject(e.message ?: "Could not open settings")
            }
        }
    }

    override fun onPause() {
        adView?.pause()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        if (bannerBox?.visibility == View.VISIBLE) adView?.resume()
    }

    // ---- Recording ------------------------------------------------------------------------

    /**
     * Starts a recording (the microphone permission must already be granted). The
     * foreground service keeps it going when the screen goes off or another app opens.
     */
    @Command
    fun recStart(invoke: Invoke) {
        val a = invoke.parseArgs(RecStartArgs::class.java)
        if (ContextCompat.checkSelfPermission(activity, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            invoke.reject("permission")
            return
        }
        Thread {
            val err = Recorder.start(
                activity.applicationContext,
                RecConfig(a.dir, a.id, a.name, a.startedAt, a.quality, a.skipSilence, a.silenceLevel, a.testTone, a.testVoice)
            )
            if (err != null) {
                invoke.reject(err)
                return@Thread
            }
            var background = true
            try {
                ContextCompat.startForegroundService(
                    activity, Intent(activity, RecorderService::class.java).setAction(RecorderService.ACTION_SHOW)
                )
            } catch (e: Exception) {
                background = false
            }
            invoke.resolve(Recorder.status().apply { put("background", background) })
        }.start()
    }

    @Command
    fun recPause(invoke: Invoke) {
        Recorder.pause()
        invoke.resolve(Recorder.status())
    }

    @Command
    fun recResume(invoke: Invoke) {
        Recorder.resume()
        invoke.resolve(Recorder.status())
    }

    @Command
    fun recBookmark(invoke: Invoke) {
        val mark = Recorder.bookmark()
        if (mark == null) invoke.reject("Not recording") else invoke.resolve(Recorder.status())
    }

    @Command
    fun recLabel(invoke: Invoke) {
        val a = invoke.parseArgs(LabelArgs::class.java)
        Recorder.labelBookmark(a.index, a.label)
        invoke.resolve(Recorder.status())
    }

    /** Stops and finishes the file; resolves with { id, durationMs, empty } once written. */
    @Command
    fun recStop(invoke: Invoke) {
        Recorder.stop { result -> invoke.resolve(result) }
    }

    @Command
    fun recStatus(invoke: Invoke) {
        invoke.resolve(Recorder.status())
    }

    /** Saves the part of a recording between two times as a new .m4a (no re-encoding). */
    @Command
    fun trim(invoke: Invoke) {
        val a = invoke.parseArgs(TrimArgs::class.java)
        Thread {
            try {
                val ms = Recorder.trim(a.src, a.dest, a.startMs, a.endMs)
                invoke.resolve(JSObject().apply { put("durationMs", ms) })
            } catch (e: Exception) {
                invoke.reject(e.message ?: "Couldn't trim that recording")
            }
        }.start()
    }

    override fun onDestroy() {
        Recorder.listeners.remove(recListener)
        adView?.destroy()
        super.onDestroy()
    }
}
