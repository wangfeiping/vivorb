package com.wangfeiping.vivorb.wallpaper

import android.app.Activity
import android.app.WallpaperManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.hardware.display.DisplayManager
import android.media.MediaMetadataRetriever
import android.os.Environment
import android.provider.MediaStore
import android.provider.Settings
import android.util.DisplayMetrics
import android.view.Display
import android.view.Surface
import com.wangfeiping.vivorb.core.PreferencesStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File

/**
 * 壁纸 / 屏保的设置：画面（场景）、播放方式，和每天按原样跃身的本地时刻 [breachTime]（0 点起的分钟数，
 * 默认 6:00；游戏里也用这个设置，见 whale.html 的 breachVariant）。
 */
data class WallpaperConfig(val scene: String, val mode: Mode, val breachTime: Int = DEFAULT_BREACH_TIME) {
    enum class Mode(val id: String) { LIVE("live"), VIDEO("video"), LAYERS("layers") }

    fun toMap() = mapOf("scene" to scene, "mode" to mode.id, "breachTime" to breachTime)

    companion object {
        const val DEFAULT_BREACH_TIME = 6 * 60
        const val MINUTES_PER_DAY = 24 * 60
    }
}

data class Clip(val file: File, val seconds: Int, val width: Int, val height: Int)

/**
 * 壁纸系统：渲染（实时舞台 / 录好的视频）、录制、导出到相册、设为壁纸和屏保。
 * [hdAllowed]：能否录高清（由商业系统的权益决定，在 app 模块里接上）。
 */
class WallpaperSystem(context: Context, private val hdAllowed: () -> Boolean) {
    /** 由 Application 实现：壁纸和屏保服务从这里取得同一个实例。 */
    interface Owner { val wallpaperSystem: WallpaperSystem }

    private val app = context.applicationContext
    private val prefs = PreferencesStore(app, "wallpaper")
    private val listeners = LinkedHashSet<() -> Unit>()
    private val recordLock = Mutex()
    private val dir = File(app.filesDir, "wallpaper").apply { mkdirs() }
    private val clipFile = File(dir, "clip.mp4")

    val component = ComponentName(app, VivorbWallpaperService::class.java)

    var config: WallpaperConfig
        get() = WallpaperConfig(
            prefs["scene"] ?: "day",
            WallpaperConfig.Mode.entries.find { it.id == prefs["mode"] } ?: WallpaperConfig.Mode.LIVE,
            prefs["breachTime"]?.toIntOrNull()?.takeIf { it in 0 until WallpaperConfig.MINUTES_PER_DAY } ?: WallpaperConfig.DEFAULT_BREACH_TIME,
        )
        set(value) {
            prefs.put("scene", value.scene)
            prefs.put("mode", value.mode.id)
            prefs.put("breachTime", value.breachTime.toString())
            changed()
        }

    /** 录好的视频；没有录过时为 null。 */
    val clip: Clip?
        get() {
            if (!clipFile.isFile) return null
            return MediaMetadataRetriever().run {
                try {
                    setDataSource(clipFile.path)
                    fun meta(key: Int) = extractMetadata(key)?.toIntOrNull() ?: 0
                    Clip(clipFile, (meta(MediaMetadataRetriever.METADATA_KEY_DURATION) + 500) / 1000,
                        meta(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH), meta(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT))
                } catch (_: Exception) {
                    null
                } finally {
                    release()
                }
            }
        }

    /** 现在的播放方式不用实时渲染：用 [openPlayer] 播放。 */
    val playsOnSurface get() = when (config.mode) {
        WallpaperConfig.Mode.LIVE -> false
        WallpaperConfig.Mode.VIDEO -> clip != null
        WallpaperConfig.Mode.LAYERS -> true
    }

    fun openPlayer(surface: Surface, onError: () -> Unit): SurfacePlayer =
        if (config.mode == WallpaperConfig.Mode.LAYERS) LayerPlayer(app, surface, onError) else ClipPlayer(clipFile, surface, onError)

