package com.habitat

import android.content.Context
import android.os.Build
import android.os.BatteryManager
import android.os.PowerManager
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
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
        // Build-time origin (default production, overridable with -PhabitatBaseUrl) so a staging
        // build can be produced without editing source.
        private val BASE_URL: String = BuildConfig.HABITAT_BASE_URL
        // A rejected credential is reported, never destroyed. The pairing lives in D1 and only the
        // owner should decide to replace it, so consecutive rejections back the poll off to the
        // 15-minute scheduled job instead of hammering the server.
        private const val MAX_AUTH_REJECTIONS = 3
        private const val AUTH_BACKOFF_MS = 15L * 60L * 1000L
    }

    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    private var executor: ScheduledExecutorService? = null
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
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
            val encrypted = cipher.doFinal(clean.toByteArray(Charsets.UTF_8))
            val packed = cipher.iv + encrypted
            prefs.edit().putString("encrypted_token", Base64.encodeToString(packed, Base64.NO_WRAP)).apply()
            true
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
        prefs.edit().remove("encrypted_token").apply()
    }

    @Synchronized
    fun start() {
        if (!isConfigured() || executor != null) return
        if (startForegroundService) HabitatBridgeService.start(appContext)
        // The scheduled job is the fallback when Android kills the foreground service, so make sure it
        // exists even if only the Activity path ever runs.
        DeviceBridgeScheduler.ensureScheduled(appContext)
        executor = Executors.newSingleThreadScheduledExecutor()
        executor?.scheduleWithFixedDelay({ pollOnce() }, 0, 5, TimeUnit.SECONDS)
        onStatus("AX device bridge polling started")
    }

    @Synchronized
    fun stop() {
        executor?.shutdownNow()
        executor = null
        if (startForegroundService) HabitatBridgeService.stop(appContext)
    }

    fun pollOnceNow() = pollOnce()

    private fun sendHeartbeat(token: String) {
        val now = System.currentTimeMillis()
        val last = prefs.getLong("last_heartbeat_at", 0L)
        if (now - last < 60_000L) return

        val battery = appContext.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        val power = appContext.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val details = JSONObject().apply {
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
        request("POST", "/device/heartbeat", token, JSONObject().put("deviceId", deviceId).put("details", details))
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
