package com.wangfeiping.vivorb.core

import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.pm.ApplicationInfo
import android.graphics.Color
import android.util.Log
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import org.json.JSONObject

/** 舞台的用途；[query] 是 whale.html 的网址参数（含手机上的减负设置）。 */
enum class StageKind(val query: String, val fps: Int) {
    GAME("stage=game&dpr=1.75&fish=1500", 60),
    WALLPAPER("stage=wallpaper&dpr=1.5&fish=1000", 30),
    RECORDING("stage=wallpaper&record=1&dpr=1.75&fish=1500", 30),     // 清晰度、鱼的数量必须与游戏相同
}

/** 由 Application 实现：把各子系统的桥接模块交给舞台。游戏界面传入 [activity]，壁纸和屏保为 null。 */
interface StageHost {
    fun bridgeModules(kind: StageKind, activity: Activity?): List<BridgeModule>
}

val Context.stageHost get() = applicationContext as StageHost

/**
 * 舞台：在 WebView 里运行打包好的 whale.html。游戏、动态壁纸、屏保、录制都用它显示画面。
 * 不再使用时必须调用 [close]。
 */
@SuppressLint("ViewConstructor", "SetJavaScriptEnabled")
class StageView(context: Context, private val kind: StageKind, modules: List<BridgeModule>) : FrameLayout(context) {
    /** 第一帧已经画好；页面加载失败时以异常结束。 */
    val ready = CompletableDeferred<Unit>()

    /** 网页的渲染进程被系统回收或崩溃：此视图已不可用，应关闭后重建。 */
    var onCrash: () -> Unit = {}

    private val scope = MainScope()
    private val web = WebView(context)
    private val bridge: Bridge
    private var playing = true
    private var fps = kind.fps
    private var safeArea = ""

    init {
        check(WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) { "请先更新系统的 Android System WebView" }
        setBackgroundColor(BACKDROP)
        web.setBackgroundColor(BACKDROP)
        web.isVerticalScrollBarEnabled = false
        web.isHorizontalScrollBarEnabled = false
        web.overScrollMode = OVER_SCROLL_NEVER
        web.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportZoom(false)
            textZoom = 100
        }
        val debuggable = context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0
        WebView.setWebContentsDebuggingEnabled(debuggable)
        web.webViewClient = Client(WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context)).build())
        web.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(m: ConsoleMessage): Boolean {
                Log.println(if (m.messageLevel() == ConsoleMessage.MessageLevel.ERROR) Log.ERROR else Log.DEBUG, Bridge.TAG, "${m.message()} (${m.sourceId()}:${m.lineNumber()})")
                return true
            }
        }
        bridge = Bridge(web, modules + StageModule(), scope)
        addView(web, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        web.loadUrl("${Bridge.ORIGIN}/assets/www/whale.html?${kind.query}&fps=${kind.fps}")
    }

    /** 播放 / 暂停画面。看不见时一定要暂停，否则会一直耗电。 */
    fun setPlaying(value: Boolean, fps: Int = kind.fps) {
        playing = value
        this.fps = fps
        if (value) web.onResume()
        applyPlaying()
        if (!value) web.onPause()
    }

    private fun applyPlaying() =
        web.evaluateJavascript("if (window.whale) { whale.stage.paused = ${!playing}; whale.stage.fps = $fps; }", null)

    /** 刘海、系统栏占用的边距（像素）。 */
    fun setSafeArea(left: Int, top: Int, right: Int, bottom: Int) {
        val density = resources.displayMetrics.density
        safeArea = listOf("left" to left, "top" to top, "right" to right, "bottom" to bottom)
            .joinToString("") { (side, px) -> "document.documentElement.style.setProperty('--safe-$side', '${px / density}px');" }
        web.evaluateJavascript(safeArea, null)
    }

    fun emit(event: String, data: Any? = null) = bridge.emit(event, data)

    fun close() {
        bridge.close()
        scope.cancel()
        ready.cancel()
        removeAllViews()
        web.destroy()
    }

    private inner class StageModule : BridgeModule {
        override val name = "stage"
        override suspend fun call(method: String, params: JSONObject): Any? {
            when (method) {
                "ready" -> { applyPlaying(); ready.complete(Unit) }
                "failed" -> ready.completeExceptionally(IllegalStateException("画面加载失败：${params.optString("message")}"))
                else -> unknownMethod("stage.$method")
            }
            return null
        }
    }

    private inner class Client(private val assets: WebViewAssetLoader) : WebViewClient() {
        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
            assets.shouldInterceptRequest(request.url)

        // 舞台只显示打包好的页面，不跳到别处
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = request.url.host != Bridge.HOST

        override fun onPageFinished(view: WebView, url: String) { if (safeArea.isNotEmpty()) view.evaluateJavascript(safeArea, null) }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.e(Bridge.TAG, "渲染进程退出，崩溃：${detail.didCrash()}")
            ready.completeExceptionally(IllegalStateException("画面进程意外退出"))
            post { onCrash() }
            return true
        }
    }

    companion object { val BACKDROP = Color.rgb(11, 21, 32) }
}
