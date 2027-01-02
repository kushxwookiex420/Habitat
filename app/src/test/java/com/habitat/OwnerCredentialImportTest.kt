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
    fun statusMessagesNeverContainCredentialMaterial() {
        val token = "secret-token-" + "z".repeat(40)
        val success = OwnerCredentialImport.successMessage()
        val failure = OwnerCredentialImport.failureMessage()
        assertTrue(success.contains("unchanged"))
        assertTrue(failure.contains("unchanged"))
        assertFalse(success.contains(token))
        assertFalse(failure.contains(token))
        assertFalse(success.contains("token"))
        assertFalse(failure.contains("token"))
        assertEquals("Phone credential replaced securely. Pairing identity is unchanged.", success)
    }
}
