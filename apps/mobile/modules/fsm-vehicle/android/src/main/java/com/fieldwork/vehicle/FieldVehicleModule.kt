package com.fieldwork.vehicle

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.json.JSONObject

class FieldVehicleModule : Module() {
    private fun store() = VehicleStore(requireNotNull(appContext.reactContext))

    override fun definition() = ModuleDefinition {
        Name("FieldVehicle")
        AsyncFunction("set") { raw: String -> store().install(JSONObject(raw)) }
        AsyncFunction("status") { owner: String -> store().status(owner) }
        AsyncFunction("clear") { store().clear() }
        AsyncFunction("refresh") {
            store().refresh()
            Unit
        }
    }
}
