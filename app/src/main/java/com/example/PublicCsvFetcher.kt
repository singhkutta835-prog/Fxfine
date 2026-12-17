package com.example

import java.io.ByteArrayOutputStream
import java.io.IOException
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit
import okhttp3.ConnectionSpec
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request

/**
 * Fetches publicly hosted CSV text over HTTPS with strict host/IP, redirect,
 * content-type, and byte-size safeguards. Never sends app auth credentials.
 */
class PublicCsvFetcher(
  private val baseDns: Dns = Dns.SYSTEM,
  private val maxBytes: Int = MAX_CSV_BYTES,
  private val maxRedirects: Int = MAX_REDIRECTS,
) {
  data class FetchResult(
    val status: Int,
    val body: String,
    val error: String,
  )

  private val safeDns = object : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
      val resolved = baseDns.lookup(hostname)
      if (resolved.isEmpty()) {
        throw IOException("Unable to resolve host \"$hostname\"")
      }
      for (addr in resolved) {
        if (!isPublicIpAddress(addr)) {
          throw SecurityException("Blocked non-public address for host \"$hostname\"")
        }
      }
      return resolved
    }
  }

  private val client: OkHttpClient =
    OkHttpClient.Builder()
      .dns(safeDns)
      .connectionSpecs(listOf(ConnectionSpec.MODERN_TLS))
      .connectTimeout(12, TimeUnit.SECONDS)
      .readTimeout(18, TimeUnit.SECONDS)
      .callTimeout(25, TimeUnit.SECONDS)
      .followRedirects(false)
      .followSslRedirects(false)
      .build()

  fun fetchAsync(rawUrl: String, onComplete: (FetchResult) -> Unit) {
    client.dispatcher.executorService.execute {
      val result =
        try {
          fetchBlocking(rawUrl)
        } catch (e: Exception) {
          FetchResult(0, "", e.message?.trim().orEmpty().ifBlank { "Unable to fetch remote CSV." })
        }
      onComplete(result)
    }
  }

  fun fetchBlocking(rawUrl: String): FetchResult {
    var currentUrl = validatePublicHttpsUrl(rawUrl)
    var hops = 0
    while (true) {
      val request =
        Request.Builder()
          .url(currentUrl)
          .get()
          .header("Accept", "text/csv, text/plain;q=0.9, */*;q=0.1")
          .build()

      client.newCall(request).execute().use { response ->
        val code = response.code
        if (code in REDIRECT_CODES) {
          if (hops >= maxRedirects) {
            return FetchResult(code, "", "Too many redirects while fetching CSV.")
          }
          val location = response.header("Location")?.trim().orEmpty()
          if (location.isEmpty()) {
            return FetchResult(code, "", "Redirect response missing Location header.")
          }
          val resolved = currentUrl.resolve(location)
            ?: throw SecurityException("Blocked invalid redirect URL.")
          currentUrl = validatePublicHttpsUrl(resolved.toString())
          hops++
          return@use
        }

        if (code !in 200..299) {
          return FetchResult(code, "", "Remote server returned HTTP $code for ${currentUrl.host}.")
        }

        val contentType = response.header("Content-Type")?.lowercase()?.trim().orEmpty()
        if (isDisallowedContentType(contentType)) {
          val shortType = contentType.substringBefore(';').ifBlank { "non-CSV" }
          return FetchResult(
            code,
            "",
            "Link returned $shortType instead of a direct CSV file. Open it manually to download the CSV.",
          )
        }

        val declaredLen = response.body?.contentLength() ?: -1L
        if (declaredLen > maxBytes.toLong()) {
          return FetchResult(
            code,
            "",
            "Remote CSV exceeds the ${maxBytes / (1024 * 1024)} MB auto-load limit. Download and upload it manually.",
          )
        }

        val stream = response.body?.byteStream()
          ?: return FetchResult(code, "", "Remote CSV response was empty.")

        val out = ByteArrayOutputStream()
        val buf = ByteArray(16 * 1024)
        var total = 0
        while (true) {
          val read = stream.read(buf)
          if (read <= 0) break
          total += read
          if (total > maxBytes) {
            return FetchResult(
              code,
              "",
              "Remote CSV exceeds the ${maxBytes / (1024 * 1024)} MB auto-load limit. Download and upload it manually.",
            )
          }
          out.write(buf, 0, read)
        }

        val bytes = out.toByteArray()
        if (bytes.isEmpty()) {
          return FetchResult(code, "", "Remote CSV file was empty.")
        }
        if (bytes.size >= 4 && bytes[0] == 0x50.toByte() && bytes[1] == 0x4B.toByte() && bytes[2] == 0x03.toByte() && bytes[3] == 0x04.toByte()) {
          return FetchResult(
            code,
            "",
            "Link returned a ZIP archive. Download it from your browser and use Upload CSV / ZIP.",
          )
        }

        val text = String(bytes, StandardCharsets.UTF_8)
        val head = text.trimStart().take(128).lowercase()
        if (head.startsWith("<!doctype") || head.startsWith("<html") || head.startsWith("<head") || head.startsWith("<body")) {
          return FetchResult(
            code,
            "",
            "Link returned a webpage instead of a raw CSV file. Download the CSV manually and upload it.",
          )
        }
        return FetchResult(code, text, "")
      }
    }
  }

  fun shutdown() {
    client.dispatcher.cancelAll()
    client.dispatcher.executorService.shutdown()
    client.connectionPool.evictAll()
  }

  companion object {
    const val MAX_CSV_BYTES = 8 * 1024 * 1024
    const val MAX_REDIRECTS = 3
    private val REDIRECT_CODES = setOf(301, 302, 303, 307, 308)
    private val BLOCKED_HOST_SUFFIXES = listOf(".localhost", ".local", ".internal", ".lan", ".home", ".arpa")

    fun validatePublicHttpsUrl(rawUrl: String): HttpUrl {
      val trimmed = rawUrl.trim()
      val parsed = trimmed.toHttpUrlOrNull()
        ?: throw SecurityException("Invalid CSV URL.")
      if (parsed.scheme != "https") {
        throw SecurityException("Only secure HTTPS CSV links are allowed.")
      }
      if (parsed.port != 443) {
        throw SecurityException("Only standard HTTPS port 443 is allowed.")
      }
      if (parsed.username.isNotEmpty() || parsed.password.isNotEmpty()) {
        throw SecurityException("URLs with embedded credentials are not allowed.")
      }
      val host = parsed.host.lowercase().trimEnd('.')
      if (host.isBlank() || host == "localhost" || BLOCKED_HOST_SUFFIXES.any { host.endsWith(it) }) {
        throw SecurityException("Blocked disallowed CSV host.")
      }
      if (isIpLiteral(host)) {
        throw SecurityException("Direct IP address CSV URLs are not allowed.")
      }
      return parsed
    }

    fun isIpLiteral(host: String): Boolean {
      val h = host.trim().removePrefix("[").removeSuffix("]")
      if (h.isEmpty()) return false
      if (h.contains(':')) return true
      return Regex("^\\d{1,3}(\\.\\d{1,3}){3}$").matches(h)
    }

    fun isDisallowedContentType(contentType: String): Boolean {
      if (contentType.isBlank()) return false
      val mime = contentType.substringBefore(';').trim().lowercase()
      return mime == "text/html" ||
        mime == "application/xhtml+xml" ||
        mime == "application/pdf" ||
        mime == "application/zip" ||
        mime == "application/x-zip-compressed" ||
        mime.startsWith("image/") ||
        mime.startsWith("video/") ||
        mime.startsWith("audio/")
    }

    fun isPublicIpAddress(addr: InetAddress): Boolean {
      if (
        addr.isAnyLocalAddress ||
          addr.isLoopbackAddress ||
          addr.isLinkLocalAddress ||
          addr.isSiteLocalAddress ||
          addr.isMulticastAddress
      ) {
        return false
      }
      return when (addr) {
        is Inet4Address -> isPublicIpv4Bytes(addr.address)
        is Inet6Address -> {
          val b = addr.address
          if (b.size != 16) return false
          // IPv4-mapped IPv6 ::ffff:a.b.c.d
          val isV4Mapped = (0..9).all { b[it] == 0.toByte() } &&
            b[10] == 0xFF.toByte() && b[11] == 0xFF.toByte()
          if (isV4Mapped) {
            return isPublicIpv4Bytes(byteArrayOf(b[12], b[13], b[14], b[15]))
          }
          val first = b[0].toInt() and 0xFF
          val second = b[1].toInt() and 0xFF
          // Unique local fc00::/7, link-local fe80::/10, multicast ff00::/8
          if ((first and 0xFE) == 0xFC) return false
          if (first == 0xFE && (second and 0xC0) == 0x80) return false
          if (first == 0xFF) return false
          // Documentation 2001:db8::/32
          if (first == 0x20 && second == 0x01 && (b[2].toInt() and 0xFF) == 0x0D && (b[3].toInt() and 0xFF) == 0xB8) {
            return false
          }
          true
        }
        else -> false
      }
    }

    private fun isPublicIpv4Bytes(b: ByteArray): Boolean {
      if (b.size != 4) return false
      val o0 = b[0].toInt() and 0xFF
      val o1 = b[1].toInt() and 0xFF
      val o2 = b[2].toInt() and 0xFF
      if (o0 == 0) return false // 0.0.0.0/8
      if (o0 == 10) return false // 10.0.0.0/8
      if (o0 == 100 && o1 in 64..127) return false // 100.64.0.0/10 CGNAT
      if (o0 == 127) return false // 127.0.0.0/8 loopback
      if (o0 == 169 && o1 == 254) return false // 169.254.0.0/16 link-local / metadata
      if (o0 == 172 && o1 in 16..31) return false // 172.16.0.0/12
      if (o0 == 192 && o1 == 0 && (o2 == 0 || o2 == 2)) return false // IETF / TEST-NET-1
      if (o0 == 192 && o1 == 168) return false // 192.168.0.0/16
      if (o0 == 198 && (o1 == 18 || o1 == 19)) return false // benchmark
      if (o0 == 198 && o1 == 51 && o2 == 100) return false // TEST-NET-2
      if (o0 == 203 && o1 == 0 && o2 == 113) return false // TEST-NET-3
      if (o0 >= 224) return false // multicast + reserved
      return true
    }
  }
}
