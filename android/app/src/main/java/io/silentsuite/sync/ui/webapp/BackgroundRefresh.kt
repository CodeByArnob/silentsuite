/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.provider.CalendarContract
import io.silentsuite.sync.AccountSettings
import java.util.concurrent.TimeUnit

/**
 * The Background refresh switch (Settings > Experimental, Android only, off by default). The
 * periodic job exists only while it is on, there is one shared account row with the web home, and
 * the account syncs automatically: the account's own interval and Wi-Fi-only setting, network
 * required, no foreground service and no new permission.
 */
internal object BackgroundRefresh {
    private const val PREFS = "background_refresh"
    private const val KEY_ENABLED = "enabled"
    const val JOB_ID = 0x4247_5246 // "BGRF"

    fun enabled(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, false)

    fun set(context: Context, on: Boolean): Boolean {
        val saved = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_ENABLED, on).commit()
        // Off: the run ends and its log goes before the job is cancelled.
        if (!on) RefreshHost.cancel(context, keepLog = false)
        schedule(context)
        return saved
    }

    fun schedule(context: Context) {
        val jobs = context.getSystemService(JobScheduler::class.java) ?: return
        val row = if (enabled(context)) EngineHost.eligibleRows(context).singleOrNull() else null
        val settings = row?.let { runCatching { AccountSettings(context, android.accounts.Account(it.name, it.type)) }.getOrNull() }
        val seconds = settings?.let { runCatching { it.getSyncInterval(CalendarContract.AUTHORITY) }.getOrNull() }
        if (settings == null || seconds == null || seconds <= 0) return jobs.cancel(JOB_ID)
        jobs.schedule(JobInfo.Builder(JOB_ID, ComponentName(context, BackgroundRefreshJobService::class.java))
            .setPeriodic(maxOf(TimeUnit.SECONDS.toMillis(seconds), JobInfo.getMinPeriodMillis()))
            .setRequiredNetworkType(if (settings.syncWifiOnly) JobInfo.NETWORK_TYPE_UNMETERED else JobInfo.NETWORK_TYPE_ANY)
            .build())
    }
}

/** One refresh run per delivered job (callbacks arrive on the main thread). */
class BackgroundRefreshJobService : JobService() {
    override fun onStartJob(params: JobParameters): Boolean =
        RefreshHost.start(this) { jobFinished(params, false) } == RefreshPolicy.Start.RUN

    /** The system stopped the job: end the run now. Not rescheduled; the next period runs anyway. */
    override fun onStopJob(params: JobParameters): Boolean {
        RefreshHost.cancelRun()
        return false
    }
}
