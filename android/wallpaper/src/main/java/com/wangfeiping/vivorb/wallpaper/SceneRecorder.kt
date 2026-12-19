package com.wangfeiping.vivorb.wallpaper

import android.content.Context
import android.graphics.PixelFormat
import android.media.ImageReader
import android.media.MediaRecorder
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.wangfeiping.vivorb.core.BridgeModule
import com.wangfeiping.vivorb.core.StageKind
import com.wangfeiping.vivorb.core.unknownMethod
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeout
import org.json.JSONObject
import java.io.File

/** 把游戏里现在的画面（[view]：场景、镜头、鱼群等状态，由游戏的网页给出）实时录成 H.264 MP4（无声）：舞台直接画在编码器的输入 Surface 上，不经过屏幕。 */
internal class SceneRecorder(
    private val context: Context, private val out: File,
    private val width: Int, private val height: Int, private val densityDpi: Int, private val view: JSONObject,
) {
    suspend fun record(seconds: Int, progress: (phase: String, value: Float) -> Unit) {
        @Suppress("DEPRECATION")
        val recorder = (if (Build.VERSION.SDK_INT >= 31) MediaRecorder(context) else MediaRecorder()).apply {
            setVideoSource(MediaRecorder.VideoSource.SURFACE)
            setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
            setVideoEncoder(MediaRecorder.VideoEncoder.H264)
            setVideoSize(width, height)
            setVideoFrameRate(30)
            setVideoEncodingBitRate(width * height * 30 / 6)     // 约 0.17 比特/像素：720p 约 7 Mbps
            setOutputFile(out)
            prepare()
        }
        // 准备阶段画在这里（画面直接丢弃）：否则加载途中的旧画面会留在编码器的输入里，成为视频的第一帧
        val warmup = ImageReader.newInstance(width, height, PixelFormat.RGBA_8888, 3)
        warmup.setOnImageAvailableListener({ it.acquireLatestImage()?.close() }, Handler(Looper.getMainLooper()))
        var stage: VirtualStage? = null
        var started = false
        try {
            progress("prepare", 0f)
            stage = VirtualStage(context, warmup.surface, width, height, densityDpi, StageKind.RECORDING, listOf(ViewModule()))
            stage.stage.setPlaying(true, 30)
            withTimeout(120_000) { stage.stage.ready.await() }
            recorder.start()
            started = true
            stage.resize(recorder.surface, width, height, densityDpi)
            val t0 = SystemClock.elapsedRealtime()
            while (true) {
                val t = (SystemClock.elapsedRealtime() - t0) / 1000f
                progress("record", (t / seconds).coerceAtMost(1f))
                if (t >= seconds) break
                delay(250)
            }
            try {
                recorder.stop()
            } catch (e: RuntimeException) {
                throw IllegalStateException("没有录到画面", e)
            } finally {
                started = false
            }
        } finally {
            if (started) runCatching { recorder.stop() }
            recorder.release()
            stage?.close()
            warmup.close()
        }
    }

    /** 录制用的网页从这里取得要接着演的画面。 */
    private inner class ViewModule : BridgeModule {
        override val name = "recording"
        override suspend fun call(method: String, params: JSONObject): Any? = if (method == "view") view else unknownMethod("recording.$method")
    }
}
