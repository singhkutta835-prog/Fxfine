package com.example

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.UnknownHostException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import okhttp3.ConnectionSpec
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject

internal data class DohLookupResult(
  val addresses: List<InetAddress>,
  val minTtlSeconds: Long,
  val nxDomain: Boolean,
  val error: String?,
)

/**
 * Resilient OkHttp [Dns] for the pinned Supabase host.
 *
 * Resolution order:
 * 1. Short-TTL in-memory cache (evicted on connection/TLS failure).
 * 2. System DNS + active Android network DNS (filtering out loopback/private/sinkhole IPs).
 * 3. Direct-IP DNS-over-HTTPS (Cloudflare 1.1.1.1 / 1.0.0.1 and Google 8.8.8.8 / 8.8.4.4)
 *    using full TLS verification against the resolver IP certificates.
 *
 * OkHttp still uses the original hostname for HTTP Host, TLS SNI, and X.509 verification.
 */
internal class SupabaseDnsResolver(
  private val appContext: Context,
  private val targetHost: String,
) : Dns {

  private data class CachedEntry(
    val addresses: List<InetAddress>,
    val expiresAtMs: Long,
    val fromSystemDns: Boolean,
  )

  private val cache = ConcurrentHashMap<String, CachedEntry>()
  @Volatile private var bypassSystemDnsUntilMs: Long = 0L

  private val dohClientLock = Any()
  @Volatile private var dohClientInstance: OkHttpClient? = null
  @Volatile private var isShutdown: Boolean = false

  private fun getDohClient(): OkHttpClient {
    if (isShutdown) throw UnknownHostException("DNS resolver shut down")
    return dohClientInstance ?: synchronized(dohClientLock) {
      if (isShutdown) throw UnknownHostException("DNS resolver shut down")
      dohClientInstance ?: OkHttpClient.Builder()
        .dns(
          object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
              val literal = parseLiteralIp(hostname)
              if (literal != null) {
                return listOf(InetAddress.getByAddress(hostname, literal))
              }
              throw UnknownHostException("Direct-IP DoH bootstrap only: $hostname")
            }
          }
        )
        .connectionSpecs(listOf(ConnectionSpec.MODERN_TLS))
        .connectTimeout(2500, TimeUnit.MILLISECONDS)
        .readTimeout(2500, TimeUnit.MILLISECONDS)
        .callTimeout(3500, TimeUnit.MILLISECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()
        .also { dohClientInstance = it }
    }
  }

  override fun lookup(hostname: String): List<InetAddress> {
    val cleanHost = hostname.trim().lowercase()
    if (cleanHost != targetHost.lowercase()) {
      return Dns.SYSTEM.lookup(hostname)
    }

    val now = System.currentTimeMillis()
    val cached = cache[cleanHost]
    if (cached != null && now < cached.expiresAtMs && cached.addresses.isNotEmpty()) {
      if (!cached.fromSystemDns || now >= bypassSystemDnsUntilMs) {
        return cached.addresses
      }
    }

    val errors = mutableListOf<String>()

    // 1. Try system DNS and active network DNS unless temporarily bypassed after a connection/TLS failure.
    if (now >= bypassSystemDnsUntilMs) {
      val sysAddrs = resolveViaSystem(cleanHost, errors)
      if (sysAddrs.isNotEmpty()) {
        cache[cleanHost] = CachedEntry(sysAddrs, now + SYSTEM_CACHE_TTL_MS, fromSystemDns = true)
        return sysAddrs
      }
    }

    val initialNetState = describeNetworkState()
    if (initialNetState == "offline") {
      throw UnknownHostException(
        "Unable to resolve host \"$cleanHost\": No active internet connection. Enable Wi-Fi or mobile data and retry."
      )
    }

    // 2. Fallback to direct-IP DNS-over-HTTPS (bypasses ISP/emulator UDP-53 DNS failures or sinkholes).
    val unreachableLabels = mutableSetOf<String>()
    var nxDomainCount = 0
    for (recordType in listOf("A", "AAAA")) {
      for (endpoint in DOH_ENDPOINTS) {
        if (isShutdown || Thread.currentThread().isInterrupted) break
        if (endpoint.label in unreachableLabels) continue
        val result = queryDoh(endpoint, cleanHost, recordType)
        if (result.addresses.isNotEmpty()) {
          val ttlMs = result.minTtlSeconds.coerceIn(30L, 300L) * 1000L
          val ordered = sortIpv4First(result.addresses)
          cache[cleanHost] = CachedEntry(ordered, now + ttlMs, fromSystemDns = false)
          return ordered
        }
        if (result.nxDomain) {
          nxDomainCount++
          if (nxDomainCount >= 2) {
            throw UnknownHostException(
              "Unable to resolve host \"$cleanHost\": DNS NXDOMAIN (project may be paused, deleted, or the Supabase URL may be incorrect)"
            )
          }
        } else if (!result.error.isNullOrBlank()) {
          val err = result.error
          val serverResponded =
            err.startsWith("RCODE ") || err.startsWith("HTTP ") || err == "invalid JSON"
          if (!serverResponded) {
            unreachableLabels.add(endpoint.label)
          }
          errors.add("${endpoint.label}: $err")
        }
      }
      if (nxDomainCount > 0) {
        throw UnknownHostException(
          "Unable to resolve host \"$cleanHost\": DNS NXDOMAIN (project may be paused, deleted, or the Supabase URL may be incorrect)"
        )
      }
      if (
        isShutdown ||
          Thread.currentThread().isInterrupted ||
          unreachableLabels.size >= DOH_ENDPOINTS.size
      ) {
        break
      }
    }

    val netState = describeNetworkState()
    if (netState == "offline") {
      throw UnknownHostException(
        "Unable to resolve host \"$cleanHost\": No active internet connection. Enable Wi-Fi or mobile data and retry."
      )
    }
    val detail = errors.distinct().take(3).joinToString("; ").ifBlank { "No address associated with hostname" }
    throw UnknownHostException(
      "Unable to resolve host \"$cleanHost\" (network=$netState; $detail)"
    )
  }

  fun onConnectionFailure(hostname: String, preferDohForSubsequent: Boolean) {
    val cleanHost = hostname.trim().lowercase()
    val prev = cache.remove(cleanHost)
    if (preferDohForSubsequent && (prev == null || prev.fromSystemDns)) {
      bypassSystemDnsUntilMs = System.currentTimeMillis() + SYSTEM_BYPASS_MS
    }
  }

  fun shutdown() {
    isShutdown = true
    cache.clear()
    val client = synchronized(dohClientLock) {
      val existing = dohClientInstance
      dohClientInstance = null
      existing
    }
    if (client != null) {
      try {
        client.dispatcher.cancelAll()
        client.dispatcher.executorService.shutdown()
        client.connectionPool.evictAll()
      } catch (_: Exception) {
      }
    }
  }

  private fun resolveViaSystem(hostname: String, errors: MutableList<String>): List<InetAddress> {
    try {
      val filtered = filterPublicAddresses(Dns.SYSTEM.lookup(hostname))
      if (filtered.isNotEmpty()) return sortIpv4First(filtered)
      errors.add("system DNS returned no public IP")
    } catch (e: Exception) {
      errors.add("system DNS: ${e.message ?: e.javaClass.simpleName}")
    }

    try {
      val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
      val activeNet = cm?.activeNetwork
      if (activeNet != null) {
        val filtered = filterPublicAddresses(activeNet.getAllByName(hostname).toList())
        if (filtered.isNotEmpty()) return sortIpv4First(filtered)
      }
    } catch (e: Exception) {
      errors.add("activeNetwork DNS: ${e.message ?: e.javaClass.simpleName}")
    }
    return emptyList()
  }

  private fun queryDoh(endpoint: DohEndpoint, hostname: String, recordType: String): DohLookupResult {
    return try {
      val url = endpoint.baseUrl.toHttpUrl().newBuilder()
        .addQueryParameter("name", hostname)
        .addQueryParameter("type", recordType)
        .build()
      val request = Request.Builder()
        .url(url)
        .header("Accept", "application/dns-json")
        .get()
        .build()
      getDohClient().newCall(request).execute().use { resp ->
        val body = resp.body?.string().orEmpty()
        if (!resp.isSuccessful) {
          DohLookupResult(emptyList(), 60L, nxDomain = false, error = "HTTP ${resp.code}")
        } else {
          parseDohJson(hostname, body)
        }
      }
    } catch (e: Exception) {
      DohLookupResult(emptyList(), 60L, nxDomain = false, error = e.javaClass.simpleName)
    }
  }

  private fun describeNetworkState(): String {
    return try {
      val cm = appContext.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        ?: return "unknown"
      val net = cm.activeNetwork ?: return "offline"
      val caps = cm.getNetworkCapabilities(net) ?: return "offline"
      if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) return "offline"
      val transports = mutableListOf<String>()
      if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) transports.add("wifi")
      if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) transports.add("cellular")
      if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) transports.add("ethernet")
      if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) transports.add("vpn")
      transports.joinToString("+").ifBlank { "online" }
    } catch (_: Exception) {
      "unknown"
    }
  }

  private data class DohEndpoint(val label: String, val baseUrl: String)

  companion object {
    private const val SYSTEM_CACHE_TTL_MS = 60_000L
    private const val SYSTEM_BYPASS_MS = 5 * 60_000L
    private const val DNS_RCODE_OK = 0
    private const val DNS_RCODE_NXDOMAIN = 3
    private const val DNS_TYPE_A = 1
    private const val DNS_TYPE_AAAA = 28

    private val DOH_ENDPOINTS = listOf(
      DohEndpoint("Cloudflare-1.1.1.1", "https://1.1.1.1/dns-query"),
      DohEndpoint("Google-8.8.8.8", "https://8.8.8.8/resolve"),
      DohEndpoint("Cloudflare-1.0.0.1", "https://1.0.0.1/dns-query"),
      DohEndpoint("Google-8.8.4.4", "https://8.8.4.4/resolve"),
    )

    internal fun parseDohJson(hostname: String, rawJson: String): DohLookupResult {
      return try {
        val obj = JSONObject(rawJson)
        val status = obj.optInt("Status", -1)
        if (status == DNS_RCODE_NXDOMAIN) {
          return DohLookupResult(emptyList(), 30L, nxDomain = true, error = "NXDOMAIN")
        }
        if (status != DNS_RCODE_OK) {
          return DohLookupResult(emptyList(), 30L, nxDomain = false, error = "RCODE $status")
        }
        val answers = obj.optJSONArray("Answer")
          ?: return DohLookupResult(emptyList(), 30L, nxDomain = false, error = null)
        val addrs = mutableListOf<InetAddress>()
        var minTtl = 300L
        for (i in 0 until answers.length()) {
          val ans = answers.optJSONObject(i) ?: continue
          val type = ans.optInt("type", -1)
          if (type != DNS_TYPE_A && type != DNS_TYPE_AAAA) continue
          val data = ans.optString("data", "").trim()
          val bytes = parseLiteralIp(data) ?: continue
          if ((type == DNS_TYPE_A && bytes.size != 4) || (type == DNS_TYPE_AAAA && bytes.size != 16)) {
            continue
          }
          val addr = InetAddress.getByAddress(hostname, bytes)
          if (isPublicRoutableAddress(addr)) {
            addrs.add(addr)
            val ttl = ans.optLong("TTL", 60L)
            if (ttl in 1L until minTtl) minTtl = ttl
          }
        }
        DohLookupResult(addrs, minTtl, nxDomain = false, error = null)
      } catch (e: Exception) {
        DohLookupResult(emptyList(), 30L, nxDomain = false, error = "invalid JSON")
      }
    }

    internal fun filterPublicAddresses(addresses: List<InetAddress>): List<InetAddress> {
      return addresses.filter { isPublicRoutableAddress(it) }
    }

    internal fun sortIpv4First(addresses: List<InetAddress>): List<InetAddress> {
      return addresses.sortedBy { if (it is Inet4Address) 0 else 1 }
    }

    internal fun isPublicRoutableAddress(addr: InetAddress): Boolean {
      if (
        addr.isAnyLocalAddress ||
          addr.isLoopbackAddress ||
          addr.isLinkLocalAddress ||
          addr.isSiteLocalAddress ||
          addr.isMulticastAddress
      ) {
        return false
      }
      val b = addr.address
      if (addr is Inet4Address && b.size == 4) {
        val b0 = b[0].toInt() and 0xFF
        val b1 = b[1].toInt() and 0xFF
        val b2 = b[2].toInt() and 0xFF
        if (b0 == 0 || b0 == 10 || b0 == 127) return false
        if (b0 == 100 && (b1 and 0xC0) == 64) return false // CGNAT 100.64.0.0/10
        if (b0 == 169 && b1 == 254) return false
        if (b0 == 172 && b1 in 16..31) return false
        if (b0 == 192 && b1 == 0 && (b2 == 0 || b2 == 2)) return false
        if (b0 == 192 && b1 == 168) return false
        if (b0 == 198 && (b1 == 18 || b1 == 19)) return false
        if (b0 == 198 && b1 == 51 && b2 == 100) return false
        if (b0 == 203 && b1 == 0 && b2 == 113) return false
        if (b0 >= 224) return false // multicast & reserved
        return true
      }
      if (addr is Inet6Address && b.size == 16) {
        val b0 = b[0].toInt() and 0xFF
        val b1 = b[1].toInt() and 0xFF
        val b2 = b[2].toInt() and 0xFF
        val b3 = b[3].toInt() and 0xFF
        if ((b0 and 0xFE) == 0xFC) return false // ULA fc00::/7
        if (b0 == 0x20 && b1 == 0x01 && b2 == 0x0D && b3 == 0xB8) return false // docs 2001:db8::/32
        return true
      }
      return false
    }

    internal fun parseLiteralIp(raw: String): ByteArray? {
      val s = raw.trim().removePrefix("[").removeSuffix("]")
      if (s.isEmpty() || s.length > 45) return null
      return if (s.contains(':')) parseIpv6(s) else parseIpv4(s)
    }

    private fun parseIpv4(s: String): ByteArray? {
      val parts = s.split('.')
      if (parts.size != 4) return null
      val out = ByteArray(4)
      for (i in 0 until 4) {
        val p = parts[i]
        if (p.isEmpty() || p.length > 3 || (p.length > 1 && p[0] == '0')) return null
        var value = 0
        for (ch in p) {
          if (ch !in '0'..'9') return null
          value = value * 10 + (ch - '0')
        }
        if (value > 255) return null
        out[i] = value.toByte()
      }
      return out
    }

    private fun parseIpv6(s: String): ByteArray? {
      val doubleColonIdx = s.indexOf("::")
      if (doubleColonIdx != -1 && s.indexOf("::", doubleColonIdx + 2) != -1) return null
      val leftParts: List<String>
      val rightParts: List<String>
      if (doubleColonIdx == -1) {
        leftParts = s.split(':')
        rightParts = emptyList()
      } else {
        val left = s.substring(0, doubleColonIdx)
        val right = s.substring(doubleColonIdx + 2)
        leftParts = if (left.isEmpty()) emptyList() else left.split(':')
        rightParts = if (right.isEmpty()) emptyList() else right.split(':')
      }
      val totalGroups = leftParts.size + rightParts.size
      if (doubleColonIdx == -1 && totalGroups != 8) return null
      if (doubleColonIdx != -1 && totalGroups >= 8) return null

      val zeroFill = 8 - totalGroups
      val groups = IntArray(8)
      var pos = 0
      for (part in leftParts) {
        groups[pos++] = parseHexGroup(part) ?: return null
      }
      pos += zeroFill
      for (part in rightParts) {
        groups[pos++] = parseHexGroup(part) ?: return null
      }
      val out = ByteArray(16)
      for (i in 0 until 8) {
        out[i * 2] = ((groups[i] ushr 8) and 0xFF).toByte()
        out[i * 2 + 1] = (groups[i] and 0xFF).toByte()
      }
      return out
    }

    private fun parseHexGroup(part: String): Int? {
      if (part.isEmpty() || part.length > 4) return null
      return part.toIntOrNull(16)
    }
  }
}
