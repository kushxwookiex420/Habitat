package com.habitat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.SecureRandom
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey

class GatewayHeartbeatCredentialTest {
    private fun aesKey(): SecretKey {
        val generator = KeyGenerator.getInstance("AES")
        generator.init(256)
        return generator.generateKey()
    }

    private val testDeviceId = "android-m055-test"

    @Test
    fun generatedCredentialMatchesGatewayResolveClientTokenShapeAndHash() {
        val credential = GatewayHeartbeatCredential.generate(testDeviceId, SecureRandom())
        assertTrue(GatewayHeartbeatCredential.isValidClientId(credential.clientId))
        assertTrue(GatewayHeartbeatCredential.isValidTokenHash(credential.tokenHash))
        assertEquals(64, credential.tokenHash.length)
        assertTrue(credential.token.startsWith("axg_" + credential.clientId + "_"))
        assertTrue(credential.token.length > 40)
        assertFalse(credential.token.contains("events:write"))
        assertEquals(GatewayHeartbeatCredential.LABEL, "chatgpt-heartbeat-readonly")
        assertEquals(GatewayHeartbeatCredential.SCOPE, "status:read")

        val parsed = GatewayHeartbeatCredential.parseToken(credential.token)
        assertNotNull(parsed)
        assertEquals(credential.clientId, parsed!!.clientId)
        assertEquals(credential.tokenHash, parsed.tokenHash)
        assertEquals(credential.token, parsed.token)
        assertTrue(GatewayHeartbeatCredential.belongsToDevice(credential, testDeviceId))
        assertFalse(GatewayHeartbeatCredential.belongsToDevice(credential, "android-m055-test-b"))
        // Known SHA-256 vector: matches Node gateway hashToken("abc") over the secret segment.
        assertEquals("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            GatewayHeartbeatCredential.tokenHash("abc"))
        // Same ownership-derivation vector as ax-heartbeat-client-identity.test.mjs / Node.
        assertEquals("gw-d1b9fb632b8e",
            GatewayHeartbeatCredential.clientIdForDevice(testDeviceId, GatewayHeartbeatCredential.tokenHash("abc")))
    }

    @Test
    fun generatedTokensAreUniquePerSecretAndBoundToTheOwningDevice() {
        val first = GatewayHeartbeatCredential.generate(testDeviceId, SecureRandom())
        val second = GatewayHeartbeatCredential.generate(testDeviceId, SecureRandom())
        val otherDevice = GatewayHeartbeatCredential.generate("android-m055-test-b", SecureRandom())
        assertNotEquals(first.clientId, second.clientId)
        assertNotEquals(first.token, second.token)
        assertNotEquals(first.clientId, otherDevice.clientId)
        assertTrue(GatewayHeartbeatCredential.belongsToDevice(first, testDeviceId))
        assertFalse(GatewayHeartbeatCredential.belongsToDevice(first, "android-m055-test-b"))
        assertFalse(GatewayHeartbeatCredential.belongsToDevice(otherDevice, testDeviceId))
        assertNull(GatewayHeartbeatCredential.parseToken(null))
        assertNull(GatewayHeartbeatCredential.parseToken(""))
        assertNull(GatewayHeartbeatCredential.parseToken("axg_not-a-client_" + "x".repeat(32)))
        assertNull(GatewayHeartbeatCredential.parseToken(first.token + "extra"))
        assertFalse(GatewayHeartbeatCredential.isValidTokenHash("ABC"))
        assertFalse(GatewayHeartbeatCredential.isValidClientId("gw-xyz"))
    }

    @Test
    fun aesGcmRoundTripTamperAndWrongKeyFailClosed() {
        val key = aesKey()
        val plaintext = GatewayHeartbeatCredential.generate(testDeviceId, SecureRandom()).token
        val encrypted = GatewayHeartbeatCredential.encrypt(key, plaintext)
        assertNotNull(encrypted)
        val packed = encrypted!!
        assertNotEquals(plaintext, packed)
        assertFalse(packed.contains("axg_"))
        assertEquals(plaintext, GatewayHeartbeatCredential.decrypt(key, packed))

        val middle = packed.length / 2
        val replacement = if (packed[middle] == 'A') 'B' else 'A'
        val tampered = packed.substring(0, middle) + replacement + packed.substring(middle + 1)
        assertNull(GatewayHeartbeatCredential.decrypt(key, tampered))
        assertNull(GatewayHeartbeatCredential.decrypt(aesKey(), packed))
        assertNull(GatewayHeartbeatCredential.decrypt(key, null))
        assertNull(GatewayHeartbeatCredential.decrypt(key, "not-base64"))
    }

    @Test
    fun credentialToStringNeverRevealsTheTokenOrHash() {
        val credential = GatewayHeartbeatCredential.generate(testDeviceId, SecureRandom())
        val rendered = credential.toString()
        assertFalse(rendered.contains(credential.token))
        assertFalse(rendered.contains(credential.tokenHash))
        assertTrue(rendered.contains("[redacted]"))
    }

    @Test
    fun stagingHostEnforcementRejectsProductionHttpAndLookalikes() {
        assertTrue(GatewayHeartbeatCredential.isStagingBaseUrl("https://habitat-staging-e3ie.onrender.com"))
        assertTrue(GatewayHeartbeatCredential.isStagingBaseUrl("https://habitat-staging-e3ie.onrender.com/"))
        assertFalse(GatewayHeartbeatCredential.isStagingBaseUrl("https://habitat-1-szzd.onrender.com"))
        assertFalse(GatewayHeartbeatCredential.isStagingBaseUrl("http://habitat-staging-e3ie.onrender.com"))
        assertFalse(GatewayHeartbeatCredential.isStagingBaseUrl("https://habitat-staging-e3ie.onrender.com.evil.example"))
        assertFalse(GatewayHeartbeatCredential.isStagingBaseUrl("https://habitat-staging-e3ie.onrender.com:8443"))
        assertFalse(GatewayHeartbeatCredential.isStagingBaseUrl("https://user@habitat-staging-e3ie.onrender.com"))
        assertFalse(GatewayHeartbeatCredential.isStagingBaseUrl("https://habitat-staging-e3ie.onrender.com/path"))
        assertFalse(GatewayHeartbeatCredential.isStagingBaseUrl(""))
        assertFalse(GatewayHeartbeatCredential.isStagingBaseUrl(null))
    }

    @Test
    fun retryPolicyStopsOn401And403AndAfterBoundedFailures() {
        assertTrue(GatewayHeartbeatPolicy.isAuthStopStatus(401))
        assertTrue(GatewayHeartbeatPolicy.isAuthStopStatus(403))
        assertFalse(GatewayHeartbeatPolicy.isAuthStopStatus(429))
        assertFalse(GatewayHeartbeatPolicy.isAuthStopStatus(503))
        assertEquals(GatewayHeartbeatPolicy.POLL_INTERVAL_MS, GatewayHeartbeatPolicy.retryDelayMs(0) ?: -1L)
        assertEquals(30_000L, GatewayHeartbeatPolicy.retryDelayMs(1) ?: -1L)
        assertEquals(60_000L, GatewayHeartbeatPolicy.retryDelayMs(2) ?: -1L)
        assertEquals(240_000L, GatewayHeartbeatPolicy.retryDelayMs(4) ?: -1L)
        assertNull(GatewayHeartbeatPolicy.retryDelayMs(5))
        assertTrue(GatewayHeartbeatPolicy.shouldStopAfterFailures(5))
        assertTrue(GatewayHeartbeatPolicy.shouldStopAfterFailures(6))
        assertFalse(GatewayHeartbeatPolicy.shouldStopAfterFailures(4))
        assertEquals("connected", GatewayHeartbeatPolicy.safeConnectionState("connected"))
        assertEquals("unknown", GatewayHeartbeatPolicy.safeConnectionState("<script>"))
    }
}
