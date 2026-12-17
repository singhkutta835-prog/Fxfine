package com.example

import java.net.InetAddress
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class PublicCsvFetcherTest {

  @Test
  fun validatePublicHttpsUrl_allowsStandardPublicHttps() {
    val url = PublicCsvFetcher.validatePublicHttpsUrl("https://raw.githubusercontent.com/user/repo/main/xauusd_1m.csv")
    assertTrue(url.host == "raw.githubusercontent.com")
  }

  @Test
  fun validatePublicHttpsUrl_blocksUnsafeSchemesPortsCredentialsAndLocalHosts() {
    val blocked = listOf(
      "http://example.com/data.csv",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://example.com:8443/data.csv",
      "https://user:pass@example.com/data.csv",
      "https://localhost/data.csv",
      "https://api.internal/data.csv",
      "https://server.local/data.csv",
      "https://127.0.0.1/data.csv",
      "https://169.254.169.254/latest/meta-data/",
      "https://10.0.0.5/data.csv",
      "https://[::1]/data.csv",
    )
    for (raw in blocked) {
      assertThrows("Expected block for $raw", SecurityException::class.java) {
        PublicCsvFetcher.validatePublicHttpsUrl(raw)
      }
    }
  }

  @Test
  fun isPublicIpAddress_blocksPrivateLoopbackLinkLocalAndMapped() {
    val blockedIps = listOf(
      "0.0.0.0",
      "127.0.0.1",
      "10.1.2.3",
      "100.64.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.168.1.1",
      "224.0.0.1",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
    )
    for (ip in blockedIps) {
      assertFalse("Expected $ip to be non-public", PublicCsvFetcher.isPublicIpAddress(InetAddress.getByName(ip)))
    }
    assertTrue(PublicCsvFetcher.isPublicIpAddress(InetAddress.getByName("1.1.1.1")))
    assertTrue(PublicCsvFetcher.isPublicIpAddress(InetAddress.getByName("8.8.8.8")))
    assertTrue(PublicCsvFetcher.isPublicIpAddress(InetAddress.getByName("2606:4700:4700::1111")))
  }

  @Test
  fun isDisallowedContentType_blocksHtmlAndBinaryTypes() {
    assertTrue(PublicCsvFetcher.isDisallowedContentType("text/html; charset=utf-8"))
    assertTrue(PublicCsvFetcher.isDisallowedContentType("application/zip"))
    assertTrue(PublicCsvFetcher.isDisallowedContentType("application/pdf"))
    assertTrue(PublicCsvFetcher.isDisallowedContentType("image/png"))
    assertFalse(PublicCsvFetcher.isDisallowedContentType("text/csv; charset=utf-8"))
    assertFalse(PublicCsvFetcher.isDisallowedContentType("text/plain"))
    assertFalse(PublicCsvFetcher.isDisallowedContentType("application/octet-stream"))
  }
}
