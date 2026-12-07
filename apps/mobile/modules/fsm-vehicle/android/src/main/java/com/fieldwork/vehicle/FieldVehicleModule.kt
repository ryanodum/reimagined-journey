package com.fieldwork.vehicle

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

class FieldVehicleModule : Module() {
    private fun store() = VehicleStore(requireNotNull(appContext.reactContext))

    override fun definition() = ModuleDefinition {
        Name("FieldVehicle")
        Function("clockEvidence") {
            val resolver = requireNotNull(appContext.reactContext).contentResolver
            val boot = android.provider.Settings.Global.getInt(resolver, android.provider.Settings.Global.BOOT_COUNT, -1)
            val device = android.provider.Settings.Secure.getString(resolver, android.provider.Settings.Secure.ANDROID_ID)
            if (boot < 0 || device == null) null else mapOf(
                "bootId" to java.util.UUID.nameUUIDFromBytes("$device/$boot".toByteArray()).toString(),
                "monotonicMs" to android.os.SystemClock.elapsedRealtime()
            )
        }
        AsyncFunction("set") { raw: String -> store().install(JSONObject(raw)) }
        AsyncFunction("status") { owner: String -> store().status(owner) }
        AsyncFunction("clear") { store().clear() }
        AsyncFunction("refresh") {
            store().refresh()
            Unit
        }
    }
}
