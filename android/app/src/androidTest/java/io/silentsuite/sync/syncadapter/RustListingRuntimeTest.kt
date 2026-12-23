package io.silentsuite.sync.syncadapter

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.app.NotificationManager
import android.content.ContentProviderClient
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.content.SyncResult
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import at.bitfire.ical4android.TaskProvider
import com.etebase.client.Client
import com.etebase.client.Collection
import com.etebase.client.Item
import com.etebase.client.ItemMetadata
import com.etebase.client.User
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalEvent
import io.silentsuite.sync.utils.AndroidCompat
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.net.URI
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * The Rust listing against the app's own: two device accounts sync the same encrypted calendar from the
 * in-process [FakeEtebaseServer], one through [SyncManager.performSync] as it ships and one with
 * [RustListing] in place of its download loop. After every step the outcome, the calendar rows, the cached
 * revisions, the saved cursor and the items marked for a retry must be equal. Uploads stay in Kotlin.
 */
@RunWith(AndroidJUnit4::class)
class RustListingRuntimeTest {
    @get:Rule
    val permissions: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
    )

    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val manager = AccountManager.get(context)
    private val fake = FakeEtebaseServer()
    private val names = mutableListOf<String>()
    private var previousMasterSync = true
    private lateinit var provider: ContentProviderClient
    private lateinit var remote: Collection
    private val server by lazy {
        com.etebase.client.Account.restore(
            Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl), session, null)
    }
    private val items get() = server.collectionManager.getItemManager(server.collectionManager.fetch(remote.uid))
    private val listingPath get() = Regex(Regex.escape("collection/${remote.uid}/item/"))

    @Before fun setUp() {
        previousMasterSync = ContentResolver.getMasterSyncAutomatically()
        ContentResolver.setMasterSyncAutomatically(false)
        HttpClient.testInterceptor = fake
        requestSyncDispatchOverride = { _, _, _ -> }
        provider = checkNotNull(context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY))
        remote = server.collectionManager.create(Constants.ETEBASE_TYPE_CALENDAR, ItemMetadata().apply { name = "Personal" }, "")
        server.collectionManager.upload(remote)
    }

    @After fun tearDown() {
        remoteListingOverride = null
        fake.releaseAll()
        fake.clearAnswers()
        val problems = mutableListOf<Throwable>()
        for (name in names) {
            val account = Account(name, App.accountType)
            runCatching {
                provider.delete(asSyncAdapter(Calendars.CONTENT_URI, account),
                    "${Calendars.ACCOUNT_NAME}=? AND ${Calendars.ACCOUNT_TYPE}=?", arrayOf(account.name, account.type))
            }.exceptionOrNull()?.let(problems::add)
            runCatching { removeAccount(account) }.exceptionOrNull()?.let(problems::add)
            runCatching {
                EtebaseLocalCache.clearUserCache(context, name)
                CollectionListRefresh.collectionLastFetchMap.keys.filter { it.startsWith("$name\u0000") }
                    .forEach { CollectionListRefresh.collectionLastFetchMap.remove(it) }
            }.exceptionOrNull()?.let(problems::add)
        }
        provider.close()
        // The syncs that fail on purpose each leave a notification, and Android 10 allows an app only 25.
        context.getSystemService(NotificationManager::class.java).cancelAll()
        HttpClient.testInterceptor = null
        requestSyncDispatchOverride = null
        ContentResolver.setMasterSyncAutomatically(previousMasterSync)
        problems.firstOrNull()?.let { throw it }
    }

    @Test fun pagesEditsAndDeletionsGiveTheSameCalendar() {
        fake.itemPageSize = 3
        val added = add(timed("Timed"), allDay("All day"), weekly("Weekly"), *Array(5) { timed("Event $it") })
        val (kotlin, rust) = pair()

        val first = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, first.outcome)
        assertEquals(added.size, first.rows.size)

        change(added[0], timed("Timed, moved"))
        delete(added[1])
        change(added[2], weekly("Weekly, renamed"))
        add(timed("Later"))
        val second = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, second.outcome)
        assertEquals(added.size, second.rows.size)
        assertTrue(second.rows.none { it.title == "All day" })
        assertEquals(1, second.rows.count { it.title == "Timed, moved" })

        assertEquals("nothing new changes nothing", second, both(kotlin, rust))
    }

    @Test fun anUnreadableItemIsRetriedTheSameWayUntilItsFixArrives() {
        val (good, bad) = add(timed("Good"), "not a calendar")
        val (kotlin, rust) = pair()

        val failed = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.FAILURE, failed.outcome)
        assertEquals(setOf(bad.uid), failed.retry)
        assertEquals(listOf(good.uid), failed.rows.map { it.syncId })

        change(bad, timed("Repaired"))
        val fixed = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, fixed.outcome)
        assertEquals(emptySet<String>(), fixed.retry)
        assertEquals(setOf("Good", "Repaired"), fixed.rows.map { it.title }.toSet())
    }

    @Test fun aDeviceEditOfAFailedItemSurvivesTheRetry() {
        val (edited, other) = add(timed("Server"), timed("Other"))
        val (kotlin, rust) = pair()
        both(kotlin, rust)
        change(edited, "not a calendar")
        assertEquals(setOf(edited.uid), both(kotlin, rust).retry)

        for (side in listOf(kotlin, rust)) editAsCalendarApp(side, edited.uid, "Edited on the phone")
        change(edited, timed("Server, repaired"))
        change(other, timed("Other, changed"))
        val kept = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.FAILURE, kept.outcome)
        assertEquals(setOf(edited.uid), kept.retry)
        val row = kept.rows.single { it.syncId == edited.uid }
        assertEquals("Edited on the phone", row.title)
        assertEquals(1L, row.dirty)
        assertEquals("Other, changed", kept.rows.single { it.syncId == other.uid }.title)
        assertTrue("the edit was not uploaded over the repaired item",
            String(items.fetch(edited.uid).content, Charsets.UTF_8).contains("SUMMARY:Server, repaired"))
    }

    @Test fun aListingTheServerCannotFinishFailsAndTheNextSyncCompletesIt() {
        fake.itemPageSize = 2
        add(*Array(5) { timed("Event $it") })
        val (kotlin, rust) = pair()

        val offline = both(kotlin, rust, before = { fake.answer("GET", listingPath, null) })
        assertEquals(SyncManager.ProviderOutcome.FAILURE, offline.outcome)
        assertEquals(0, offline.rows.size)

        for (how in FakeEtebaseServer.Stall.entries) {
            fake.stallItemList(remote.uid, how)
            val stalled = both(kotlin, rust)
            assertEquals("$how", SyncManager.ProviderOutcome.FAILURE, stalled.outcome)
            assertTrue("$how keeps the pages that arrived", stalled.rows.isNotEmpty())
        }
        fake.stallItemList(remote.uid, null)
        val complete = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, complete.outcome)
        assertEquals(5, complete.rows.size)
    }

    /**
     * Times whole syncs, provider writes and decryption included. `-e listingEvents 500` sets the size.
     * The four first downloads run Kotlin, Rust, Rust, Kotlin, so a warm-up does not favour one side.
     */
    @Test fun aLargeCalendarMatchesAndReportsItsTimes() {
        val count = InstrumentationRegistry.getArguments().getString("listingEvents")?.toInt() ?: 60
        add(*Array(count) { if (it % 10 == 0) weekly("Weekly $it") else timed("Event $it") })
        val sides = listOf(Side(false), Side(true), Side(true), Side(false))
        val times = Bundle()
        val states = sides.mapIndexed { index, side ->
            side.sync().also { times.putLong("first${index}${side.label}Ms", side.lastMs) }
        }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, states[0].outcome)
        assertEquals(count, states[0].rows.size)
        for (state in states) assertEquals(states[0], state)
        add(timed("One more"))
        val updated = sides.mapIndexed { index, side ->
            side.sync().also { times.putLong("update${index}${side.label}Ms", side.lastMs) }
        }
        for (state in updated) assertEquals(updated[0], state)
        assertEquals(count + 1, updated[0].rows.size)
        times.putInt("events", count)
        // 2 is a report during a test. 0 would end it.
        instrumentation.sendStatus(2, times)
    }

    private data class Row(val syncId: String?, val title: String?, val start: Long, val end: String?,
        val duration: String?, val allDay: Int, val rule: String?, val zone: String?, val dirty: Long,
        val deleted: Int, val etag: String?)

    private data class State(val outcome: SyncManager.ProviderOutcome, val rows: List<Row>, val retry: Set<String>,
        val cached: Map<String, String>, val token: String?)

    /** One device account with its own copy of [remote], synced through Kotlin or Rust. */
    private inner class Side(private val rust: Boolean) {
        val label = if (rust) "Rust" else "Kotlin"
        val account = newAccount()
        private val settings = AccountSettings(context, account)
        private val cache = EtebaseLocalCache.getInstance(context, account.name)
        val calendar: LocalCalendar
        var lastMs = 0L
            private set

        init {
            refreshCollections()
            val cached = synchronized(cache) { cache.collectionGet(server.collectionManager, remote.uid) }
            LocalCalendar.create(account, provider, cached)
            calendar = checkNotNull(LocalCalendar.findByName(account, provider, LocalCalendar.Factory, remote.uid))
        }

        private fun refreshCollections() = HttpClient.Builder(context, settings).setForeground(false).build().use {
            CollectionListRefresh.run(context, account, settings, it.okHttpClient, forceRefresh = true, creationId = GENERATION)
        }

        fun sync(before: () -> Unit = {}): State {
            // As a real sync does first, so the run knows the calendar's newest token.
            refreshCollections()
            before()
            val finished = if (rust) RustListing.finished else 0
            remoteListingOverride = if (rust) RustListing::run else null
            val started = SystemClock.elapsedRealtime()
            val outcome = try {
                CalendarSyncManager(context, account, settings, Bundle(), CalendarContract.AUTHORITY, SyncResult(),
                    calendar, fake.baseUrl.toHttpUrl()).use { it.performSync() }
            } finally {
                remoteListingOverride = null
            }
            lastMs = SystemClock.elapsedRealtime() - started
            if (rust && outcome == SyncManager.ProviderOutcome.SUCCESS)
                assertEquals("Rust ran the listing", finished + 1, RustListing.finished)
            return synchronized(cache) {
                State(outcome, rows(calendar), cache.failedItems(remote.uid),
                    cache.itemList(items, remote.uid, withDeleted = true).associate { it.item.uid to it.item.etag },
                    cache.collectionLoadStoken(remote.uid))
            }
        }
    }

    private fun pair() = Side(false) to Side(true)

    private fun both(kotlin: Side, rust: Side, before: () -> Unit = {}): State {
        val expected = kotlin.sync(before)
        assertEquals(expected, rust.sync(before))
        assertEquals("every scripted answer was used", 0, fake.pendingAnswers())
        return expected
    }

    private fun add(vararg contents: String): List<Item> {
        val itemMgr = items
        val created = contents.map { content ->
            itemMgr.create(ItemMetadata().apply { name = "event"; mtime = START }, content)
        }
        for (chunk in created.chunked(30)) itemMgr.batch(chunk.toTypedArray())
        return created
    }

    private fun change(item: Item, content: String) {
        val itemMgr = items
        itemMgr.batch(arrayOf(itemMgr.fetch(item.uid).apply { setContent(content) }))
    }

    private fun delete(item: Item) {
        val itemMgr = items
        itemMgr.batch(arrayOf(itemMgr.fetch(item.uid).apply { delete() }))
    }

    private var uid = 0

    private fun event(vararg lines: String) = (listOf("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:synthetic", "BEGIN:VEVENT",
        "UID:listing-${uid++}@example.invalid", "DTSTAMP:20300301T100000Z") + lines +
        listOf("END:VEVENT", "END:VCALENDAR")).joinToString("\r\n", postfix = "\r\n")

    private fun timed(title: String) =
        event("DTSTART:20300301T120000Z", "DTEND:20300301T130000Z", "SUMMARY:$title")

    private fun allDay(title: String) =
        event("DTSTART;VALUE=DATE:20300302", "DTEND;VALUE=DATE:20300303", "SUMMARY:$title")

    private fun weekly(title: String) =
        event("DTSTART:20300304T080000Z", "DTEND:20300304T083000Z", "RRULE:FREQ=WEEKLY;COUNT=8", "SUMMARY:$title")

    private fun editAsCalendarApp(side: Side, syncId: String, title: String) {
        val id = checkNotNull(side.calendar.findByFilename(syncId)?.id)
        assertEquals(1, context.contentResolver.update(ContentUris.withAppendedId(Events.CONTENT_URI, id),
            ContentValues().apply { put(Events.TITLE, title) }, null, null))
    }

    private fun rows(calendar: LocalCalendar): List<Row> =
        checkNotNull(provider.query(asSyncAdapter(Events.CONTENT_URI, calendar.account),
            arrayOf(Events._SYNC_ID, Events.TITLE, Events.DTSTART, Events.DTEND, Events.DURATION, Events.ALL_DAY, Events.RRULE,
                Events.EVENT_TIMEZONE, Events.DIRTY, Events.DELETED, LocalEvent.COLUMN_ETAG),
            "${Events.CALENDAR_ID}=?", arrayOf(calendar.id.toString()), Events._SYNC_ID)).use {
            val rows = mutableListOf<Row>()
            while (it.moveToNext()) rows += Row(it.getString(0), it.getString(1), it.getLong(2), it.getString(3),
                it.getString(4), it.getInt(5), it.getString(6), it.getString(7), it.getLong(8), it.getInt(9), it.getString(10))
            rows
        }

    private fun newAccount(): Account {
        val account = Account("rust-listing-${System.nanoTime()}@example.invalid", App.accountType)
        names += account.name
        check(manager.addAccountExplicitly(account, null, null))
        for (authority in TaskProvider.TASK_PROVIDERS.map { it.authority } + listOf(CalendarContract.AUTHORITY, App.addressBooksAuthority))
            ContentResolver.setIsSyncable(account, authority, 0)
        AccountSettings.setUserData(manager, account, URI(fake.baseUrl), account.name)
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, GENERATION))
        AccountSettings(context, account).etebaseSession = session
        return account
    }

    private fun removeAccount(account: Account) {
        if (account !in manager.getAccountsByType(account.type)) return
        val removed = CountDownLatch(1)
        var confirmed = false
        AndroidCompat.removeAccount(manager, account) {
            confirmed = it
            removed.countDown()
        }
        assertTrue("account removal callback timed out", removed.await(10, TimeUnit.SECONDS))
        assertTrue("account removal was not confirmed", confirmed)
    }

    private fun asSyncAdapter(uri: Uri, account: Account): Uri = uri.buildUpon()
        .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
        .appendQueryParameter(Calendars.ACCOUNT_NAME, account.name)
        .appendQueryParameter(Calendars.ACCOUNT_TYPE, account.type)
        .build()

    companion object {
        private const val GENERATION = "rust-listing"
        private const val START = 1_900_000_000_000L

        private val session: String by lazy {
            val fake = FakeEtebaseServer()
            val client = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
            com.etebase.client.Account.signup(client, User("rust-listing-${System.nanoTime()}", "rust-listing@example.invalid"),
                "stand-in-server-only").save(null)
        }
    }
}
