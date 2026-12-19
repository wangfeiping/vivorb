package com.wangfeiping.vivorb.wallpaper

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.hardware.display.DisplayManager
import android.os.Handler
import android.os.HandlerThread
import android.view.Display
import android.view.Surface
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.sqrt
import kotlin.math.tanh

/**
 * 手机相对“平时拿着的姿势”倾斜了多少。平时的姿势慢慢跟着手机变（约 [RECENTER] 秒），
 * 所以站着、躺着看都一样，停住不动后画面会自己回正。
 *
 * 用陀螺仪与加速度感应器融合的姿态（GAME_ROTATION_VECTOR）；没有陀螺仪的手机只用加速度感应器，
 * 这时感觉不到绕竖直轴的转动，也会慢半拍。
 */
internal class Tilt(context: Context) : SensorEventListener {
    private val manager = context.getSystemService(SensorManager::class.java)
    private val display = context.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)
    private val sensor = manager.getDefaultSensor(Sensor.TYPE_GAME_ROTATION_VECTOR)
        ?: manager.getDefaultSensor(Sensor.TYPE_GRAVITY) ?: manager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
    private var thread: HandlerThread? = null

    // 以下由感应器线程写、绘制线程读
    private var current: FloatArray? = null
    private var base: FloatArray? = null
    private var last = 0L

    /** 平滑后的倾斜程度，−1…1。[x]：屏幕转向右边为正；[y]：屏幕仰起（朝上）为正。 */
    var x = 0f; private set
    var y = 0f; private set

    fun start() {
        if (sensor == null || thread != null) return
        synchronized(this) { current = null; base = null; last = 0 }
        val t = HandlerThread("tilt").apply { start() }
        thread = t
        manager.registerListener(this, sensor, 20_000, Handler(t.looper))
    }

    fun stop() {
        manager.unregisterListener(this)
        thread?.quit(); thread = null
    }

    override fun onAccuracyChanged(sensor: Sensor, accuracy: Int) {}

    override fun onSensorChanged(event: SensorEvent) {
        val v = if (event.sensor.type == Sensor.TYPE_GAME_ROTATION_VECTOR) {
            FloatArray(4).also { SensorManager.getQuaternionFromVector(it, event.values) }       // w, x, y, z
        } else {
            val n = sqrt(event.values[0] * event.values[0] + event.values[1] * event.values[1] + event.values[2] * event.values[2])
            if (n < 1f) return
            FloatArray(3) { event.values[it] / n }                                               // 朝上的方向
        }
        synchronized(this) {
            val c = current
            // 加速度感应器里混着手的抖动，先平滑一下；融合过的姿态直接用
            current = if (c != null && v.size == 3) towards(c, v, 0.15f) else v
        }
    }

    /** 每画一帧调用一次。 */
    fun update() {
        var ax = 0f
        var ay = 0f
        val dt: Float
        synchronized(this) {
            val now = System.nanoTime()
            dt = if (last == 0L) 0f else ((now - last) / 1e9f).coerceAtMost(0.1f)
            last = now
            val c = current ?: return
            val b = base ?: c.copyOf().also { base = it }
            if (c.size == 4) {
                // 从平时的姿势转到现在的姿势（手机自己的坐标系）：conj(b) · c，小角度时 2·(x, y) 就是绕 x、y 轴的弧度
                val w = b[0] * c[0] + b[1] * c[1] + b[2] * c[2] + b[3] * c[3]
                val s = if (w < 0) -2f else 2f
                ax = s * (b[0] * c[1] - b[1] * c[0] - b[2] * c[3] + b[3] * c[2])
                ay = s * (b[0] * c[2] - b[2] * c[0] - b[3] * c[1] + b[1] * c[3])
            } else {
                // 朝上的方向在手机坐标系里从 b 变成 c，手机就反着转了同样的角度
                ax = -(b[1] * c[2] - b[2] * c[1])
                ay = -(b[2] * c[0] - b[0] * c[2])
            }
            base = towards(b, c, 1 - exp(-dt / RECENTER))
        }
        // 手机坐标系 → 屏幕坐标系
        val (rx, ry) = when (display?.rotation) {
            Surface.ROTATION_90 -> -ay to ax
            Surface.ROTATION_180 -> -ax to -ay
            Surface.ROTATION_270 -> ay to -ax
            else -> ax to ay
        }
        val k = 1 - exp(-dt / 0.08f)
        x += (tanh(ry / RANGE) - x) * k
        y += (tanh(-rx / RANGE) - y) * k
        if (abs(x) < 1e-4f) x = 0f
        if (abs(y) < 1e-4f) y = 0f
    }

    private fun towards(a: FloatArray, b: FloatArray, k: Float): FloatArray {
        var dot = 0f
        for (i in a.indices) dot += a[i] * b[i]
        val s = if (a.size == 4 && dot < 0) -1f else 1f                  // q 与 −q 是同一个姿态
        val out = FloatArray(a.size) { a[it] + (s * b[it] - a[it]) * k }
        var n = 0f
        for (v in out) n += v * v
        n = sqrt(n)
        return if (n < 1e-3f) b.copyOf() else FloatArray(a.size) { out[it] / n }
    }

    private companion object {
        const val RANGE = 0.35f            // 转约 20° 时接近最大的错开距离（弧度）
        const val RECENTER = 4f            // 回正的时间（秒）
    }
}
