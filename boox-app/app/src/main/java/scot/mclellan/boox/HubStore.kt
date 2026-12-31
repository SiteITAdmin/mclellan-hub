package scot.mclellan.boox

import android.content.Context
import android.util.AtomicFile
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.URL
import java.util.UUID
import javax.net.ssl.HttpsURLConnection

class HubStore(context: Context) {
    private val dir = context.filesDir
    private val lock = Any()
    private fun file(name: String) = AtomicFile(File(dir, name))
    private fun read(name: String): String? = runCatching { file(name).openRead().bufferedReader().use { it.readText() } }.getOrNull()
    private fun write(name: String, value: String) {
        val f = file(name)
        val stream = f.startWrite()
        try { stream.write(value.toByteArray(Charsets.UTF_8)); f.finishWrite(stream) }
        catch (e: Exception) { f.failWrite(stream); throw e }
    }

    fun token() = synchronized(lock) { read("device-token")?.trim().orEmpty() }
    fun token(value: String) = synchronized(lock) { write("device-token", value.trim()) }
    fun cached() = synchronized(lock) { read("agenda.json")?.let { runCatching { JSONObject(it) }.getOrNull() } }
    fun saveCache(data: JSONObject) = synchronized(lock) { write("agenda.json", data.toString()) }

    fun launch(): JSONObject? = synchronized(lock) { read("pending-launch.json")?.let { runCatching { JSONObject(it) }.getOrNull() } }
    fun launch(receipt: JSONObject?) = synchronized(lock) { write("pending-launch.json", receipt?.toString() ?: "null") }

    fun outbox(): JSONArray = synchronized(lock) {
        read("opened-outbox.json")?.let { runCatching { JSONArray(it) }.getOrNull() } ?: JSONArray()
    }
    fun pendingCount(): Int = outbox().length()
    fun queue(receipt: JSONObject) = synchronized(lock) {
        val current = outbox()
        current.put(receipt)
        write("opened-outbox.json", current.toString())
    }

    fun flushOpened() {
        val batch = outbox()
        for (i in 0 until batch.length()) {
            val receipt = batch.optJSONObject(i) ?: continue
            val id = receipt.optString("id")
            val status = postJsonStatus("opened", receipt)
            if (status in 200..299 || status == 400) {
                synchronized(lock) {
                    val current = outbox()
                    val remaining = JSONArray()
                    for (j in 0 until current.length()) {
                        val item = current.optJSONObject(j) ?: continue
                        if (item.optString("id") != id) remaining.put(item)
                    }
                    write("opened-outbox.json", remaining.toString())
                }
            } else {
                error(httpError(status))
            }
        }
    }

    fun sync(): JSONObject = request("sync", null)

    fun uploadFile(filename: String, bytes: ByteArray, date: String): JSONObject {
        val secret = token()
        check(secret.isNotEmpty()) { "Connect this tablet in Settings first." }
        val boundary = "----HubBoox${UUID.randomUUID().toString().replace("-", "")}"
        val safeName = filename.replace("\"", "").replace("\r", "").replace("\n", "").ifBlank { "$date Work.pdf" }
        val contentType = when {
            safeName.lowercase().endsWith(".pdf") -> "application/pdf"
            safeName.lowercase().endsWith(".note") -> "application/octet-stream"
            else -> "application/octet-stream"
        }
        val body = ByteArrayOutputStream().apply {
            write("--$boundary\r\n".toByteArray(Charsets.UTF_8))
            write("Content-Disposition: form-data; name=\"date\"\r\n\r\n".toByteArray(Charsets.UTF_8))
            write("$date\r\n".toByteArray(Charsets.UTF_8))
            write("--$boundary\r\n".toByteArray(Charsets.UTF_8))
            write("Content-Disposition: form-data; name=\"file\"; filename=\"$safeName\"\r\n".toByteArray(Charsets.UTF_8))
            write("Content-Type: $contentType\r\n\r\n".toByteArray(Charsets.UTF_8))
            write(bytes)
            write("\r\n--$boundary--\r\n".toByteArray(Charsets.UTF_8))
        }.toByteArray()

        val connection = URL("https://douglas.mclellan.scot/api/crm/boox/upload").openConnection() as HttpsURLConnection
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 20000
        connection.readTimeout = 90000
        connection.requestMethod = "POST"
        connection.doOutput = true
        connection.setRequestProperty("Authorization", "Bearer $secret")
        connection.setRequestProperty("Accept", "application/json")
        connection.setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
        connection.setFixedLengthStreamingMode(body.size)
        try {
            connection.outputStream.use { it.write(body) }
            val status = connection.responseCode
            val raw = runCatching {
                (if (status in 200..299) connection.inputStream else connection.errorStream)
                    ?.bufferedReader()?.use { it.readText() }.orEmpty()
            }.getOrDefault("")
            if (status !in 200..299) {
                val msg = runCatching { JSONObject(raw).optString("error") }.getOrDefault("").ifBlank { httpError(status) }
                error(msg)
            }
            val data = JSONObject(raw)
            check(data.optBoolean("ok")) { "The Hub returned an incomplete upload response." }
            return data
        } finally {
            connection.disconnect()
        }
    }

    private fun postJsonStatus(endpoint: String, payload: JSONObject): Int {
        val secret = token()
        check(secret.isNotEmpty()) { "Connect this tablet in Settings first." }
        val connection = URL("https://douglas.mclellan.scot/api/crm/boox/$endpoint").openConnection() as HttpsURLConnection
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 15000
        connection.readTimeout = 45000
        connection.requestMethod = "POST"
        connection.doOutput = true
        connection.setRequestProperty("Authorization", "Bearer $secret")
        connection.setRequestProperty("Accept", "application/json")
        connection.setRequestProperty("Content-Type", "application/json")
        try {
            val bytes = payload.toString().toByteArray(Charsets.UTF_8)
            connection.setFixedLengthStreamingMode(bytes.size)
            connection.outputStream.use { it.write(bytes) }
            val status = connection.responseCode
            if (status in 200..299) {
                val raw = connection.inputStream.bufferedReader().use { it.readText() }
                check(JSONObject(raw).optBoolean("ok")) { "The Hub returned an incomplete response." }
            }
            return status
        } finally {
            connection.disconnect()
        }
    }

    private fun request(endpoint: String, payload: JSONObject?): JSONObject {
        val secret = token()
        check(secret.isNotEmpty()) { "Connect this tablet in Settings first." }
        val connection = URL("https://douglas.mclellan.scot/api/crm/boox/$endpoint").openConnection() as HttpsURLConnection
        connection.instanceFollowRedirects = false
        connection.connectTimeout = 15000
        connection.readTimeout = 45000
        connection.setRequestProperty("Authorization", "Bearer $secret")
        connection.setRequestProperty("Accept", "application/json")
        try {
            if (payload != null) {
                connection.requestMethod = "POST"
                connection.doOutput = true
                connection.setRequestProperty("Content-Type", "application/json")
                val bytes = payload.toString().toByteArray(Charsets.UTF_8)
                connection.setFixedLengthStreamingMode(bytes.size)
                connection.outputStream.use { it.write(bytes) }
            }
            val status = connection.responseCode
            if (status !in 200..299) error(httpError(status))
            val data = JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
            check(data.optBoolean("ok")) { "The Hub returned an incomplete response." }
            return data
        } finally {
            connection.disconnect()
        }
    }

    private fun httpError(status: Int): String = when (status) {
        401, 403 -> "The tablet connection was refused. Check its token in Settings."
        503 -> "The Hub's tablet connection is not configured yet."
        else -> "The Hub could not sync (HTTP $status). Try again shortly."
    }
}
