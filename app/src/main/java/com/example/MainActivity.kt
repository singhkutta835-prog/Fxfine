package com.example

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.Color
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
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.IOException
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionSpec
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color as ComposeColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.viewinterop.AndroidView
import java.nio.charset.StandardCharsets
import org.json.JSONObject

class MainActivity : ComponentActivity() {

  private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
  private var pendingExportContent: String? = null
  private var activeWebView: WebView? = null
  private val isLightSurfaceState = mutableStateOf(false)
  @Volatile private var httpClientInstance: OkHttpClient? = null
  @Volatile private var publicCsvFetcherInstance: PublicCsvFetcher? = null
  @Volatile private var dnsResolverInstance: SupabaseDnsResolver? = null
  @Volatile private var isHttpClientShutdown: Boolean = false

  private fun getPublicCsvFetcher(): PublicCsvFetcher? {
    if (isHttpClientShutdown || isDestroyed || isFinishing) return null
    return publicCsvFetcherInstance ?: synchronized(this) {
      if (isHttpClientShutdown || isDestroyed || isFinishing) return@synchronized null
      publicCsvFetcherInstance ?: PublicCsvFetcher().also { publicCsvFetcherInstance = it }
    }
  }

  private fun getHttpClient(): OkHttpClient? {
    if (isHttpClientShutdown || isDestroyed || isFinishing) return null
    return httpClientInstance ?: synchronized(this) {
      if (isHttpClientShutdown || isDestroyed || isFinishing) return@synchronized null
      httpClientInstance ?: run {
        val resolver = dnsResolverInstance ?: SupabaseDnsResolver(
          appContext = applicationContext,
          targetHost = ALLOWED_SUPABASE_HOST,
        ).also { dnsResolverInstance = it }
        OkHttpClient.Builder()
          .dns(resolver)
          .connectionSpecs(listOf(ConnectionSpec.MODERN_TLS))
          .connectTimeout(15, TimeUnit.SECONDS)
          .readTimeout(20, TimeUnit.SECONDS)
          .writeTimeout(20, TimeUnit.SECONDS)
          .callTimeout(30, TimeUnit.SECONDS)
          .followRedirects(false)
          .followSslRedirects(false)
          .retryOnConnectionFailure(true)
          .build()
          .also { httpClientInstance = it }
      }
    }
  }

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
    fun openExternalUrl(url: String): Boolean {
      return openExternalHttpsUrl(url)
    }

