package io.silentsuite.sync.notes

import android.content.Context
import java.security.MessageDigest

/** Only opaque, hashed preferences stay on this device. No note names or contents leave the cache. */
internal class FreeNotes(context: Context, generation: String, notebook: String) {
    private val preferences = context.getSharedPreferences("free_notes", Context.MODE_PRIVATE)
    private val key = digest("$generation/$notebook")

    private fun digest(value: String) = android.util.Base64.encodeToString(
        MessageDigest.getInstance("SHA-256").digest(value.toByteArray()), android.util.Base64.NO_WRAP)

    fun choose(ids: Set<String>) {
        require(ids.size == MAX)
        preferences.edit().putStringSet(key, ids.mapTo(HashSet(), ::digest)).apply()
    }

    fun editable(ids: Set<String>): Set<String> {
        if (ids.size <= MAX) return ids
        val chosen = preferences.getStringSet(key, null).orEmpty()
        val preferred = ids.filterTo(HashSet()) { digest(it) in chosen }
        return ids.sortedWith(compareBy<String> { it !in preferred }.thenBy { it }).take(MAX).toSet()
    }

    companion object {
        const val MAX = 10
    }
}

internal class NoteLimitReached : Exception()
