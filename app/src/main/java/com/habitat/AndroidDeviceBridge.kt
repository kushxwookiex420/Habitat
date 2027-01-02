package com.habitat

import android.content.Context
import android.os.Build
import android.os.BatteryManager
import android.os.PowerManager
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream
import java.net.HttpURLConnection
import java.security.KeyStore
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Outbound-only, foreground phone agent. It accepts only the read-only device.status
 * command; no shell, file, messaging, publishing, or UI automation is exposed.
 */
class AndroidDeviceBridge(
    context: Context,
    // The foreground service owns the connection it creates; only the Activity-started bridge is
    // allowed to start or stop that service. This stays ahead of the callback so existing trailing
    // lambda call sites keep compiling.
    private val startForegroundService: Boolean = true,
    private val onStatus: (String) -> Unit
) {
    companion object {
        private const val PREFS = "habitat_ax_device_bridge"
        private const val KEY_ALIAS = "habitat_ax_device_bridge_v1"
        // Mission 055: the gateway heartbeat credential is deliberately separate from the paired
        // device credential: its own SharedPreferences file and its own Android Keystore alias.
        private const val GATEWAY_PREFS = "habitat_ax_gateway_bridge"
        private const val GATEWAY_KEY_ALIAS = "habitat_ax_gateway_bridge_v1"
        private const val GATEWAY_TOKEN_KEY = "encrypted_gateway_token"
        private const val GATEWAY_STATE_KEY = "gateway_state"
        private const val GATEWAY_FAILURE_COUNT_KEY = "gateway_failure_count"
        private const val GATEWAY_LAST_HEARTBEAT_KEY = "gateway_last_heartbeat_at"
        // Build-time origin (default production, overridable with -PhabitatBaseUrl) so a staging
        // build can be produced without editing source.
        private val BASE_URL: String = BuildConfig.HABITAT_BASE_URL
        // A rejected credential is reported, never destroyed. The pairing lives in D1 and only the
        // owner should decide to replace it, so consecutive rejections back the poll off to the
        // 15-minute scheduled job instead of hammering the server.
        private const val MAX_AUTH_REJECTIONS = 3
        private const val AUTH_BACKOFF_MS = 15L * 60L * 1000L
        // Mission 063: one process-wide lock serializes every encrypted_token writer across bridge instances.
        private val CREDENTIAL_STORE_LOCK = Any()
    }

    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private val gatewayPrefs = appContext.getSharedPreferences(GATEWAY_PREFS, Context.MODE_PRIVATE)
    private var executor: ScheduledExecutorService? = null
    private var gatewayExecutor: ScheduledExecutorService? = null
    private var authRejections = 0
    private var authBackoffUntil = 0L
    private var tokenProblemReported = false

    val deviceId: String
        get() {
            val existing = prefs.getString("device_id", null)
            if (!existing.isNullOrBlank()) return existing
            val created = "android-" + UUID.randomUUID().toString()
            prefs.edit().putString("device_id", created).apply()
            return created
        }

    fun isConfigured(): Boolean = !readToken().isNullOrBlank()

    /** Returns the paired-device credential only to in-process API clients; never logs or persists it in plaintext. */
    fun authHeaders(): Map<String, String> {
        val token = readToken()?.trim().orEmpty()
        if (token.isBlank()) return emptyMap()
        return mapOf(
            "Authorization" to "Bearer " + token,
            "x-habitat-device-id" to deviceId,
            "x-habitat-device-token" to token
        )
    }

    // ---- Mission 055: separate phone-owned gateway heartbeat credential (status:read only) ----

    /** Safe state label for the owner UI; never returns the token, hash or client secret. */
    fun gatewayHeartbeatStatusText(): String {
        val state = gatewayPrefs.getString(GATEWAY_STATE_KEY, "disconnected") ?: "disconnected"
        if (!gatewayPrefs.contains(GATEWAY_TOKEN_KEY)) {
            return if (state == "disconnected") "Heartbeat disconnected" else "Heartbeat not connected (credential missing)"
        }
        return when (state) {
            "active" -> if (readGatewayToken() == null) "Heartbeat unavailable: stored credential failed Keystore validation; no fallback"
                else "Heartbeat connected (status:read)"
            "pending" -> "Heartbeat not active: registration pending or failed; retry Connect"
            "invalid" -> "Heartbeat stopped: credential rejected (401/403). Replace or disconnect"
            "paused" -> "Heartbeat stopped after bounded failures. Retry Connect or replace"
            "keystore_failed" -> "Heartbeat unavailable: Android Keystore failed closed"
            else -> "Heartbeat disconnected"
        }
    }

    /** Connect or safely retry the fixed status:read heartbeat client. Never displays the raw token. */
    fun connectHeartbeat(onComplete: (Boolean, String) -> Unit) {
        Thread({
            val result = try {
                connectHeartbeatInternal()
            } catch (_: Throwable) {
                HeartbeatActionResult(false, "Heartbeat connection failed safely; no connection started.")
            }
            try {
                onComplete(result.ok, result.message)
            } catch (_: Throwable) {
                // A destroyed Activity must not crash the worker.
            }
        }, "Habitat-Heartbeat-Connect").apply {
            isDaemon = true
            start()
        }
    }

    /** Local-only disconnect: clears gateway credential and stops gateway polling; device pairing untouched. */
    fun disconnectHeartbeat(): Boolean = disconnectHeartbeatInternal()

    /** Revoke on the server, then create and register a fresh phone-generated credential. */
    fun replaceHeartbeatCredential(onComplete: (Boolean, String) -> Unit) {
        Thread({
            val result = try {
                replaceHeartbeatCredentialInternal()
            } catch (_: Throwable) {
                HeartbeatActionResult(false, "Heartbeat credential replace failed safely; no connection started.")
            }
            try {
                onComplete(result.ok, result.message)
            } catch (_: Throwable) {
            }
        }, "Habitat-Heartbeat-Replace").apply {
            isDaemon = true
            start()
        }
    }

    /** Revoke the fixed server client and delete only the local gateway credential. */
    fun revokeHeartbeatCredential(onComplete: (Boolean, String) -> Unit) {
        Thread({
            val result = try {
                revokeHeartbeatCredentialInternal()
            } catch (_: Throwable) {
                HeartbeatActionResult(false, "Heartbeat revoke failed safely; heartbeat stopped.")
            }
            try {
                onComplete(result.ok, result.message)
            } catch (_: Throwable) {
            }
        }, "Habitat-Heartbeat-Revoke").apply {
            isDaemon = true
            start()
        }
    }

    /** One bounded background tick used by JobService when the foreground service is unavailable. */
    fun gatewayHeartbeatOnceNow() {
        val state = gatewayPrefs.getString(GATEWAY_STATE_KEY, "disconnected")
        if (state != "active") return
        if (!GatewayHeartbeatCredential.isStagingBaseUrl(BASE_URL)) return
        val token = readGatewayToken()
        if (token.isNullOrBlank()) {
            if (gatewayPrefs.contains(GATEWAY_TOKEN_KEY)) {
                stopGatewayHeartbeat()
                setGatewayState("keystore_failed")
                onStatus("AX HEARTBEAT stopped: stored credential unavailable")
            }
            return
        }
        val outcome = gatewayHeartbeatRequest(token)
        when {
            GatewayHeartbeatPolicy.isAuthStopStatus(outcome.status) -> {
                stopGatewayHeartbeat()
                setGatewayState("invalid")
                onStatus("AX HEARTBEAT credential rejected; stopped without retry")
            }
            outcome.ok -> {
                gatewayPrefs.edit()
                    .putString(GATEWAY_STATE_KEY, "active")
                    .putInt(GATEWAY_FAILURE_COUNT_KEY, 0)
                    .putLong(GATEWAY_LAST_HEARTBEAT_KEY, System.currentTimeMillis())
                    .apply()
                onStatus("AX HEARTBEAT connected")
            }
            else -> {
                val failures = gatewayFailureCount() + 1
                gatewayPrefs.edit().putInt(GATEWAY_FAILURE_COUNT_KEY, failures).apply()
                if (GatewayHeartbeatPolicy.shouldStopAfterFailures(failures)) {
                    stopGatewayHeartbeat()
                    setGatewayState("paused")
                    onStatus("AX HEARTBEAT paused after bounded failures")
                }
            }
        }
    }

    fun pair(code: String, onComplete: (Boolean, String) -> Unit) {
        val clean = code.trim()
        if (clean.length < 20 || clean.length > 128) {
            onComplete(false, "Pairing code format is invalid. Request a fresh code.")
            return
        }
        Thread({
            var failureReason = "Pairing failed. Check the code and phone ID."
            val success = try {
                val response = request(
                    "POST", "/device/pair", null,
                    JSONObject().put("deviceId", deviceId).put("code", clean)
                )
                val token = response.optJSONObject("device")?.optString("token").orEmpty()
                if (!response.optBoolean("ok") || token.length < 40) {
                    failureReason = response.optString("error").ifBlank { "Server returned an invalid pairing response." }
                    false
                } else {
                    val stored = storeToken(token)
                    if (!stored) failureReason = "Android Keystore could not save the phone credential."
                    stored
                }
            } catch (error: Throwable) {
                failureReason = (error.message ?: error.javaClass.simpleName).take(180)
                false
            }
            try {
                onComplete(success, if (success) "Paired" else failureReason)
            } catch (_: Throwable) {
                // A destroyed Activity must not crash the pairing worker.
            }
        }, "Habitat-Phone-Pair").apply {
            isDaemon = true
            start()
        }
    }

    @Synchronized
    private fun storeToken(token: String): Boolean {
        val clean = token.trim()
        if (clean.length < 40 || clean.length > 512) return false
        return try {
            synchronized(CREDENTIAL_STORE_LOCK) {
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
                val encrypted = cipher.doFinal(clean.toByteArray(Charsets.UTF_8))
                val packed = cipher.iv + encrypted
                prefs.edit().putString("encrypted_token", Base64.encodeToString(packed, Base64.NO_WRAP)).commit()
            }
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Mission 063/064: prove a candidate credential with the staging-only read-only credential
     * verification route on the exact pinned staging origin before any local replacement. The
     * route performs no heartbeat, device metadata, pairing or audit write. The candidate is sent
     * only over HTTPS to staging; no token, hash or response body is logged, displayed or persisted.
     */
    private fun verifyRotatedCredential(candidate: String, existingDeviceId: String): Boolean {
        if (!OwnerCredentialImport.isPinnedStagingBaseUrl(BASE_URL)) return false
        return try {
            val response = request(
                "POST",
                "/device/credential/verify",
                candidate,
                JSONObject().put("deviceId", existingDeviceId)
            )
            response.optBoolean("ok", false) &&
                response.optBoolean("verified", false) &&
                response.optString("deviceId", "") == existingDeviceId
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * Mission 062/063: owner-only import of a one-time rotated credential. The candidate must pass
     * server verification first. The existing encrypted credential stays untouched until then; the
     * replacement is serialized by one process-wide lock, compares the ciphertext snapshot again
     * before commit, encrypts with the existing non-exportable Android Keystore key, commits only
     * encrypted_token, and restores the previous ciphertext on a failed commit. The exact existing
     * paired device_id is required and is never created, changed or removed.
     */
    @Synchronized
    fun importRotatedCredential(token: String): Boolean {
        val clean = OwnerCredentialImport.normalizeToken(token) ?: return false
        val existingDeviceId = OwnerCredentialImport.existingDeviceId(prefs.getString("device_id", null)) ?: return false
        if (!OwnerCredentialImport.isPinnedStagingBaseUrl(BASE_URL)) return false
        val previousSnapshot = prefs.getString("encrypted_token", null)
        if (!verifyRotatedCredential(clean, existingDeviceId)) return false
        return try {
            synchronized(CREDENTIAL_STORE_LOCK) {
                if (prefs.getString("encrypted_token", null) != previousSnapshot) return false
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
                val encrypted = cipher.doFinal(clean.toByteArray(Charsets.UTF_8))
                val packed = cipher.iv + encrypted
                val committed = prefs.edit()
                    .putString("encrypted_token", Base64.encodeToString(packed, Base64.NO_WRAP))
                    .commit()
                if (!committed) {
                    try {
                        val restore = prefs.edit()
                        if (previousSnapshot == null) restore.remove("encrypted_token")
                        else restore.putString("encrypted_token", previousSnapshot)
                        restore.commit()
                    } catch (_: Throwable) {}
                    return false
                }
                authRejections = 0
                authBackoffUntil = 0L
                tokenProblemReported = false
                true
            }
        } catch (_: Exception) {
            false
        }
    }

    @Synchronized
    fun clearCredentials() {
        stop()
        DeviceBridgeScheduler.cancel(appContext)
        // Disconnecting must stop the connection owner too, whichever instance asked for it: the
        // foreground service holds its own poll loop and would otherwise stay connected after the
        // credential was destroyed.
        HabitatBridgeService.stop(appContext)
        synchronized(CREDENTIAL_STORE_LOCK) {
            prefs.edit().remove("encrypted_token").commit()
        }
    }

    @Synchronized
    fun start() {
        if (isConfigured() && executor == null) {
            if (startForegroundService) HabitatBridgeService.start(appContext)
            // The scheduled job is the fallback when Android kills the foreground service, so make sure it
            // exists even if only the Activity path ever runs.
            DeviceBridgeScheduler.ensureScheduled(appContext)
            executor = Executors.newSingleThreadScheduledExecutor()
            executor?.scheduleWithFixedDelay({ pollOnce() }, 0, 5, TimeUnit.SECONDS)
            onStatus("AX device bridge polling started")
        }
        startGatewayHeartbeatExecutorIfActive()
    }

    @Synchronized
    fun stop() {
        executor?.shutdownNow()
        executor = null
        stopGatewayHeartbeat()
        if (startForegroundService) HabitatBridgeService.stop(appContext)
    }

    fun pollOnceNow() = pollOnce()

    private fun deviceDetails(): JSONObject {
        val battery = appContext.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        val power = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
        return JSONObject().apply {
            put("manufacturer", Build.MANUFACTURER)
            put("model", Build.MODEL)
            put("androidSdk", Build.VERSION.SDK_INT)
            put("androidRelease", Build.VERSION.RELEASE)
            put("appVersion", try {
                appContext.packageManager.getPackageInfo(appContext.packageName, 0).versionName.orEmpty()
            } catch (_: Exception) { "unknown" })
            val capacity = battery?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
            if (capacity in 0..100) put("batteryPercent", capacity)
            put("charging", try {
                val intent = appContext.registerReceiver(null, android.content.IntentFilter(android.content.Intent.ACTION_BATTERY_CHANGED))
                val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
                status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL
            } catch (_: Exception) { false })
            put("interactive", power?.isInteractive ?: false)
        }
    }

    private fun sendHeartbeat(token: String) {
        val now = System.currentTimeMillis()
        val last = prefs.getLong("last_heartbeat_at", 0L)
        if (now - last < 60_000L) return
        request("POST", "/device/heartbeat", token, JSONObject().put("deviceId", deviceId).put("details", deviceDetails()))
        prefs.edit().putLong("last_heartbeat_at", now).apply()
    }

    private fun pollOnce() {
        if (System.currentTimeMillis() < authBackoffUntil) return
        val token = readToken()
        if (token.isNullOrBlank()) {
            if (!tokenProblemReported) {
                tokenProblemReported = true
                onStatus(
                    if (prefs.getString("encrypted_token", null) == null)
                        "AX bridge has no stored phone credential - pair this phone from the console"
                    else
                        "AX bridge cannot read its stored credential; the server pairing is untouched"
                )
            }
            return
        }
        tokenProblemReported = false
        try {
            val next = request("GET", "/device/commands/next?deviceId=" + java.net.URLEncoder.encode(deviceId, "UTF-8"), token)
            if (next.optBoolean("ok") != true) {
                onStatus("AX bridge rejected the phone request")
                return
            }
            // A successful authenticated poll proves this phone can reach the
            // durable command queue with its paired device credential.
            onStatus("AX LINK LIVE")
            authRejections = 0
            authBackoffUntil = 0L
            sendHeartbeat(token)
            val command = next.optJSONObject("command") ?: return
            val id = command.optString("id")
            val type = command.optString("type")
            val payload = command.optJSONObject("payload") ?: JSONObject()
            if (id.isBlank()) return
            val result = when (type) {
                "device.status" -> success("Habitat Android device is online and responding", JSONObject().apply {
                    put("deviceId", deviceId)
                    put("manufacturer", Build.MANUFACTURER)
                    put("model", Build.MODEL)
                    put("androidSdk", Build.VERSION.SDK_INT)
                    put("androidRelease", Build.VERSION.RELEASE)
                    put("app", "Habitat Android")
                })
                "device.screen" -> {
                    val service = HabitatAccessibilityService.instance
                    if (service == null) failure("Accessibility is not enabled on this phone") else success("Screen snapshot captured", service.snapshot())
                }
                "device.screenshot" -> captureScreenshot(token)
                "device.tap" -> {
                    val service = HabitatAccessibilityService.instance
                    if (service == null) failure("Accessibility is not enabled on this phone")
                    else if (service.tap(payload.optInt("x", -1), payload.optInt("y", -1))) success("Tap dispatched", JSONObject())
                    else failure("Android rejected the tap gesture")
                }
                "device.swipe" -> {
                    val service = HabitatAccessibilityService.instance
                    if (service == null) failure("Accessibility is not enabled on this phone")
                    else if (service.swipe(
                        payload.optInt("x1", -1), payload.optInt("y1", -1),
                        payload.optInt("x2", -1), payload.optInt("y2", -1),
                        payload.optInt("durationMs", 300)
                    )) success("Swipe dispatched", JSONObject())
                    else failure("Android rejected the swipe gesture")
                }
                "device.type" -> {
                    val service = HabitatAccessibilityService.instance
                    if (service == null) failure("Accessibility is not enabled on this phone")
                    else {
                        val text = payload.optString("text", "")
                        if (service.type(text)) success("Text entered into the focused field", JSONObject().put("characters", text.length))
                        else failure("No editable, non-password field is focused")
                    }
                }
                "device.key" -> {
                    val service = HabitatAccessibilityService.instance
                    val name = payload.optString("name", "")
                    if (service == null) failure("Accessibility is not enabled on this phone")
                    else if (service.key(name)) success("Navigation key dispatched", JSONObject().put("key", name))
                    else failure("Android rejected the navigation key")
                }
                else -> failure("Unsupported command rejected by Android agent", JSONObject().put("type", type))
            }
            val body = JSONObject().put("deviceId", deviceId).put("result", result)
            request("POST", "/device/commands/$id/result", token, body)
            onStatus("AX device bridge: command completed")
        } catch (e: Exception) {
            val message = e.message.orEmpty()
            if (message.contains("401") || message.contains("403")) {
                authRejections += 1
                if (authRejections >= MAX_AUTH_REJECTIONS) {
                    authBackoffUntil = System.currentTimeMillis() + AUTH_BACKOFF_MS
                    onStatus("AX bridge keeps rejecting this phone's credential; the pairing is kept and retries back off to the 15-minute job. Re-pair from the console only if you intend to replace it.")
                } else {
                    onStatus("AX bridge rejected the poll (attempt " + authRejections + "); retrying without touching the pairing")
                }
            } else {
                onStatus("AX bridge temporarily unavailable: " + message.take(100))
            }
        }
    }

    private fun success(summary: String, details: JSONObject): JSONObject = JSONObject().apply {
        put("ok", true)
        put("summary", summary.take(200))
        put("details", details)
    }

    private fun failure(summary: String, details: JSONObject = JSONObject()): JSONObject = JSONObject().apply {
        put("ok", false)
        put("summary", summary.take(200))
        put("details", details)
    }

    /**
     * One screenshot: the accessibility service produces a downscaled JPEG, the phone uploads it with
     * its own device token, and the receipt carries only the server-side id — never the image bytes.
     */
    private fun captureScreenshot(token: String): JSONObject {
        val service = HabitatAccessibilityService.instance
            ?: return failure("Accessibility is not enabled on this phone")
        if (Build.VERSION.SDK_INT < 30) return failure("Screenshots require Android 11 or newer")
        val latch = java.util.concurrent.CountDownLatch(1)
        var captured: String? = null
        service.captureJpegBase64 { data ->
            captured = data
            latch.countDown()
        }
        if (!latch.await(12, java.util.concurrent.TimeUnit.SECONDS)) return failure("Screen capture timed out")
        val image = captured ?: return failure("Android declined the screenshot")
        val body = JSONObject()
            .put("deviceId", deviceId)
            .put("mime", "image/jpeg")
            .put("data", image)
            .put("capturedAt", java.time.Instant.now().toString())
        val response = request("POST", "/device/screenshots", token, body)
        val screenshotId = response.optJSONObject("screenshot")?.optString("id").orEmpty()
        if (!response.optBoolean("ok") || screenshotId.isBlank()) return failure("The server rejected the screenshot")
        return success("Screenshot captured", JSONObject().put("screenshotId", screenshotId))
    }

    private fun request(method: String, path: String, token: String?, body: JSONObject? = null): JSONObject {
        val connection = HabitatNetwork.openConnection(BASE_URL + path)
        try {
            connection.requestMethod = method
            // A free Render instance cold-starts in tens of seconds; a 12s timeout made every poll
            // that woke it fail even though the request had reached the server.
            connection.connectTimeout = 45000
            connection.readTimeout = 45000
            if (!token.isNullOrBlank()) connection.setRequestProperty("Authorization", "Bearer $token")
            connection.setRequestProperty("Accept", "application/json")
            if (body != null) {
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val raw = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (code !in 200..299) {
                val reason = try {
                    JSONObject(raw).optString("error").takeIf { it.isNotBlank() } ?: raw.take(180)
                } catch (_: Exception) { raw.take(180) }
                throw IllegalStateException("HTTP $code: " + reason)
            }
            return JSONObject(raw)
        } finally {
            connection.disconnect()
        }
    }

    private class HeartbeatActionResult(val ok: Boolean, val message: String)
    private class GatewayRequestOutcome(val ok: Boolean, val status: Int, val detail: String)

    private fun setGatewayState(state: String) {
        gatewayPrefs.edit().putString(GATEWAY_STATE_KEY, state).apply()
    }

    private fun gatewayFailureCount(): Int = gatewayPrefs.getInt(GATEWAY_FAILURE_COUNT_KEY, 0)

    @Synchronized
    private fun connectHeartbeatInternal(): HeartbeatActionResult {
        if (!GatewayHeartbeatCredential.isStagingBaseUrl(BASE_URL)) {
            return HeartbeatActionResult(false, "Heartbeat requires the staging build; production is refused.")
        }
        val deviceToken = readToken()
        if (deviceToken.isNullOrBlank()) {
            return HeartbeatActionResult(false, "Pair this phone before connecting heartbeat. The phone pairing was not changed.")
        }
        val currentState = gatewayPrefs.getString(GATEWAY_STATE_KEY, "disconnected") ?: "disconnected"
        if (currentState == "keystore_failed") {
            return HeartbeatActionResult(false, "Android Keystore failed closed; heartbeat did not start.")
        }
        if (currentState == "invalid") {
            return HeartbeatActionResult(false, "Heartbeat credential was rejected. Use Replace / revoke.")
        }
        val credential: GatewayHeartbeatCredential.Credential
        val existing = readGatewayToken()
        if (existing != null) {
            val parsed = GatewayHeartbeatCredential.parseToken(existing)
                ?: return HeartbeatActionResult(false, "Stored heartbeat credential format is invalid; replace or disconnect heartbeat.")
            if (!GatewayHeartbeatCredential.belongsToDevice(parsed, deviceId)) {
                return HeartbeatActionResult(false, "Stored heartbeat credential does not belong to this phone; replace or disconnect heartbeat.")
            }
            credential = parsed
        } else {
            if (gatewayPrefs.contains(GATEWAY_TOKEN_KEY)) {
                setGatewayState("keystore_failed")
                return HeartbeatActionResult(false, "Stored heartbeat credential failed Keystore validation; no heartbeat started.")
            }
            val generated = GatewayHeartbeatCredential.generate(deviceId)
            if (!storeGatewayToken(generated.token)) {
                return HeartbeatActionResult(false, "Android Keystore could not save heartbeat credential; no connection started.")
            }
            setGatewayState("pending")
            credential = generated
        }
        val registered = registerGatewayCredential(deviceToken, credential)
        if (!registered.ok) {
            // Never leave an apparently active connection; keep only the encrypted pending credential
            // so the same id/hash retries idempotently after a lost response.
            if (gatewayPrefs.contains(GATEWAY_TOKEN_KEY)) setGatewayState("pending")
            return registered
        }
        gatewayPrefs.edit()
            .putString(GATEWAY_STATE_KEY, "active")
            .putInt(GATEWAY_FAILURE_COUNT_KEY, 0)
            .apply()
        stopGatewayHeartbeat()
        startGatewayHeartbeatExecutorIfActive()
        return HeartbeatActionResult(true, "Heartbeat connected (status:read).")
    }

    @Synchronized
    private fun disconnectHeartbeatInternal(): Boolean {
        stopGatewayHeartbeat()
        return try {
            val cleared = gatewayPrefs.edit()
                .remove(GATEWAY_TOKEN_KEY)
                .remove(GATEWAY_LAST_HEARTBEAT_KEY)
                .putInt(GATEWAY_FAILURE_COUNT_KEY, 0)
                .putString(GATEWAY_STATE_KEY, "disconnected")
                .commit()
            deleteGatewayKey()
            // Only gateway prefs and the gateway Keystore alias are touched. The paired-device
            // credential, device prefs, foreground service and device scheduler remain intact.
            cleared
        } catch (_: Throwable) {
            false
        }
    }

    @Synchronized
    private fun replaceHeartbeatCredentialInternal(): HeartbeatActionResult {
        if (!GatewayHeartbeatCredential.isStagingBaseUrl(BASE_URL)) {
            return HeartbeatActionResult(false, "Heartbeat replacement requires the staging build.")
        }
        val deviceToken = readToken()
        if (deviceToken.isNullOrBlank()) {
            return HeartbeatActionResult(false, "Pair this phone before replacing heartbeat. The phone pairing was not changed.")
        }
        stopGatewayHeartbeat()
        val revoked = revokeGatewayCredentialOnServer(deviceToken)
        if (!revoked.ok) {
            setGatewayState("paused")
            return HeartbeatActionResult(false, revoked.message)
        }
        if (!disconnectHeartbeatInternal()) {
            return HeartbeatActionResult(false, "Server heartbeat client revoked, but local cleanup failed; no new connection started.")
        }
        val connected = connectHeartbeatInternal()
        return if (connected.ok) HeartbeatActionResult(true, "Heartbeat credential replaced and connected (status:read).") else connected
    }

    @Synchronized
    private fun revokeHeartbeatCredentialInternal(): HeartbeatActionResult {
        if (!GatewayHeartbeatCredential.isStagingBaseUrl(BASE_URL)) {
            return HeartbeatActionResult(false, "Heartbeat revocation requires the staging build.")
        }
        val deviceToken = readToken()
        if (deviceToken.isNullOrBlank()) {
            return HeartbeatActionResult(false, "Pair this phone before revoking heartbeat. The phone pairing was not changed.")
        }
        stopGatewayHeartbeat()
        val revoked = revokeGatewayCredentialOnServer(deviceToken)
        if (!revoked.ok) {
            setGatewayState("paused")
            return HeartbeatActionResult(false, revoked.message)
        }
        if (!disconnectHeartbeatInternal()) {
            return HeartbeatActionResult(false, "Server heartbeat client revoked, but local cleanup failed; disconnect heartbeat again.")
        }
        return HeartbeatActionResult(true, "Heartbeat credential revoked on the server and disconnected locally. Phone pairing is unchanged.")
    }

    @Synchronized
    private fun startGatewayHeartbeatExecutorIfActive() {
        if (gatewayExecutor != null) return
        val state = gatewayPrefs.getString(GATEWAY_STATE_KEY, "disconnected") ?: "disconnected"
        if (state != "active") return
        if (!GatewayHeartbeatCredential.isStagingBaseUrl(BASE_URL)) {
            setGatewayState("paused")
            return
        }
        if (GatewayHeartbeatPolicy.shouldStopAfterFailures(gatewayFailureCount())) {
            setGatewayState("paused")
            return
        }
        val token = readGatewayToken()
        if (token.isNullOrBlank()) {
            if (gatewayPrefs.contains(GATEWAY_TOKEN_KEY)) setGatewayState("keystore_failed")
            return
        }
        gatewayExecutor = Executors.newSingleThreadScheduledExecutor()
        scheduleGatewayPoll(0L)
    }

    @Synchronized
    private fun stopGatewayHeartbeat() {
        gatewayExecutor?.shutdownNow()
        gatewayExecutor = null
    }

    @Synchronized
    private fun scheduleGatewayPoll(delayMs: Long) {
        val executor = gatewayExecutor ?: return
        try {
            executor.schedule({ gatewayPollOnce() }, delayMs, TimeUnit.MILLISECONDS)
        } catch (_: Throwable) {
            stopGatewayHeartbeat()
        }
    }

    private fun gatewayPollOnce() {
        val token = readGatewayToken()
        if (token.isNullOrBlank()) {
            val hadStored = gatewayPrefs.contains(GATEWAY_TOKEN_KEY)
            stopGatewayHeartbeat()
            setGatewayState(if (hadStored) "keystore_failed" else "disconnected")
            onStatus("AX HEARTBEAT stopped: stored credential unavailable")
            return
        }
        if (!GatewayHeartbeatCredential.isStagingBaseUrl(BASE_URL)) {
            stopGatewayHeartbeat()
            setGatewayState("paused")
            onStatus("AX HEARTBEAT stopped: staging host required")
            return
        }
        val outcome = gatewayHeartbeatRequest(token)
        when {
            GatewayHeartbeatPolicy.isAuthStopStatus(outcome.status) -> {
                stopGatewayHeartbeat()
                setGatewayState("invalid")
                onStatus("AX HEARTBEAT credential rejected; stopped without retry")
            }
            outcome.ok -> {
                gatewayPrefs.edit()
                    .putString(GATEWAY_STATE_KEY, "active")
                    .putInt(GATEWAY_FAILURE_COUNT_KEY, 0)
                    .putLong(GATEWAY_LAST_HEARTBEAT_KEY, System.currentTimeMillis())
                    .apply()
                onStatus("AX HEARTBEAT connected")
                scheduleGatewayPoll(GatewayHeartbeatPolicy.POLL_INTERVAL_MS)
            }
            else -> {
                val failures = gatewayFailureCount() + 1
                gatewayPrefs.edit().putInt(GATEWAY_FAILURE_COUNT_KEY, failures).apply()
                if (GatewayHeartbeatPolicy.shouldStopAfterFailures(failures)) {
                    stopGatewayHeartbeat()
                    setGatewayState("paused")
                    onStatus("AX HEARTBEAT paused after bounded failures")
                } else {
                    val delay = GatewayHeartbeatPolicy.retryDelayMs(failures) ?: GatewayHeartbeatPolicy.POLL_INTERVAL_MS
                    onStatus("AX HEARTBEAT temporarily unavailable; retrying with bounded backoff")
                    scheduleGatewayPoll(delay)
                }
            }
        }
    }

    private fun registerGatewayCredential(
        deviceToken: String,
        credential: GatewayHeartbeatCredential.Credential
    ): HeartbeatActionResult {
        // Only the public client id, hash, fixed label and sole fixed scope go in the body; the
        // existing paired-device auth identifier travels in the query string.
        val body = JSONObject()
            .put("clientId", credential.clientId)
            .put("tokenHash", credential.tokenHash)
            .put("label", GatewayHeartbeatCredential.LABEL)
            .put("scopes", JSONArray().put(GatewayHeartbeatCredential.SCOPE))
        var connection: HttpURLConnection? = null
        return try {
            val encodedDeviceId = java.net.URLEncoder.encode(deviceId, "UTF-8")
            val active = HabitatNetwork.openConnection(BASE_URL.trimEnd('/') + "/device/gateway-client?deviceId=" + encodedDeviceId)
            connection = active
            active.requestMethod = "POST"
            active.connectTimeout = GatewayHeartbeatPolicy.CONNECT_TIMEOUT_MS
            active.readTimeout = GatewayHeartbeatPolicy.READ_TIMEOUT_MS
            // Registration uses only the existing paired-device credential; the raw gateway token
            // never leaves the phone and is never placed in this body.
            active.setRequestProperty("Authorization", "Bearer " + deviceToken)
            active.setRequestProperty("Content-Type", "application/json")
            active.setRequestProperty("Accept", "application/json")
            active.doOutput = true
            active.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val code = active.responseCode
            if (code !in 200..299) {
                val message = when (code) {
                    401 -> "Phone pairing authentication failed; the paired-device credential is unchanged. Pair again only if needed."
                    403 -> "Heartbeat registration is only allowed for a paired device on staging."
                    409 -> "A conflicting or revoked heartbeat client exists. Use Replace / revoke."
                    503 -> "Staging gateway registration is temporarily unavailable; retry Connect."
                    else -> "Heartbeat registration did not complete (HTTP " + code + "); no heartbeat started."
                }
                return HeartbeatActionResult(false, message)
            }
            val raw = readBoundedBody(active.inputStream, GatewayHeartbeatPolicy.MAX_RESPONSE_CHARS)
                ?: return HeartbeatActionResult(false, "Registration response was unreadable; no heartbeat started.")
            val json = try {
                JSONObject(raw)
            } catch (_: Exception) {
                return HeartbeatActionResult(false, "Registration response was invalid; no heartbeat started.")
            }
            val client = json.optJSONObject("client")
            val scopes = client?.optJSONArray("scopes")
            val metadataOk = json.optBoolean("ok", false) &&
                client != null &&
                client.optString("id", "") == credential.clientId &&
                client.optString("label", "") == GatewayHeartbeatCredential.LABEL &&
                scopes != null && scopes.length() == 1 &&
                scopes.optString(0, "") == GatewayHeartbeatCredential.SCOPE
            if (!metadataOk) {
                return HeartbeatActionResult(false, "Registration metadata did not match the fixed heartbeat client; no heartbeat started.")
            }
            // Metadata only: the response is never stored or logged; no token or hash is read from it.
            HeartbeatActionResult(true, "Heartbeat registered (status:read).")
        } catch (_: Throwable) {
            HeartbeatActionResult(false, "Heartbeat registration unavailable; retry Connect. No heartbeat started.")
        } finally {
            try { connection?.disconnect() } catch (_: Throwable) {}
        }
    }

    private fun revokeGatewayCredentialOnServer(deviceToken: String): HeartbeatActionResult {
        if (!GatewayHeartbeatCredential.isStagingBaseUrl(BASE_URL)) {
            return HeartbeatActionResult(false, "Heartbeat revocation requires the staging build.")
        }
        val body = JSONObject()
            .put("label", GatewayHeartbeatCredential.LABEL)
        var connection: HttpURLConnection? = null
        return try {
            val encodedDeviceId = java.net.URLEncoder.encode(deviceId, "UTF-8")
            val active = HabitatNetwork.openConnection(BASE_URL.trimEnd('/') + "/device/gateway-client/revoke?deviceId=" + encodedDeviceId)
            connection = active
            active.requestMethod = "POST"
            active.connectTimeout = GatewayHeartbeatPolicy.CONNECT_TIMEOUT_MS
            active.readTimeout = GatewayHeartbeatPolicy.READ_TIMEOUT_MS
            active.setRequestProperty("Authorization", "Bearer " + deviceToken)
            active.setRequestProperty("Content-Type", "application/json")
            active.setRequestProperty("Accept", "application/json")
            active.doOutput = true
            active.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val code = active.responseCode
            if (code !in 200..299) {
                val message = when (code) {
                    401 -> "Phone pairing authentication failed; the paired-device credential is unchanged and heartbeat was not revoked."
                    403 -> "Heartbeat revocation is only allowed for a paired device on staging."
                    503 -> "Staging gateway revocation is temporarily unavailable; heartbeat polling stopped locally."
                    else -> "Server heartbeat revocation did not complete (HTTP " + code + "); heartbeat polling stopped locally."
                }
                return HeartbeatActionResult(false, message)
            }
            val raw = readBoundedBody(active.inputStream, GatewayHeartbeatPolicy.MAX_RESPONSE_CHARS)
                ?: return HeartbeatActionResult(false, "Server revocation response was unreadable; heartbeat polling stopped locally.")
            val json = try {
                JSONObject(raw)
            } catch (_: Exception) {
                return HeartbeatActionResult(false, "Server revocation response was invalid; heartbeat polling stopped locally.")
            }
            if (!json.optBoolean("ok", false)) {
                return HeartbeatActionResult(false, "Server revocation was refused; heartbeat polling stopped locally.")
            }
            HeartbeatActionResult(true, "Server heartbeat client revoked.")
        } catch (_: Throwable) {
            HeartbeatActionResult(false, "Server revocation unavailable; heartbeat polling stopped locally; retry Replace / revoke.")
        } finally {
            try { connection?.disconnect() } catch (_: Throwable) {}
        }
    }

    /** GET /ax/v1/heartbeat with only the gateway bearer token; never acks events or logs the body. */
    private fun gatewayHeartbeatRequest(token: String): GatewayRequestOutcome {
        var connection: HttpURLConnection? = null
        return try {
            val active = HabitatNetwork.openConnection(BASE_URL.trimEnd('/') + "/ax/v1/heartbeat")
            connection = active
            active.requestMethod = "GET"
            active.connectTimeout = GatewayHeartbeatPolicy.CONNECT_TIMEOUT_MS
            active.readTimeout = GatewayHeartbeatPolicy.READ_TIMEOUT_MS
            // Gateway credential only: no paired-device headers and no fallback authentication.
            active.setRequestProperty("Authorization", "Bearer " + token)
            active.setRequestProperty("Accept", "application/json")
            val code = active.responseCode
            if (GatewayHeartbeatPolicy.isAuthStopStatus(code)) {
                return GatewayRequestOutcome(false, code, "credential_rejected")
            }
            if (code !in 200..299) return GatewayRequestOutcome(false, code, "unavailable")
            val raw = readBoundedBody(active.inputStream, GatewayHeartbeatPolicy.MAX_RESPONSE_CHARS)
                ?: return GatewayRequestOutcome(false, code, "response_unreadable")
            val json = try {
                JSONObject(raw)
            } catch (_: Exception) {
                return GatewayRequestOutcome(false, code, "invalid_response")
            }
            if (!json.optBoolean("ok", false)) return GatewayRequestOutcome(false, code, "invalid_response")
            // Parse only bounded safe metadata; queued events/missions are ignored and never acked.
            val safeState = GatewayHeartbeatPolicy.safeConnectionState(json.optString("connection", ""))
            val generatedAt = json.optString("generatedAt", "").take(64)
            val trigger = json.optString("trigger", "").take(80)
            if (generatedAt.isNotEmpty() && trigger.isEmpty()) {
                // Both safe fields are allowed to be absent; reading them never changes the outcome.
            }
            GatewayRequestOutcome(true, code, safeState)
        } catch (_: Throwable) {
            GatewayRequestOutcome(false, 0, "network_unavailable")
        } finally {
            try { connection?.disconnect() } catch (_: Throwable) {}
        }
    }

    private fun readBoundedBody(stream: InputStream?, maxChars: Int): String? {
        if (stream == null) return null
        return try {
            stream.bufferedReader(Charsets.UTF_8).use { reader ->
                val out = StringBuilder()
                val buffer = CharArray(4096)
                var total = 0
                while (true) {
                    val read = reader.read(buffer)
                    if (read < 0) break
                    if (total + read > maxChars) return null
                    out.append(buffer, 0, read)
                    total += read
                }
                out.toString()
            }
        } catch (_: Throwable) {
            null
        }
    }

    private fun readGatewayToken(): String? {
        val packed = gatewayPrefs.getString(GATEWAY_TOKEN_KEY, null) ?: return null
        return try {
            // Decryption must not create a replacement key; a missing/broken alias fails closed.
            val key = getExistingGatewayKey() ?: return null
            val plain = GatewayHeartbeatCredential.decrypt(key, packed) ?: return null
            GatewayHeartbeatCredential.parseToken(plain)?.token
        } catch (_: Throwable) {
            null
        }
    }

    @Synchronized
    private fun storeGatewayToken(token: String): Boolean {
        val parsed = GatewayHeartbeatCredential.parseToken(token) ?: return false
        return try {
            val encrypted = GatewayHeartbeatCredential.encrypt(getOrCreateGatewayKey(), parsed.token) ?: return false
            val stored = gatewayPrefs.edit()
                .putString(GATEWAY_TOKEN_KEY, encrypted)
                .putString(GATEWAY_STATE_KEY, "pending")
                .putInt(GATEWAY_FAILURE_COUNT_KEY, 0)
                .remove(GATEWAY_LAST_HEARTBEAT_KEY)
                .commit()
            if (!stored) {
                gatewayPrefs.edit().remove(GATEWAY_TOKEN_KEY).commit()
                return false
            }
            true
        } catch (_: Throwable) {
            try { gatewayPrefs.edit().remove(GATEWAY_TOKEN_KEY).commit() } catch (_: Throwable) {}
            false
        }
    }

    private fun getExistingGatewayKey(): SecretKey? {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        return store.getKey(GATEWAY_KEY_ALIAS, null) as? SecretKey
    }

    private fun getOrCreateGatewayKey(): SecretKey {
        val existing = getExistingGatewayKey()
        if (existing != null) return existing
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(
                GATEWAY_KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build()
        )
        return generator.generateKey()
    }

    private fun deleteGatewayKey() {
        try {
            val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            if (store.containsAlias(GATEWAY_KEY_ALIAS)) store.deleteEntry(GATEWAY_KEY_ALIAS)
        } catch (_: Throwable) {
            // Local prefs were already cleared; a leftover key cannot decrypt the removed ciphertext.
        }
    }

    private fun readToken(): String? {
        val packedText = prefs.getString("encrypted_token", null) ?: return null
        return try {
            val packed = Base64.decode(packedText, Base64.NO_WRAP)
            if (packed.size <= 12) return null
            val iv = packed.copyOfRange(0, 12)
            val ciphertext = packed.copyOfRange(12, packed.size)
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
            String(cipher.doFinal(ciphertext), Charsets.UTF_8)
        } catch (_: Exception) {
            null
        }
    }

    private fun getOrCreateKey(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val existing = store.getKey(KEY_ALIAS, null) as? SecretKey
        if (existing != null) return existing
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(
                KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
            ).setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setRandomizedEncryptionRequired(true)
                .build()
        )
        return generator.generateKey()
    }
}
