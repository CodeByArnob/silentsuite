/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.provider.CalendarContract
import io.silentsuite.sync.AccountSettings
import java.util.concurrent.TimeUnit

/**
 * Debug builds only: the background sync probe switch, off by default. QA turns it on with
 * `adb shell am broadcast -a io.silentsuite.sync.debug.SYNC_PROBE --ez enabled true -p <package>`.
 */
internal object SyncProbeSwitch {
    private const val PREFS = "sync_probe"
    private const val KEY_ENABLED = "enabled"
    const val JOB_ID = 0x5359_4e50 // "SYNP"

    fun enabled(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, false)

    fun set(context: Context, on: Boolean) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_ENABLED, on).apply()
        schedule(context)
        if (!on) EngineHost.forget(context)
    }

    /**
     * On: one periodic job on the account's calendar sync interval (at least the 15 minutes JobScheduler allows),
     * network required, like the existing sync schedule. Off, manual sync or no eligible account: no job.
     */
    fun schedule(context: Context) {
        val jobs = context.getSystemService(JobScheduler::class.java) ?: return
        val row = if (enabled(context)) EngineHost.eligibleRows(context).singleOrNull() else null
        val seconds = row?.let {
            runCatching { AccountSettings(context, android.accounts.Account(it.name, it.type)).getSyncInterval(CalendarContract.AUTHORITY) }.getOrNull()
        }
        if (seconds == null || seconds <= 0) return jobs.cancel(JOB_ID)
        jobs.schedule(JobInfo.Builder(JOB_ID, ComponentName(context, SyncProbeJobService::class.java))
            .setPeriodic(maxOf(TimeUnit.SECONDS.toMillis(seconds), JobInfo.getMinPeriodMillis()))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .build())
    }

}
