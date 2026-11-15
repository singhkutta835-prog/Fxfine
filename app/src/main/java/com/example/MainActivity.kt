package com.example

import android.annotation.SuppressLint
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color as ComposeColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.viewinterop.AndroidView

class MainActivity : ComponentActivity() {

  private var pendingFileCallback: ValueCallback<Array<Uri>>? = null

  private val openCsvLauncher =
    registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri: Uri? ->
      val callback = pendingFileCallback
      pendingFileCallback = null
      if (uri != null) {
        callback?.onReceiveValue(arrayOf(uri))
      } else {
        callback?.onReceiveValue(null)
      }
    }

  @SuppressLint("SetJavaScriptEnabled")
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    val tvBgColor = Color.parseColor("#131722")
    val tvPanelColor = Color.parseColor("#1E222D")

    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(tvBgColor),
      navigationBarStyle = SystemBarStyle.dark(tvPanelColor)
    )

    setContent {
      val webViewHolder = remember { arrayOfNulls<WebView>(1) }

      DisposableEffect(Unit) {
        onDispose {
          webViewHolder[0]?.destroy()
          webViewHolder[0] = null
        }
      }

      BackHandler(enabled = true) {
        val wv = webViewHolder[0]
        if (wv != null) {
          wv.evaluateJavascript(
            "(function(){ var bd = document.getElementById('drawerBackdrop'); if(bd && bd.classList.contains('open')){ bd.classList.remove('open'); return true; } return false; })()"
          ) { result ->
            if (result != "true") {
              finish()
            }
          }
        } else {
          finish()
        }
      }

      Box(
        modifier =
          Modifier
            .fillMaxSize()
            .background(ComposeColor(0xFF131722))
            .windowInsetsPadding(WindowInsets.safeDrawing)
      ) {
        AndroidView(
          modifier = Modifier.fillMaxSize().testTag("chart_webview"),
          factory = { context ->
            WebView(context).apply {
              layoutParams =
                ViewGroup.LayoutParams(
                  ViewGroup.LayoutParams.MATCH_PARENT,
                  ViewGroup.LayoutParams.MATCH_PARENT
                )
              setBackgroundColor(tvBgColor)
              setLayerType(View.LAYER_TYPE_HARDWARE, null)
              overScrollMode = WebView.OVER_SCROLL_NEVER
              isFocusable = true
              isFocusableInTouchMode = true
              isVerticalScrollBarEnabled = false
              isHorizontalScrollBarEnabled = false

              settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = true
                useWideViewPort = false
                loadWithOverviewMode = false
                setSupportZoom(false)
                builtInZoomControls = false
                displayZoomControls = false
              }

              webViewClient = WebViewClient()
              webChromeClient =
                object : WebChromeClient() {
                  override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?
                  ): Boolean {
                    pendingFileCallback?.onReceiveValue(null)
                    pendingFileCallback = filePathCallback
                    return try {
                      openCsvLauncher.launch(arrayOf("*/*"))
                      true
                    } catch (_: Exception) {
                      pendingFileCallback = null
                      filePathCallback?.onReceiveValue(null)
                      false
                    }
                  }
                }

              loadUrl("file:///android_asset/index.html")
              webViewHolder[0] = this
            }
          }
        )
      }
    }
  }

  override fun onDestroy() {
    pendingFileCallback?.onReceiveValue(null)
    pendingFileCallback = null
    super.onDestroy()
  }
}
