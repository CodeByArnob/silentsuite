package io.silentsuite.sync.ui.agenda

import android.os.SystemClock
import android.util.Log
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiScrollable
import androidx.test.uiautomator.UiSelector
import androidx.test.uiautomator.Until
import org.junit.Assert.assertTrue
import org.junit.Test

class AgendaComparisonRuntimeTest {
    @Test
    fun preparedAgendaOpensAndScrollsAcrossDates() {
        val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
        val start = SystemClock.elapsedRealtime()
        ActivityScenario.launch(AgendaComparisonActivity::class.java).use {
            assertTrue(device.wait(Until.hasObject(By.text("Spring fair")), 10_000))
            // Includes test launch and accessibility polling. No cold-start inference.
            Log.i("AgendaComparison", "firstAccessibleMs=${SystemClock.elapsedRealtime() - start}")
            val list = UiScrollable(UiSelector().scrollable(true))
            assertTrue(list.scrollTextIntoView("Walk · moved to the river"))
            assertTrue(list.scrollTextIntoView("Workshop 21"))
            assertTrue(list.scrollTextIntoView("Spring fair"))
        }
    }
}
