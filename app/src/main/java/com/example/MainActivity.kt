package com.example

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.view.View
import android.view.ViewGroup
import android.webkit.JavascriptInterface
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
import java.nio.charset.StandardCharsets
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONObject

class MainActivity : ComponentActivity() {

  private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
  private var pendingExportContent: String? = null
  private var activeWebView: WebView? = null
  private val bridgeScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private var networkCallback: ConnectivityManager.NetworkCallback? = null

  private val vaultPrefs by lazy {
    applicationContext.getSharedPreferences(VAULT_PREFS_NAME, Context.MODE_PRIVATE)
  }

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

  private val createCsvLauncher =
    registerForActivityResult(ActivityResultContracts.CreateDocument("text/csv")) { uri: Uri? ->
      val content = pendingExportContent
      pendingExportContent = null
      if (uri != null && content != null) {
        try {
          contentResolver.openOutputStream(uri)?.use { os ->
            os.write(content.toByteArray(StandardCharsets.UTF_8))
          }
          notifyJsExport("Saved to device storage")
        } catch (e: Exception) {
          notifyJsExport("Export failed: ${e.message ?: "write error"}")
        }
      }
    }

  private fun notifyJsExport(message: String) {
    val safeMsg = JSONObject.quote(message)
    activeWebView?.post {
      activeWebView?.evaluateJavascript(
        "if(window.__fxFineExportToast){window.__fxFineExportToast($safeMsg);}",
        null,
      )
    }
  }

  private inner class FxFineAndroidBridge(private val ctx: Context) {
    @JavascriptInterface
    fun saveCsvFile(fileName: String, content: String): Boolean {
      val cleanName =
        fileName.replace(Regex("[^a-zA-Z0-9._-]"), "_").ifBlank { "fxFine_export.csv" }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        return try {
          val values =
            ContentValues().apply {
              put(MediaStore.Downloads.DISPLAY_NAME, cleanName)
              put(MediaStore.Downloads.MIME_TYPE, "text/csv")
              put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
              put(MediaStore.Downloads.IS_PENDING, 1)
            }
          val resolver = ctx.contentResolver
          val uri =
            resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
              ?: throw IllegalStateException("MediaStore insert returned null")
          resolver.openOutputStream(uri)?.use { os ->
            os.write(content.toByteArray(StandardCharsets.UTF_8))
          } ?: throw IllegalStateException("Cannot open output stream")
          values.clear()
          values.put(MediaStore.Downloads.IS_PENDING, 0)
          resolver.update(uri, values, null, null)
          true
        } catch (_: Exception) {
          runOnUiThread {
            pendingExportContent = content
            createCsvLauncher.launch(cleanName)
          }
          true
        }
      } else {
        runOnUiThread {
          pendingExportContent = content
          createCsvLauncher.launch(cleanName)
        }
        return true
      }
    }

    @JavascriptInterface
    fun copyText(text: String): Boolean {
      return try {
        val cm = ctx.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        if (cm != null) {
          cm.setPrimaryClip(ClipData.newPlainText("fxFine Quantitative Export", text))
          true
        } else {
          false
        }
      } catch (_: Exception) {
        false
      }
    }

    @JavascriptInterface
    fun saveLocalVaultEntry(key: String, value: String): Boolean {
      return try {
        if (key.isBlank()) return false
        vaultPrefs.edit().putString(key, value).apply()
        true
      } catch (_: Exception) {
        false
      }
    }

    @JavascriptInterface
    fun loadLocalVaultEntry(key: String): String {
      return try {
        if (key.isBlank()) "" else (vaultPrefs.getString(key, "") ?: "")
      } catch (_: Exception) {
        ""
      }
    }

    @JavascriptInterface
    fun removeLocalVaultEntry(key: String): Boolean {
      return try {
        if (key.isBlank()) return false
        vaultPrefs.edit().remove(key).apply()
        true
      } catch (_: Exception) {
        false
      }
    }

    @JavascriptInterface
    fun isNetworkOnline(): Boolean {
      return StrategyAiEngine.isNetworkOnline(this@MainActivity)
    }

    @JavascriptInterface
    fun isAiKeyConfigured(): Boolean {
      return StrategyAiEngine.hasConfiguredApiKey()
    }

    @JavascriptInterface
    fun requestStrategySheetAi(reqId: String, payloadJson: String) {
      bridgeScope.launch {
        val resultJson = StrategyAiEngine.generateStrategySheet(this@MainActivity, payloadJson)
        dispatchAiResultToWebView(reqId, resultJson)
      }
    }

