package com.habitat

import java.net.URI
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Pure-JVM credential and policy helpers for Mission 055.
 *
 * Kept free of Android framework imports so the exact AES-GCM packing, token/hash format and bounded
 * retry rules can be verified by JVM unit tests. AndroidDeviceBridge owns the separate Android
 * Keystore alias and encrypted SharedPreferences entry.
 */
object GatewayHeartbeatCredential {
    const val LABEL = "chatgpt-heartbeat-readonly"
    const val SCOPE = "status:read"
    const val STAGING_HOST = "habitat-staging-e3ie.onrender.com"
    const val TOKEN_PREFIX = "axg_"
    const val CLIENT_ID_DOMAIN = "habitat-heartbeat-client-v1"
    const val GCM_IV_BYTES = 12
    const val GCM_TAG_BITS = 128
    private val CLIENT_ID_PATTERN = Regex("^gw-[0-9a-f]{12}$")
    private val OWNER_DEVICE_ID_PATTERN = Regex("^[A-Za-z0-9._:-]{1,128}$")
    private val SECRET_PATTERN = Regex("^[A-Za-z0-9_-]{32}$")
    private val TOKEN_HASH_PATTERN = Regex("^[0-9a-f]{64}$")
    private val TOKEN_PATTERN = Regex("^axg_(gw-[0-9a-f]{12})_([A-Za-z0-9_-]{32})$")
    private val HEX = "0123456789abcdef".toCharArray()

    /** The raw token is in-process only; toString is redacted so it cannot leak through diagnostics. */
    class Credential internal constructor(
        val clientId: String,
        val token: String,
        val tokenHash: String
    ) {
        override fun toString(): String =
            "GatewayHeartbeatCredential(clientId=$clientId, token=[redacted], tokenHash=[redacted])"
    }

    fun generate(deviceId: String, random: SecureRandom = SecureRandom()): Credential {
        require(isValidOwnerDeviceId(deviceId)) { "invalid device identity" }
        val secretBytes = ByteArray(24)
        random.nextBytes(secretBytes)
        val secret = Base64.getUrlEncoder().withoutPadding().encodeToString(secretBytes)
        val hash = tokenHash(secret)
        val clientId = clientIdForDevice(deviceId, hash)
        val token = TOKEN_PREFIX + clientId + "_" + secret
        return Credential(clientId, token, hash)
    }

    fun isValidOwnerDeviceId(value: String?): Boolean =
        OWNER_DEVICE_ID_PATTERN.matches(value.orEmpty())

    /** Same derivation as ax-heartbeat-client-identity.mjs; binds the client id to the owning phone. */
    fun clientIdForDevice(deviceId: String, tokenHash: String): String {
        require(isValidOwnerDeviceId(deviceId)) { "invalid device identity" }
        require(isValidTokenHash(tokenHash)) { "invalid token hash" }
        val digest = MessageDigest.getInstance("SHA-256")
            .digest((CLIENT_ID_DOMAIN + "\u0000" + deviceId + "\u0000" + tokenHash).toByteArray(Charsets.UTF_8))
        return "gw-" + toHex(digest).substring(0, 12)
    }

    fun belongsToDevice(credential: Credential, deviceId: String): Boolean =
        isValidOwnerDeviceId(deviceId) && credential.clientId == clientIdForDevice(deviceId, credential.tokenHash)

    fun tokenHash(secret: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(secret.toByteArray(Charsets.UTF_8))
        return toHex(digest)
    }

    fun isValidClientId(value: String?): Boolean = CLIENT_ID_PATTERN.matches(value.orEmpty())

    fun isValidTokenHash(value: String?): Boolean = TOKEN_HASH_PATTERN.matches(value.orEmpty())

