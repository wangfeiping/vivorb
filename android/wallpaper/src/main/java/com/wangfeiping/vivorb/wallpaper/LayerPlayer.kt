package com.wangfeiping.vivorb.wallpaper

import android.content.Context
import android.graphics.BitmapFactory
import android.graphics.SurfaceTexture
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.GLES11Ext
import android.opengl.GLES20
import android.opengl.GLUtils
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.util.Log
import android.view.Surface
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Semaphore
import java.util.concurrent.TimeUnit

/**
 * 立体图层：一张背景图，加远、中、近三层预先渲染好的沙丁鱼循环动画，按手机的倾斜程度错开后叠在一起。
 * 三层的颜色和透明度拼在同一个视频里（排列见 html5/tools/layers/render.js），只用一个硬件解码器。
 *
 * 解码和绘制都在自己的线程上；暂停时释放解码器、停止读感应器。出错时在主线程调用一次 [onError]，此后应关闭。
 * 必须在 [surface] 失效之前调用 [close]。
 */
class LayerPlayer(context: Context, private val surface: Surface, private val onError: () -> Unit) : SurfacePlayer {
    private val assets = context.applicationContext.assets
    private val tilt = Tilt(context)
    private val main = Handler(Looper.getMainLooper())
    private val lock = Object()
    private var playing = false
    private var closed = false
    @Volatile private var halfRate = false
    private val thread = Thread(::run, "layers").apply { start() }

    override fun setPlaying(playing: Boolean) = synchronized(lock) {
        if (this.playing == playing || closed) return
        this.playing = playing
        if (playing) tilt.start() else tilt.stop()
        lock.notifyAll()
    }

    /** 省电模式：只画一半的帧。 */
    fun setHalfRate(value: Boolean) { halfRate = value }

    override fun close() {
        synchronized(lock) { closed = true; playing = false; lock.notifyAll() }
        tilt.stop()
        thread.join()          // 返回后系统会收回 Surface，不能再画
    }

    private fun active() = synchronized(lock) { playing }

    private fun run() {
        var gl: Gl? = null
        try {
            gl = Gl(surface, assets.open("$DIR/background.jpg").use { BitmapFactory.decodeStream(it) })
            while (true) {
                synchronized(lock) { while (!playing && !closed) lock.wait(); if (closed) return }
                play(gl)
            }
        } catch (e: Exception) {
            if (synchronized(lock) { closed }) return
            Log.e("Whale", "立体图层出错", e)
            main.post { if (!synchronized(lock) { closed }) onError() }
        } finally {
            gl?.close()
        }
    }

    /** 从头循环播放，直到暂停。 */
    private fun play(gl: Gl) {
        val extractor = MediaExtractor()
        var codec: MediaCodec? = null
        try {
            assets.openFd("$DIR/sardines.mp4").use { extractor.setDataSource(it.fileDescriptor, it.startOffset, it.length) }
            val format = extractor.getTrackFormat(0)
            extractor.selectTrack(0)
            codec = MediaCodec.createDecoderByType(format.getString(MediaFormat.KEY_MIME)!!)
            codec.configure(format, gl.videoSurface, null, 0)
            codec.start()
            val length = format.getLong(MediaFormat.KEY_DURATION)
            val info = MediaCodec.BufferInfo()
            var loopStart = 0L                                  // 这一遍的时间偏移（微秒）：样本首尾相接地送进解码器，循环处没有停顿
            var t0 = 0L
            var frame = 0L
            var lastFrame = System.nanoTime()
            while (active()) {
                val input = codec.dequeueInputBuffer(0)
                if (input >= 0) {
                    val buffer = codec.getInputBuffer(input)!!
                    var size = extractor.readSampleData(buffer, 0)
                    if (size < 0) {
                        loopStart += length
                        extractor.seekTo(0, MediaExtractor.SEEK_TO_CLOSEST_SYNC)
                        size = extractor.readSampleData(buffer, 0)
                        check(size > 0) { "视频里没有画面" }
                    }
                    codec.queueInputBuffer(input, 0, size, loopStart + extractor.sampleTime, 0)
                    extractor.advance()
                }
                val output = codec.dequeueOutputBuffer(info, if (input >= 0) 0 else 10_000)
                if (output < 0) {
                    check(System.nanoTime() - lastFrame < 5_000_000_000) { "解码器没有输出" }
                    continue
                }
                val now = System.nanoTime() / 1000
                if (t0 == 0L) t0 = now - info.presentationTimeUs
                var wait = t0 + info.presentationTimeUs - now
                if (wait < -200_000) { t0 -= wait; wait = 0 }     // 落后太多（解码太慢、系统卡住）：从现在重新计时，不追赶
                if (wait > 0) Thread.sleep(wait / 1000)
                val show = !halfRate || frame % 2 == 0L
                frame++
                codec.releaseOutputBuffer(output, show)
                lastFrame = System.nanoTime()
                if (show) { tilt.update(); gl.draw(tilt.x, tilt.y) }
            }
        } finally {
            codec?.let { runCatching { it.stop() }; it.release() }
            extractor.release()
        }
    }

