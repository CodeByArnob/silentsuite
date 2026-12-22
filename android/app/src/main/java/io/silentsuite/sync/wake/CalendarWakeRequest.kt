/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.wake

import android.accounts.Account
import android.content.Context
import android.os.Bundle
import android.provider.CalendarContract
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.dispatchSync
import io.silentsuite.sync.syncadapter.putSyncMainIdentity
import io.silentsuite.sync.syncadapter.syncMainIdentity
import io.silentsuite.sync.ui.setup.AccountCreationRegistry

internal const val EXTRA_CALENDAR_WAKE = "io.silentsuite.sync.CALENDAR_WAKE"

/** Lock order everywhere: sync policy, account row, wake store. */
internal object CalendarWakeRequest {
    /**
     * Asks Android for one automatic calendar sync. No manual, expedited, override or refresh flag and no
     * request ID, so Android's own limits apply and repeated wakes carry identical extras it can merge.
     */
    fun submit(context: Context, account: Account, creationId: String): Boolean {
        val policy = SystemSyncPolicy(context)
        return policy.whileScheduling {
            synchronized(AccountCreationRegistry.ROW_LOCK) {
                if (!admitted(context, account, creationId)) return@synchronized false
                val extras = Bundle().apply { putBoolean(EXTRA_CALENDAR_WAKE, true) }
                putSyncMainIdentity(extras, SyncStatusStore(context).identity(account, creationId))
                policy.dispatch(account, CalendarContract.AUTHORITY, extras, userInitiated = false) {
                    dispatchSync(account, CalendarContract.AUTHORITY, extras)
                }
            }
        }
    }

    /**
     * Checked again when Android starts the adapter, which can be much later. It covers accounts without
     * saved sync modes too, for which the policy has no setting to check.
     */
    fun admits(context: Context, account: Account, creationId: String?, authority: String, extras: Bundle): Boolean =
        creationId != null && authority == CalendarContract.AUTHORITY &&
            syncMainIdentity(extras) == SyncStatusStore(context).identity(account, creationId) &&
            admitted(context, account, creationId)

    private fun admitted(context: Context, account: Account, creationId: String): Boolean =
        CalendarWake.store(context).get(creationId)?.let {
            it.phase == WakePhase.ACTIVE && it.account.name == account.name && it.account.type == account.type
        } == true && CalendarWake.allows(context, account, creationId)
}