    @JavascriptInterface
    fun requestTradeAuditAi(reqId: String, payloadJson: String) {
      bridgeScope.launch {
        val resultJson = StrategyAiEngine.auditTrade(this@MainActivity, payloadJson)
        dispatchAiResultToWebView(reqId, resultJson)
      }
    }
  }

  private fun dispatchAiResultToWebView(reqId: String, resultJson: String) {
    val quotedReq = JSONObject.quote(reqId)
    val quotedRes = JSONObject.quote(resultJson)
    runOnUiThread {
      activeWebView?.evaluateJavascript(
        "if(window.__fxFineStrategyAiCallback){window.__fxFineStrategyAiCallback($quotedReq,$quotedRes);}",
        null,
      )
    }
  }

  private fun notifyNetworkState(online: Boolean) {
    val flag = if (online) "true" else "false"
    runOnUiThread {
      activeWebView?.evaluateJavascript(
        "if(window.__fxFineSetNetworkOnline){window.__fxFineSetNetworkOnline($flag);}",
        null,
      )
    }
  }

  private fun registerNetworkObserver() {
    try {
      val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
        val cb =
          object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
              notifyNetworkState(true)
            }

            override fun onLost(network: Network) {
              notifyNetworkState(StrategyAiEngine.isNetworkOnline(this@MainActivity))
            }
          }
        networkCallback = cb
        cm.registerDefaultNetworkCallback(cb)
      }
    } catch (_: Exception) {}
  }

  @SuppressLint("SetJavaScriptEnabled")
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    val pureBlack = Color.parseColor("#000000")

    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(pureBlack),
      navigationBarStyle = SystemBarStyle.dark(pureBlack),
    )

    registerNetworkObserver()

    setContent {
      val webViewHolder = remember { arrayOfNulls<WebView>(1) }

      DisposableEffect(Unit) {
        onDispose {
          activeWebView = null
          webViewHolder[0]?.destroy()
          webViewHolder[0] = null
        }
      }

      BackHandler(enabled = true) {
        val wv = webViewHolder[0]
        if (wv != null) {
          wv.evaluateJavascript(
            "(function(){ var stp = document.getElementById('strategyTestPage'); if(stp && stp.classList.contains('open')){ stp.classList.remove('open'); return true; } var pfp = document.getElementById('propFirmSetupPage'); if(pfp && pfp.classList.contains('open')){ pfp.classList.remove('open'); return true; } var st = document.getElementById('specialToolsPage'); if(st && st.classList.contains('open')){ st.classList.remove('open'); return true; } var ac = document.getElementById('authChooserBackdrop'); if(ac && ac.classList.contains('open')){ ac.classList.remove('open'); return true; } var em = document.getElementById('exportModalBackdrop'); if(em && em.classList.contains('open')){ em.classList.remove('open'); return true; } var cp = document.getElementById('colorPaletteBackdrop'); if(cp && cp.classList.contains('open')){ cp.classList.remove('open'); return true; } var bd = document.getElementById('drawerBackdrop'); if(bd && bd.classList.contains('open')){ bd.classList.remove('open'); return true; } return false; })()"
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
          Modifier.fillMaxSize()
            .background(ComposeColor(0xFF000000))
            .windowInsetsPadding(WindowInsets.safeDrawing)
      ) {
        AndroidView(
          modifier = Modifier.fillMaxSize().testTag("chart_webview"),
          factory = { context ->
            WebView(context).apply {
              layoutParams =
                ViewGroup.LayoutParams(
                  ViewGroup.LayoutParams.MATCH_PARENT,
                  ViewGroup.LayoutParams.MATCH_PARENT,
                )
              setBackgroundColor(pureBlack)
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

              addJavascriptInterface(FxFineAndroidBridge(this@MainActivity), "FxFineAndroidBridge")
              webViewClient = WebViewClient()
              webChromeClient =
                object : WebChromeClient() {
                  override fun onShowFileChooser(
                    webView: WebView?,
                    filePathCallback: ValueCallback<Array<Uri>>?,
                    fileChooserParams: FileChooserParams?,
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
              activeWebView = this
            }
          },
        )
      }
    }
  }

  override fun onDestroy() {
    networkCallback?.let { cb ->
      try {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        cm?.unregisterNetworkCallback(cb)
      } catch (_: Exception) {}
    }
    networkCallback = null
    bridgeScope.cancel()
    pendingFileCallback?.onReceiveValue(null)
    pendingFileCallback = null
    pendingExportContent = null
    activeWebView = null
    super.onDestroy()
  }

  companion object {
    private const val VAULT_PREFS_NAME = "fxFine_local_vault"
  }
}
