package scot.mclellan.boox

import android.app.Activity
import android.app.AlertDialog
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.InputType
import android.view.View
import android.view.WindowManager
import android.widget.*
import org.json.JSONArray
import org.json.JSONObject
import java.time.LocalDate
import java.time.ZoneId
import java.time.Instant
import java.time.format.DateTimeFormatter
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

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        store = HubStore(this)
        data = store.cached()
        selected = state?.getString("selected") ?: today()
        section = state?.getString("section") ?: "Today"
        space = state?.getString("space") ?: "work"
        scope = state?.getString("scope") ?: "both"
        pageNumber = state?.getInt("number") ?: 1
        pageDate = state?.getString("date").orEmpty()
        full = state?.getBoolean("full") ?: false
        returnTo = state?.getString("return") ?: "Today"
        exportDate = state?.getString("export").orEmpty()
        val eventId = state?.getString("event")
        if (eventId != null) {
            val day = data?.array("days")?.objects()?.find { it.optString("date") == selected }
            meeting = day?.let { (it.array("items").objects()+it.array("allDay").objects()).find { e ->
                e.optString("space") == "work" && e.optString("id") == eventId && e.optString("type") != "task"
            } }
        }
        if (state == null) intent.data?.takeIf { it.scheme == "mclellanhub" && it.host == "day" }?.let { uri ->
            runCatching { LocalDate.parse(uri.getQueryParameter("date")) }.getOrNull()?.let { selected = it.toString(); section = "Calendar" }
        }
        render()
    }
    override fun onSaveInstanceState(out: Bundle) {
        out.putString("selected", selected); out.putString("section", section); out.putString("space", space)
        out.putString("scope",scope)
        out.putInt("number",pageNumber); out.putString("date",pageDate); out.putBoolean("full",full)
        out.putString("return",returnTo); out.putString("event",meeting?.optString("id")); out.putString("export",exportDate)
        super.onSaveInstanceState(out)
    }
    override fun onResume() {
        super.onResume()
        if (section == "Today" && lastDay != today()) {
            selected = today()
            render()
        }
        lastDay = today()
        started = true
        main.post(refresh)
    }
    override fun onPause() { penView?.finishStroke(); started = false; main.removeCallbacks(refresh); super.onPause() }
    override fun onDestroy() { main.removeCallbacksAndMessages(null); network.shutdownNow(); super.onDestroy() }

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
    private fun rule(parent: LinearLayout) { parent.addView(View(this).apply { setBackgroundColor(Color.BLACK) }, LinearLayout.LayoutParams(-1, dp(1)).apply { setMargins(0, dp(13), 0, dp(10)) }) }
    private fun heading(value: String) { content.addView(text(value, 24, true)) }
    private fun lines(parent: LinearLayout, values: List<String>, empty: String? = null) {
        if (values.isEmpty() && empty != null) parent.addView(text(empty))
        values.forEach { parent.addView(text(it)) }
    }
    private fun stamp(t: Long): String = if (t <= 0) "not yet" else DateTimeFormatter.ofPattern("d MMM, HH:mm").withZone(ZoneId.of("Europe/Dublin")).format(Instant.ofEpochSecond(t))
    private fun updateStatus() {
        val cachedAt = data?.optLong("serverTime") ?: 0
        status.text = listOf(
            if (syncing) "Syncing…" else message,
            if (book.pending() > 0) "Work pages awaiting receipt: ${book.pending()}" else "",
            "Saved on tablet: ${stamp(cachedAt)}",
            "Calendar checked: ${stamp(data?.optLong("calendarSyncedAt") ?: 0)}"
        ).filter { it.isNotBlank() }.joinToString("\n")
    }
    private fun render() {
        penView?.finishStroke()
        penView = null
        receipt = null
        if (pageDate != selected) {
            pageDate = selected
            pageNumber = maxOf(1,book.count(selected))
        }
        root = column().apply { setPadding(dp(22), dp(14), dp(22), dp(12)); setBackgroundColor(Color.WHITE) }
        setContentView(root)
        if (section == "Notes") { desk(); return }
        val top = row()
        top.addView(text("McLellan Hub", 25, true), LinearLayout.LayoutParams(0, -2, 2f))
        top.addView(button("Sync") { sync() }); top.addView(button("Settings") { settings() }); root.addView(top)
        status = text("", 14); root.addView(status); updateStatus()
        val nav = row()
        listOf("Today", "Notes", "Calendar", "Tasks", "CRM").forEach { name ->
            nav.addView(button(name, section == name) {
                if (name == "Notes") openNote()
                else { if (name == "Today") selected = today(); section = name; render() }
            })
        }; root.addView(nav)
        val scroll = ScrollView(this).apply { isFillViewport = true }
        content = column(); scroll.addView(content); root.addView(scroll, LinearLayout.LayoutParams(-1, 0, 1f))
        if (store.token().isBlank()) { heading("Connect your Boox"); content.addView(text("Open Settings to connect to your Hub. Your calendar and CRM details will then be saved here for offline reading.")) }
        when (section) { "Today" -> dashboard(); "Tasks" -> taskList(); "Calendar" -> calendar(); "CRM" -> crm(); else -> people() }
    }
    private fun filters() {
        val choices = row()
        for (s in listOf("both","work","personal")) choices.addView(button(if (s == "both") "Both" else label(s),scope == s) {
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
        dates.addView(button("Next day") { selected = date.plusDays(1).toString(); render() }); content.addView(dates)
        val day = data?.array("days")?.objects()?.find { it.optString("date") == selected }
        rule(content)
        if (day == null) { content.addView(text("This day is outside the saved calendar. Sync to refresh the last 7 days and next 14 days.")); return }
        val events = (day.array("allDay").objects() + day.array("items").objects())
            .filter { scope == "both" || it.optString("space") == scope }
        if (events.isEmpty()) content.addView(text("Nothing planned for this day."))
        events.forEach { event ->
            val timing = if (event.has("from")) "${event.optString("from")}–${event.optString("until")}" else "All day"
            val block = column().apply { setPadding(dp(12), dp(8), dp(12), dp(8)); background = GradientDrawable().apply { setColor(Color.WHITE); setStroke(dp(1), Color.BLACK) } }
            block.addView(text("$timing   ${label(event.optString("space"))}${if (event.optString("type") == "task") " task" else ""}", 15, true))
            block.addView(text(event.optString("title"), 21, true))
            val names = event.array("people").strings().mapNotNull { data?.optJSONObject("people")?.optJSONObject(it)?.takeIf { p -> p.optString("space") == event.optString("space") }?.optString("name") }
            if (names.isNotEmpty()) block.addView(text(names.joinToString(", "), 16))
            block.isClickable = true; block.isFocusable = true; block.contentDescription = "$timing ${event.optString("title")}. Open details"
            block.setOnClickListener { openEvent(event) }
            content.addView(block, LinearLayout.LayoutParams(-1, -2).apply { setMargins(0, dp(5), 0, dp(5)) })
        }
    }
    private fun chooseSpace() {
        val r = row(); listOf("work", "personal").forEach { s -> r.addView(button(label(s), space == s) { space = s; render() }) }; content.addView(r)
    }
    private fun promises(parent: LinearLayout, title: String, list: JSONArray) {
        parent.addView(text(title, 22, true))
        if (list.length() == 0) lines(parent, emptyList(), "Nothing outstanding.")
        list.objects().forEach { p ->
            val value = listOf(p.optString("text") + if (p.optString("to").isNotBlank()) " — ${p.optString("to")}" else "", p.optString("when")).filter { it.isNotBlank() }.joinToString("\n")
            taskRow(parent, p.optString("taskId"), value)
        }
    }
    private fun crm() {
        chooseSpace(); heading("${label(space)} at a glance")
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
        ids.groupBy { all.getJSONObject(it).getString("space") to job(it)?.getString("id") }.forEach { (key,group) ->
            val j = job(group.first())
            rule(content)
            heading("${label(key.first)}   ·   ${j?.getString("title") ?: "Other tasks"}")
            val order = j?.array("open")?.objects()?.map { it.getString("id") }.orEmpty()
            group.sortedBy { order.indexOf(it) }.forEach { id ->
                val t = all.getJSONObject(id)
                taskRow(content,id,listOf(t.getString("title"),t.optString("due")).filter { it.isNotBlank() }.joinToString(" · "),false)
            }
        }
    }
    private fun taskRows(s: JSONObject) {
        heading("Tasks")
        val tasks = s.array("tasks").objects()
        if (tasks.isEmpty()) lines(content, emptyList(), "No other open tasks.")
        tasks.forEach { task ->
            taskRow(content, task.optString("id"), listOf(task.optString("title"),
                if (task.optString("dueLabel").isNotBlank()) "${if (task.optBoolean("overdue")) "Overdue" else "Due"}: ${task.optString("dueLabel")}" else "",
                task.optString("planned").let { if (it.isNotBlank()) "Planned: $it" else "" }).filter { it.isNotBlank() }.joinToString("\n"))
        }
    }
    private fun people() {
        val body = column()
        val people = data?.optJSONObject("people") ?: JSONObject()
        val ids = people.keys().asSequence().filter { people.getJSONObject(it).optString("space") == space }.toList().sortedBy { people.getJSONObject(it).optString("name") }
        if (ids.isEmpty()) body.addView(text("People will appear here when they are connected to your appointments or promises."))
        ids.forEach { id ->
            val p = people.getJSONObject(id)
            val r = row(); r.addView(button("${p.optString("name")}\n${listOf(label(p.optString("space")), p.optString("role"), p.optString("org")).filter { it.isNotBlank() }.joinToString(" · ")}") { personDetail(id) }); body.addView(r)
        }
        dialog("${label(space)} contacts",body)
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
                        val uri = android.net.Uri.parse("https://douglas.mclellan.scot/crm/${task?.optString("space")}/sources/${android.net.Uri.encode(source.optString("id"))}")
                        runCatching { startActivity(android.content.Intent(android.content.Intent.ACTION_VIEW, uri)) }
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
            body.addView(text(j.getString("title"),23,true))
            lines(body,listOf(j.optString("goal"),j.optString("recommendation")).filter { it.isNotBlank() })
            fold("Background") { cited(it,j.optJSONObject("background")) }
            fold("Related tasks · ${j.array("open").length()} open") { p ->
                j.array("open").objects().forEachIndexed { index,t ->
                    val name = "${index+1}. ${t.optString("title")}"
                    if (t.optString("id") == id) p.addView(text(name,18,true)) else taskRow(p,t.optString("id"),name)
                }
            }
            fold("Done") { p -> lines(p,j.array("done").objects().map { it.optString("title") }) }
            fold("Suggested steps · not tasks") { p -> j.array("suggested").objects().forEach {
                cited(p,it); p.addView(text(it.optString("why"),15))
            } }
            rule(body)
        }
        if ((guidance?.optLong("writtenAt", 0) ?: 0) > 0) body.addView(text("Written: ${stamp(guidance!!.optLong("writtenAt"))}", 15))
        if (guidance?.optString("state") == "failed") body.addView(text("Could not write the latest guidance. ${guidance.optString("error")}"))
        else if (guidance?.optString("state") == "waiting" || guidance?.optBoolean("outdated") == true) body.addView(text("Updated guidance is being prepared."))
        if (help == null) body.addView(text("No guidance saved yet. Sync again after the Hub has prepared it."))
        else {
            if (help.optString("gist").isNotBlank()) { body.addView(text("Help with this", 22, true)); body.addView(text(help.optString("gist"))) }
            val should = help.optJSONObject("should")
            body.addView(text(when (should?.optString("verdict")) { "do" -> "Worth doing"; "skip" -> "May not be needed"; else -> "Check first" }, 22, true)); cited(body, should)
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
    private fun sync(notesOnly: Boolean = false) {
        if (store.token().isBlank()) {
            if (section == "Notes") receipt?.text = "Local only · pair in Settings"
            return
        }
        if (syncing) {
            if (notesOnly) {
                main.removeCallbacks(sendNotes)
                main.postDelayed(sendNotes,5000)
            }
            return
        }
        syncing = true
        if (section == "Notes") receipt?.text = "Syncing…" else updateStatus()
        network.execute {
            val upload = runCatching { book.push(store) }.getOrElse { "Note sync failed: ${it.message}" }
            val result = if (notesOnly) null else runCatching { store.sync().also { store.saveCache(it) } }
            main.post {
                if (isDestroyed) return@post
                syncing = false
                result?.onSuccess { data = it; message = "Up to date" }
                    ?.onFailure { message = "${if (data == null) "Could not sync." else "Offline — showing saved details."} ${it.message ?: "Check Wi-Fi and try Sync."}" }
                if (upload.isNotBlank()) message = upload
                else if (notesOnly) message = if (book.pending() == 0) "Work pages received" else "Changes pending"
                if (section == "Notes") {
                    statusNote()
                    if (upload.isNotBlank()) toast(upload)
                } else if (started) { if (notesOnly) updateStatus() else render() }
            }
        }
    }
    private val book by lazy { Notebook.get(this) }
    private var penView: InkView? = null
    private var pageNumber = 1
    private var pageDate = ""
    private var meeting: JSONObject? = null
    private var full = false
    private var erasing = false
    private var returnTo = "Today"
    private var receipt: TextView? = null
    private var pageId = ""
    private var exportDate = ""
    private val sendNotes = Runnable { sync(notesOnly = true) }

    private fun toast(value: String) = Toast.makeText(this,value,Toast.LENGTH_LONG).show()
    private fun job(id: String): JSONObject? {
        val task = data?.optJSONObject("taskDetails")?.optJSONObject(id) ?: return null
        return data?.optJSONObject("jobs")?.optJSONObject(task.optString("jobId"))
            ?.takeIf { it.optString("space") == task.optString("space") }
    }
    private fun openEvent(event: JSONObject) {
        if (event.optString("space") == "work" && event.optString("type") != "task") openNote(event)
        else eventDetail(event)
    }
    private fun openNote(event: JSONObject? = null) {
        returnTo = section
        meeting = event
        full = event == null
        section = "Notes"
        render()
    }
    private fun closeNote() {
        if (full && meeting != null) full = false
        else { section = returnTo; meeting = null }
        render()
    }
    @Deprecated("Android back navigation")
    override fun onBackPressed() {
        if (section == "Notes") closeNote() else super.onBackPressed()
    }

    private fun dashboard() {
        val date = LocalDate.parse(selected)
        val hero = row()
        hero.addView(text(date.format(DateTimeFormatter.ofPattern("EEEE, d MMMM yyyy")),25,true),LinearLayout.LayoutParams(0,-2,3f))
        hero.addView(button("Open note",true) { openNote() })
        content.addView(hero)
        val week = row()
        repeat(7) { i ->
            val day = date.with(java.time.DayOfWeek.MONDAY).plusDays(i.toLong())
            week.addView(button(day.format(DateTimeFormatter.ofPattern("EEE\nd")),day == date) {
                selected = day.toString(); render()
            })
        }
        content.addView(week)
        val split = row().apply { gravity = android.view.Gravity.TOP }
        val diary = column()
        val priorities = column()
        listOf(diary,priorities).forEach {
            split.addView(it,LinearLayout.LayoutParams(0,-2,1f).apply { setMargins(dp(6),0,dp(6),0) })
            rule(it)
        }
        content.addView(split)
        diary.addView(text("Diary",23,true))
        val day = data?.array("days")?.objects()?.find { it.optString("date") == selected }
        val items = day?.let { it.array("allDay").objects()+it.array("items").objects() }.orEmpty()
        if (items.isEmpty()) diary.addView(text(if (day == null) "Outside saved diary" else "Nothing planned"))
        items.take(5).forEach { e ->
            val whenText = e.optString("from","All day")
            diary.addView(text("$whenText   ·   ${label(e.optString("space"))}",14,true))
            diary.addView(text(e.optString("title"),18).apply { setOnClickListener { openEvent(e) } })
        }
        diary.addView(row().apply { addView(button("All diary  ›") { section = "Calendar"; render() }) })
        priorities.addView(text("Priorities",23,true))
        val tasks = data?.optJSONObject("taskDetails") ?: JSONObject()
        val planned = items.filter { it.optString("type") == "task" }.map { it.optString("id") }
        val ids = tasks.keys().asSequence().toList().sortedBy { tasks.getJSONObject(it).optString("due").ifBlank { "9999" } }
        if (ids.isEmpty()) priorities.addView(text("No saved priorities"))
        (planned+ids).distinct().filter { tasks.has(it) }.take(4).forEach { id ->
            val task = tasks.getJSONObject(id)
            priorities.addView(text(listOfNotNull(label(task.optString("space")),job(id)?.optString("title")).joinToString(" · "),14,true))
            priorities.addView(text(task.getString("title")).apply { setOnClickListener { taskDetail(id,task.getString("title")) } })
        }
        priorities.addView(row().apply { addView(button("All tasks  ›") { section = "Tasks"; render() }) })
        rule(content)
        val count = book.count(selected)
        content.addView(text("Daily Note     ·     Work     ·     Page $pageNumber of ${maxOf(count,1)}    ↗",21,true).apply { setOnClickListener { openNote() } })
        if (count > 0) content.addView(InkView(this,book.load(selected,pageNumber),"").apply {
            setOnClickListener { openNote() }
        },LinearLayout.LayoutParams(-1,dp(245)))
        else content.addView(text("Tap to start writing on a new page.").apply { setOnClickListener { openNote() } })
    }

    private fun statusNote() {
        receipt?.text = if (store.token().isBlank()) "Local only · pair in Settings" else if (book.dirty(pageId)) "Saved locally · pending" else "Received by Hub"
    }
    private fun changed() {
        statusNote()
        main.removeCallbacks(sendNotes)
        main.postDelayed(sendNotes,5000)
    }
    private fun desk() {
        val event = meeting
        if (!full && event != null) {
            val nav = row()
            listOf("Today","Calendar","Tasks","CRM").forEach { name ->
                nav.addView(button(name) {
                    meeting = null
                    section = name
                    if (name == "Today") selected = today()
                    space = "work"
                    scope = "work"
                    render()
                })
            }
            root.addView(nav)
            val header = row()
            header.addView(text(event.optString("title"),23,true).apply { maxLines = 2 },LinearLayout.LayoutParams(0,-2,3f))
            header.addView(button("Back") { closeNote() })
            root.addView(header)
            val linked = event.array("tasks").objects().filter {
                !it.optBoolean("done") && data?.optJSONObject("taskDetails")?.optJSONObject(it.optString("id"))?.optString("space") == "work"
            }
            val task = linked.firstOrNull { job(it.optString("id"))?.optString("space") == "work" } ?: linked.firstOrNull()
            val id = task?.optString("id").orEmpty()
            val brief = job(id)?.takeIf { it.optString("space") == "work" }
            val next = brief?.array("open")?.optJSONObject(0) ?: task
            val agenda = listOf(event.optString("from","All day"),event.optString("until"),event.array("prep").optString(0,"Meeting preparation & people")).filter { it.isNotBlank() }.joinToString("  ·  ")
            root.addView(text("$agenda   ›",16).apply { maxLines = 2; setOnClickListener { eventDetail(event) } })
            if (brief != null) {
                root.addView(text("${brief.optString("title")}    ·    Job brief  ›\n${brief.optString("recommendation").ifBlank { brief.optString("goal") }}",17,true).apply {
                    setTextColor(Color.WHITE)
                    setBackgroundColor(Color.BLACK)
                    setPadding(dp(12),dp(10),dp(12),dp(10))
                    maxLines = 3; setOnClickListener { taskDetail(id,task?.optString("title").orEmpty()) }
                })
            }
            val progress = brief?.let { "    ·    ${it.array("open").length()} open / ${it.array("done").length()} done" }.orEmpty()
            if (next != null) root.addView(text("Next    ${next.optString("title")}$progress    ›",17,true).apply {
                maxLines = 2; setOnClickListener { taskDetail(next.optString("id"),next.optString("title")) }
            })
        }
        if (book.count(selected) == 0) {
            book.create(selected,1)
            main.postDelayed(sendNotes,5000)
        }
        val page = book.load(selected,pageNumber)
        pageId = page.getString("id")
        val bar = row()
        bar.addView(text("Daily Note   ·   Work   ·   $selected${if (event == null) " ▾" else ""}",18,true),LinearLayout.LayoutParams(0,-2,3f))
        if (event == null) bar.getChildAt(0).setOnClickListener {
            val date = LocalDate.parse(selected)
            android.app.DatePickerDialog(this,{ _,y,m,d ->
                selected = LocalDate.of(y,m+1,d).toString(); render()
            },date.year,date.monthValue-1,date.dayOfMonth).show()
        }
        receipt = text("",13)
        bar.addView(receipt)
        bar.addView(button("Sync") { sync() })
        root.addView(bar)
        statusNote()
        receipt?.setOnClickListener {
            AlertDialog.Builder(this).setTitle("Work note sync").setMessage("${receipt?.text}\n${book.pending()} pages pending\n$message")
                .setPositiveButton("Sync") { _,_ -> sync() }.setNegativeButton("Close",null).show()
        }
        val ink = InkView(this,page,event?.optString("id").orEmpty()) { stroke ->
            runCatching { book.edit(pageId,"add",stroke.toString()); changed() }
                .onFailure { toast("Stroke not saved: ${it.message}") }.isSuccess
        }
        penView = ink
        ink.eraser = erasing
        val tools = row()
        fun edit(key: String, value: String = "") {
            ink.finishStroke()
            runCatching { book.edit(pageId,key,value); changed(); render() }.onFailure { toast("Could not save: ${it.message}") }
        }
        tools.addView(button("Pen",!erasing) { erasing = false; render() })
        tools.addView(button("Eraser",erasing) { erasing = true; render() })
        tools.addView(button("Undo") { edit("undo") })
        tools.addView(button(page.getString("paper").replaceFirstChar { it.uppercase() }) {
            val choices = arrayOf("dots","ruled","blank")
            AlertDialog.Builder(this).setTitle("Paper").setItems(choices) { _, i -> edit("paper",choices[i]) }.show()
        })
        tools.addView(button("Label") {
            val input = EditText(this).apply { filters = arrayOf(android.text.InputFilter.LengthFilter(500)); setText(page.getString("label")) }
            AlertDialog.Builder(this).setTitle("Typed sample for this page").setView(input)
                .setPositiveButton("Save") { _,_ -> edit("label",input.text.toString()) }.setNegativeButton("Cancel",null).show()
        })
        tools.addView(button("PDF") {
            ink.finishStroke()
            exportDate = selected
            startActivityForResult(android.content.Intent(android.content.Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(android.content.Intent.CATEGORY_OPENABLE)
                type = "application/pdf"
                putExtra(android.content.Intent.EXTRA_TITLE,"Work-$selected.pdf")
            },71)
        })
        root.addView(tools)
        root.addView(ink,LinearLayout.LayoutParams(-1,0,1f))
        val count = book.count(selected)
        val foot = row()
        foot.addView(button("‹") { pageNumber--; render() }.apply { isEnabled = pageNumber > 1 })
        foot.addView(text("  $pageNumber / $count  ",16,true))
        foot.addView(button("›") { pageNumber++; render() }.apply { isEnabled = pageNumber < count })
        foot.addView(button("+ Page") { book.create(selected,count+1); pageNumber = count+1; render(); changed() }.apply { isEnabled = count < 999 })
        foot.addView(button(if (full) "Close note" else "Full page",true) { if (full) closeNote() else { full = true; render() } })
        root.addView(foot)
    }

    @Deprecated("System document picker")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: android.content.Intent?) {
        super.onActivityResult(requestCode,resultCode,data)
        if (requestCode != 71 || resultCode != RESULT_OK) return
        val uri = data?.data ?: return
        val date = exportDate
        network.execute {
            val result = runCatching {
                val pdf = android.graphics.pdf.PdfDocument()
                try {
                    for (n in 1..book.count(date)) {
                        val page = pdf.startPage(android.graphics.pdf.PdfDocument.PageInfo.Builder(595,842,n).create())
                        page.canvas.scale(595f/2100,842f/2970)
                        drawPage(page.canvas,book.load(date,n))
                        pdf.finishPage(page)
                    }
                    checkNotNull(contentResolver.openOutputStream(uri,"wt")).use { pdf.writeTo(it) }
                } finally { pdf.close() }
            }
            main.post { toast(result.exceptionOrNull()?.let { "PDF failed: ${it.message}" } ?: "Work PDF exported") }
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
