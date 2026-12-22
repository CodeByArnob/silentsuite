package io.silentsuite.sync.ui.agenda

import android.graphics.Color
import android.os.Bundle
import androidx.appcompat.app.AppCompatActivity
import androidx.compose.ui.platform.ComposeView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONArray

/** Prepared occurrences only. This screen never opens an account or queries CalendarProvider. */
class AgendaComparisonActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val fixture = assets.open("agenda.json").bufferedReader().use { JSONArray(it.readText()) }
        val rows = List(fixture.length()) { index ->
            val item = fixture.getJSONObject(index)
            AgendaRow(
                item.getString("id"), item.getString("date"), item.getString("time"),
                item.getString("title"), Color.parseColor(item.getString("color"))
            )
        }
        val agenda = ComposeView(this)
        ViewCompat.setOnApplyWindowInsetsListener(agenda) { view, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        agenda.setContent { NativeAgenda(rows) }
        setContentView(agenda)
    }
}
