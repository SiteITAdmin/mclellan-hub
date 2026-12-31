package scot.mclellan.boox

import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

class Notebook private constructor(context: Context) : SQLiteOpenHelper(context, "work.db", null, 1) {
    companion object {
        @Volatile private var instance: Notebook? = null
        fun get(context: Context) = instance ?: synchronized(this) {
            instance ?: Notebook(context.applicationContext).also { instance = it }
        }
    }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL("""CREATE TABLE pages(id TEXT PRIMARY KEY, date TEXT, page INTEGER, paper TEXT DEFAULT 'dots',
            label TEXT DEFAULT '', revision INTEGER DEFAULT 1, ack INTEGER DEFAULT 0, UNIQUE(date,page))""")
        db.execSQL("CREATE TABLE strokes(id INTEGER PRIMARY KEY, parent TEXT, ink TEXT)")
        db.execSQL("CREATE INDEX ink_page ON strokes(parent,id)")
    }
    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) = Unit

    private fun scalar(sql: String, vararg args: String) =
        readableDatabase.rawQuery(sql, arrayOf(*args)).use { it.moveToFirst(); it.getInt(0) }

    fun count(date: String) = scalar("SELECT count(*) FROM pages WHERE date=?", date)
    fun pending() = scalar("SELECT count(*) FROM pages WHERE revision>ack")
    fun dirty(id: String) = scalar("SELECT count(*) FROM pages WHERE id=? AND revision>ack", id) > 0

    fun create(date: String, page: Int) {
        require(page in 1..999)
        writableDatabase.execSQL("INSERT OR IGNORE INTO pages(id,date,page) VALUES(?,?,?)",
            arrayOf(UUID.randomUUID().toString(),date,page))
    }

    private fun <T> atomic(block: SQLiteDatabase.() -> T): T {
        val db = writableDatabase
        db.beginTransaction()
        try {
            val result = block(db)
            db.setTransactionSuccessful()
            return result
        } finally { db.endTransaction() }
    }

    fun load(date: String, number: Int): JSONObject = atomic {
        val page = rawQuery("SELECT id,paper,label,revision FROM pages WHERE date=? AND page=?",
            arrayOf(date,number.toString())).use {
            check(it.moveToFirst())
            JSONObject().put("space","work").put("date",date).put("page",number)
                .put("id",it.getString(0)).put("paper",it.getString(1))
                .put("label",it.getString(2)).put("revision",it.getLong(3))
        }
        val ink = JSONArray()
        rawQuery("SELECT ink FROM strokes WHERE parent=? ORDER BY id", arrayOf(page.getString("id"))).use {
            while (it.moveToNext()) ink.put(JSONObject(it.getString(0)))
        }
        page.put("strokes",ink)
    }

    fun edit(id: String, key: String, value: String = "") = atomic {
        when (key) {
            "add" -> execSQL("INSERT INTO strokes(parent,ink) VALUES(?,?)", arrayOf(id,value))
            "undo" -> execSQL("DELETE FROM strokes WHERE id=(SELECT max(id) FROM strokes WHERE parent=?)",arrayOf(id))
            "label","paper" -> execSQL("UPDATE pages SET $key=? WHERE id=?",arrayOf(value,id))
            else -> error("Unknown edit")
        }
        execSQL("UPDATE pages SET revision=revision+1 WHERE id=?",arrayOf(id))
    }

    fun push(store: HubStore): String {
        val queue = mutableListOf<Pair<String,Int>>()
        readableDatabase.rawQuery("SELECT date,page FROM pages WHERE revision>ack ORDER BY date,page", null).use {
            while (it.moveToNext()) queue.add(it.getString(0) to it.getInt(1))
        }
        var error = ""
        for ((date, number) in queue) {
            try {
                val page = load(date,number)
                store.upload(page)
                writableDatabase.execSQL("UPDATE pages SET ack=max(ack,?) WHERE id=?",
                    arrayOf(page.getLong("revision"),page.getString("id")))
            } catch (e: Exception) {
                error = "Work note $date p.$number pending · ${e.message}"
                if (e is java.io.IOException || listOf("401","403","429","503").any { e.message?.contains("HTTP $it") == true }) break
            }
        }
        return error
    }
}
