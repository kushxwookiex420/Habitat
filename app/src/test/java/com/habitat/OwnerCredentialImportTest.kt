package com.habitat

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OwnerCredentialImportTest {
    @Test
    fun acceptsOnlyBase64urlTokenShapeAndTrimsWhitespace() {
        val token = "A".repeat(40) + "-_" + "b".repeat(8)
        assertEquals(token, OwnerCredentialImport.normalizeToken("  " + token + "\n"))
        assertEquals(40, OwnerCredentialImport.normalizeToken("a".repeat(40))?.length)
        assertNull(OwnerCredentialImport.normalizeToken(null))
        assertNull(OwnerCredentialImport.normalizeToken(""))
        assertNull(OwnerCredentialImport.normalizeToken("a".repeat(39)))
        assertNull(OwnerCredentialImport.normalizeToken("a".repeat(513)))
        assertNull(OwnerCredentialImport.normalizeToken("token with spaces"))
        assertNull(OwnerCredentialImport.normalizeToken("token/with+plus=padding"))
        assertNull(OwnerCredentialImport.normalizeToken("line\nbreak" + "a".repeat(40)))
    }

    @Test
    fun requiresExistingPairedDeviceIdAndNeverCreatesIdentity() {
        assertEquals("android-b01dcf", OwnerCredentialImport.existingDeviceId("  android-b01dcf \n"))
        assertEquals("s26-ultra", OwnerCredentialImport.existingDeviceId("s26-ultra"))
        assertNull(OwnerCredentialImport.existingDeviceId(null))
        assertNull(OwnerCredentialImport.existingDeviceId(""))
        assertNull(OwnerCredentialImport.existingDeviceId("   "))
        assertNull(OwnerCredentialImport.existingDeviceId("*"))
        assertNull(OwnerCredentialImport.existingDeviceId("-starts-with-dash"))
        assertNull(OwnerCredentialImport.existingDeviceId("bad id"))
        assertNull(OwnerCredentialImport.existingDeviceId("a".repeat(129)))
    }

    @Test
    fun verificationIsPinnedToExactStagingHttpsOrigin() {
        assertTrue(OwnerCredentialImport.isPinnedStagingBaseUrl("https://habitat-staging-e3ie.onrender.com"))
        assertTrue(OwnerCredentialImport.isPinnedStagingBaseUrl("https://habitat-staging-e3ie.onrender.com/"))
        assertTrue(OwnerCredentialImport.isPinnedStagingBaseUrl("  https://habitat-staging-e3ie.onrender.com  "))
        assertFalse(OwnerCredentialImport.isPinnedStagingBaseUrl("http://habitat-staging-e3ie.onrender.com"))
        assertFalse(OwnerCredentialImport.isPinnedStagingBaseUrl("https://habitat-1-szzd.onrender.com"))
        assertFalse(OwnerCredentialImport.isPinnedStagingBaseUrl("https://habitat-staging-e3ie.onrender.com/path"))
        assertFalse(OwnerCredentialImport.isPinnedStagingBaseUrl("https://habitat-staging-e3ie.onrender.com?query=1"))
        assertFalse(OwnerCredentialImport.isPinnedStagingBaseUrl("https://user@habitat-staging-e3ie.onrender.com"))
        assertFalse(OwnerCredentialImport.isPinnedStagingBaseUrl(""))
        assertFalse(OwnerCredentialImport.isPinnedStagingBaseUrl(null))
    }

    @Test
    fun statusMessagesNeverContainCredentialMaterial() {
        val token = "secret-token-" + "z".repeat(40)
        val success = OwnerCredentialImport.successMessage()
        val failure = OwnerCredentialImport.failureMessage()
        assertTrue(success.contains("unchanged"))
        assertTrue(failure.contains("unchanged"))
        assertTrue(success.contains("verified"))
        assertFalse(success.contains(token))
        assertFalse(failure.contains(token))
        assertFalse(success.contains("token"))
        assertFalse(failure.contains("token"))
        assertEquals("Phone credential verified and replaced securely. Pairing identity is unchanged.", success)
    }
}
