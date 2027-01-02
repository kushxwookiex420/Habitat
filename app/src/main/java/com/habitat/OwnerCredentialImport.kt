package com.habitat

/**
 * Mission 062/063: validation of imported owner credentials plus credential-free messages and
 * pinned-staging checks. This object never logs, displays, copies or transmits the credential.
 */
object OwnerCredentialImport {
    const val MIN_LENGTH = 40
    const val MAX_LENGTH = 512
    private val TOKEN_SHAPE = Regex("^[A-Za-z0-9_-]+$")
    private val DEVICE_ID_SHAPE = Regex("^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")

    /** Returns the trimmed token only when it has the server-issued base64url credential shape. */
    fun normalizeToken(input: String?): String? {
        val clean = input?.trim().orEmpty()
        if (clean.length !in MIN_LENGTH..MAX_LENGTH) return null
        if (!TOKEN_SHAPE.matches(clean)) return null
        return clean
    }

    /** Returns an existing valid paired device ID; it never creates or changes an identity. */
    fun existingDeviceId(input: String?): String? {
        val clean = input?.trim().orEmpty()
        if (clean.isEmpty() || !DEVICE_ID_SHAPE.matches(clean)) return null
        return clean
    }

    /** Verification may send a candidate only to the exact pinned staging HTTPS origin. */
    fun isPinnedStagingBaseUrl(url: String?): Boolean = GatewayHeartbeatCredential.isStagingBaseUrl(url)

    fun successMessage(): String = "Phone credential verified and replaced securely. Pairing identity is unchanged."

    fun failureMessage(): String = "Credential import failed safely. The existing phone pairing is unchanged."
}