    @JavascriptInterface
    fun fetchPublicCsv(requestId: String, urlString: String) {
      val cleanReqId = requestId.trim()
      if (cleanReqId.isEmpty()) return
      val fetcher = getPublicCsvFetcher() ?: run {
        postNativeHttpResult(cleanReqId, 0, "", "CSV downloader is unavailable.")
        return
      }
      fetcher.fetchAsync(urlString) { res ->
        postNativeHttpResult(cleanReqId, res.status, res.body, res.error)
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
    fun setThemeSurfaceColor(isLight: Boolean) {
      runOnUiThread {
        isLightSurfaceState.value = isLight
        activeWebView?.setBackgroundColor(if (isLight) Color.WHITE else Color.parseColor("#07090E"))
      }
    }

    @JavascriptInterface
    fun httpRequest(
      requestId: String,
      urlString: String,
      method: String,
      headersJson: String,
      body: String?,
    ) {
      val cleanReqId = requestId.trim()
      if (cleanReqId.isEmpty()) return

      val parsedUrl = urlString.trim().toHttpUrlOrNull()
      if (
        parsedUrl == null ||
          parsedUrl.scheme != "https" ||
          !parsedUrl.host.equals(ALLOWED_SUPABASE_HOST, ignoreCase = true) ||
          parsedUrl.port != 443 ||
          parsedUrl.username.isNotEmpty() ||
          parsedUrl.password.isNotEmpty() ||
          parsedUrl.encodedPath.isEmpty()
      ) {
        val blockedHost = parsedUrl?.host ?: urlString.trim().take(80)
        postNativeHttpResult(cleanReqId, 0, "", "SecurityException: Blocked disallowed URL host ($blockedHost)")
        return
      }

      val upperMethod = method.trim().uppercase().ifBlank { "GET" }
      if (upperMethod !in ALLOWED_HTTP_METHODS) {
        postNativeHttpResult(cleanReqId, 0, "", "IllegalArgumentException: Unsupported HTTP method $upperMethod")
        return
      }

      val reqBuilder = Request.Builder().url(parsedUrl)
      var contentType = "application/json; charset=utf-8"
      var hasAccept = false
      if (headersJson.isNotBlank()) {
        try {
          val hObj = JSONObject(headersJson)
          val keys = hObj.keys()
          while (keys.hasNext()) {
            val k = keys.next().trim()
            val lowerK = k.lowercase()
            if (lowerK !in ALLOWED_HTTP_HEADERS) continue
            val v = hObj.optString(k, "").replace("\r", "").replace("\n", "")
            if (lowerK == "content-type" && v.isNotBlank()) {
              contentType = v
            }
            if (lowerK == "accept") hasAccept = true
            reqBuilder.header(k, v)
          }
        } catch (e: Exception) {
          postNativeHttpResult(cleanReqId, 0, "", "Invalid request headers: ${e.message ?: "parse error"}")
          return
        }
      }
      if (!hasAccept) {
        reqBuilder.header("Accept", "application/json")
      }

      val bodyText = body ?: ""
      if (upperMethod == "GET" || upperMethod == "HEAD" || (upperMethod == "DELETE" && bodyText.isEmpty())) {
        reqBuilder.method(upperMethod, null)
      } else {
        val mediaType =
          try {
            contentType.toMediaType()
          } catch (_: Exception) {
            "application/json; charset=utf-8".toMediaType()
          }
        reqBuilder.method(upperMethod, bodyText.toRequestBody(mediaType))
      }

      val client = getHttpClient() ?: return
      client.newCall(reqBuilder.build()).enqueue(
        object : Callback {
          override fun onFailure(call: Call, e: IOException) {
            val host = parsedUrl.host
            if (
              e is UnknownHostException ||
                e is ConnectException ||
                e is SocketTimeoutException ||
                e is SSLException
            ) {
              dnsResolverInstance?.onConnectionFailure(
                hostname = host,
                preferDohForSubsequent = e !is UnknownHostException,
              )
            }
            val rawMsg = e.message?.trim().orEmpty()
            val detail = when (e) {
              is UnknownHostException -> {
                if (rawMsg.startsWith("Unable to resolve host", ignoreCase = true)) {
                  "UnknownHostException: $rawMsg"
                } else {
                  "UnknownHostException: Unable to resolve host \"$host\" (${rawMsg.ifBlank { "DNS lookup failed" }})"
                }
              }
              is ConnectException -> "ConnectException: Unable to connect to \"$host\" (${rawMsg.ifBlank { "connection failed" }})"
              is SocketTimeoutException -> "SocketTimeoutException: Connection to \"$host\" timed out (${rawMsg.ifBlank { "timeout" }})"
              is InterruptedIOException -> "InterruptedIOException: Request to \"$host\" timed out (${rawMsg.ifBlank { "timeout" }})"
              is SSLException -> "SSLException: TLS/SSL handshake failed for \"$host\" (${rawMsg.ifBlank { "SSL error" }})"
              else -> "${e.javaClass.simpleName}: ${rawMsg.ifBlank { "request failed" }} (host: $host)"
            }
            postNativeHttpResult(cleanReqId, 0, "", detail)
          }

          override fun onResponse(call: Call, response: Response) {
            response.use { res ->
              val respBody =
                try {
                  res.body?.string() ?: ""
                } catch (e: Exception) {
                  postNativeHttpResult(
                    cleanReqId,
                    0,
                    "",
                    "${e.javaClass.simpleName}: ${e.message ?: "failed reading response"}",
                  )
                  return
                }
              postNativeHttpResult(cleanReqId, res.code, respBody, "")
            }
          }
        }
      )
    }
  }

  private fun postNativeHttpResult(
    requestId: String,
    status: Int,
    responseText: String,
    errorText: String,
  ) {
    val qId = escapeJsQuoted(requestId)
    val qBody = escapeJsQuoted(responseText)
    val qErr = escapeJsQuoted(errorText)
    runOnUiThread {
      if (isDestroyed || isFinishing) return@runOnUiThread
      activeWebView?.evaluateJavascript(
        "if(window.__fxFineNativeHttpCallback){window.__fxFineNativeHttpCallback($qId,$status,$qBody,$qErr);}",
        null,
      )
    }
  }

  private fun openExternalHttpsUrl(rawUrl: String): Boolean {
    val parsed = rawUrl.trim().toHttpUrlOrNull() ?: return false
    if (
      parsed.scheme != "https" ||
        parsed.host.isBlank() ||
        parsed.username.isNotEmpty() ||
        parsed.password.isNotEmpty()
    ) {
      return false
    }
    return try {
      val intent =
        Intent(Intent.ACTION_VIEW, Uri.parse(parsed.toString())).apply {
          addCategory(Intent.CATEGORY_BROWSABLE)
          addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
      runOnUiThread {
        if (isDestroyed || isFinishing) return@runOnUiThread
        try {
          startActivity(intent)
        } catch (_: Exception) {
          notifyJsExport("No browser app found to open link")
        }
      }
      true
    } catch (_: Exception) {
      false
    }
  }

  private fun escapeJsQuoted(raw: String): String {
    return JSONObject.quote(raw)
      .replace("\u2028", "\\u2028")
      .replace("\u2029", "\\u2029")
  }

  @SuppressLint("SetJavaScriptEnabled")
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    val obsidian = Color.parseColor("#07090E")
    val pureWhite = Color.parseColor("#FFFFFF")

    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(obsidian),
      navigationBarStyle = SystemBarStyle.dark(obsidian),
    )

    setContent {
      val webViewHolder = remember { arrayOfNulls<WebView>(1) }
      val isLightSurface by isLightSurfaceState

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
            "(function(){ if(typeof window.__fxFineCloseHeatmap==='function' && window.__fxFineCloseHeatmap()){ return true; } var um = document.getElementById('upiPayModalBackdrop'); if(um && um.classList.contains('open')){ um.classList.remove('open'); return true; } var cg = document.getElementById('csvGuidePage'); if(cg && cg.classList.contains('open')){ cg.classList.remove('open'); return true; } var pfp = document.getElementById('propFirmSetupPage'); if(pfp && pfp.classList.contains('open')){ pfp.classList.remove('open'); return true; } var st = document.getElementById('specialToolsPage'); if(st && st.classList.contains('open')){ st.classList.remove('open'); return true; } var am = document.getElementById('adminPremiumModalBackdrop'); if(am && am.classList.contains('open')){ am.classList.remove('open'); return true; } var em = document.getElementById('exportModalBackdrop'); if(em && em.classList.contains('open')){ em.classList.remove('open'); return true; } var cp = document.getElementById('colorPaletteBackdrop'); if(cp && cp.classList.contains('open')){ cp.classList.remove('open'); return true; } var bd = document.getElementById('drawerBackdrop'); if(bd && bd.classList.contains('open')){ bd.classList.remove('open'); return true; } return false; })()"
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
            .background(ComposeColor(0xFF07090E))
            .windowInsetsPadding(WindowInsets.systemBars.union(WindowInsets.displayCutout))
      ) {
        Box(
          modifier =
            Modifier.fillMaxSize()
              .background(if (isLightSurface) ComposeColor(0xFFFFFFFF) else ComposeColor(0xFF07090E))
              .imePadding()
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
                setBackgroundColor(if (isLightSurfaceState.value) pureWhite else obsidian)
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
              webViewClient =
                object : WebViewClient() {
                  override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?,
                  ): Boolean {
                    val uri = request?.url ?: return false
                    val scheme = uri.scheme?.lowercase() ?: return true
                    if (
                      scheme == "file" &&
                        uri.host.isNullOrEmpty() &&
                        uri.path?.startsWith("/android_asset/") == true &&
                        uri.path?.contains("..") != true
                    ) {
                      return false
                    }
                    if (scheme == "https") {
                      openExternalHttpsUrl(uri.toString())
                      return true
                    }
                    return true
                  }
                }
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
  }

  override fun onResume() {
    super.onResume()
    activeWebView?.evaluateJavascript(
      "if(window.__fxFineOnAppResume){window.__fxFineOnAppResume();}",
      null,
    )
  }

  override fun onPause() {
    activeWebView?.evaluateJavascript(
      "if(window.__fxFineFlushSave){window.__fxFineFlushSave();}",
      null,
    )
    super.onPause()
  }

  override fun onStop() {
    activeWebView?.evaluateJavascript(
      "if(window.__fxFineFlushSave){window.__fxFineFlushSave();}",
      null,
    )
    super.onStop()
  }

  override fun onDestroy() {
    pendingFileCallback?.onReceiveValue(null)
    pendingFileCallback = null
    pendingExportContent = null
    activeWebView = null
    val (client, csvFetcher, resolver) = synchronized(this) {
      isHttpClientShutdown = true
      val c = httpClientInstance
      val f = publicCsvFetcherInstance
      val r = dnsResolverInstance
      httpClientInstance = null
      publicCsvFetcherInstance = null
      dnsResolverInstance = null
      Triple(c, f, r)
    }
    client?.let {
      it.dispatcher.cancelAll()
      it.dispatcher.executorService.shutdown()
      it.connectionPool.evictAll()
    }
    csvFetcher?.shutdown()
    resolver?.shutdown()
    super.onDestroy()
  }

  companion object {
    private const val VAULT_PREFS_NAME = "fxFine_local_vault"
    private const val ALLOWED_SUPABASE_HOST = "zhgyooxbisocdqcnqlzd.supabase.co"
    private val ALLOWED_HTTP_METHODS = setOf("GET", "POST", "PATCH", "PUT", "DELETE", "HEAD")
    private val ALLOWED_HTTP_HEADERS =
      setOf("apikey", "authorization", "content-type", "accept", "prefer", "range")
  }
}
