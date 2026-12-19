package com.wangfeiping.vivorb.wallpaper

import android.app.Activity
import com.wangfeiping.vivorb.core.BridgeModule
import com.wangfeiping.vivorb.core.unknownMethod
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.isActive
import org.json.JSONObject

/** 网页的 `wallpaper.*`。没有 [activity] 时（壁纸、屏保自己的画面）只能读设置。 */
class WallpaperModule(private val system: WallpaperSystem, private val activity: Activity?) : BridgeModule {
    override val name = "wallpaper"
    private var emit: (String, Any?) -> Unit = { _, _ -> }
    private val onChange = { emit("wallpaper.changed", null) }
    private var recording: Deferred<Unit>? = null

    override fun attach(emit: (event: String, data: Any?) -> Unit) {
        this.emit = emit
        system.addListener(onChange)
    }

    override fun detach() {
        system.removeListener(onChange)
        recording?.cancel()
    }

    // 离开界面时停止录制（录制用的画面不在屏幕上，退到后台后系统随时可能冻结进程）
    override fun onStop() { recording?.cancel() }

    override suspend fun call(method: String, params: JSONObject): Any? {
        val config = system.config
        return when (method) {
            "config" -> config.toMap()
            "status" -> mapOf(
                "config" to config.toMap(),
                "clip" to system.clip?.let { mapOf("seconds" to it.seconds, "width" to it.width, "height" to it.height) },
                "installed" to system.installed, "hd" to system.hd,
            )
            "configure" -> {
                val mode = WallpaperConfig.Mode.entries.find { it.id == params.optString("mode") } ?: config.mode
                val breachTime = if (params.has("breachTime")) params.getInt("breachTime") else config.breachTime
                require(breachTime in 0 until WallpaperConfig.MINUTES_PER_DAY) { "跃身时刻应在 0:00–23:59 之间" }
                system.config = WallpaperConfig(params.optString("scene").ifEmpty { config.scene }, mode, breachTime)
                null
            }
            "record" -> record(params.optInt("seconds", 15).coerceIn(3, 60), params.getJSONObject("view"))
            "cancelRecording" -> recording?.cancel()
            "export" -> system.export()
            "install" -> system.install(requireActivity())
            "screensaver" -> system.openScreensaverSettings(requireActivity())
            else -> unknownMethod("wallpaper.$method")
        }
    }

    private suspend fun record(seconds: Int, view: JSONObject) = coroutineScope {
        check(recording == null) { "正在录制" }
        requireActivity()
        val job = async { system.record(seconds, view) { phase, value -> emit("wallpaper.progress", mapOf("phase" to phase, "value" to value)) } }
        recording = job
        try {
            job.await()
        } catch (e: CancellationException) {
            if (isActive) throw IllegalStateException("录制已取消") else throw e    // 只是录制被取消：告诉网页，而不是让调用一直没有回音
        } finally {
            recording = null
        }
    }

    private fun requireActivity() = activity ?: error("请在应用里操作")
}
