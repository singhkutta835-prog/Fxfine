package com.example

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Build
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.nio.charset.StandardCharsets
import org.json.JSONArray
import org.json.JSONObject

/**
 * Native Multimodal Gemini AI Client for fxFine Strategy Test & Background Trade Auditor.
 * Zero Firebase dependency: communicates directly over HTTPS using BuildConfig.GEMINI_API_KEY
 * when the device has an active internet connection.
 */
object StrategyAiEngine {
  private val MODEL_CANDIDATES = listOf("gemini-2.5-flash", "gemini-2.5-flash-lite")

  fun isNetworkOnline(context: Context): Boolean {
    return try {
      val cm =
        context.applicationContext.getSystemService(Context.CONNECTIVITY_SERVICE)
          as? ConnectivityManager ?: return false
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
        val network = cm.activeNetwork ?: return false
        val caps = cm.getNetworkCapabilities(network) ?: return false
        val hasInternet = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        val hasTransport =
          caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) ||
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ||
            caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
        hasInternet && hasTransport
      } else {
        @Suppress("DEPRECATION") val info = cm.activeNetworkInfo
        @Suppress("DEPRECATION") (info != null && info.isConnected)
      }
    } catch (_: Exception) {
      false
    }
  }

  private val PLACEHOLDER_KEYS =
    setOf(
      "MY_GEMINI_API_KEY",
      "YOUR_API_KEY",
      "YOUR_GEMINI_API_KEY",
      "REPLACE_ME",
      "PLACEHOLDER",
      "UNDEFINED",
      "NULL",
    )

  private fun cleanUsableKey(raw: String?): String {
    val key = raw?.trim().orEmpty()
    if (key.isEmpty()) return ""
    if (key.uppercase() in PLACEHOLDER_KEYS) return ""
    return key
  }

  fun resolveApiKey(): String {
    val buildVal = cleanUsableKey(BuildConfig.GEMINI_API_KEY)
    if (buildVal.isNotEmpty()) return buildVal
    for (envName in listOf("VITE_GEMINI_API_KEY", "GEMINI_API_KEY", "API_KEY", "GOOGLE_API_KEY")) {
      val envVal = cleanUsableKey(System.getenv(envName))
      if (envVal.isNotEmpty()) return envVal
    }
    return ""
  }

  fun hasConfiguredApiKey(): Boolean {
    return resolveApiKey().isNotEmpty()
  }

  private fun errorJson(
    message: String,
    offline: Boolean = false,
    errorCode: String = if (offline) "OFFLINE" else "AI_ERROR",
  ): String {
    return JSONObject()
      .apply {
        put("ok", false)
        put("offline", offline)
        put("errorCode", errorCode)
        put("error", message)
      }
      .toString()
  }

  fun generateStrategySheet(context: Context, payloadJson: String): String {
    if (!isNetworkOnline(context)) {
      return errorJson(
        "Offline — Connect Internet to Activate AI Strategy Auditor",
        offline = true,
      )
    }
    if (!hasConfiguredApiKey()) {
      return errorJson(
        "Gemini API key is not configured yet. Please check GEMINI_API_KEY or VITE_GEMINI_API_KEY in AI Studio Secrets and rebuild the app.",
        offline = false,
        errorCode = "NO_API_KEY",
      )
    }

    return try {
      val input = JSONObject(payloadJson)
      val strategyText = input.optString("strategyText", "").trim()
      val sheetNameHint = input.optString("sheetNameHint", "").trim()
      val rawImgB64 = input.optString("imageBase64", "").trim()
      val imageMime = input.optString("imageMimeType", "image/jpeg").ifBlank { "image/jpeg" }

      if (strategyText.isEmpty() && rawImgB64.isEmpty()) {
        return errorJson("Provide strategy notes or upload a strategy screenshot/photo first.")
      }

      val cleanImgB64 =
        if (rawImgB64.contains(",")) rawImgB64.substringAfter(",") else rawImgB64

      val promptText =
        buildString {
          appendLine(
            "You are an institutional quantitative trading risk manager for fxFine (primarily XAUUSD & FX backtesting)."
          )
          appendLine(
            "Analyze the trader's written strategy rules and/or attached strategy image (notes, handwritten playbook, annotated chart rules, or Notion/Doc rules)."
          )
          appendLine(
            "Support English, Hinglish, or bullet-point shorthand accurately. Produce a crystal-clear, structured, enforceable Strategy Rulebook Sheet in JSON matching the exact schema."
          )
          appendLine()
          appendLine("CRITICAL REQUIREMENTS:")
          appendLine(
            "1. Organize rules cleanly into all 6 categories: biasRules, confirmationChecklist, entryRules, riskRules, dailyLimitRules, invalidationRules."
          )
          appendLine(
            "2. In confirmationChecklist, provide ordered step-by-step confirmations required BEFORE pressing Buy/Sell."
          )
          appendLine(
            "3. For maxDailyTrades: enforce 2 trades per trading day by default (maxDailyTrades = 2). ONLY set maxDailyTrades = 1 if the trader's strategy explicitly states max 1 trade per day. Even if unspecified or looser, keep maxDailyTrades <= 2 and include an explicit rule in dailyLimitRules capping trades per trading day."
          )
          appendLine(
            "4. Set requireStopLoss = true unless the strategy explicitly rejects stop losses. Extract minRiskReward as a number (default 2.0 if unspecified)."
          )
          appendLine(
            "5. Keep each rule concise, measurable, and actionable so an automated trade compliance auditor can score FOLLOWED / SKIPPED / VIOLATED objectively."
          )
          if (sheetNameHint.isNotEmpty()) {
            appendLine("Suggested Strategy Name: $sheetNameHint")
          }
          if (strategyText.isNotEmpty()) {
            appendLine()
            appendLine("=== TRADER STRATEGY INPUT ===")
            appendLine(strategyText)
          } else {
            appendLine()
            appendLine("Read all text, arrows, annotations, and checklist items visible in the attached image thoroughly.")
          }
        }

      val parts = JSONArray()
      parts.put(JSONObject().put("text", promptText))
      if (cleanImgB64.isNotEmpty()) {
        parts.put(
          JSONObject()
            .put(
              "inline_data",
              JSONObject().put("mime_type", imageMime).put("data", cleanImgB64),
            )
        )
      }

      val ruleItemSchema =
        JSONObject()
          .put("type", "OBJECT")
          .put(
            "properties",
            JSONObject()
              .put("id", JSONObject().put("type", "STRING"))
              .put("text", JSONObject().put("type", "STRING"))
              .put("required", JSONObject().put("type", "BOOLEAN")),
          )
          .put("required", JSONArray().put("id").put("text").put("required"))

      val ruleArraySchema = JSONObject().put("type", "ARRAY").put("items", ruleItemSchema)

      val responseSchema =
        JSONObject()
          .put("type", "OBJECT")
          .put(
            "properties",
            JSONObject()
              .put("name", JSONObject().put("type", "STRING"))
              .put("summary", JSONObject().put("type", "STRING"))
              .put(
                "preferredBias",
                JSONObject()
                  .put("type", "STRING")
                  .put("enum", JSONArray().put("LONG").put("SHORT").put("BOTH")),
              )
              .put("minRiskReward", JSONObject().put("type", "NUMBER"))
              .put("requireStopLoss", JSONObject().put("type", "BOOLEAN"))
              .put("maxDailyTrades", JSONObject().put("type", "INTEGER"))
              .put("biasRules", ruleArraySchema)
              .put("confirmationChecklist", ruleArraySchema)
              .put("entryRules", ruleArraySchema)
              .put("riskRules", ruleArraySchema)
              .put("dailyLimitRules", ruleArraySchema)
              .put("invalidationRules", ruleArraySchema),
          )
          .put(
            "required",
            JSONArray()
              .put("name")
              .put("summary")
              .put("preferredBias")
              .put("minRiskReward")
              .put("requireStopLoss")
              .put("maxDailyTrades")
              .put("biasRules")
              .put("confirmationChecklist")
              .put("entryRules")
              .put("riskRules")
              .put("dailyLimitRules")
              .put("invalidationRules"),
          )

      val rawText = callGeminiWithFallback(parts, responseSchema, temperature = 0.2)
      val sheetObj = JSONObject(rawText)

      // Enforce default <= 2 trades/day cap safety invariant
      val rawMaxDaily = sheetObj.optInt("maxDailyTrades", 2)
      sheetObj.put("maxDailyTrades", rawMaxDaily.coerceIn(1, 2))

      JSONObject().put("ok", true).put("sheet", sheetObj).toString()
    } catch (e: UnknownHostException) {
      errorJson("Offline — Connect Internet to Activate AI Strategy Auditor", offline = true)
    } catch (e: ConnectException) {
      errorJson("Offline — Connect Internet to Activate AI Strategy Auditor", offline = true)
    } catch (e: SocketTimeoutException) {
      errorJson("AI request timed out. Please retry while connected to the internet.")
    } catch (e: Exception) {
      errorJson(e.message ?: "Strategy AI analysis failed.")
    }
  }

  fun auditTrade(context: Context, payloadJson: String): String {
    if (!isNetworkOnline(context)) {
      return errorJson(
        "Offline — Connect Internet to Activate AI Strategy Auditor",
        offline = true,
      )
    }
    if (!hasConfiguredApiKey()) {
      return errorJson(
        "Gemini API key is not configured yet. Please check GEMINI_API_KEY or VITE_GEMINI_API_KEY in AI Studio Secrets and rebuild the app.",
        offline = false,
        errorCode = "NO_API_KEY",
      )
    }

    return try {
      val input = JSONObject(payloadJson)
      val sheet = input.optJSONObject("sheet") ?: JSONObject()
      val trade = input.optJSONObject("trade") ?: JSONObject()
      val market = input.optJSONObject("marketContext") ?: JSONObject()
      val eventType = input.optString("event", "OPEN")

      val dailyTradeNum = trade.optInt("dailyTradeNumber", 1)
      val maxDaily = sheet.optInt("maxDailyTrades", 2).coerceIn(1, 2)

      val promptText =
        buildString {
          appendLine(
            "You are a strict, calm, high-precision Institutional Trading Discipline Auditor running silently in the background."
          )
          appendLine(
            "Evaluate this executed trade ($eventType) strictly against the trader's active Strategy Rulebook Sheet and captured market price-structure context."
          )
          appendLine()
          appendLine("MANDATORY AUDIT CHECKS:")
          appendLine(
            "1. Daily Overtrading Cap: Compare dailyTradeNumber ($dailyTradeNum) against maxDailyTrades ($maxDaily). If dailyTradeNumber > maxDailyTrades, set overtradingBreach = true and mark violation clearly (e.g., 'Rule Break: Trade $dailyTradeNum/$maxDaily — exceeds $maxDaily trades/day limit')."
          )
          appendLine(
            "2. Opposite-to-Strategy Direction Check: Check trade side ('long'/'short') vs Strategy preferredBias, biasRules, and recent trend/EMA structure. If trade direction conflicts with strategy bias or trend rules (e.g., BUY in a SHORT-only strategy or fighting clear opposite bias rule), set oppositeDirection = true."
          )
          appendLine(
            "3. Skipped / Missed Confirmation Steps: Inspect recent candle structure (swing sweep, displacement, close vs EMA20/50, wick rejection, session timing) and evaluate whether mandatory confirmationChecklist and entryRules appear present or skipped. If confirmations look missing/premature/chased without structure confirmation, set missedConfirmation = true."
          )
          appendLine(
            "4. Risk / SL / TP Discipline: Check whether Stop Loss is missing when requireStopLoss is true, or whether Risk-to-Reward ratio violates minRiskReward. Set riskSlBreach = true if breached."
          )
          appendLine(
            "5. Step-by-Step Verdict: Evaluate the strategy's key rules into ruleChecks array where each entry has status 'FOLLOWED', 'SKIPPED', or 'VIOLATED'."
          )
          appendLine(
            "6. Overall status: 'RULE VIOLATION' if overtradingBreach || oppositeDirection || riskSlBreach || any VIOLATED rule; 'STEP SKIPPED' if missedConfirmation or any SKIPPED rule without hard violation; otherwise 'CLEAN EXECUTION'."
          )
          appendLine()
          appendLine("=== ACTIVE STRATEGY SHEET ===")
          appendLine(sheet.toString())
          appendLine()
          appendLine("=== EXECUTED TRADE CONTEXT ===")
          appendLine(trade.toString())
          appendLine()
          appendLine("=== MARKET STRUCTURE CONTEXT ===")
          appendLine(market.toString())
        }

      val parts = JSONArray().put(JSONObject().put("text", promptText))

      val checkSchema =
        JSONObject()
          .put("type", "OBJECT")
          .put(
            "properties",
            JSONObject()
              .put("category", JSONObject().put("type", "STRING"))
              .put("ruleText", JSONObject().put("type", "STRING"))
              .put(
                "status",
                JSONObject()
                  .put("type", "STRING")
                  .put("enum", JSONArray().put("FOLLOWED").put("SKIPPED").put("VIOLATED")),
              )
              .put("reason", JSONObject().put("type", "STRING")),
          )
          .put(
            "required",
            JSONArray().put("category").put("ruleText").put("status").put("reason"),
          )

      val responseSchema =
        JSONObject()
          .put("type", "OBJECT")
          .put(
            "properties",
            JSONObject()
              .put(
                "status",
                JSONObject()
                  .put("type", "STRING")
                  .put(
                    "enum",
                    JSONArray().put("CLEAN EXECUTION").put("STEP SKIPPED").put("RULE VIOLATION"),
                  ),
              )
              .put("tradeScore", JSONObject().put("type", "INTEGER"))
              .put("summaryHeadline", JSONObject().put("type", "STRING"))
              .put("diagnosis", JSONObject().put("type", "STRING"))
              .put("missedConfirmation", JSONObject().put("type", "BOOLEAN"))
              .put("oppositeDirection", JSONObject().put("type", "BOOLEAN"))
              .put("overtradingBreach", JSONObject().put("type", "BOOLEAN"))
              .put("riskSlBreach", JSONObject().put("type", "BOOLEAN"))
              .put("ruleChecks", JSONObject().put("type", "ARRAY").put("items", checkSchema)),
          )
          .put(
            "required",
            JSONArray()
              .put("status")
              .put("tradeScore")
              .put("summaryHeadline")
              .put("diagnosis")
              .put("missedConfirmation")
              .put("oppositeDirection")
              .put("overtradingBreach")
              .put("riskSlBreach")
              .put("ruleChecks"),
          )

      val rawText = callGeminiWithFallback(parts, responseSchema, temperature = 0.15)
      val auditObj = JSONObject(rawText)

      // Deterministic invariant safeguard for > maxDailyTrades overtrading
      if (dailyTradeNum > maxDaily) {
        auditObj.put("overtradingBreach", true)
        auditObj.put("status", "RULE VIOLATION")
      }

      JSONObject().put("ok", true).put("audit", auditObj).toString()
    } catch (e: UnknownHostException) {
      errorJson("Offline — Connect Internet to Activate AI Strategy Auditor", offline = true)
    } catch (e: ConnectException) {
      errorJson("Offline — Connect Internet to Activate AI Strategy Auditor", offline = true)
    } catch (e: SocketTimeoutException) {
      errorJson("Background trade audit timed out. Retry when connection stabilizes.")
    } catch (e: Exception) {
      errorJson(e.message ?: "Background AI trade audit failed.")
    }
  }

  private fun callGeminiWithFallback(
    parts: JSONArray,
    responseSchema: JSONObject,
    temperature: Double,
  ): String {
    var lastError: Exception? = null
    for (model in MODEL_CANDIDATES) {
      try {
        return invokeGeminiRest(model, parts, responseSchema, temperature)
      } catch (e: HttpModelFallbackException) {
        lastError = e
      }
    }
    throw lastError ?: IllegalStateException("No available Gemini model responded.")
  }

  private class HttpModelFallbackException(message: String) : Exception(message)

  private fun invokeGeminiRest(
    modelName: String,
    parts: JSONArray,
    responseSchema: JSONObject,
    temperature: Double,
  ): String {
    val apiKey = resolveApiKey()
    val endpoint =
      "https://generativelanguage.googleapis.com/v1beta/models/$modelName:generateContent"
    val conn = (URL(endpoint).openConnection() as HttpURLConnection)
    try {
      conn.requestMethod = "POST"
      conn.connectTimeout = 15_000
      conn.readTimeout = 50_000
      conn.doInput = true
      conn.doOutput = true
      conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8")
      conn.setRequestProperty("x-goog-api-key", apiKey)

      val body =
        JSONObject()
          .put("contents", JSONArray().put(JSONObject().put("role", "user").put("parts", parts)))
          .put(
            "generationConfig",
            JSONObject()
              .put("temperature", temperature)
              .put("responseMimeType", "application/json")
              .put("responseSchema", responseSchema),
          )

      OutputStreamWriter(conn.outputStream, StandardCharsets.UTF_8).use { writer ->
        writer.write(body.toString())
        writer.flush()
      }

      val status = conn.responseCode
      val stream = if (status in 200..299) conn.inputStream else conn.errorStream
      val responseStr =
        if (stream != null) {
          BufferedReader(InputStreamReader(stream, StandardCharsets.UTF_8)).use { it.readText() }
        } else {
          ""
        }

      if (status !in 200..299) {
        val errMsg =
          try {
            JSONObject(responseStr).optJSONObject("error")?.optString("message").orEmpty()
          } catch (_: Exception) {
            ""
          }
        if (status == 404 || status == 503) {
          throw HttpModelFallbackException(errMsg.ifBlank { "HTTP $status on $modelName" })
        }
        throw IllegalStateException(errMsg.ifBlank { "Gemini API error (HTTP $status)" })
      }

      val root = JSONObject(responseStr)
      val candidates = root.optJSONArray("candidates")
      val first = candidates?.optJSONObject(0)
      val content = first?.optJSONObject("content")
      val resParts = content?.optJSONArray("parts")
      val text = resParts?.optJSONObject(0)?.optString("text", "").orEmpty().trim()
      if (text.isEmpty()) {
        throw IllegalStateException("AI returned an empty response.")
      }
      return text
    } finally {
      conn.disconnect()
    }
  }
}