    val installed get() = WallpaperManager.getInstance(app).wallpaperInfo?.component == component
    val hd get() = hdAllowed()

    /** 设置或视频变化时通知（壁纸、屏保、打开的网页）。 */
    fun addListener(fn: () -> Unit) = listeners.add(fn)
    fun removeListener(fn: () -> Unit) = listeners.remove(fn)
    private fun changed() = listeners.toList().forEach { it() }

    /** 录制 [seconds] 秒游戏里现在的画面 [view]（与手机屏幕同样的宽高比），成功后替换原来的视频。 */
    suspend fun record(seconds: Int, view: JSONObject, progress: (phase: String, value: Float) -> Unit) = recordLock.withLock {
        val screen = screenSize()
        val short = if (hd) 1080 else 720
        val scale = short.toFloat() / minOf(screen.widthPixels, screen.heightPixels)
        val long = (maxOf(screen.widthPixels, screen.heightPixels) * scale / 16).toInt() * 16   // 编码器偏好 16 的倍数
        val tmp = File(dir, "clip.tmp.mp4")
        try {
            SceneRecorder(app, tmp, short, long, (screen.densityDpi * scale).toInt(), view).record(seconds, progress)
            withContext(Dispatchers.IO) { check(tmp.renameTo(clipFile)) { "保存视频失败" } }
        } finally {
            tmp.delete()
        }
        changed()
    }

    /** 导出到相册（Movies/Vivorb），返回文件名。 */
    suspend fun export(): String = withContext(Dispatchers.IO) {
        val clip = checkNotNull(clip) { "还没有录制视频" }
        val name = "Whale_${System.currentTimeMillis() / 1000}.mp4"
        val resolver = app.contentResolver
        val values = ContentValues().apply {
            put(MediaStore.Video.Media.DISPLAY_NAME, name)
            put(MediaStore.Video.Media.MIME_TYPE, "video/mp4")
            put(MediaStore.Video.Media.RELATIVE_PATH, "${Environment.DIRECTORY_MOVIES}/Vivorb")
            put(MediaStore.Video.Media.IS_PENDING, 1)
        }
        val uri = checkNotNull(resolver.insert(MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY), values)) { "相册不可用" }
        try {
            resolver.openOutputStream(uri)!!.use { out -> clip.file.inputStream().use { it.copyTo(out) } }
            resolver.update(uri, ContentValues().apply { put(MediaStore.Video.Media.IS_PENDING, 0) }, null, null)
        } catch (e: Exception) {
            resolver.delete(uri, null, null)
            throw e
        }
        name
    }

    /** 打开系统的动态壁纸预览（用户在那里确认设置）。 */
    fun install(activity: Activity) {
        val preview = Intent(WallpaperManager.ACTION_CHANGE_LIVE_WALLPAPER).putExtra(WallpaperManager.EXTRA_LIVE_WALLPAPER_COMPONENT, component)
        start(activity, preview, Intent(WallpaperManager.ACTION_LIVE_WALLPAPER_CHOOSER))
    }

    /** 打开系统的屏保设置（各厂商叫法不同：屏幕保护程序 / 互动屏保）。 */
    fun openScreensaverSettings(activity: Activity) = start(activity, Intent(Settings.ACTION_DREAM_SETTINGS), Intent(Settings.ACTION_DISPLAY_SETTINGS))

    // 不用 resolveActivity 预先检查：Android 11 起看不到别的应用，会误判为不支持
    private fun start(activity: Activity, vararg intents: Intent) {
        for (intent in intents) {
            try { activity.startActivity(intent); return } catch (_: ActivityNotFoundException) {}
        }
        error("这台手机不支持")
    }

    @Suppress("DEPRECATION")
    private fun screenSize() = DisplayMetrics().also {
        app.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY).getRealMetrics(it)
    }
}
