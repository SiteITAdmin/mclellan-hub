package scot.mclellan.boox

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.text.InputType
import android.view.View
import android.view.WindowManager
import android.widget.*
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.UUID
import java.util.concurrent.Executors

class MainActivity : Activity() {
    private lateinit var store: HubStore
    private lateinit var root: LinearLayout
    private lateinit var content: LinearLayout
    private lateinit var status: TextView
    private val main = Handler(Looper.getMainLooper())
    private val network = Executors.newSingleThreadExecutor()
    private var data: JSONObject? = null
    private var selected = today()
    private var section = "Today"
    private var space = "work"
    private var scope = "both"
    private var meeting: JSONObject? = null
    private var returnTo = "Today"
    private var lastDay = today()
    private var syncing = false
    private var started = false
    private var message = ""
    private val refresh = object : Runnable {
        override fun run() { sync(); main.postDelayed(this, 10 * 60 * 1000L) }
    }

    private fun today() = LocalDate.now(ZoneId.of("Europe/Dublin")).toString()
    private fun dp(n: Int) = (n * resources.displayMetrics.density).toInt()
    private fun JSONArray.objects() = (0 until length()).mapNotNull { optJSONObject(it) }
    private fun JSONArray.strings() = (0 until length()).map { optString(it) }.filter { it.isNotBlank() }
    private fun JSONObject.array(key: String) = optJSONArray(key) ?: JSONArray()
    private fun label(s: String) = if (s == "work") "Work" else "Personal"
    private fun toast(value: String) = Toast.makeText(this, value, Toast.LENGTH_LONG).show()

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        store = HubStore(this)
        data = store.cached()
        selected = state?.getString("selected") ?: today()
        section = state?.getString("section") ?: "Today"
        space = state?.getString("space") ?: "work"
        scope = state?.getString("scope") ?: "both"
        returnTo = state?.getString("return") ?: "Today"
        val eventId = state?.getString("event")
        if (eventId != null) {
            val day = dayObj(selected)
            meeting = day?.let {
                (it.array("items").objects() + it.array("allDay").objects()).find { e ->
                    e.optString("space") == "work" && e.optString("id") == eventId && e.optString("type") != "task"
                }
            }
        }
        if (state == null) {
            applyDeepLink(intent)
            handleShareIntent(intent)
        }
        render()
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        if (applyDeepLink(intent)) render()
        handleShareIntent(intent)
    }

    private fun applyDeepLink(intent: Intent?): Boolean {
        val uri = intent?.data ?: return false
        if (uri.scheme == "mclellanhub" && uri.host == "day") {
            val parsed = runCatching { LocalDate.parse(uri.getQueryParameter("date")) }.getOrNull()
            if (parsed != null) {
                selected = parsed.toString()
                meeting = null
                section = "Calendar"
                return true
            }
        }
        return false
    }

    override fun onSaveInstanceState(out: Bundle) {
        out.putString("selected", selected)
        out.putString("section", section)
        out.putString("space", space)
        out.putString("scope", scope)
        out.putString("return", returnTo)
        out.putString("event", meeting?.optString("id"))
        super.onSaveInstanceState(out)
    }

    override fun onResume() {
        super.onResume()
        if (section == "Today" && meeting == null && lastDay != today()) {
            selected = today()
        }
        lastDay = today()
        val pendingLaunch = store.launch()
        if (pendingLaunch != null) {
            val launchedDate = pendingLaunch.optString("date")
            if (launchedDate.isNotBlank() && NativeNotes.exists(this, "$launchedDate Work")) {
                store.queue(pendingLaunch)
            }
            store.launch(null)
        }
        started = true
        render()
        main.post(refresh)
    }

    override fun onPause() {
        started = false
        main.removeCallbacks(refresh)
        super.onPause()
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        network.shutdownNow()
        super.onDestroy()
    }

    @Deprecated("Android back navigation")
    override fun onBackPressed() {
        if (meeting != null) {
            meeting = null
            section = returnTo
            render()
        } else {
            super.onBackPressed()
        }
    }

    private fun handleShareIntent(intent: Intent?) {
        if (intent?.action != Intent.ACTION_SEND) return
        val uri: Uri = if (Build.VERSION.SDK_INT >= 33) {
            intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent.getParcelableExtra(Intent.EXTRA_STREAM)
        } ?: return

        if (store.token().isBlank()) {
            toast("Connect this tablet in Settings before sharing notes to the Hub.")
            return
        }
        val filename = resolveDisplayName(uri)
        val dateMatch = Regex("""\b(\d{4}-\d{2}-\d{2})\b""").find(filename)?.groupValues?.get(1)
        val noteDate = dateMatch?.takeIf { runCatching { LocalDate.parse(it) }.isSuccess } ?: today()
        toast("Sending $filename to McLellan Hub…")
        network.execute {
            val result = runCatching {
                val maxBytes = 20 * 1024 * 1024
                val buffer = ByteArrayOutputStream()
                val stream = contentResolver.openInputStream(uri) ?: error("Could not read shared file.")
                stream.use { input ->
                    val chunk = ByteArray(16384)
                    var total = 0
                    while (true) {
                        val read = input.read(chunk)
                        if (read < 0) break
                        total += read
                        if (total > maxBytes) error("Shared file exceeds 20 MB limit.")
                        buffer.write(chunk, 0, read)
                    }
                }
                val bytes = buffer.toByteArray()
                if (bytes.isEmpty()) error("Shared file is empty.")
                store.uploadFile(filename, bytes, noteDate)
            }
            main.post {
                if (isDestroyed) return@post
                result.onSuccess {
                    toast("Sent $filename to McLellan Hub")
                    sync()
                }.onFailure {
                    toast("Upload failed: ${it.message ?: "unknown error"}")
                }
            }
        }
    }

    private fun resolveDisplayName(uri: Uri): String {
        runCatching {
            contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (idx >= 0) {
                        val name = c.getString(idx)
                        if (!name.isNullOrBlank()) return name
                    }
                }
            }
        }
        val seg = uri.lastPathSegment?.substringAfterLast('/')
        return if (!seg.isNullOrBlank()) seg else "${today()} Work.pdf"
    }

    private fun launchNativeNote(date: String, adjacent: Boolean = false) {
        val title = "$date Work"
        val receipt = JSONObject()
            .put("id", UUID.randomUUID().toString())
            .put("date", date)
            .put("space", "work")
            .put("at", System.currentTimeMillis() / 1000L)
        store.launch(receipt)
        runCatching {
            val created = NativeNotes.open(this, title, adjacent)
            receipt.put("created", created)
            store.launch(receipt)
        }.onFailure { err ->
            store.launch(null)
            toast(err.message ?: "Could not open BOOX Notes.")
        }
    }

    private fun dayObj(date: String): JSONObject? =
        data?.array("days")?.objects()?.find { it.optString("date") == date }

    private fun noteStatusSummary(date: String): String {
        val title = "$date Work"
        val onTablet = NativeNotes.exists(this, title)
        val hubNote = dayObj(date)?.optJSONObject("notes")?.optJSONObject("work")
        val state = hubNote?.optString("state", "none") ?: "none"
        val pages = hubNote?.optInt("pages", 0) ?: 0
        val checking = hubNote?.optInt("checking", 0) ?: 0
        val failed = hubNote?.optInt("failed", 0) ?: 0
        val waiting = hubNote?.optInt("waiting", 0) ?: 0
        val localPart = if (onTablet) "On tablet in BOOX Notes" else "Not created on tablet yet"
        val hubPart = when (state) {
            "read" -> "Hub read $pages page${if (pages == 1) "" else "s"}"
            "reading" -> "Hub reading $waiting page${if (waiting == 1) "" else "s"}"
            "check" -> "$checking page${if (checking == 1) "" else "s"} awaiting handwriting review on Hub"
            "failed" -> "$failed page${if (failed == 1) "" else "s"} failed reading on Hub"
            "opened" -> "Opened — awaiting Drive sync or Share to Hub"
            else -> "Not yet synced to Hub"
        }
        return "$localPart · $hubPart"
    }

    private fun column() = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
    private fun row() = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = android.view.Gravity.CENTER_VERTICAL }
    private fun text(value: String, size: Int = 18, bold: Boolean = false) = TextView(this).apply {
        text = value; textSize = size.toFloat(); setTextColor(Color.BLACK)
        setLineSpacing(dp(4).toFloat(), 1f)
        if (bold) setTypeface(if (size >= 21) Typeface.SERIF else typeface, Typeface.BOLD)
        setPadding(0, dp(7), 0, dp(7))
    }
    private fun button(value: String, active: Boolean = false, action: () -> Unit) = Button(this).apply {
        text = value; textSize = 17f; isAllCaps = false; minHeight = dp(54)
        setTextColor(if (active) Color.WHITE else Color.BLACK)
        background = GradientDrawable().apply {
            setColor(if (active) Color.BLACK else Color.WHITE); setStroke(dp(1), Color.BLACK); cornerRadius = dp(5).toFloat()
        }
        setPadding(dp(12), dp(8), dp(12), dp(8))
        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { setMargins(dp(3), dp(4), dp(3), dp(4)) }
        setOnClickListener { action() }
    }
    private fun rule(parent: LinearLayout) {
        parent.addView(View(this).apply { setBackgroundColor(Color.BLACK) }, LinearLayout.LayoutParams(-1, dp(1)).apply { setMargins(0, dp(13), 0, dp(10)) })
    }
    private fun heading(value: String) { content.addView(text(value, 24, true)) }
    private fun lines(parent: LinearLayout, values: List<String>, empty: String? = null) {
        if (values.isEmpty() && empty != null) parent.addView(text(empty))
        values.forEach { parent.addView(text(it)) }
    }
    private fun stamp(t: Long): String = if (t <= 0) "not yet" else DateTimeFormatter.ofPattern("d MMM, HH:mm").withZone(ZoneId.of("Europe/Dublin")).format(Instant.ofEpochSecond(t))

    private fun updateStatus() {
        val cachedAt = data?.optLong("serverTime") ?: 0
        val pendingOpened = store.pendingCount()
        status.text = listOf(
            if (syncing) "Syncing…" else message,
            if (pendingOpened > 0) "Note openings queued: $pendingOpened" else "",
            "Saved on tablet: ${stamp(cachedAt)}",
            "Calendar checked: ${stamp(data?.optLong("calendarSyncedAt") ?: 0)}"
        ).filter { it.isNotBlank() }.joinToString("\n")
    }

    private fun render() {
        root = column().apply { setPadding(dp(22), dp(14), dp(22), dp(12)); setBackgroundColor(Color.WHITE) }
        setContentView(root)
        val top = row()
        top.addView(text("McLellan Hub", 25, true), LinearLayout.LayoutParams(0, -2, 2f))
        top.addView(button("Sync") { sync() })
        top.addView(button("Settings") { settings() })
        root.addView(top)
        status = text("", 14)
        root.addView(status)
        updateStatus()

        val nav = row()
        listOf("Today", "Notes", "Calendar", "Tasks", "CRM").forEach { name ->
            nav.addView(button(name, meeting == null && section == name) {
                meeting = null
                if (name == "Today") selected = today()
                section = name
                render()
            })
        }
        root.addView(nav)

        val scroll = ScrollView(this).apply { isFillViewport = true }
        content = column()
        scroll.addView(content)
        root.addView(scroll, LinearLayout.LayoutParams(-1, 0, 1f))

        if (store.token().isBlank()) {
            heading("Connect your BOOX")
            content.addView(text("Open Settings to connect to your Hub. Your calendar and CRM details will then be saved here for offline reading."))
        }
        val activeMeeting = meeting
        if (activeMeeting != null) {
            meetingMode(activeMeeting)
            return
        }
        when (section) {
            "Today" -> dashboard()
            "Notes" -> notesTab()
            "Tasks" -> taskList()
            "Calendar" -> calendar()
            "CRM" -> crm()
            else -> dashboard()
        }
    }

    private fun addNativeNoteCard(parent: LinearLayout, date: String, showTip: Boolean = true) {
        val title = "$date Work"
        val card = column().apply {
            setPadding(dp(14), dp(12), dp(14), dp(12))
            background = GradientDrawable().apply {
                setColor(Color.WHITE)
                setStroke(dp(2), Color.BLACK)
                cornerRadius = dp(6).toFloat()
            }
        }
        card.addView(text("Work Daily Note · $title", 21, true))
        card.addView(text(noteStatusSummary(date), 16))
        val retryAt = data?.optLong("readerRetryAt", 0L) ?: 0L
        if (retryAt > System.currentTimeMillis() / 1000L) {
            card.addView(text("Handwriting reader retrying automatically at ${stamp(retryAt)}.", 15))
        }
        val actions = row()
        actions.addView(button("Open $title in BOOX Notes", true) { launchNativeNote(date, false) })
        if (isInMultiWindowMode) {
            actions.addView(button("Open alongside") { launchNativeNote(date, true) })
        }
        card.addView(actions)
        if (showTip) {
            card.addView(text("Write in Native BOOX Notes for instant ink. Sync to Drive or tap Share → McLellan Hub.", 15))
        }
        parent.addView(card, LinearLayout.LayoutParams(-1, -2).apply { setMargins(0, dp(8), 0, dp(8)) })
    }

    private fun dashboard() {
        val date = LocalDate.parse(selected)
        val hero = row()
        hero.addView(text(date.format(DateTimeFormatter.ofPattern("EEEE, d MMMM yyyy")), 25, true), LinearLayout.LayoutParams(0, -2, 3f))
        hero.addView(button("Open in BOOX Notes", true) { launchNativeNote(selected, false) })
        content.addView(hero)

        val week = row()
        repeat(7) { i ->
            val day = date.with(java.time.DayOfWeek.MONDAY).plusDays(i.toLong())
            week.addView(button(day.format(DateTimeFormatter.ofPattern("EEE\nd")), day == date) {
                selected = day.toString(); render()
            })
        }
        content.addView(week)

        val split = row().apply { gravity = android.view.Gravity.TOP }
        val diary = column()
        val priorities = column()
        listOf(diary, priorities).forEach {
            split.addView(it, LinearLayout.LayoutParams(0, -2, 1f).apply { setMargins(dp(6), 0, dp(6), 0) })
            rule(it)
        }
        content.addView(split)

        diary.addView(text("Diary", 23, true))
        val day = dayObj(selected)
        val items = day?.let { it.array("allDay").objects() + it.array("items").objects() }.orEmpty()
        if (items.isEmpty()) diary.addView(text(if (day == null) "Outside saved diary" else "Nothing planned"))
        items.take(5).forEach { e ->
            val whenText = e.optString("from", "All day")
            diary.addView(text("$whenText   ·   ${label(e.optString("space"))}", 14, true))
            diary.addView(text(e.optString("title"), 18).apply { setOnClickListener { openEvent(e) } })
        }
        diary.addView(row().apply { addView(button("All diary  ›") { section = "Calendar"; render() }) })

        priorities.addView(text("Priorities", 23, true))
        val tasks = data?.optJSONObject("taskDetails") ?: JSONObject()
        val planned = items.filter { it.optString("type") == "task" }.map { it.optString("id") }
        val ids = tasks.keys().asSequence().toList().sortedBy { tasks.getJSONObject(it).optString("due").ifBlank { "9999" } }
        if (ids.isEmpty()) priorities.addView(text("No saved priorities"))
        (planned + ids).distinct().filter { tasks.has(it) }.take(4).forEach { id ->
            val task = tasks.getJSONObject(id)
            priorities.addView(text(listOfNotNull(label(task.optString("space")), job(id)?.optString("title")).joinToString(" · "), 14, true))
            priorities.addView(text(task.getString("title")).apply { setOnClickListener { taskDetail(id, task.getString("title")) } })
        }
        priorities.addView(row().apply { addView(button("All tasks  ›") { section = "Tasks"; render() }) })

        rule(content)
        addNativeNoteCard(content, selected, showTip = true)
    }

    private fun meetingMode(event: JSONObject) {
        val header = row()
        header.addView(text(event.optString("title"), 24, true), LinearLayout.LayoutParams(0, -2, 3f))
        header.addView(button("Back") { meeting = null; section = returnTo; render() })
        content.addView(header)

        val timing = if (event.has("from")) "${event.optString("from")}–${event.optString("until")}" else "All day"
        content.addView(text("$timing   ·   Work   ·   $selected", 16, true))

        val linked = event.array("tasks").objects().filter {
            !it.optBoolean("done") && data?.optJSONObject("taskDetails")?.optJSONObject(it.optString("id"))?.optString("space") == "work"
        }
        val task = linked.firstOrNull { job(it.optString("id"))?.optString("space") == "work" } ?: linked.firstOrNull()
        val taskId = task?.optString("id").orEmpty()
        val brief = job(taskId)?.takeIf { it.optString("space") == "work" }
        val next = brief?.array("open")?.optJSONObject(0) ?: task

        if (brief != null) {
            val briefCard = column().apply {
                setBackgroundColor(Color.BLACK)
                setPadding(dp(14), dp(12), dp(14), dp(12))
                isClickable = true; isFocusable = true
                setOnClickListener { taskDetail(taskId, task?.optString("title").orEmpty()) }
            }
            briefCard.addView(text("${brief.optString("title")}   ·   Job brief  ›", 20, true).apply { setTextColor(Color.WHITE) })
            if (brief.optString("goal").isNotBlank()) {
                briefCard.addView(text("Goal: ${brief.optString("goal")}", 16).apply { setTextColor(Color.WHITE) })
            }
            if (brief.optString("recommendation").isNotBlank()) {
                briefCard.addView(text(brief.optString("recommendation"), 17, true).apply { setTextColor(Color.WHITE) })
            }
            content.addView(briefCard, LinearLayout.LayoutParams(-1, -2).apply { setMargins(0, dp(8), 0, dp(8)) })
        }

        if (next != null) {
            val progress = brief?.let { "   ·   ${it.array("open").length()} open / ${it.array("done").length()} done" }.orEmpty()
            content.addView(text("Next step: ${next.optString("title")}$progress  ›", 18, true).apply {
                isClickable = true; isFocusable = true
                setOnClickListener { taskDetail(next.optString("id"), next.optString("title")) }
            })
        }

        if (brief != null) {
            val openList = brief.array("open").objects()
            val doneList = brief.array("done").objects()
            val suggestedList = brief.array("suggested").objects()
            if (openList.isNotEmpty()) {
                content.addView(text("Open job tasks (${openList.size})", 19, true))
                openList.forEachIndexed { idx, t ->
                    taskRow(content, t.optString("id"), "${idx + 1}. ${t.optString("title")}", showJob = false)
                }
            }
            if (doneList.isNotEmpty()) {
                content.addView(text("Completed (${doneList.size})", 17, true))
                lines(content, doneList.map { "✓ ${it.optString("title")}" })
            }
            if (suggestedList.isNotEmpty()) {
                content.addView(text("Suggested steps (not tasks)", 17, true))
                suggestedList.forEach { s ->
                    content.addView(text("• ${s.optString("text")}", 16))
                    if (s.optString("why").isNotBlank()) content.addView(text("  ${s.optString("why")}", 14))
                }
            }
            val bg = brief.optJSONObject("background")
            if (bg != null && bg.optString("text").isNotBlank()) {
                content.addView(text("Background", 18, true))
                content.addView(text(bg.optString("text"), 16))
                bg.array("sources").objects().forEach { src ->
                    content.addView(text("Source: ${src.optString("title")}", 14))
                }
            }
        }

        rule(content)
        val prep = event.array("prep").strings()
        if (prep.isNotEmpty()) {
            content.addView(text("Meeting preparation", 20, true))
            lines(content, prep)
        }
        val peopleIds = event.array("people").strings()
        val guests = event.array("guests").strings()
        if (peopleIds.isNotEmpty() || guests.isNotEmpty()) {
            content.addView(text("People", 20, true))
            peopleIds.forEach { id ->
                val p = data?.optJSONObject("people")?.optJSONObject(id)
                if (p?.optString("space") == "work") {
                    content.addView(row().apply { addView(button(p.optString("name")) { personDetail(id) }) })
                }
            }
            lines(content, guests)
        }
        val happened = event.array("happened").strings()
        if (happened.isNotEmpty()) {
            content.addView(text("What happened", 20, true))
            lines(content, happened)
        }
        val eventTasks = event.array("tasks").objects()
        if (eventTasks.isNotEmpty()) {
            content.addView(text("Linked tasks", 20, true))
            eventTasks.forEach { t ->
                taskRow(content, t.optString("id"), "${if (t.optBoolean("done")) "Done: " else ""}${t.optString("title")}", showJob = false)
            }
        }
        val eventPromises = event.array("promises")
        if (eventPromises.length() > 0) {
            promises(content, "Promises", eventPromises)
        }

        rule(content)
        addNativeNoteCard(content, selected, showTip = true)
    }

    private fun notesTab() {
        val date = LocalDate.parse(selected)
        val titleView = text("${date.format(DateTimeFormatter.ofPattern("EEEE, d MMMM yyyy"))}  ▾", 24, true).apply {
            isClickable = true; isFocusable = true
            setOnClickListener {
                android.app.DatePickerDialog(this@MainActivity, { _, y, m, d ->
                    selected = LocalDate.of(y, m + 1, d).toString()
                    render()
                }, date.year, date.monthValue - 1, date.dayOfMonth).show()
            }
        }
        content.addView(titleView)

        val dates = row()
        dates.addView(button("Previous day") { selected = date.minusDays(1).toString(); render() })
        dates.addView(button("Today", selected == today()) { selected = today(); render() })
        dates.addView(button("Next day") { selected = date.plusDays(1).toString(); render() })
        content.addView(dates)

        addNativeNoteCard(content, selected, showTip = true)

        rule(content)
        heading("Recent Work notes on this tablet")
        val recent = NativeNotes.listWorkNotes(this, 14)
        if (recent.isEmpty()) {
            content.addView(text("No Work daily notes found in BOOX Notes yet. Tap Open above to start today's note."))
        } else {
            recent.forEach { (noteTitle, updatedAt) ->
                val noteDate = noteTitle.substringBefore(" ")
                val updatedSec = if (updatedAt > 1_000_000_000_000L) updatedAt / 1000L else updatedAt
                val sub = if (updatedSec > 0) "Updated ${stamp(updatedSec)}" else ""
                val hubSummary = if (runCatching { LocalDate.parse(noteDate) }.isSuccess) noteStatusSummary(noteDate) else ""
                val r = row()
                r.addView(button(listOf(noteTitle, sub, hubSummary).filter { it.isNotBlank() }.joinToString("\n")) {
                    if (runCatching { LocalDate.parse(noteDate) }.isSuccess) {
                        selected = noteDate
                        launchNativeNote(noteDate, false)
                    }
                })
                content.addView(r)
            }
        }
    }

    private fun filters() {
        val choices = row()
        for (s in listOf("both", "work", "personal")) choices.addView(button(if (s == "both") "Both" else label(s), scope == s) {
            scope = s; render()
        })
        content.addView(choices)
    }

    private fun calendar() {
        filters()
        val date = LocalDate.parse(selected)
        heading(date.format(DateTimeFormatter.ofPattern("EEEE, d MMMM")))
        val dates = row()
        dates.addView(button("Previous day") { selected = date.minusDays(1).toString(); render() })
        dates.addView(button("Today", selected == today()) { selected = today(); render() })
        dates.addView(button("Next day") { selected = date.plusDays(1).toString(); render() })
        content.addView(dates)
        val day = dayObj(selected)
        rule(content)
        if (day == null) { content.addView(text("This day is outside the saved calendar. Sync to refresh the last 7 days and next 14 days.")); return }
        val events = (day.array("allDay").objects() + day.array("items").objects())
            .filter { scope == "both" || it.optString("space") == scope }
        if (events.isEmpty()) content.addView(text("Nothing planned for this day."))
        events.forEach { event ->
            val timing = if (event.has("from")) "${event.optString("from")}–${event.optString("until")}" else "All day"
            val block = column().apply {
                setPadding(dp(12), dp(8), dp(12), dp(8))
                background = GradientDrawable().apply { setColor(Color.WHITE); setStroke(dp(1), Color.BLACK) }
            }
            block.addView(text("$timing   ${label(event.optString("space"))}${if (event.optString("type") == "task") " task" else ""}", 15, true))
            block.addView(text(event.optString("title"), 21, true))
            val names = event.array("people").strings().mapNotNull { data?.optJSONObject("people")?.optJSONObject(it)?.takeIf { p -> p.optString("space") == event.optString("space") }?.optString("name") }
            if (names.isNotEmpty()) block.addView(text(names.joinToString(", "), 16))
            block.isClickable = true; block.isFocusable = true
            block.contentDescription = "$timing ${event.optString("title")}. Open details"
            block.setOnClickListener { openEvent(event) }
            content.addView(block, LinearLayout.LayoutParams(-1, -2).apply { setMargins(0, dp(5), 0, dp(5)) })
        }
    }

    private fun chooseSpace() {
        val r = row()
        listOf("work", "personal").forEach { s -> r.addView(button(label(s), space == s) { space = s; render() }) }
        content.addView(r)
    }

    private fun promises(parent: LinearLayout, title: String, list: JSONArray) {
        parent.addView(text(title, 22, true))
        if (list.length() == 0) lines(parent, emptyList(), "Nothing outstanding.")
        list.objects().forEach { p ->
            val value = listOf(p.optString("text") + if (p.optString("to").isNotBlank()) " — ${p.optString("to")}" else "", p.optString("when"))
                .filter { it.isNotBlank() }.joinToString("\n")
            taskRow(parent, p.optString("taskId"), value)
        }
    }

    private fun crm() {
        chooseSpace()
        heading("${label(space)} at a glance")
        val s = data?.optJSONObject("spaces")?.optJSONObject(space)
        if (s == null) { content.addView(text("Sync to load your CRM.")); return }
        content.addView(row().apply { addView(button("${label(space)} contacts") { people() }) })
        promises(content, "You owe", s.array("owe")); rule(content)
        promises(content, "Owed to you", s.array("owed")); rule(content)
        taskRows(s)
        rule(content); heading("Keep in touch")
        lines(content, s.array("drifting").objects().map { "${it.optString("name")}\n${it.optInt("sinceDays")} days since contact" }, "Nobody is overdue for a catch-up.")
        rule(content); heading("Dates to remember")
        lines(content, s.array("dates").objects().map { "${it.optString("label")}\n${it.optString("text")}" }, "No dates in the next week.")
    }

    private fun taskList() {
        filters()
        val all = data?.optJSONObject("taskDetails") ?: JSONObject()
        val ids = all.keys().asSequence().filter { scope == "both" || all.getJSONObject(it).optString("space") == scope }
            .sortedBy { all.getJSONObject(it).optString("due").ifBlank { "9999" } }.toList()
        if (ids.isEmpty()) content.addView(text("No saved tasks."))
        ids.groupBy { all.getJSONObject(it).getString("space") to job(it)?.getString("id") }.forEach { (key, group) ->
            val j = job(group.first())
            rule(content)
            heading("${label(key.first)}   ·   ${j?.getString("title") ?: "Other tasks"}")
            val order = j?.array("open")?.objects()?.map { it.getString("id") }.orEmpty()
            group.sortedBy { order.indexOf(it) }.forEach { id ->
                val t = all.getJSONObject(id)
                taskRow(content, id, listOf(t.getString("title"), t.optString("due")).filter { it.isNotBlank() }.joinToString(" · "), false)
            }
        }
    }

    private fun taskRows(s: JSONObject) {
        heading("Tasks")
        val tasks = s.array("tasks").objects()
        if (tasks.isEmpty()) lines(content, emptyList(), "No other open tasks.")
        tasks.forEach { task ->
            taskRow(content, task.optString("id"), listOf(
                task.optString("title"),
                if (task.optString("dueLabel").isNotBlank()) "${if (task.optBoolean("overdue")) "Overdue" else "Due"}: ${task.optString("dueLabel")}" else "",
                task.optString("planned").let { if (it.isNotBlank()) "Planned: $it" else "" }
            ).filter { it.isNotBlank() }.joinToString("\n"))
        }
    }

    private fun people() {
        val body = column()
        val people = data?.optJSONObject("people") ?: JSONObject()
        val ids = people.keys().asSequence().filter { people.getJSONObject(it).optString("space") == space }.toList().sortedBy { people.getJSONObject(it).optString("name") }
        if (ids.isEmpty()) body.addView(text("People will appear here when they are connected to your appointments or promises."))
        ids.forEach { id ->
            val p = people.getJSONObject(id)
            val r = row()
            r.addView(button("${p.optString("name")}\n${listOf(label(p.optString("space")), p.optString("role"), p.optString("org")).filter { it.isNotBlank() }.joinToString(" · ")}") { personDetail(id) })
            body.addView(r)
        }
        dialog("${label(space)} contacts", body)
    }

    private fun dialog(title: String, body: LinearLayout) {
        body.setPadding(dp(20), dp(12), dp(20), dp(18))
        val scroll = ScrollView(this); scroll.addView(body)
        AlertDialog.Builder(this).setTitle(title).setView(scroll).setPositiveButton("Close", null).show()
    }

    private fun personDetail(id: String) {
        val p = data?.optJSONObject("people")?.optJSONObject(id) ?: return
        val body = column()
        lines(body, listOf(p.optString("role"), p.optString("org"), p.optString("lastContact").let { if (it.isBlank()) "" else "Last contact: $it" }).filter { it.isNotBlank() })
        lines(body, p.array("standing").strings(), "No written summary yet.")
        promises(body, "You owe", p.array("owe")); promises(body, "Owed to you", p.array("owed"))
        dialog(p.optString("name"), body)
    }

    private fun job(id: String): JSONObject? {
        val task = data?.optJSONObject("taskDetails")?.optJSONObject(id) ?: return null
        return data?.optJSONObject("jobs")?.optJSONObject(task.optString("jobId"))
            ?.takeIf { it.optString("space") == task.optString("space") }
    }

    private fun openEvent(event: JSONObject) {
        if (event.optString("space") == "work" && event.optString("type") != "task") {
            returnTo = section
            meeting = event
            render()
        } else {
            eventDetail(event)
        }
    }

    private fun taskRow(parent: LinearLayout, id: String, value: String, showJob: Boolean = true) {
        val available = data?.optJSONObject("taskDetails")?.has(id) == true
        val view = text((job(id)?.takeIf { showJob }?.let { it.optString("title") + "\n" } ?: "") + value + if (available) "\nTap for guidance" else "")
        if (available) {
            view.isClickable = true; view.isFocusable = true
            view.setOnClickListener { taskDetail(id, value.substringBefore("\n")) }
        }
        parent.addView(view)
    }

    private fun taskDetail(id: String, title: String) {
        val task = data?.optJSONObject("taskDetails")?.optJSONObject(id)
        val guidance = task?.optJSONObject("guidance")
        val help = guidance?.optJSONObject("help")
        val body = column()
        fun cited(parent: LinearLayout, line: JSONObject?) {
            if (line == null) return
            if (line.optString("text").isNotBlank()) parent.addView(text(line.optString("text")))
            line.array("sources").objects().forEach { source ->
                parent.addView(TextView(this).apply {
                    text = android.text.SpannableString("Source: ${source.optString("title")}").apply {
                        setSpan(android.text.style.UnderlineSpan(), 8, length, 0)
                    }
                    textSize = 14f; setTextColor(Color.BLACK); maxLines = 1
                    ellipsize = android.text.TextUtils.TruncateAt.END
                    setPadding(dp(4), dp(5), 0, dp(5))
                    isClickable = true; isFocusable = true
                    setOnClickListener {
                        val uri = Uri.parse("https://douglas.mclellan.scot/crm/${task?.optString("space")}/sources/${Uri.encode(source.optString("id"))}")
                        runCatching { startActivity(Intent(Intent.ACTION_VIEW, uri)) }
                            .onFailure { Toast.makeText(this@MainActivity, "Open the source in the Hub when online.", Toast.LENGTH_LONG).show() }
                    }
                })
            }
        }
        fun fold(name: String, fill: (LinearLayout) -> Unit) {
            val inner = column().apply { visibility = View.GONE; setPadding(dp(8), 0, 0, dp(6)) }
            fill(inner)
            if (inner.childCount == 0) return
            val header = text("▸  $name", 21, true).apply {
                isClickable = true; isFocusable = true
                setPadding(0, dp(11), 0, dp(11))
                setOnClickListener {
                    val open = inner.visibility != View.VISIBLE
                    inner.visibility = if (open) View.VISIBLE else View.GONE
                    text = "${if (open) "▾" else "▸"}  $name"
                }
            }
            body.addView(View(this).apply { setBackgroundColor(Color.BLACK) }, LinearLayout.LayoutParams(-1, dp(1)))
            body.addView(header); body.addView(inner)
        }
        fun citedList(values: JSONArray): (LinearLayout) -> Unit = { p -> values.objects().forEach { cited(p, it) } }
        job(id)?.let { j ->
            body.addView(text(j.getString("title"), 23, true))
            lines(body, listOf(j.optString("goal"), j.optString("recommendation")).filter { it.isNotBlank() })
            fold("Background") { cited(it, j.optJSONObject("background")) }
            fold("Related tasks · ${j.array("open").length()} open") { p ->
                j.array("open").objects().forEachIndexed { index, t ->
                    val name = "${index + 1}. ${t.optString("title")}"
                    if (t.optString("id") == id) p.addView(text(name, 18, true)) else taskRow(p, t.optString("id"), name)
                }
            }
            fold("Done") { p -> lines(p, j.array("done").objects().map { it.optString("title") }) }
            fold("Suggested steps · not tasks") { p ->
                j.array("suggested").objects().forEach {
                    cited(p, it); p.addView(text(it.optString("why"), 15))
                }
            }
            rule(body)
        }
        if ((guidance?.optLong("writtenAt", 0) ?: 0) > 0) body.addView(text("Written: ${stamp(guidance!!.optLong("writtenAt"))}", 15))
        if (guidance?.optString("state") == "failed") body.addView(text("Could not write the latest guidance. ${guidance.optString("error")}"))
        else if (guidance?.optString("state") == "waiting" || guidance?.optBoolean("outdated") == true) body.addView(text("Updated guidance is being prepared."))
        if (help == null) body.addView(text("No guidance saved yet. Sync again after the Hub has prepared it."))
        else {
            if (help.optString("gist").isNotBlank()) { body.addView(text("Help with this", 22, true)); body.addView(text(help.optString("gist"))) }
            val should = help.optJSONObject("should")
            body.addView(text(when (should?.optString("verdict")) { "do" -> "Worth doing"; "skip" -> "May not be needed"; else -> "Check first" }, 22, true))
            cited(body, should)
            fold("What's really going on") { p -> if (help.optJSONObject("behind")?.optString("text")?.isNotBlank() == true) cited(p, help.optJSONObject("behind")) }
            fold("Options", citedList(help.array("options")))
            fold("The Hub would") { p ->
                if (help.optString("recommend").isNotBlank()) {
                    p.addView(text(help.optString("recommend")))
                    p.addView(text("This is the Hub's own reading of the context and tools. Check it before relying on it.", 15))
                }
            }
            fold("How to do it") { p ->
                citedList(help.array("steps"))(p)
                if (p.childCount > 0) p.addView(text("Steps without a source are general know-how.", 15))
            }
            fold("What you already have", citedList(help.array("have")))
            fold("Not in the Hub") { p -> lines(p, help.array("missing").strings()) }
            help.optJSONObject("draft")?.let { draft ->
                fold("Draft") { p ->
                    lines(p, listOf(draft.optString("to"), draft.optString("subject")).filter { it.isNotBlank() })
                    p.addView(text(draft.optString("body")).apply { setTextIsSelectable(true) })
                    cited(p, draft)
                    p.addView(text("Nothing is sent for you. Square brackets mark details missing from your records.", 15))
                }
            }
            fold("Part of the same job") { p -> help.array("with").objects().forEach { other -> taskRow(p, other.optString("id"), other.optString("title")) } }
        }
        dialog(task?.optString("title") ?: title, body)
    }

    private fun eventDetail(event: JSONObject) {
        if (event.optString("type") == "task") { taskDetail(event.optString("id"), event.optString("title")); return }
        val body = column()
        event.array("people").strings().forEach { id ->
            val p = data?.optJSONObject("people")?.optJSONObject(id)
            if (p?.optString("space") != event.optString("space")) return@forEach
            val r = row(); r.addView(button(p?.optString("name") ?: "Person") { personDetail(id) }); body.addView(r)
        }
        lines(body, event.array("guests").strings())
        body.addView(text("Meeting preparation", 22, true)); lines(body, event.array("prep").strings(), "No preparation saved.")
        body.addView(text("What happened", 22, true)); lines(body, event.array("happened").strings(), "No meeting notes read yet.")
        body.addView(text("Tasks", 22, true))
        if (event.array("tasks").length() == 0) lines(body, emptyList(), "No linked tasks.")
        event.array("tasks").objects().forEach { task -> taskRow(body, task.optString("id"), "${if (task.optBoolean("done")) "Done: " else ""}${task.optString("title")}") }
        promises(body, "Promises", event.array("promises"))
        dialog(event.optString("title"), body)
    }

    private fun sync() {
        if (store.token().isBlank() || syncing) return
        syncing = true
        updateStatus()
        network.execute {
            val flushErr = runCatching { store.flushOpened() }.exceptionOrNull()?.message.orEmpty()
            val result = runCatching { store.sync().also { store.saveCache(it) } }
            main.post {
                if (isDestroyed) return@post
                syncing = false
                result.onSuccess {
                    data = it
                    message = if (flushErr.isNotBlank()) "Note receipt pending: $flushErr" else "Up to date"
                }.onFailure {
                    message = "${if (data == null) "Could not sync." else "Offline — showing saved details."} ${it.message ?: "Check Wi-Fi and try Sync."}"
                }
                if (started) render()
            }
        }
    }

    private fun settings() {
        val body = column().apply { setPadding(dp(24), dp(10), dp(24), dp(10)) }
        body.addView(text("This tablet connects to douglas.mclellan.scot. The device token stays in the app's private storage. Leave blank to keep the current connection.", 16))
        val input = EditText(this).apply { hint = "Device token"; inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD }
        body.addView(input)
        AlertDialog.Builder(this).setTitle("Tablet connection").setView(body).setNegativeButton("Cancel", null)
            .setPositiveButton("Save") { _, _ ->
                if (input.text.isNotBlank()) store.token(input.text.toString())
                render(); sync()
            }.show()
    }
}
