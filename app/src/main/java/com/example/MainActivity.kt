package com.example

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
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
import androidx.credentials.CredentialManager
import androidx.lifecycle.lifecycleScope
import com.example.firebase.FxFineAuthManager
import com.example.firebase.FxFineCloudRepository
import com.google.firebase.Firebase
import com.google.firebase.FirebaseApp
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.auth.auth
import java.nio.charset.StandardCharsets
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : ComponentActivity() {

  private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
  private var pendingExportContent: String? = null
  private var activeWebView: WebView? = null

  private lateinit var credentialManager: CredentialManager
  private var cloudRepository: FxFineCloudRepository? = null

  private fun safeCurrentUser(): FirebaseUser? {
    if (FirebaseApp.getApps(applicationContext).isEmpty()) return null
    return runCatching { Firebase.auth.currentUser }.getOrNull()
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

  private fun dispatchNativeAuthEvent(jsonPayload: String) {
    val quoted = JSONObject.quote(jsonPayload)
    activeWebView?.post {
      activeWebView?.evaluateJavascript(
        "if(window.__fxFineNativeAuthEvent){window.__fxFineNativeAuthEvent($quoted);}",
        null,
      )
    }
  }

  private fun resolveCloudCallback(requestId: String, resultJson: String) {
    val safeId = JSONObject.quote(requestId)
    val safeRes = JSONObject.quote(resultJson)
    activeWebView?.post {
      activeWebView?.evaluateJavascript(
        "if(window.__fxFineCloudCallback){window.__fxFineCloudCallback($safeId,$safeRes);}",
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
    fun getAuthStatusJson(): String {
      val user = safeCurrentUser()
      val obj =
        JSONObject().apply {
          put("signedIn", user != null)
          put("uid", user?.uid ?: "")
          put("email", user?.email ?: "")
          put("displayName", user?.displayName ?: "")
        }
      return obj.toString()
    }

    @JavascriptInterface
    fun attemptSilentGoogleSignIn() {
      runOnUiThread {
        FxFineAuthManager.attemptAutoSignIn(
          context = this@MainActivity,
          credentialManager = credentialManager,
          onAuthSuccess = { user ->
            val payload =
              JSONObject().apply {
                put("status", "success")
                put("silent", true)
                put("uid", user.uid)
                put("email", user.email ?: "")
                put("displayName", user.displayName ?: "")
              }
            dispatchNativeAuthEvent(payload.toString())
          },
          onUnauthenticated = {
            val payload = JSONObject().apply { put("status", "unauthenticated"); put("silent", true) }
            dispatchNativeAuthEvent(payload.toString())
          },
          scope = lifecycleScope,
        )
      }
    }

    @JavascriptInterface
    fun signInWithGoogle() {
      runOnUiThread {
        FxFineAuthManager.onGoogleSignInClicked(
          context = this@MainActivity,
          credentialManager = credentialManager,
          onAuthSuccess = { user ->
            val payload =
              JSONObject().apply {
                put("status", "success")
                put("silent", false)
                put("uid", user.uid)
                put("email", user.email ?: "")
                put("displayName", user.displayName ?: "")
              }
            dispatchNativeAuthEvent(payload.toString())
          },
          onAuthError = { msg ->
            val payload =
              JSONObject().apply {
                put("status", "error")
                put("silent", false)
                put("message", msg)
              }
            dispatchNativeAuthEvent(payload.toString())
          },
          scope = lifecycleScope,
          onAuthCancelled = {
            val payload = JSONObject().apply { put("status", "cancelled"); put("silent", false) }
            dispatchNativeAuthEvent(payload.toString())
          },
        )
      }
    }

    @JavascriptInterface
    fun signOutGoogle() {
      runOnUiThread {
        FxFineAuthManager.signOut(credentialManager, lifecycleScope) {
          val payload = JSONObject().apply { put("status", "signed_out") }
          dispatchNativeAuthEvent(payload.toString())
        }
      }
    }

    @JavascriptInterface
    fun fetchCloudProfile(email: String, requestId: String) {
      val repo = cloudRepository
      if (repo == null || safeCurrentUser() == null) {
        resolveCloudCallback(
          requestId,
          JSONObject().apply { put("ok", false); put("unauthenticated", true) }.toString(),
        )
        return
      }
      lifecycleScope.launch {
        val res = repo.fetchTraderProfile(email)
        val out =
          JSONObject().apply {
            if (res.isSuccess) {
              val p = res.getOrNull()
              put("ok", true)
              if (p != null) {
                put(
                  "profile",
                  JSONObject().apply {
                    put("email", p.email)
                    put("name", p.name)
                    put("age", p.age)
                    put("createdAtMs", p.createdAt?.toDate()?.time ?: System.currentTimeMillis())
                  },
                )
              } else {
                put("profile", JSONObject.NULL)
              }
            } else {
              put("ok", false)
              put("error", res.exceptionOrNull()?.localizedMessage ?: "Fetch failed")
            }
          }
        resolveCloudCallback(requestId, out.toString())
      }
    }

    @JavascriptInterface
    fun listCloudProfiles(requestId: String) {
      val repo = cloudRepository
      if (repo == null || safeCurrentUser() == null) {
        resolveCloudCallback(
          requestId,
          JSONObject().apply { put("ok", false); put("profiles", JSONArray()) }.toString(),
        )
        return
      }
      lifecycleScope.launch {
        val res = repo.listAllLinkedProfiles()
        val arr = JSONArray()
        res.getOrNull()?.forEach { p ->
          arr.put(
            JSONObject().apply {
              put("email", p.email)
              put("name", p.name)
              put("age", p.age)
              put("createdAtMs", p.createdAt?.toDate()?.time ?: System.currentTimeMillis())
            }
          )
        }
        val out =
          JSONObject().apply {
            put("ok", res.isSuccess)
            put("profiles", arr)
          }
        resolveCloudCallback(requestId, out.toString())
      }
    }

    @JavascriptInterface
    fun saveCloudProfile(email: String, name: String, age: Int, requestId: String) {
      val repo = cloudRepository
      if (repo == null || safeCurrentUser() == null) {
        resolveCloudCallback(
          requestId,
          JSONObject().apply { put("ok", false); put("unauthenticated", true) }.toString(),
        )
        return
      }
      lifecycleScope.launch {
        val res = repo.saveTraderProfile(email, name, age)
        val out =
          JSONObject().apply {
            put("ok", res.isSuccess)
            if (res.isFailure) {
              put("error", res.exceptionOrNull()?.localizedMessage ?: "Save failed")
            }
          }
        resolveCloudCallback(requestId, out.toString())
      }
    }

    @JavascriptInterface
    fun fetchCloudWorkspace(email: String, requestId: String) {
      val repo = cloudRepository
      if (repo == null || safeCurrentUser() == null) {
        resolveCloudCallback(
          requestId,
          JSONObject().apply { put("ok", false); put("unauthenticated", true) }.toString(),
        )
        return
      }
      lifecycleScope.launch {
        val res = repo.fetchWorkspaceSnapshot(email)
        val out =
          JSONObject().apply {
            if (res.isSuccess) {
              put("ok", true)
              val raw = res.getOrNull()
              if (raw != null) put("workspace", JSONObject(raw)) else put("workspace", JSONObject.NULL)
            } else {
              put("ok", false)
              put("error", res.exceptionOrNull()?.localizedMessage ?: "Fetch failed")
            }
          }
        resolveCloudCallback(requestId, out.toString())
      }
    }

    @JavascriptInterface
    fun saveCloudWorkspace(email: String, payloadJson: String, requestId: String) {
      val repo = cloudRepository
      if (repo == null || safeCurrentUser() == null) {
        resolveCloudCallback(
          requestId,
          JSONObject().apply { put("ok", false); put("unauthenticated", true) }.toString(),
        )
        return
      }
      lifecycleScope.launch {
        val res = repo.saveWorkspaceSnapshot(email, payloadJson)
        val out =
          JSONObject().apply {
            put("ok", res.isSuccess)
            if (res.isFailure) {
              put("error", res.exceptionOrNull()?.localizedMessage ?: "Save failed")
            }
          }
        resolveCloudCallback(requestId, out.toString())
      }
    }

    @JavascriptInterface
    fun fetchCloudDataset(email: String, requestId: String) {
      val repo = cloudRepository
      if (repo == null || safeCurrentUser() == null) {
        resolveCloudCallback(
          requestId,
          JSONObject().apply { put("ok", false); put("unauthenticated", true) }.toString(),
        )
        return
      }
      lifecycleScope.launch {
        val res = repo.fetchDatasetSnapshot(email)
        val out =
          JSONObject().apply {
            if (res.isSuccess) {
              put("ok", true)
              val raw = res.getOrNull()
              if (raw != null) put("dataset", JSONObject(raw)) else put("dataset", JSONObject.NULL)
            } else {
              put("ok", false)
              put("error", res.exceptionOrNull()?.localizedMessage ?: "Dataset fetch failed")
            }
          }
        resolveCloudCallback(requestId, out.toString())
      }
    }

    @JavascriptInterface
    fun saveCloudDataset(email: String, datasetJson: String, requestId: String) {
      val repo = cloudRepository
      if (repo == null || safeCurrentUser() == null) {
        resolveCloudCallback(
          requestId,
          JSONObject().apply { put("ok", false); put("unauthenticated", true) }.toString(),
        )
        return
      }
      lifecycleScope.launch {
        val res = repo.saveDatasetSnapshot(email, datasetJson)
        val out =
          JSONObject().apply {
            put("ok", res.isSuccess)
            if (res.isFailure) {
              put("error", res.exceptionOrNull()?.localizedMessage ?: "Dataset save failed")
            }
          }
        resolveCloudCallback(requestId, out.toString())
      }
    }
  }

  @SuppressLint("SetJavaScriptEnabled")
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    credentialManager = CredentialManager.create(this)
    cloudRepository =
      if (FirebaseApp.getApps(applicationContext).isNotEmpty()) {
        runCatching { FxFineCloudRepository(applicationContext) }.getOrNull()
      } else {
        null
      }

    val pureBlack = Color.parseColor("#000000")

    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(pureBlack),
      navigationBarStyle = SystemBarStyle.dark(pureBlack),
    )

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
            "(function(){ var ac = document.getElementById('authChooserBackdrop'); if(ac && ac.classList.contains('open')){ ac.classList.remove('open'); return true; } var em = document.getElementById('exportModalBackdrop'); if(em && em.classList.contains('open')){ em.classList.remove('open'); return true; } var cp = document.getElementById('colorPaletteBackdrop'); if(cp && cp.classList.contains('open')){ cp.classList.remove('open'); return true; } var bd = document.getElementById('drawerBackdrop'); if(bd && bd.classList.contains('open')){ bd.classList.remove('open'); return true; } return false; })()"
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
    pendingFileCallback?.onReceiveValue(null)
    pendingFileCallback = null
    pendingExportContent = null
    activeWebView = null
    super.onDestroy()
  }
}
