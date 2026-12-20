package io.silentsuite.sync

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.content.pm.PackageManager
import android.os.Bundle
import android.webkit.WebView
import androidx.core.content.ContextCompat
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings.Companion.NotesEditor
import io.silentsuite.sync.notes.edit.PendingNotesStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.ui.setup.SharedSessionRows
import io.silentsuite.sync.ui.webapp.BackgroundRefresh
import io.silentsuite.sync.ui.webapp.RefreshHost
import io.silentsuite.sync.ui.webapp.RefreshPolicy
import io.silentsuite.sync.ui.webapp.ReminderDelivery
import io.silentsuite.sync.ui.webapp.ReminderEntry
import io.silentsuite.sync.ui.webapp.ReminderStorage
import io.silentsuite.sync.ui.webapp.SyncProbeLog
import io.silentsuite.sync.ui.webapp.WebAppActivity
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.ui.webapp.WebCalendarProfileState
import io.silentsuite.sync.ui.webapp.offer
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.json.JSONTokener
import org.junit.Assert.assertNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * The upgrade migrations across a real in-place reinstall (run-registry-process-boundary.sh). The
 * first step stores app version 2 and adds an account in a running app process. The script revokes
 * the calendar and contacts permissions and reinstalls the APK over the existing data. The second
 * step, in the first process after that, finds the app started and the version not advanced, since
 * the oldest migration needs those providers. The script grants the permissions again, and the third
 * step, in a fresh process, finds the migration done. Only the script runs these steps, in this
 * order; they are not part of the focused runtime ledger.
 *
 * Background refresh has its own pair around the same reinstall: a web-home row with an offline
 * copy in its profile's page storage and a stored calendar reminder schedule, then, after the
 * upgrade, both still there and a refresh run that leaves them as they were. This lane's APK has
 * no web bundle, and a start without one keeps the profile and drops its schedule, so the runner
 * hands the fixture bundle to the refresh steps and every app process between them before
 * Application.onCreate (SilentSuiteTestRunner), as a released build carries the real bundle. The
 * refresh seed runs before the old-version seed, whose migration a later start would finish.
 */
class AppUpgradeProcessBoundaryRuntimeTest {

