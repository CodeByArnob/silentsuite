/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.time.LocalDate

class WidgetOptionsTest {
    private val today = LocalDate.of(2026, 12, 24)

    @Test fun `event rows open from Agenda and from the selected day below Month`() {
        val selected = today.plusDays(40)
        val below = WidgetOptions(days = 3, beneath = true)
        assertEquals(today to 3, below.eventWindow(WidgetKind.AGENDA, null, today))
        assertEquals(selected to 1, below.eventWindow(WidgetKind.MONTH, selected, today))
        assertNull(below.eventWindow(WidgetKind.MONTH, null, today))
        assertNull(below.copy(beneath = false).eventWindow(WidgetKind.MONTH, selected, today))
        assertNull(below.eventWindow(WidgetKind.TODAY, selected, today))
        assertNull(below.eventWindow(null, selected, today))
    }

    @Test fun `the agenda below Month gives its rows a click template`() {
        assertTrue(File("src/main/java/io/silentsuite/sync/widget/month/MonthWidgetProvider.kt").readText()
            .contains("setPendingIntentTemplate(R.id.widget_month_agenda,"))
    }

    @Test fun `the settings button is 48dp in every widget and fits its header`() {
        val settings = Regex("""<TextView[^>]*@\+id/widget_settings"[^>]*>""")
        for (name in listOf("widget_agenda", "widget_month", "widget_suite")) {
            val layout = File("src/main/res/layout/$name.xml").readText()
            val button = settings.findAll(layout).single().value
            assertTrue(name, button.contains("layout_width=\"48dp\"") && button.contains("layout_height=\"48dp\""))
            assertTrue(name, !layout.contains("android:layout_width=\"match_parent\" android:layout_height=\"40dp\""))
        }
    }
}
