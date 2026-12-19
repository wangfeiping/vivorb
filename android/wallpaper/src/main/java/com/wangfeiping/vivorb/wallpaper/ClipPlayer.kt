package com.wangfeiping.vivorb.wallpaper

import android.media.MediaPlayer
import android.util.Log
import android.view.Surface
import java.io.File

/** 在 Surface 上播放的画面（录好的视频、立体图层），开始时是暂停的。 */
interface SurfacePlayer {
    fun setPlaying(playing: Boolean)
    fun close()
}

/**
 * 在 Surface 上无声循环播放录好的视频，铺满画面（多出的部分裁掉）。
 * 视频打不开时构造函数抛出异常；播放途中出错时调用 [onError]（主线程），此后应关闭并换别的画面，否则一直是黑屏。
 */
class ClipPlayer(file: File, surface: Surface, onError: () -> Unit) : SurfacePlayer {
    private val player = MediaPlayer()
    private var started = false

    init {
        try {
            player.setOnErrorListener { _, what, extra ->
                Log.e("Whale", "视频播放出错（$what, $extra）")
                onError()
                true
            }
            player.setDataSource(file.path)
            player.setSurface(surface)
            player.isLooping = true
            player.setVolume(0f, 0f)
            player.setVideoScalingMode(MediaPlayer.VIDEO_SCALING_MODE_SCALE_TO_FIT_WITH_CROPPING)
            player.prepare()
        } catch (e: Exception) {
            player.release()
            throw e
        }
    }

    // 还没开始播放时不能调用 pause()：MediaPlayer 会进入错误状态，之后 start() 也无效，画面一直是黑的
    override fun setPlaying(playing: Boolean) {
        if (playing == started) return
        if (playing) player.start() else player.pause()
        started = playing
    }

    override fun close() = player.release()
}
