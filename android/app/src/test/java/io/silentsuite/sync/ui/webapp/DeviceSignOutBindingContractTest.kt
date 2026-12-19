/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import java.io.File
import org.junit.Assert.assertTrue
import org.junit.Test

/** The device sign-out marker is written only while the reviewed profile is still bound to the row. */
class DeviceSignOutBindingContractTest {
    private val seams = File("src/main/java/io/silentsuite/sync/ui/webapp/DeviceSignOut.kt").readText()
        .substringAfter("class Seams(")

    @Test fun writeMarkerRevalidatesTheReviewedProfileAndGeneration() {
        val write = seams.substringAfter("override fun writeMarker(").substringBefore("override fun markNotesClearing(")
        assertTrue(write.indexOf("stillBound()") in 0 until write.indexOf("DeviceSignOut.writeMarker("))
        assertTrue(write.contains("WebCalendar.get().enabledProfile(row)"))
        assertTrue(write.contains("it.name == profile && it.generation == generation } ?: true"))
        assertTrue(write.contains(".getOrDefault(false)"))
    }
}
