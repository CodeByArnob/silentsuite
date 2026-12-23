package io.silentsuite.sync.syncadapter

import com.etebase.client.Item
import io.silentsuite.sync.model.CollectionInfo

/**
 * Lists a calendar with the Rust sync core on the calling sync thread, for [remoteListingOverride].
 * The library is only in the test APK. Command and reply values mirror sync-core/jni/src/listing.rs.
 */
internal object RustListing {
    init {
        System.loadLibrary("silentsuite_sync_jni")
    }

    /** Listings that reached an outcome, so a test can prove that Rust ran. */
    @Volatile var finished = 0
        private set

    private external fun start(collection: Int, shared: Long, remote: Long, rebuild: Boolean): Long
    private external fun block(handle: Long, uid: Long)
    private external fun row(handle: Long, uid: Long, etag: Long, deleted: Boolean)
    private external fun next(handle: Long, answer: Long): Long
    private external fun close(handle: Long)

    /** Returns the number of items that still need a retry. An exception ends the Rust run too. */
    fun run(listing: SyncManager<*>.RemoteListing): Int {
        check(listing.type == CollectionInfo.Type.CALENDAR)
        // Rust compares the numbers. 0 means none.
        val numbers = HashMap<String, Long>()
        val names = ArrayList<String>()
        fun number(name: String?): Long =
            if (name == null) 0 else numbers.getOrPut(name) { names += name; names.size.toLong() }
        fun name(number: Long): String = names[number.toInt() - 1]
        fun optional(number: Long): String? = if (number == 0L) null else name(number)

        val replaying = listing.rebuild || listing.failed.isNotEmpty()
        val handle = start(0, number(listing.sharedToken), number(listing.remoteToken), listing.rebuild)
        check(handle != 0L)
        try {
            for (uid in listing.failed) block(handle, number(uid))
            var page = emptyArray<Item>()
            var answer = 0L
            while (true) {
                val command = next(handle, answer)
                val argument = command shr 4
                answer = 0
                when ((command and 15).toInt()) {
                    1 -> listing.checkRun()
                    2 -> {
                        val response = listing.fetch(optional(argument))
                        page = response.data
                        for (item in page) row(handle, number(item.uid), number(item.etag), item.isDeleted)
                        answer = (number(response.stoken) shl 1) or (if (response.isDone) 1L else 0L)
                    }
                    3 -> {
                        val item = page[argument.toInt()]
                        if (listing.isUploadEcho(item)) answer = answer or 1
                        // Only a listing from the start asks about device edits; skip the lookup otherwise.
                        if (replaying && listing.hasPendingChange(item)) answer = answer or 2
                    }
                    4 -> if (!listing.apply(page[argument.toInt()])) answer = 1
                    5 -> listing.keepLocalChange(page[argument.toInt()])
                    6 -> listing.markFailed(name(argument), true)
                    7 -> listing.saveToken(name(argument))
                    8 -> listing.postProcess()
                    9 -> listing.complete(optional(argument))
                    10 -> listing.markFailed(name(argument), false)
                    11 -> {
                        finished++
                        return when ((argument and 3).toInt()) {
                            2 -> throw PagedListingStalledException("The Rust item listing stalled")
                            3 -> (argument shr 2).toInt()
                            else -> 0
                        }
                    }
                    else -> error("The Rust listing ended without an outcome")
                }
            }
        } finally {
            close(handle)
        }
    }
}
