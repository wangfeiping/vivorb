package com.wangfeiping.vivorb.wallpaper

import android.os.PowerManager
import android.service.wallpaper.WallpaperService
import android.util.Log
import android.view.MotionEvent
import android.view.SurfaceHolder

/** 桌面 / 锁屏动态壁纸：按设置实时渲染舞台，或循环播放录好的视频。 */
class VivorbWallpaperService : WallpaperService() {
    private val system get() = (application as WallpaperSystem.Owner).wallpaperSystem

    override fun onCreateEngine(): Engine = VivorbEngine()

    private inner class VivorbEngine : Engine() {
        private var live: VirtualStage? = null
        private var video: ClipPlayer? = null
        private var holder: SurfaceHolder? = null
        private var width = 0
        private var height = 0
        private var crashes = 0
        private var videoFailed = false
        private val onChange = { videoFailed = false; restart() }

        override fun onCreate(surfaceHolder: SurfaceHolder) {
            super.onCreate(surfaceHolder)
            setTouchEventsEnabled(true)
            system.addListener(onChange)
        }

        override fun onSurfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
            super.onSurfaceChanged(holder, format, width, height)
            this.holder = holder; this.width = width; this.height = height
            val stage = live
            if (stage != null) stage.resize(holder.surface, width, height, densityDpi()) else restart()
        }

        override fun onSurfaceDestroyed(holder: SurfaceHolder) {
            stop()
            this.holder = null
            super.onSurfaceDestroyed(holder)
        }

        override fun onVisibilityChanged(visible: Boolean) = applyPlaying()

        override fun onTouchEvent(event: MotionEvent) { live?.dispatchTouch(event) }

        override fun onDestroy() {
            system.removeListener(onChange)
            stop()
            super.onDestroy()
        }

        private fun restart() {
            stop()
            val holder = holder ?: return
            val clip = system.clip
            try {
                if (system.config.mode == WallpaperConfig.Mode.VIDEO && clip != null && !videoFailed) {
                    video = ClipPlayer(clip.file, holder.surface) { videoFailed = true; restart() }    // 放不了就改为实时渲染
                } else {
                    live = VirtualStage(this@VivorbWallpaperService, holder.surface, width, height, densityDpi()).also {
                        it.stage.onCrash = { if (++crashes <= 3) restart() }
                    }
                }
            } catch (e: Exception) {
                Log.e("Whale", "壁纸启动失败", e)
                stop()
            }
            applyPlaying()
        }

        private fun stop() {
            live?.close(); live = null
            video?.close(); video = null
        }

        private fun applyPlaying() {
            // 省电模式下降到 15 帧
            val saver = getSystemService(PowerManager::class.java).isPowerSaveMode
            live?.stage?.setPlaying(isVisible, if (saver) 15 else 30)
            video?.setPlaying(isVisible)
        }

        private fun densityDpi() = resources.displayMetrics.densityDpi
    }
}
