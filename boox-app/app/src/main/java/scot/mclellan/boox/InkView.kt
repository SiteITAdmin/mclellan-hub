package scot.mclellan.boox

import android.content.Context
import android.graphics.*
import android.os.SystemClock
import android.view.MotionEvent
import android.view.View
import org.json.JSONArray
import org.json.JSONObject

private const val W = 2100f
private const val H = 2970f
private fun strokePaint() = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    strokeCap = Paint.Cap.ROUND
    strokeJoin = Paint.Join.ROUND
}

private fun drawStroke(canvas: Canvas, path: Path, erase: Boolean) {
    val pen = strokePaint()
    pen.color = if (erase) Color.WHITE else Color.BLACK
    pen.strokeWidth = if (erase) 45f else 5f
    canvas.drawPath(path,pen)
}

private fun pathOf(points: JSONArray): Path = Path().apply {
    for (i in 0 until points.length()) {
        val a = points.getJSONArray(i)
        val x = a.getDouble(0).toFloat()
        val y = a.getDouble(1).toFloat()
        if (i == 0) moveTo(x,y)
        lineTo(x,y)
    }
}

fun drawPage(canvas: Canvas, page: JSONObject, paths: List<Path>? = null) {
    val paper = page.getString("paper")
    val grid = Paint().apply { color = Color.LTGRAY; strokeWidth = 2f }
    canvas.drawRect(0f,0f,W,H,Paint().apply { color = Color.WHITE })
    for (y in 25..2970 step (if (paper == "dots") 50 else 70)) {
        if (paper == "dots") for (x in 25..2100 step 50) canvas.drawCircle(x.toFloat(),y.toFloat(),2f,grid)
        if (paper == "ruled") canvas.drawLine(0f,y.toFloat(),W,y.toFloat(),grid)
    }
    val strokes = page.getJSONArray("strokes")
    for (i in 0 until strokes.length()) {
        val s = strokes.getJSONObject(i)
        drawStroke(canvas,paths?.get(i) ?: pathOf(s.getJSONArray("points")),s.getString("tool") == "eraser")
    }
}

class InkView(context: Context, private val page: JSONObject, private val meeting: String,
              private val save: ((JSONObject) -> Boolean)? = null) : View(context) {
    var eraser = false
    private val strokes = page.getJSONArray("strokes")
    private val paths = (0 until strokes.length()).map { pathOf(strokes.getJSONObject(it).getJSONArray("points")) }.toMutableList()
    private var total = paths.indices.sumOf { strokes.getJSONObject(it).getJSONArray("points").length() }
    private var bytes = strokes.toString().toByteArray().size
    private fun full() = total >= 80000 || strokes.length() >= 5000 || bytes >= 8 * 1024 * 1024
    private fun warn() = android.widget.Toast.makeText(context,"Page full · tap + Page to continue",android.widget.Toast.LENGTH_LONG).show()
    private var pointer = -1
    private var offset = 0L
    private var erase = false
    private var active = Path()
    private var points = JSONArray()
    private val scale get() = minOf(width/W,height/H)
    private val leftEdge get() = (width-W*scale)/2
    private val topEdge get() = (height-H*scale)/2

    private var backing: Bitmap? = null
    private var layer: Canvas? = null

    override fun onSizeChanged(w: Int,h: Int,oldw: Int,oldh: Int) {
        backing = null
        layer = null
    }

    override fun onDraw(canvas: Canvas) {
        canvas.drawColor(Color.rgb(237,237,237))
        canvas.save()
        canvas.translate(leftEdge,topEdge)
        canvas.scale(scale,scale)
        canvas.clipRect(0f,0f,W,H)
        if (backing == null) {
            val bitmap = Bitmap.createBitmap(kotlin.math.ceil(W*scale).toInt().coerceAtLeast(1),
                kotlin.math.ceil(H*scale).toInt().coerceAtLeast(1),Bitmap.Config.RGB_565)
            layer = Canvas(bitmap).apply { scale(scale,scale); drawPage(this,page,paths) }
            backing = bitmap
        }
        canvas.drawBitmap(checkNotNull(backing),null,RectF(0f,0f,W,H),null)
        if (pointer >= 0) drawStroke(canvas,active,erase)
        canvas.restore()
    }

    fun finishStroke() {
        if (pointer < 0) return
        pointer = -1
        if (points.length() > 0) {
            val s = JSONObject().put("meeting",meeting).put("tool",if (erase) "eraser" else "pen").put("points",points)
            if (save?.invoke(s) == true) {
                bytes += s.toString().toByteArray().size + 1
                layer?.let { drawStroke(it,active,erase) }
                paths.add(active)
                strokes.put(s)
                total += points.length()
                if (full()) warn()
            }
        }
        invalidate()
    }

    override fun onTouchEvent(e: MotionEvent): Boolean {
        if (save == null) return super.onTouchEvent(e)
        val action = e.actionMasked
        if (action == MotionEvent.ACTION_CANCEL) { finishStroke(); return true }
        val index = e.actionIndex
        if (action == MotionEvent.ACTION_DOWN || action == MotionEvent.ACTION_POINTER_DOWN) {
            val tool = e.getToolType(index)
            if (pointer >= 0 || (tool != MotionEvent.TOOL_TYPE_STYLUS && tool != MotionEvent.TOOL_TYPE_ERASER)) return true
            if (e.getX(index) !in leftEdge..(leftEdge+W*scale) || e.getY(index) !in topEdge..(topEdge+H*scale)) return true
            if (full()) { warn(); return true }
            pointer = e.getPointerId(index)
            offset = System.currentTimeMillis() - SystemClock.uptimeMillis()
            erase = eraser || tool == MotionEvent.TOOL_TYPE_ERASER
            active = Path()
            points = JSONArray()
        }
        if (pointer < 0) return true
        val i = e.findPointerIndex(pointer)
        if (i < 0) return true
        if (action != MotionEvent.ACTION_MOVE && e.getPointerId(index) != pointer) return true
        fun sample(x: Float,y: Float,p: Float,t: Long) {
            if (pointer < 0 || total + points.length() >= 80000) return
            if (points.length() >= 5000) {
                val current = pointer
                val last = points.getJSONArray(points.length()-1)
                finishStroke()
                if (full()) return
                pointer = current
                active = Path().apply { moveTo(last.getDouble(0).toFloat(),last.getDouble(1).toFloat()) }
                points = JSONArray().put(last)
                if (total + points.length() >= 80000) return
            }
            val px = ((x-leftEdge)/scale).coerceIn(0f,W)
            val py = ((y-topEdge)/scale).coerceIn(0f,H)
            if (points.length() == 0) active.moveTo(px,py)
            active.lineTo(px,py)
            points.put(JSONArray().put(px as Any).put(py as Any).put(p.coerceIn(0f,16f) as Any).put(t+offset).put(t))
        }
        for (h in 0 until e.historySize) sample(e.getHistoricalX(i,h),e.getHistoricalY(i,h),e.getHistoricalPressure(i,h),e.getHistoricalEventTime(h))
        sample(e.getX(i),e.getY(i),e.getPressure(i),e.eventTime)
        if (total + points.length() >= 80000 ||
            action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_POINTER_UP) finishStroke()
        invalidate()
        return true
    }
}
