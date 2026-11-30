package com.fieldwork.vehicle

import android.app.KeyguardManager
import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.net.HttpURLConnection
import java.net.URL
import java.security.KeyStore
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.util.Locale
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

internal fun text(en: String, es: String) = if (Locale.getDefault().language == "es") es else en

internal class VehicleStore(private val context: Context) {
    private val prefs = context.getSharedPreferences("fieldwork.vehicle", Context.MODE_PRIVATE)
    private val manager = context.getSystemService(KeyguardManager::class.java)

    fun unlocked() = manager.isDeviceSecure && !manager.isDeviceLocked

    private fun secret(): SecretKey {
        val keys = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val existing = keys.getKey(ALIAS, null) as? SecretKey
        if (existing != null) return existing
        val builder =
            KeyGenParameterSpec.Builder(
                    ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        if (Build.VERSION.SDK_INT >= 28) builder.setUnlockedDeviceRequired(true)
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").run {
            init(builder.build())
            generateKey()
        }
    }

    fun read(): JSONObject? =
        synchronized(lock) {
            if (!unlocked()) return@synchronized null
            val body = prefs.getString("payload", null) ?: return@synchronized null
            val iv = prefs.getString("iv", null) ?: return@synchronized null
            runCatching {
                val cipher = Cipher.getInstance("AES/GCM/NoPadding")
                cipher.init(
                    Cipher.DECRYPT_MODE,
                    secret(),
                    GCMParameterSpec(128, Base64.decode(iv, Base64.NO_WRAP)),
                )
                JSONObject(
                    String(cipher.doFinal(Base64.decode(body, Base64.NO_WRAP)), Charsets.UTF_8)
                )
            }
                .getOrNull()
        }

    fun clear() =
        synchronized(lock) {
            prefs.edit().clear().commit()
            Unit
        }

    fun valid(itinerary: JSONObject): Boolean = runCatching {
        Instant.parse(itinerary.getString("expiresAt")).isAfter(Instant.now()) &&
            itinerary.getString("localDay") ==
                LocalDate.now(ZoneId.of(itinerary.getString("timezone"))).toString()
    }
        .getOrDefault(false)

    fun status(owner: String): String {
        val data = read() ?: return "off"
        if (data.getString("owner") != owner) {
            clear()
            return "off"
        }
        return if (valid(data.getJSONObject("itinerary"))) "enabled" else "expired"
    }

    fun install(data: JSONObject) =
        synchronized(lock) {
            check(unlocked()) {
                text(
                    "Unlock a phone with a screen lock to share visits.",
                    "Desbloquea un teléfono protegido para compartir visitas.",
                )
            }
            val url = URL(data.getString("origin"))
            val debug =
                (context.applicationInfo.flags and
                    android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0
            require(
                url.userInfo == null &&
                    (url.protocol == "https" ||
                        debug &&
                            url.protocol == "http" &&
                            url.host in setOf("localhost", "127.0.0.1", "10.0.2.2"))
            )
            require(
                data.getString("credential").startsWith("vc1.") &&
                    valid(data.getJSONObject("itinerary"))
            )
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, secret())
            val bytes = cipher.doFinal(data.toString().toByteArray(Charsets.UTF_8))
            check(
                prefs
                    .edit()
                    .putString("payload", Base64.encodeToString(bytes, Base64.NO_WRAP))
                    .putString("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP))
                    .commit()
            )
        }

    private fun call(data: JSONObject, path: String, payload: JSONObject?): JSONObject {
        val url = URL(data.getString("origin").trimEnd('/') + path)
        val http = url.openConnection() as HttpURLConnection
        try {
            http.instanceFollowRedirects = false
            http.connectTimeout = 6000
            http.readTimeout = 6000
            http.setRequestProperty("Authorization", "Bearer " + data.getString("credential"))
            if (payload != null) {
                http.requestMethod = "POST"
                http.doOutput = true
                http.setRequestProperty("Content-Type", "application/json")
                http.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
            }
            val code = http.responseCode
            if (read()?.optString("credential") != data.getString("credential"))
                throw IllegalStateException("Session changed")
            if (code == 401 || code == 403) {
                clear()
                throw IllegalStateException(
                    text("Refresh access in Fieldwork.", "Renueva el acceso en Fieldwork.")
                )
            }
            if (code !in 200..299)
                throw IllegalStateException(
                    text("This action is unavailable.", "Esta acción no está disponible.")
                )
            return http.inputStream.bufferedReader().use { JSONObject(it.readText()) }
        } finally {
            http.disconnect()
        }
    }

    fun refresh(): JSONObject {
        val data =
            read()
                ?: throw IllegalStateException(
                    text(
                        "Enable vehicle display on your unlocked phone.",
                        "Activa la pantalla del vehículo en el teléfono desbloqueado.",
                    )
                )
        val previous = data.getJSONObject("itinerary")
        require(valid(previous)) {
            text("Refresh your itinerary in Fieldwork.", "Actualiza el itinerario en Fieldwork.")
        }
        try {
            val fresh = call(data, "/v1/vehicle/itinerary", null)
            synchronized(lock) {
                if (read()?.optString("credential") != data.getString("credential"))
                    throw IllegalStateException("Session changed")
                install(data.put("itinerary", fresh).put("verifiedAt", System.currentTimeMillis()))
            }
            return fresh
        } catch (e: java.io.IOException) {
            val current = read()
            if (
                current?.optString("credential") == data.optString("credential") &&
                    valid(previous) &&
                    System.currentTimeMillis() - data.optLong("verifiedAt") < 900000
            )
                return previous
            throw e
        }
    }

    fun action(id: String, kind: String, eta: Int? = null): JSONObject {
        val d = read() ?: throw IllegalStateException("Session unavailable")
        require(valid(d.getJSONObject("itinerary")))
        val input =
            JSONObject()
                .put("visitId", id)
                .put("commandId", UUID.randomUUID().toString())
                .put("action", kind)
        if (eta != null) input.put("etaMinutes", eta)
        return call(d, "/v1/vehicle/action", input)
    }

    companion object {
        private const val ALIAS = "fieldwork-vehicle-v1"
        private val lock = Any()
    }
}