    private val context: Context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Test fun seedsAnOldAppVersionAndAnAccountBeforeTheUpgrade() {
        val manager = AccountManager.get(context)
        assertTrue("the upgrade account was added",
            manager.addAccountExplicitly(account(), null, Bundle().apply {
                putString(AccountSettings.KEY_SETTINGS_VERSION, AccountSettings.CURRENT_VERSION.toString())
            }))
        // Never synced: the steps observe only start-up.
        for (adapter in ContentResolver.getSyncAdapterTypes().filter { it.accountType == App.accountType })
            ContentResolver.setIsSyncable(account(), adapter.authority, 0)
        // Version 2 is below the provider-wide etag migration (< 7) and the hint migration (< 10).
        assertTrue(context.getSharedPreferences(APP_PREFS, Context.MODE_PRIVATE).edit()
            .putInt(VERSION_KEY, SEEDED_VERSION).commit())
        assertTrue(context.getSharedPreferences(HINT_PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(HINT, false).commit())
        assertEquals(SEEDED_VERSION, storedVersion())
        assertFalse(hintSeen())
    }

    @Test fun withoutCalendarAndContactsPermissionsTheAppStartsAndKeepsTheOldVersion() {
        assertFalse("fixture: the calendar permission is revoked", granted(Manifest.permission.READ_CALENDAR))
        assertTrue("fixture: the upgrade account exists", AccountManager.get(context).getAccountsByType(App.accountType).contains(account()))
        // Reaching this point means Application.onCreate returned in this process.
        assertEquals("FEATURE: the version isn't advanced past the unfinished migration", SEEDED_VERSION, storedVersion())
    }

    @Test fun afterTheGrantTheUpgradeMigrationCompletesInAFreshProcess() {
        try {
            assertTrue("fixture: the calendar permission is granted again", granted(Manifest.permission.READ_CALENDAR))
            assertEquals("FEATURE: the stored app version is this build's after the upgrade",
                BuildConfig.VERSION_CODE, storedVersion())
            assertTrue("FEATURE: the migration for versions below 10 ran", hintSeen())
        } finally {
            val manager = AccountManager.get(context)
            if (manager.getAccountsByType(App.accountType).contains(account()))
                assertTrue("the upgrade account was removed", manager.removeAccountExplicitly(account()))
        }
    }

    @Test fun priorBuildStoresPendingNativeNotes() {
        val account = Account(PRIOR_NOTES_ACCOUNT, App.accountType)
        seedNotesRow(account, PRIOR_NOTES_ROW)
        val store = PendingNotesStore.forIdentity(context, account.type, account.name, PRIOR_NOTES_ROW)
        assertTrue(store.saveLocal("prior-note", "prior-notebook", "r1", byteArrayOf(1, 2, 3), isCreate = false)
            is PendingNotesStore.SaveOutcome.Saved)
        assertTrue(store.unsynced().anything)
    }

    @Test fun existingNativeNotesKeepTheirPendingTextAndNativeCustodyAfterUpgrade() {
        val account = Account(PRIOR_NOTES_ACCOUNT, App.accountType)
        val manager = AccountManager.get(context)
        val store = PendingNotesStore.forIdentity(context, account.type, account.name, PRIOR_NOTES_ROW)
        try {
            assertTrue(account in manager.getAccountsByType(App.accountType))
            assertEquals(NotesEditor.NATIVE, AccountSettings.notesEditor(manager, account, PRIOR_NOTES_ROW))
            assertEquals(1, store.unsynced().count)
            assertTrue(store.startSend("prior-note") is PendingNotesStore.SendStart.Ready)
        } finally {
            store.discard("prior-note")
            assertTrue(manager.removeAccountExplicitly(account))
        }
    }

    @Test fun seedsAnIndependentWebNotesTesterProfileBeforeReinstall() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val account = Account(TESTER_NOTES_ACCOUNT, App.accountType)
        seedNotesRow(account, TESTER_NOTES_ROW)
        val row = ExactAccountIdentity(account.type, account.name, TESTER_NOTES_ROW)
        WebAppActivity.assetsOverride = instrumentation.context.assets
        try {
            instrumentation.runOnMainSync {
                if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                    val calendar = WebCalendar.get()
                    assertTrue(calendar.enable(row))
                    val profile = checkNotNull(calendar.enabledProfile(row))
                    assertTrue(AccountSettings.writeNotesEditor(AccountManager.get(context), account, row.creationId,
                        profile.name, NotesEditor.WEB))
                } else assertEquals(WebCalendar.Availability.UNSUPPORTED_WEBVIEW, WebCalendar.get().availability(row))
            }
        } finally {
            WebAppActivity.assetsOverride = null
        }
    }

    @Test fun theTesterProfileKeepsWebNotesCustodyDuringAReinstallWithoutTheBundle() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val account = Account(TESTER_NOTES_ACCOUNT, App.accountType)
        val manager = AccountManager.get(context)
        val row = ExactAccountIdentity(account.type, account.name, TESTER_NOTES_ROW)
        try {
            instrumentation.runOnMainSync {
                val calendar = WebCalendar.get()
                assertNull(calendar.bundle())
                assertTrue(calendar.current(row))
                assertNull(calendar.enabledProfile(row))
                if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                    val profile = checkNotNull(calendar.ownProfile(row))
                    assertEquals(WebCalendarProfileState.KEPT, profile.state)
                    assertTrue(calendar.notesLossWarning(profile))
                    assertTrue(AccountSettings.notesOwnsWebProfile(manager, account, row.creationId, profile.name))
                    assertTrue(calendar.deleteKept(profile.offer()))
                } else assertEquals(NotesEditor.NATIVE, AccountSettings.notesEditor(manager, account, row.creationId))
            }
        } finally {
            assertTrue(manager.removeAccountExplicitly(account))
        }
    }

    @Test fun seedsABackgroundRefreshRowWithAnOfflineCopyAndAReminderScheduleBeforeReinstall() {
        val manager = AccountManager.get(context)
        val account = Account(REFRESH_ACCOUNT, App.accountType)
        val row = ExactAccountIdentity(account.type, account.name, REFRESH_ROW)
        assertNotNull("fixture: the runner supplies the bundle at start", WebCalendar.get().bundle())
        seedNotesRow(account, REFRESH_ROW)
        // A web sign-in row: shared session, web home chosen, every type "In SilentSuite" from setup
        // (so the schedule keeps its owner while the upgrade runs without the calendar permission),
        // and manual sync, so no job can start the app between the steps.
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_LIMITED_INTEGRATIONS, "true"))
        val (choiceKey, choice) = AccountSettings.webHomeChoiceField(REFRESH_ROW, enabled = true)
        assertTrue(AccountSettings.writeVerified(manager, account, choiceKey, choice))
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_SESSION_SHARED, SharedSessionRows.MARKER))
        assertTrue(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.ACCOUNT_CREATED))
        val policy = SystemSyncPolicy(context)
        assertEquals(SystemSyncPolicy.Result.APPLIED, policy.saveSetupModes(account, REFRESH_ROW,
            SystemSyncPolicy.Type.entries.associateWith { SystemSyncPolicy.Mode.WEB_ONLY }))
        assertTrue(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
        AccountSettings(context, account).etebaseSession = REFRESH_SESSION
        assertTrue(policy.setInterval(account, REFRESH_ROW, AccountSettings.SYNC_INTERVAL_MANUALLY) in SETTLED)
        assertTrue(BackgroundRefresh.set(context, true))
        if (!refreshSupported(row)) return
        val profile = onMain {
            assertTrue(WebCalendar.get().enable(row))
            checkNotNull(WebCalendar.get().enabledProfile(row))
        }
        val copy = "offline-copy-${UUID.randomUUID()}"
        ActivityScenario.launch<WebAppActivity>(WebAppActivity.newIntent(context, account, REFRESH_ROW)).use {
            assertEquals(copy, offlineCopy(it, copy))
        }
        val owner = ReminderDelivery.Owner(row, profile.name)
        val schedule = writer {
            ReminderDelivery.enable(context, owner)
            val id = checkNotNull(owner.installation(context))
            val type = SystemSyncPolicy.Type.CALENDAR
            val revision = checkNotNull(ReminderDelivery.revision(context, owner, type)) { "the row must own calendar reminders" }
            val at = System.currentTimeMillis() + TimeUnit.DAYS.toMillis(1)
            ReminderDelivery.replace(context, owner, id, type, revision, "",
                listOf(ReminderEntry("c".repeat(64), "d".repeat(64), at, "Stored")), false) { true }
            checkNotNull(ReminderStorage(context, id, type.name).read()).toString()
        }
        assertTrue(refreshFixture().edit().putString(PROFILE, profile.name).putString(COPY, copy)
            .putString(SCHEDULE, schedule).commit())
    }

    @Test fun afterTheUpgradeTheOfflineCopyAndScheduleRemainAndBackgroundRefreshRunsWithoutLosingThem() {
        val manager = AccountManager.get(context)
        val account = Account(REFRESH_ACCOUNT, App.accountType)
        val row = ExactAccountIdentity(account.type, account.name, REFRESH_ROW)
        val calendar = WebCalendar.get()
        val fixture = refreshFixture()
        val profileName = fixture.getString(PROFILE, null)
        try {
            assertNotNull("fixture: the runner supplies the bundle at start", calendar.bundle())
            assertTrue("fixture: the refresh row exists", calendar.current(row))
            assertTrue("FEATURE: Background refresh stays on", BackgroundRefresh.enabled(context))
            if (!refreshSupported(row)) {
                assertNull(profileName)
                assertNotEquals(RefreshPolicy.Start.RUN, onMain { RefreshHost.start(context) {} })
                return
            }
            val owner = ReminderDelivery.Owner(row, checkNotNull(profileName))
            // A "kept" state here means an app start without the bundle ran between the steps.
            assertEquals("FEATURE: the web home keeps its profile (now ${onMain { calendar.ownProfile(row)?.state }})",
                profileName, onMain { calendar.enabledProfile(row)?.name })
            val schedule = checkNotNull(fixture.getString(SCHEDULE, null))
            assertEquals("FEATURE: the stored reminder schedule survives the upgrade", schedule, rebuiltSchedule(owner))

            assertEquals(RefreshPolicy.Start.RUN, onMain { RefreshHost.start(context) {} })
            val log = SyncProbeLog(RefreshHost.logFile(context))
            val runs = await("the refresh run to end", RefreshPolicy.HOST_TIMEOUT_MS + 15_000) {
                if (onMain { RefreshHost.active } == null) log.read(row).runs.takeIf { it.isNotEmpty() } else null
            }
            assertEquals(listOf("ok"), runs.map { it.code })
            assertEquals("FEATURE: the run keeps the stored schedule", schedule, rebuiltSchedule(owner))
            assertEquals(profileName, onMain { calendar.enabledProfile(row)?.name })
            ActivityScenario.launch<WebAppActivity>(WebAppActivity.newIntent(context, account, REFRESH_ROW)).use {
                assertEquals("FEATURE: the offline copy survives the upgrade and the run",
                    fixture.getString(COPY, null), offlineCopy(it, null))
            }
        } finally {
            BackgroundRefresh.set(context, false)
            if (profileName != null) writer {
                ReminderDelivery.revoke(context, ReminderDelivery.Owner(row, profileName).key)
            }
            onMain {
                val profile = calendar.ownProfile(row)
                when (profile?.state) {
                    WebCalendarProfileState.KEPT -> assertTrue(calendar.deleteKept(profile.offer()))
                    WebCalendarProfileState.ACTIVE ->
                        assertNotNull(calendar.settleChoice(checkNotNull(calendar.beginChoice(row)), delete = true))
                    else -> Unit
                }
            }
            if (account in manager.getAccountsByType(App.accountType))
                assertTrue("the refresh account was removed", manager.removeAccountExplicitly(account))
            assertTrue(fixture.edit().clear().commit())
        }
    }

    private fun seedNotesRow(account: Account, creationId: String) {
        val manager = AccountManager.get(context)
        assertTrue(manager.addAccountExplicitly(account, null, null))
        for (adapter in ContentResolver.getSyncAdapterTypes().filter { it.accountType == account.type }) {
            ContentResolver.setSyncAutomatically(account, adapter.authority, false)
            ContentResolver.setIsSyncable(account, adapter.authority, 0)
        }
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_SETTINGS_VERSION,
            AccountSettings.CURRENT_VERSION.toString()))
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, creationId))
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_URI, "https://server.silentsuite.io/"))
    }

    private fun account() = Account(ACCOUNT_NAME, App.accountType)

    private fun refreshFixture() = context.getSharedPreferences(REFRESH_FIXTURE, Context.MODE_PRIVATE)

    private fun refreshSupported(row: ExactAccountIdentity) = onMain {
        WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
            WebCalendar.get().availability(row) == WebCalendar.Availability.AVAILABLE
    }

    private fun <T> writer(block: () -> T) = runBlocking(ReminderDelivery.writer) { block() }

    /** The stored calendar schedule once a rebuild queued behind the start-up one has decided. */
    private fun rebuiltSchedule(owner: ReminderDelivery.Owner): String? {
        val rebuilt = CountDownLatch(1)
        ReminderDelivery.rebuild(context) { rebuilt.countDown() }
        assertTrue("the reminder rebuild finished", rebuilt.await(30, TimeUnit.SECONDS))
        return writer {
            owner.installation(context)?.let { ReminderStorage(context, it, SystemSyncPolicy.Type.CALENDAR.name).read()?.toString() }
        }
    }

    /**
     * Writes [value] into, or with null reads, the web home's IndexedDB in the row's profile, where the
     * real offline copy lives. A strict-durability transaction is on disk when it completes, so a
     * stopped process cannot lose it.
     */
    private fun offlineCopy(scenario: ActivityScenario<WebAppActivity>, value: String?): String? {
        var view: WebView? = null
        scenario.onActivity { view = it.webViewForTesting }
        val page = checkNotNull(view)
        await("the web home page") {
            if (evaluate(page, "document.readyState === 'complete' ? document.title : null") == "fixture start") true else null
        }
        evaluate(page, """
            (function (value) {
              window.upgradeCopy = null
              var open = indexedDB.open('upgrade-offline-copy', 1)
              open.onupgradeneeded = function () { open.result.createObjectStore('copy') }
              open.onerror = function () { window.upgradeCopy = 'error' }
              open.onsuccess = function () {
                var db = open.result
                var tx = db.transaction('copy', value ? 'readwrite' : 'readonly', { durability: 'strict' })
                var request = value ? tx.objectStore('copy').put(value, 'copy') : tx.objectStore('copy').get('copy')
                tx.oncomplete = function () { db.close(); window.upgradeCopy = value || request.result || 'missing' }
                tx.onabort = function () { window.upgradeCopy = 'error' }
              }
            })(${if (value == null) "null" else JSONObject.quote(value)})
        """.trimIndent())
        return await("the offline copy transaction") { evaluate(page, "window.upgradeCopy") as String? }
    }

    private fun evaluate(view: WebView, script: String): Any? {
        val answer = AtomicReference<String>()
        val latch = CountDownLatch(1)
        onMain { view.evaluateJavascript(script) { answer.set(it); latch.countDown() } }
        assertTrue("The page did not answer: $script", latch.await(15, TimeUnit.SECONDS))
        return JSONTokener(answer.get()).nextValue().takeIf { it != JSONObject.NULL }
    }

    private fun <T> onMain(block: () -> T): T {
        val result = AtomicReference<Result<T>>()
        InstrumentationRegistry.getInstrumentation().runOnMainSync { result.set(runCatching(block)) }
        return result.get().getOrThrow()
    }

    private fun <T : Any> await(description: String, timeoutMs: Long = 15_000, poll: () -> T?): T {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (true) {
            poll()?.let { return it }
            if (System.currentTimeMillis() > deadline) throw AssertionError("Timed out waiting for $description")
            Thread.sleep(100)
        }
    }

    private fun granted(permission: String) =
        ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    private fun storedVersion() = context.getSharedPreferences(APP_PREFS, Context.MODE_PRIVATE).getInt(VERSION_KEY, 0)

    /** Read directly, as the app's hint store keeps it (prefs "hints"). */
    private fun hintSeen() = context.getSharedPreferences(HINT_PREFS, Context.MODE_PRIVATE).getBoolean(HINT, false)

    private companion object {
        const val APP_PREFS = "app"
        const val VERSION_KEY = "version"
        const val HINT_PREFS = "hints"
        const val HINT = "AddAccount"
        const val SEEDED_VERSION = 2
        const val ACCOUNT_NAME = "upgrade-boundary@example.invalid"
        const val PRIOR_NOTES_ACCOUNT = "native-notes-upgrade@example.invalid"
        const val PRIOR_NOTES_ROW = "prior-native-notes"
        const val TESTER_NOTES_ACCOUNT = "web-notes-tester-upgrade@example.invalid"
        const val TESTER_NOTES_ROW = "tester-web-notes"
        const val REFRESH_ACCOUNT = "background-refresh-upgrade@example.invalid"
        const val REFRESH_ROW = "refresh-upgrade"
        /** The fixture page reports "ok" and leaves the stored schedule alone (see background-refresh.js). */
        const val REFRESH_SESSION = "fixture-refresh-report"
        const val REFRESH_FIXTURE = "upgrade-refresh-fixture"
        const val PROFILE = "profile"
        const val COPY = "copy"
        const val SCHEDULE = "schedule"
        val SETTLED = setOf(SystemSyncPolicy.Result.APPLIED, SystemSyncPolicy.Result.WAITING)
    }
}
