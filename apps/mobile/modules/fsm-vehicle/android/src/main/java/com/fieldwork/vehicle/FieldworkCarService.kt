package com.fieldwork.vehicle

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.car.app.CarAppService
import androidx.car.app.CarContext
import androidx.car.app.CarToast
import androidx.car.app.Screen
import androidx.car.app.Session
import androidx.car.app.constraints.ConstraintManager
import androidx.car.app.model.Action
import androidx.car.app.model.ItemList
import androidx.car.app.model.ListTemplate
import androidx.car.app.model.Row
import androidx.car.app.model.Template
import androidx.car.app.validation.HostValidator
import androidx.core.content.ContextCompat
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import java.util.concurrent.Executors
import org.json.JSONObject

class FieldworkCarService : CarAppService() {
    override fun createHostValidator(): HostValidator =
        HostValidator.Builder(this)
            .addAllowedHosts(androidx.car.app.R.array.hosts_allowlist_sample)
            .build()

    override fun onCreateSession(): Session =
        object : Session() {
            override fun onCreateScreen(intent: Intent): Screen = VehicleScreen(carContext)
        }
}

private class VehicleScreen(
    ctx: CarContext,
    private val visitId: String? = null,
    private val chooseEta: Boolean = false,
) : Screen(ctx) {
    private val store = VehicleStore(ctx)
    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private var page = 0
    private var working = false
    private var closed = false
    private var status: String? = null
    private val heartbeat =
        object : Runnable {
            override fun run() {
                if (!closed) {
                    val d = store.read()
                    if (d != null && System.currentTimeMillis() - d.optLong("verifiedAt") > 300000)
                        refresh()
                    invalidate()
                    main.postDelayed(this, 15000)
                }
            }
        }
    private val lockChanges =
        object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                if (!closed) invalidate()
            }
        }
    private var observingLock = false

    init {
        lifecycle.addObserver(
            object : DefaultLifecycleObserver {
                override fun onStart(owner: LifecycleOwner) {
                    if (!observingLock) {
                        ContextCompat.registerReceiver(
                            carContext,
                            lockChanges,
                            IntentFilter().apply {
                                addAction(Intent.ACTION_SCREEN_OFF)
                                addAction(Intent.ACTION_USER_PRESENT)
                            },
                            ContextCompat.RECEIVER_NOT_EXPORTED,
                        )
                        observingLock = true
                    }
                    main.removeCallbacks(heartbeat)
                    heartbeat.run()
                    refresh()
                }

                override fun onStop(owner: LifecycleOwner) {
                    if (observingLock) {
                        carContext.unregisterReceiver(lockChanges)
                        observingLock = false
                    }
                    main.removeCallbacks(heartbeat)
                }

                override fun onDestroy(owner: LifecycleOwner) {
                    closed = true
                    main.removeCallbacks(heartbeat)
                    io.shutdownNow()
                }
            }
        )
    }

    private fun update(work: () -> Unit) {
        if (working || closed) return
        working = true
        io.execute {
            try {
                work()
            } catch (e: Exception) {
                main.post {
                    status =
                        e.localizedMessage
                            ?: text("Reconnect to Fieldwork.", "Vuelve a conectarte a Fieldwork.")
                }
            } finally {
                main.post {
                    working = false
                    if (!closed) invalidate()
                }
            }
        }
    }

    private fun refresh() {
        update {
            store.refresh()
            main.post { status = null }
        }
    }

    private fun row(label: String, detail: String? = null, action: (() -> Unit)? = null): Row {
        val row = Row.Builder().setTitle(label)
        if (!detail.isNullOrBlank()) row.addText(detail)
        if (action != null) row.setOnClickListener { action() }
        return row.build()
    }

    private fun toast(msg: String) {
        if (!closed) CarToast.makeText(carContext, msg, CarToast.LENGTH_SHORT).show()
    }

    private fun call(visit: JSONObject) {
        update {
            val dial = store.action(visit.getString("id"), "call").getString("dial")
            require(dial.matches(Regex("^[+][1-9][0-9]{7,14}$")))
            main.post {
                if (!closed && store.unlocked())
                    runCatching {
                            carContext.startCarApp(
                                Intent(Intent.ACTION_DIAL, Uri.fromParts("tel", dial, null))
                            )
                        }
                        .onFailure {
                            toast(text("No dialer available.", "No hay marcador disponible."))
                        }
            }
        }
    }

    private fun navigate(selected: JSONObject) {
        update {
            val visits = store.refresh().getJSONArray("visits")
            val v =
                (0 until visits.length())
                    .map { visits.getJSONObject(it) }
                    .firstOrNull { it.getString("id") == selected.getString("id") }
                    ?: throw IllegalStateException(
                        text("Visit unavailable.", "Visita no disponible.")
                    )
            val q =
                if (!v.isNull("latitude") && !v.isNull("longitude"))
                    "${v.getDouble("latitude")},${v.getDouble("longitude")}"
                else v.getString("address")
            main.post {
                if (!closed && store.unlocked())
                    runCatching {
                            carContext.startCarApp(
                                Intent(
                                    CarContext.ACTION_NAVIGATE,
                                    Uri.parse("geo:0,0?q=" + Uri.encode(q)),
                                )
                            )
                        }
                        .onFailure {
                            toast(text("Navigation unavailable.", "Navegación no disponible."))
                        }
            }
        }
    }

    private fun send(visit: JSONObject, mins: Int) {
        update {
            store.action(visit.getString("id"), "notify", mins)
            main.post {
                toast(text("Arrival message submitted.", "Mensaje de llegada registrado."))
            }
        }
    }

    override fun onGetTemplate(): Template {
        val list = ItemList.Builder()
        val data = store.read()
        val itinerary = data?.optJSONObject("itinerary")
        var title = text("Today’s visits", "Visitas de hoy")
        if (
            itinerary == null ||
                !store.valid(itinerary) ||
                System.currentTimeMillis() - (data?.optLong("verifiedAt") ?: 0) > 900000
        ) {
            list.setNoItemsMessage(
                text(
                    "Unlock the phone and refresh vehicle display in Fieldwork.",
                    "Desbloquea el teléfono y actualiza la pantalla del vehículo en Fieldwork.",
                )
            )
        } else {
            val source = itinerary.getJSONArray("visits")
            val visits = (0 until source.length()).map { source.getJSONObject(it) }
            val visit = visits.firstOrNull { it.getString("id") == visitId }
            when {
                visitId == null -> {
                    val limit =
                        carContext
                            .getCarService(ConstraintManager::class.java)
                            .getContentLimit(ConstraintManager.CONTENT_LIMIT_TYPE_LIST)
                    val size = (limit - 2).coerceAtLeast(1)
                    val maxPage = (visits.size - 1).coerceAtLeast(0) / size
                    page = page.coerceIn(0, maxPage)
                    if (page > 0)
                        list.addItem(
                            row(text("Previous visits", "Visitas anteriores")) {
                                page--
                                invalidate()
                            }
                        )
                    visits.drop(page * size).take(size).forEach { v ->
                        list.addItem(
                            row(v.getString("title"), v.getString("address")) {
                                screenManager.push(VehicleScreen(carContext, v.getString("id")))
                            }
                        )
                    }
                    if (page < maxPage)
                        list.addItem(
                            row(text("More visits", "Más visitas")) {
                                page++
                                invalidate()
                            }
                        )
                    if (visits.isEmpty())
                        list.setNoItemsMessage(
                            text("No open visits today.", "No hay visitas abiertas hoy.")
                        )
                }
                visit == null ->
                    list.setNoItemsMessage(
                        text("Visit no longer available.", "La visita ya no está disponible.")
                    )
                chooseEta -> {
                    title = text("Confirm arrival message", "Confirmar aviso de llegada")
                    for (mins in listOf(5, 15, 30)) list.addItem(
                        row(text("Send ETA · $mins minutes", "Enviar llegada · $mins minutos")) {
                            send(visit, mins)
                        }
                    )
                }
                else -> {
                    title = visit.getString("title")
                    list.addItem(
                        row(text("Directions", "Cómo llegar"), visit.getString("address")) {
                            navigate(visit)
                        }
                    )
                    if (visit.optBoolean("canCall"))
                        list.addItem(
                            row(text("Call customer", "Llamar al cliente")) { call(visit) }
                        )
                    if (visit.optBoolean("canNotify"))
                        list.addItem(
                            row(text("On my way", "En camino")) {
                                screenManager.push(VehicleScreen(carContext, visitId, true))
                            }
                        )
                }
            }
        }
        status?.let {
            toast(it)
            status = null
        }
        return ListTemplate.Builder()
            .setTitle(title)
            .setHeaderAction(if (visitId == null) Action.APP_ICON else Action.BACK)
            .setSingleList(list.build())
            .build()
    }
}