    fun parseToken(token: String?): Credential? {
        val clean = token?.trim().orEmpty()
        val match = TOKEN_PATTERN.matchEntire(clean) ?: return null
        val clientId = match.groupValues[1]
        val secret = match.groupValues[2]
        if (!CLIENT_ID_PATTERN.matches(clientId) || !SECRET_PATTERN.matches(secret)) return null
        return Credential(clientId, clean, tokenHash(secret))
    }

    /** Exact staging origin check: HTTPS, pinned host, default port, no userinfo/path/query/fragment. */
    fun isStagingBaseUrl(baseUrl: String?): Boolean {
        return try {
            val uri = URI((baseUrl ?: "").trim().trimEnd('/'))
            uri.scheme.equals("https", ignoreCase = true) &&
                uri.host.equals(STAGING_HOST, ignoreCase = true) &&
                (uri.port == -1 || uri.port == 443) &&
                uri.rawUserInfo == null &&
                uri.rawPath.isNullOrEmpty() &&
                uri.rawQuery == null &&
                uri.rawFragment == null
        } catch (_: Exception) {
            false
        }
    }

    /** AES-GCM encryption returning base64url(iv || ciphertext || tag). Fails closed with null. */
    fun encrypt(key: SecretKey, plaintext: String): String? {
        return try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key)
            val iv = cipher.iv
            if (iv == null || iv.size != GCM_IV_BYTES) return null
            val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
            val packed = ByteArray(iv.size + ciphertext.size)
            System.arraycopy(iv, 0, packed, 0, iv.size)
            System.arraycopy(ciphertext, 0, packed, iv.size, ciphertext.size)
            Base64.getEncoder().withoutPadding().encodeToString(packed)
        } catch (_: Exception) {
            null
        }
    }

    /** AES-GCM decryption. Any malformed, tampered or wrong-key input fails closed with null. */
    fun decrypt(key: SecretKey, packedText: String?): String? {
        return try {
            if (packedText.isNullOrBlank()) return null
            val packed = Base64.getDecoder().decode(packedText)
            if (packed.size <= GCM_IV_BYTES + 16) return null
            val iv = packed.copyOfRange(0, GCM_IV_BYTES)
            val ciphertext = packed.copyOfRange(GCM_IV_BYTES, packed.size)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
            String(cipher.doFinal(ciphertext), Charsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }

    private fun toHex(bytes: ByteArray): String {
        val out = CharArray(bytes.size * 2)
        for (index in bytes.indices) {
            val value = bytes[index].toInt() and 0xff
            out[index * 2] = HEX[value ushr 4]
            out[index * 2 + 1] = HEX[value and 0x0f]
        }
        return String(out)
    }
}

/** Bounded network and retry rules shared by the phone-side gateway heartbeat loop. */
object GatewayHeartbeatPolicy {
    const val POLL_INTERVAL_MS = 60_000L
    const val MAX_CONSECUTIVE_FAILURES = 5
    const val CONNECT_TIMEOUT_MS = 10_000
    const val READ_TIMEOUT_MS = 15_000
    const val MAX_RESPONSE_CHARS = 512 * 1024

    fun isAuthStopStatus(code: Int): Boolean = code == 401 || code == 403

    fun shouldStopAfterFailures(consecutiveFailures: Int): Boolean =
        consecutiveFailures >= MAX_CONSECUTIVE_FAILURES

    /** Success uses the normal poll interval; failures get bounded exponential backoff, then stop. */
    fun retryDelayMs(consecutiveFailures: Int): Long? {
        if (consecutiveFailures <= 0) return POLL_INTERVAL_MS
        if (shouldStopAfterFailures(consecutiveFailures)) return null
        val shift = (consecutiveFailures - 1).coerceIn(0, 5)
        return minOf(15L * 60_000L, 30_000L shl shift)
    }

    fun safeConnectionState(value: String?): String {
        val clean = value?.trim()?.lowercase().orEmpty()
        return when (clean) {
            "connected", "awaiting_ack", "never_connected", "stale", "disconnected" -> clean
            else -> "unknown"
        }
    }
}