    /** 绘制：全部在播放线程上调用。 */
    private class Gl(surface: Surface, background: android.graphics.Bitmap) {
        private val display = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
        private var context = EGL14.EGL_NO_CONTEXT
        private var window = EGL14.EGL_NO_SURFACE
        private val callbacks = HandlerThread("layers-frames").apply { start() }
        private val arrived = Semaphore(0)
        private val matrix = FloatArray(16)
        private val size = IntArray(2)
        private var texture: SurfaceTexture? = null
        private val program: Int
        private val uTex: Int
        private val uScale: Int
        private val uTilt: Int
        val videoSurface: Surface

        init {
            try {
                val version = IntArray(2)
                check(EGL14.eglInitialize(display, version, 0, version, 1)) { "EGL 不可用" }
                val configs = arrayOfNulls<EGLConfig>(1)
                val count = IntArray(1)
                val want = intArrayOf(EGL14.EGL_RED_SIZE, 8, EGL14.EGL_GREEN_SIZE, 8, EGL14.EGL_BLUE_SIZE, 8,
                    EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT, EGL14.EGL_SURFACE_TYPE, EGL14.EGL_WINDOW_BIT, EGL14.EGL_NONE)
                check(EGL14.eglChooseConfig(display, want, 0, configs, 0, 1, count, 0) && count[0] > 0) { "没有合适的 EGL 配置" }
                context = EGL14.eglCreateContext(display, configs[0], EGL14.EGL_NO_CONTEXT, intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE), 0)
                window = EGL14.eglCreateWindowSurface(display, configs[0], surface, intArrayOf(EGL14.EGL_NONE), 0)
                check(EGL14.eglMakeCurrent(display, window, window, context)) { "EGL 出错：${EGL14.eglGetError()}" }

                program = GLES20.glCreateProgram()
                for ((type, source) in listOf(GLES20.GL_VERTEX_SHADER to VERTEX, GLES20.GL_FRAGMENT_SHADER to FRAGMENT)) {
                    val shader = GLES20.glCreateShader(type)
                    GLES20.glShaderSource(shader, source)
                    GLES20.glCompileShader(shader)
                    val ok = IntArray(1)
                    GLES20.glGetShaderiv(shader, GLES20.GL_COMPILE_STATUS, ok, 0)
                    check(ok[0] != 0) { GLES20.glGetShaderInfoLog(shader) }
                    GLES20.glAttachShader(program, shader)
                }
                GLES20.glBindAttribLocation(program, 0, "pos")
                GLES20.glLinkProgram(program)
                val linked = IntArray(1)
                GLES20.glGetProgramiv(program, GLES20.GL_LINK_STATUS, linked, 0)
                check(linked[0] != 0) { GLES20.glGetProgramInfoLog(program) }
                GLES20.glUseProgram(program)
                uTex = GLES20.glGetUniformLocation(program, "texMatrix")
                uScale = GLES20.glGetUniformLocation(program, "scale")
                uTilt = GLES20.glGetUniformLocation(program, "tilt")
                GLES20.glUniform1i(GLES20.glGetUniformLocation(program, "video"), 0)
                GLES20.glUniform1i(GLES20.glGetUniformLocation(program, "backdrop"), 1)
                val quad = ByteBuffer.allocateDirect(32).order(ByteOrder.nativeOrder()).asFloatBuffer()
                quad.put(floatArrayOf(-1f, -1f, 1f, -1f, -1f, 1f, 1f, 1f)).position(0)
                GLES20.glVertexAttribPointer(0, 2, GLES20.GL_FLOAT, false, 0, quad)
                GLES20.glEnableVertexAttribArray(0)

                val textures = IntArray(2)
                GLES20.glGenTextures(2, textures, 0)
                GLES20.glActiveTexture(GLES20.GL_TEXTURE1)
                GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, textures[1])
                parameters(GLES20.GL_TEXTURE_2D)
                GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, background, 0)
                background.recycle()
                GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
                GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textures[0])
                parameters(GLES11Ext.GL_TEXTURE_EXTERNAL_OES)
                val video = SurfaceTexture(textures[0])
                texture = video
                video.setOnFrameAvailableListener({ arrived.release() }, Handler(callbacks.looper))
                videoSurface = Surface(video)
            } catch (e: Exception) {
                release()
                throw e
            }
        }

        private fun parameters(target: Int) {
            GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR)
            GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR)
            GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE)
            GLES20.glTexParameteri(target, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE)
        }

        /** 等解码好的一帧到了就画。[x]、[y]：倾斜程度，−1…1。 */
        fun draw(x: Float, y: Float) {
            if (!arrived.tryAcquire(500, TimeUnit.MILLISECONDS)) return
            arrived.drainPermits()
            val video = texture!!
            video.updateTexImage()
            video.getTransformMatrix(matrix)
            EGL14.eglQuerySurface(display, window, EGL14.EGL_WIDTH, size, 0)
            EGL14.eglQuerySurface(display, window, EGL14.EGL_HEIGHT, size, 1)
            val aspect = size[0].toFloat() / size[1]
            GLES20.glViewport(0, 0, size[0], size[1])
            GLES20.glUniformMatrix4fv(uTex, 1, false, matrix, 0)
            // 铺满屏幕：比图层宽的屏幕裁掉上下，比图层窄的裁掉左右
            GLES20.glUniform2f(uScale, minOf(1f, aspect / TILE_ASPECT), minOf(1f, TILE_ASPECT / aspect))
            GLES20.glUniform2f(uTilt, x, y)
            GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
            check(EGL14.eglSwapBuffers(display, window)) { "EGL 出错：${EGL14.eglGetError()}" }
        }

        private fun release() {
            texture?.release()
            callbacks.quit()
            EGL14.eglMakeCurrent(display, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT)
            if (window != EGL14.EGL_NO_SURFACE) EGL14.eglDestroySurface(display, window)
            if (context != EGL14.EGL_NO_CONTEXT) EGL14.eglDestroyContext(display, context)
            EGL14.eglReleaseThread()
        }

        fun close() { videoSurface.release(); release() }
    }

    private companion object {
        const val DIR = "layers"
        const val TILE_ASPECT = 1080f / 2400f

        const val VERTEX = """
            attribute vec2 pos;
            varying vec2 p;
            void main() { p = pos * 0.5; gl_Position = vec4(pos, 0.0, 1.0); }"""

        // p：以屏幕中心为原点，−0.5…0.5。每层放大到 1 / zoom，留出的边就是它能移动的范围（不露边）。
        // 倾斜时远处的层往一边移、近处的往另一边移，中层几乎不动
        const val FRAGMENT = """
            #extension GL_OES_EGL_image_external : require
            precision highp float;
            varying vec2 p;
            uniform samplerExternalOES video;
            uniform sampler2D backdrop;
            uniform mat4 texMatrix;
            uniform vec2 scale, tilt;
            const vec2 SHEET = vec2(1620.0, 2400.0);

            vec2 place(float zoom, float shift) {
                return p * scale * zoom + 0.5 - tilt * vec2(shift, shift * 0.45);
            }
            // at：小格左上角；size：小格大小（像素）；uv 原点在左下
            vec3 tile(vec2 uv, vec2 at, vec2 size) {
                vec2 px = at + clamp(vec2(uv.x, 1.0 - uv.y) * size, vec2(1.0), size - 1.0);   // 不碰到相邻的小格
                return texture2D(video, (texMatrix * vec4(px.x / SHEET.x, 1.0 - px.y / SHEET.y, 0.0, 1.0)).xy).rgb;
            }
            // 颜色已乘透明度；压缩噪声造成的极小的透明度当作 0
            vec4 layer(vec2 uv, vec2 at, vec2 size, vec2 alphaAt, vec2 alphaSize) {
                float a = tile(uv, alphaAt, alphaSize).g;
                float k = smoothstep(0.03, 0.12, a);
                return vec4(tile(uv, at, size) * k, a * k);
            }
            void main() {
                vec2 b = place(0.92, -0.035);
                vec3 c = texture2D(backdrop, vec2(b.x, 1.0 - b.y)).rgb;
                vec3 water = vec3(0.0, 0.27, 0.46);
                vec4 far = layer(place(0.92, -0.035), vec2(1350.0, 1200.0), vec2(270.0, 600.0), vec2(1350.0, 1800.0), vec2(270.0, 600.0));
                far.rgb = mix(far.rgb, water * far.a, 0.45);
                c = c * (1.0 - 0.8 * far.a) + far.rgb * 0.8;
                vec4 mid = layer(place(0.95, 0.018), vec2(0.0), vec2(1080.0, 2400.0), vec2(1080.0, 0.0), vec2(540.0, 1200.0));
                c = c * (1.0 - mid.a) + mid.rgb;
                vec4 near = layer(place(0.78, 0.105), vec2(1080.0, 1200.0), vec2(270.0, 600.0), vec2(1080.0, 1800.0), vec2(270.0, 600.0));
                c = c * (1.0 - near.a) + near.rgb;
                gl_FragColor = vec4(c, 1.0);
            }"""
    }
}
