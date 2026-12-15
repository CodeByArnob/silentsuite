package io.silentsuite.sync

import com.etebase.client.exceptions.EtebaseException
import io.silentsuite.sync.notes.FreeNotes
import okhttp3.OkHttpClient
import org.junit.Assert.*
import org.junit.Test

class HostedPlanTest {
    private val plan = FreePlan(32, 7L, setOf("owned", "ordinary"), setOf("incoming"), setOf("ordinary"))

    @Test fun generatedOrUnreadableCalendarsCannotBeSelected() {
        for (uid in listOf("owned", "incoming")) {
            for (state in listOf("active", "retired")) {
                val marker = """{"type":"silentsuite.birthdays","v":1,"state":"$state"}""".toByteArray()
                assertFalse(plan.canSelect(uid, Constants.ETEBASE_TYPE_CALENDAR) { marker })
            }
            assertFalse(plan.canSelect(uid, Constants.ETEBASE_TYPE_CALENDAR) { throw EtebaseException("unreadable") })
            assertTrue(plan.canSelect(uid, Constants.ETEBASE_TYPE_CALENDAR) { ByteArray(0) })
        }
    }

    @Test fun aChangedRevisionOrIneligibleUidMakesNoRequest() {
        val state = HostedPlan()
        state.free.value = plan
        val client = OkHttpClient.Builder().addInterceptor { error("unexpected network request") }.build()
        assertEquals(HostedPlan.Selection.STALE, state.submit(client, "unused", "owned", 6L))
        for (uid in listOf("unknown", "ordinary"))
            assertEquals(HostedPlan.Selection.FAILED, state.submit(client, "unused", uid, 7L))
        assertEquals(plan, state.free.value)
    }

    @Test fun onlyAnEditableOwnedGeneratedCalendarCanBeVacated() {
        val marker = """{"type":"silentsuite.birthdays","v":1,"state":"active"}""".toByteArray()
        val type = Constants.ETEBASE_TYPE_CALENDAR
        assertTrue(plan.canVacate("ordinary", type) { marker })
        assertFalse(plan.canVacate("ordinary", type) { ByteArray(0) })
        assertFalse(plan.canVacate("ordinary", type) { throw EtebaseException("unreadable") })
        assertFalse(plan.canVacate("owned", type) { marker })
        assertFalse(plan.canVacate("incoming", type) { marker })
        assertFalse(plan.canVacate("ordinary", Constants.ETEBASE_TYPE_TASKS) { marker })
    }

    @Test fun overLimitNeverFillsMissingChoicesOrGuessesTheFirstTen() {
        val ids = (1..11).map { it.toString() }.toSet()
        assertTrue(FreeNotes.editable(ids, null).isEmpty())
        val chosen = FreeNotes.Choice(setOf("7", "11", "gone"), "revision")
        assertEquals(setOf("7", "11"), FreeNotes.editable(ids, chosen))
        assertEquals(ids - "11", FreeNotes.editable(ids - "11", chosen))
    }

    @Test fun pickerCannotReplaceDivergentChoicesOrCreateOverAnExistingChoice() {
        val choice = FreeNotes.Choice(setOf("7"), "r")
        val shown = FreeNotes.Snapshot(7, "prefs", "item", "etag", choice)
        val selected = setOf("8")
        assertTrue(shown.accepts(shown.copy(), selected))
        assertFalse(shown.accepts(null, selected))
        assertFalse(shown.accepts(shown.copy(planRevision = 8), selected))
        assertFalse(shown.accepts(shown.copy(collection = "other"), selected))
        assertFalse(shown.accepts(shown.copy(item = null, etag = null, choice = null), selected))
        assertFalse(shown.accepts(shown.copy(etag = "other"), selected))
        assertFalse(shown.accepts(shown.copy(choice = choice.copy(revision = "other")), selected))
        assertFalse(shown.accepts(shown.copy(choice = choice.copy(notes = setOf("8"))), selected))
        assertFalse(shown.accepts(shown, (1..11).map { it.toString() }.toSet()))
    }
}
