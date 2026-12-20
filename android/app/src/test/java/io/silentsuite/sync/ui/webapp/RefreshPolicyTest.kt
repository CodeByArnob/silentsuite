/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.ui.webapp.RefreshPolicy.Start
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class RefreshPolicyTest {
    @Test fun startsOnlyWhenOnAloneAndEligible() {
        assertEquals(Start.SWITCH_OFF, RefreshPolicy.start(false, 0, false, 1, 3))
        assertEquals(Start.WEB_ACTIVITY_ALIVE, RefreshPolicy.start(true, 1, false, 1, 3))
        assertEquals(Start.ALREADY_RUNNING, RefreshPolicy.start(true, 0, true, 1, 3))
        assertEquals(Start.NO_ACCOUNT, RefreshPolicy.start(true, 0, false, 0, 3))
        assertEquals(Start.NO_ACCOUNT, RefreshPolicy.start(true, 0, false, 2, 3))
        assertEquals(Start.NOT_ELIGIBLE, RefreshPolicy.start(true, 0, false, 1, 0))
        assertEquals(Start.RUN, RefreshPolicy.start(true, 0, false, 1, 1))
    }

    @Test fun replacesOnlyAStoredScheduleOfTheCurrentRevision() {
        assertTrue(RefreshPolicy.remindersReplaceable("calendar", true, true, 5, 5))
        assertTrue(RefreshPolicy.remindersReplaceable("tasks", true, true, 5, 5))
        assertFalse(RefreshPolicy.remindersReplaceable("contacts", true, true, 5, 5))
        assertFalse(RefreshPolicy.remindersReplaceable("calendar", false, true, 5, 5))
        assertFalse(RefreshPolicy.remindersReplaceable("calendar", true, false, 5, 5))
        assertFalse(RefreshPolicy.remindersReplaceable("calendar", true, true, null, 5))
        assertFalse(RefreshPolicy.remindersReplaceable("calendar", true, true, 4, 5))
        assertFalse(RefreshPolicy.remindersReplaceable("calendar", true, true, null, null))
    }

    private fun report(code: String = "ok", wallMs: Long = 10, state: String = "ok", pages: Int = 1, omitted: Int = 0) =
        RefreshPolicy.Report(code, wallMs, RefreshPolicy.TYPES.associateWith { RefreshPolicy.TypeResult(state, pages, omitted) })

    @Test fun keepsOnlyReportsOfTheExactShape() {
        assertTrue(RefreshPolicy.valid(report()))
        assertTrue(RefreshPolicy.valid(report(code = "membership_changed", state = "membership_changed")))
        assertFalse(RefreshPolicy.valid(report(code = "secret text")))
        assertFalse(RefreshPolicy.valid(report(state = "anything")))
        assertFalse(RefreshPolicy.valid(report(pages = RefreshPolicy.MAX_PAGES + 1)))
        assertFalse(RefreshPolicy.valid(report(omitted = -1)))
        assertFalse(RefreshPolicy.valid(report(wallMs = -1)))
        assertFalse(RefreshPolicy.valid(report().copy(types = mapOf("calendar" to RefreshPolicy.TypeResult("ok", 0, 0)))))
    }
}
