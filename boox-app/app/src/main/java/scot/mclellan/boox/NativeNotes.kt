package scot.mclellan.boox

import android.content.Context
import android.content.Intent
import android.net.Uri
import org.json.JSONObject

object NativeNotes {
    private val uri = Uri.parse("content://com.onyx.android.sdk.note.ContentProvider/NoteModel")

    // This firmware interface is private. A failed lookup must not silently create a duplicate notebook.
    fun find(context: Context, title: String): String? {
        val cursor = context.contentResolver.query(
            uri,
            arrayOf("uniqueId", "title", "type"),
            "title=? AND type=1",
            arrayOf(title),
            null
        ) ?: error("BOOX Notes did not allow notebook lookup. Open BOOX Notes once and try again.")
        return cursor.use {
            if (it.count > 1) error("Several notebooks have this name. Open the correct one in BOOX Notes.")
            if (it.moveToFirst()) it.getString(it.getColumnIndexOrThrow("uniqueId")) else null
        }
    }

    fun exists(context: Context, title: String): Boolean =
        runCatching { find(context, title) != null }.getOrDefault(false)

    fun listWorkNotes(context: Context, limit: Int = 14): List<Pair<String, Long>> = runCatching {
        val cursor = context.contentResolver.query(
            uri,
            arrayOf("title", "updatedAt"),
            "type=1 AND title LIKE '____-__-__ Work'",
            null,
            "updatedAt DESC"
        ) ?: return@runCatching emptyList()
        val out = ArrayList<Pair<String, Long>>()
        cursor.use {
            val titleIdx = it.getColumnIndex("title")
            val updatedIdx = it.getColumnIndex("updatedAt")
            if (titleIdx < 0) return@use
            while (it.moveToNext() && out.size < limit) {
                val title = it.getString(titleIdx) ?: continue
                val updated = if (updatedIdx >= 0) it.getLong(updatedIdx) else 0L
                out.add(title to updated)
            }
        }
        out
    }.getOrDefault(emptyList())

    fun open(context: Context, title: String, adjacent: Boolean = false): Boolean {
        val existing = find(context, title)
        // Always include "title" in OPEN_NOTE_BEAN so BOOX Notes does not NPE on pause.
        val bean = JSONObject().put("title", title).put("create", existing == null)
        if (existing != null) bean.put("documentId", existing)
        val intent = Intent()
            .setClassName("com.onyx.android.note", "com.onyx.android.note.note.ui.ScribbleActivity")
            .putExtra("OPEN_NOTE_BEAN", bean.toString())
        if (adjacent) {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_LAUNCH_ADJACENT)
        }
        context.startActivity(intent)
        return existing == null
    }
}
