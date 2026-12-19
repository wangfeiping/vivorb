package com.wangfeiping.vivorb.wallpaper

import android.service.dreams.DreamService
import android.util.Log
import android.view.SurfaceHolder
import android.view.SurfaceView
import com.wangfeiping.vivorb.core.StageKind
import com.wangfeiping.vivorb.core.StageView
import com.wangfeiping.vivorb.core.stageHost

/** 屏保（互动屏保）：与壁纸相同的画面，可以拖动、双击；按返回键退出。 */
class VivorbDreamService : DreamService() {
    private val system get() = (application as WallpaperSystem.Owner).wallpaperSystem
    private var stage: StageView? = null
    private var video: ClipPlayer? = null
    private var dreaming = false
    private var closed = false

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        isInteractive = true
        isFullscreen = true
        val clip = system.clip
        if (system.config.mode == WallpaperConfig.Mode.VIDEO && clip != null) {
            setContentView(SurfaceView(this).apply {
                holder.addCallback(object : SurfaceHolder.Callback {
                    override fun surfaceCreated(h: SurfaceHolder) {
                        // 各版本系统里 Surface 就绪和 onDreamingStarted 的先后不一定
                        try {
                            video = ClipPlayer(clip.file, h.surface, ::showStage).also { it.setPlaying(dreaming) }
                        } catch (e: Exception) {
                            Log.e("Whale", "屏保视频打不开，改为实时渲染", e)
                            post { showStage() }
                        }
                    }
                    override fun surfaceChanged(h: SurfaceHolder, format: Int, width: Int, height: Int) {}
                    override fun surfaceDestroyed(h: SurfaceHolder) { video?.close(); video = null }
                })
            })
        } else {
            showStage()
        }
    }

    /** 实时渲染；录好的视频放不了时也用它，免得屏保一直黑屏。 */
    private fun showStage() {
        if (stage != null || closed) return
        video?.close(); video = null
        stage = StageView(this, StageKind.WALLPAPER, stageHost.bridgeModules(StageKind.WALLPAPER, null)).also {
            it.setPlaying(dreaming)
            it.onCrash = { finish() }
            setContentView(it)
        }
    }

    override fun onDreamingStarted() {
        super.onDreamingStarted()
        dreaming = true
        stage?.setPlaying(true)
        video?.setPlaying(true)
    }

    override fun onDreamingStopped() {
        dreaming = false
        stage?.setPlaying(false)
        video?.setPlaying(false)
        super.onDreamingStopped()
    }

    override fun onDetachedFromWindow() {
        closed = true
        stage?.close(); stage = null
        video?.close(); video = null
        super.onDetachedFromWindow()
    }
}
