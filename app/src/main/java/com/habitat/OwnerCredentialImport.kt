package com.habitat

/**
 * Mission 062: validation and credential-free messages for the owner-only rotated credential import.
 * This object never logs, displays, copies or transmits the credential.
 */
object OwnerCredentialImport {
    const val MIN_LENGTH = 40
    const val MAX_LENGTH = 512
    private val TOKEN_SHAPE = Regex("^[A-Za-z0-9_-]+$")

    /** Returns the trimmed token only when it has the server-issued base64url credential shape. */
    fun normalizeToken(input: String?): String? {
        val clean = input?.trim().orEmpty()
        if (clean.length !in MIN_LENGTH..MAX_LENGTH) return null
        if (!TOKEN_SHAPE.matches(clean)) return null
        return clean
    }

    fun successMessage(): String = "Phone credential replaced securely. Pairing identity is unchanged."

    fun failureMessage(): String = "Credential import failed safely. The existing phone pairing is unchanged."
}
