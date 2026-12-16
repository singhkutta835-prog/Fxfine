package com.example

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class SupabaseDnsResolverTest {

  private fun addrOf(literal: String, host: String = "example.supabase.co"): InetAddress {
    val bytes = SupabaseDnsResolver.parseLiteralIp(literal)
    assertNotNull("Expected valid literal IP: $literal", bytes)
    return InetAddress.getByAddress(host, bytes)
  }

  @Test
  fun parseLiteralIp_acceptsValidIpv4AndIpv6() {
    assertArrayEquals(byteArrayOf(1, 1, 1, 1), SupabaseDnsResolver.parseLiteralIp("1.1.1.1"))
    assertArrayEquals(
      byteArrayOf(104, 18, 38, 10),
      SupabaseDnsResolver.parseLiteralIp(" 104.18.38.10 "),
    )

    val loopback6 = SupabaseDnsResolver.parseLiteralIp("::1")
    assertNotNull(loopback6)
    assertEquals(16, loopback6!!.size)
    assertEquals(1.toByte(), loopback6[15])

    val bracketed = SupabaseDnsResolver.parseLiteralIp("[2606:4700:4700::1111]")
    assertNotNull(bracketed)
    assertEquals(16, bracketed!!.size)
    assertEquals(0x26.toByte(), bracketed[0])
    assertEquals(0x11.toByte(), bracketed[15])

    val full6 = SupabaseDnsResolver.parseLiteralIp("2001:0db8:0000:0000:0000:ff00:0042:8329")
    assertNotNull(full6)
    assertEquals(16, full6!!.size)
    assertEquals(0x29.toByte(), full6[15])
  }

  @Test
  fun parseLiteralIp_rejectsInvalidInputsAndHostnames() {
    val invalid = listOf(
      "",
      "   ",
      "zhgyooxbisocdqcnqlzd.supabase.co",
      "01.2.3.4",
      "1.02.3.4",
      "256.1.1.1",
      "1.2.3",
      "1.2.3.4.5",
      "1.2.3.-1",
      "2001::1::2",
      "1:2:3:4:5:6:7",
      "1:2:3:4:5:6:7:8:9",
      "1:2:3:4:5:6:7::8",
      "gggg::1",
    )
    for (input in invalid) {
      assertNull("Expected null for '$input'", SupabaseDnsResolver.parseLiteralIp(input))
    }
  }

  @Test
  fun isPublicRoutableAddress_allowsPublicAndNat64() {
    assertTrue(SupabaseDnsResolver.isPublicRoutableAddress(addrOf("104.18.38.10")))
    assertTrue(SupabaseDnsResolver.isPublicRoutableAddress(addrOf("76.76.21.21")))
    assertTrue(SupabaseDnsResolver.isPublicRoutableAddress(addrOf("2606:4700:4700::1111")))
    assertTrue(SupabaseDnsResolver.isPublicRoutableAddress(addrOf("64:ff9b::6812:260a")))
  }

  @Test
  fun isPublicRoutableAddress_rejectsPrivateLoopbackAndSinkhole() {
    val nonPublic = listOf(
      "0.0.0.0",
      "127.0.0.1",
      "10.0.0.1",
      "100.64.0.1",
      "169.254.1.1",
      "172.16.0.1",
      "192.168.1.1",
      "224.0.0.1",
      "::1",
      "fc00::1",
      "fe80::1",
      "2001:db8::1",
    )
    for (ip in nonPublic) {
      assertFalse(
        "Expected non-public rejection for $ip",
        SupabaseDnsResolver.isPublicRoutableAddress(addrOf(ip)),
      )
    }
  }

  @Test
  fun sortIpv4First_ordersIpv4BeforeIpv6() {
    val v6 = addrOf("2606:4700:4700::1111")
    val v4a = addrOf("104.18.38.10")
    val v4b = addrOf("172.64.149.246")
    val sorted = SupabaseDnsResolver.sortIpv4First(listOf(v6, v4a, v4b))
    assertTrue(sorted[0] is Inet4Address)
    assertTrue(sorted[1] is Inet4Address)
    assertTrue(sorted[2] is Inet6Address)
  }

  @Test
  fun parseDohJson_parsesCnameChainAndAAndFiltersSinkholes() {
    val json = """
      {
        "Status": 0,
        "Answer": [
          {"name": "demo.supabase.co.", "type": 5, "TTL": 120, "data": "edge.supabase.co."},
          {"name": "edge.supabase.co.", "type": 1, "TTL": 90, "data": "0.0.0.0"},
          {"name": "edge.supabase.co.", "type": 1, "TTL": 45, "data": "104.18.38.10"},
          {"name": "edge.supabase.co.", "type": 1, "TTL": 10, "data": "127.0.0.1"},
          {"name": "edge.supabase.co.", "type": 1, "TTL": 75, "data": "172.64.149.246"}
        ]
      }
    """.trimIndent()

    val result = SupabaseDnsResolver.parseDohJson("demo.supabase.co", json)
    assertFalse(result.nxDomain)
    assertNull(result.error)
    assertEquals(2, result.addresses.size)
    assertEquals("104.18.38.10", result.addresses[0].hostAddress)
    assertEquals("172.64.149.246", result.addresses[1].hostAddress)
    assertEquals("demo.supabase.co", result.addresses[0].hostName)
    assertEquals(45L, result.minTtlSeconds)
  }

  @Test
  fun parseDohJson_parsesAaaaRecords() {
    val json = """
      {
        "Status": 0,
        "Answer": [
          {"name": "demo.supabase.co.", "type": 28, "TTL": 180, "data": "2606:4700:4700::1111"},
          {"name": "demo.supabase.co.", "type": 28, "TTL": 60, "data": "104.18.38.10"}
        ]
      }
    """.trimIndent()

    val result = SupabaseDnsResolver.parseDohJson("demo.supabase.co", json)
    assertFalse(result.nxDomain)
    assertNull(result.error)
    assertEquals(1, result.addresses.size)
    assertTrue(result.addresses[0] is Inet6Address)
    assertEquals(180L, result.minTtlSeconds)
  }

  @Test
  fun parseDohJson_detectsNxDomainNonZeroRcodeAndMalformedJson() {
    val nx = SupabaseDnsResolver.parseDohJson("missing.supabase.co", """{"Status": 3}""")
    assertTrue(nx.nxDomain)
    assertTrue(nx.addresses.isEmpty())
    assertEquals("NXDOMAIN", nx.error)

    val servfail = SupabaseDnsResolver.parseDohJson("err.supabase.co", """{"Status": 2}""")
    assertFalse(servfail.nxDomain)
    assertTrue(servfail.addresses.isEmpty())
    assertEquals("RCODE 2", servfail.error)

    val bad = SupabaseDnsResolver.parseDohJson("bad.supabase.co", "{not json")
    assertFalse(bad.nxDomain)
    assertTrue(bad.addresses.isEmpty())
    assertEquals("invalid JSON", bad.error)
  }

  @Test
  fun shutdown_withoutPriorDohCallIsSafe() {
    val ctx = ApplicationProvider.getApplicationContext<Context>()
    val resolver = SupabaseDnsResolver(ctx, "zhgyooxbisocdqcnqlzd.supabase.co")
    resolver.shutdown()
    resolver.shutdown()
  }
}
