package io.silentsuite.sync

import android.content.Context
import android.os.SystemClock
import com.etebase.client.FetchOptions
import io.silentsuite.sync.syncadapter.SessionTokenCapture
import io.silentsuite.sync.ui.etebase.CollectionLifecycleIdentity
import io.silentsuite.sync.ui.setup.MfaMsgpack
import kotlinx.coroutines.flow.MutableStateFlow
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

internal data class FreePlan(
    val percent: Int,
    val owned: Set<String>,
    val incoming: Set<String>,
    val editable: Set<String>,
) {
    fun paused(uid: String) = (uid in owned || uid in incoming) && uid !in editable
}

/** Process-only hints per account generation. The server remains authoritative for writes. */
internal class HostedPlan {
    val free = MutableStateFlow<FreePlan?>(null)
    val limited = MutableStateFlow(false)
    @Volatile private var nextRead = 0L
    @Volatile private var unavailable = false

    @Synchronized
    internal fun refresh(http: OkHttpClient, authorization: String, force: Boolean = false): Boolean {
        if (!force && SystemClock.elapsedRealtime() < nextRead) return false
        nextRead = SystemClock.elapsedRealtime() + 30_000
        return try {
            http.newCall(request(authorization).build()).execute().use { response ->
                if (response.code == 503) unavailable = true
                if (response.code != 200) return false
                val source = response.body?.source() ?: return false
                if (source.request(262145L)) return false
                free.value = parse(JSONObject(source.buffer.readUtf8()))
                unavailable = false
                limited.value = false
                true
            }
        } catch (_: Exception) {
            // An outage, older server or malformed reply cannot change entitlement.
            false
        }
    }

    fun observe(http: OkHttpClient): OkHttpClient {
        val planClient = bounded(http)
        return http.newBuilder().addInterceptor { chain ->
            val original = chain.request()
            val auth = original.header("Authorization")
            if (auth == null || !auth.matches(token) || EtebaseClientCertificates.origin(original.url) != origin)
                return@addInterceptor chain.proceed(original)
            refresh(planClient, auth)
            // A 503 is explicit uncertainty. Do not send queued writes against stale access.
            if (unavailable && original.method !in setOf("GET", "HEAD") &&
                !original.url.encodedPath.endsWith("/list_multi/"))
                throw java.io.IOException("Hosted plan temporarily unavailable")
            val response = chain.proceed(original)
            if (response.code == 403 && isLimit(response.peekBody(8193).bytes())) {
                // A permission exception can move a queued note out of normal replay. Use the
                // SDK's temporary error path and leave dirty rows and pending revisions intact.
                limited.value = true
                response.newBuilder().code(503).build()
            } else response
        }.build()
    }

    /** Obtain a short-lived token only from this exact session, never from another active account. */
    fun select(context: Context, identity: CollectionLifecycleIdentity): Boolean {
        val uid = identity.collectionUid ?: return false
        if (!identity.validate(context) || free.value?.paused(uid) != true) return false
        val settings = AccountSettings(context, identity.account)
        if (!hosted(settings.uri?.toString())) return false
        HttpClient.Builder(context, settings).build().use { client ->
            val capture = SessionTokenCapture()
            val http = bounded(client.okHttpClient)
            val sdk = EtebaseLocalCache.getEtebase(context, http.newBuilder().addInterceptor(capture).build(), settings)
            sdk.collectionManager.list(Constants.SYNCED_COLLECTION_TYPES, FetchOptions().limit(1))
            val auth = "Token " + (capture.tokenFor(origin) ?: return false)
            if (!identity.validate(context) || free.value?.paused(uid) != true) return false
            val body = JSONObject().put("editableCollection", uid).toString().toByteArray()
            val post = request(auth).post(body.toRequestBody("application/json".toMediaType())).build()
            http.newCall(post).execute().use { if (it.code != 204) return false }
            return refresh(http, auth, force = true) && free.value?.editable?.contains(uid) == true
        }
    }

    companion object {
        private val origin = requireNotNull("https://server.silentsuite.io/".toHttpUrlOrNull())
        private val token = Regex("Token [A-Za-z0-9]{40}")
        private val generations = ConcurrentHashMap<String, HostedPlan>()
        fun forId(id: String) = generations.getOrPut(id) { HostedPlan() }
        fun hosted(url: String?) = url?.toHttpUrlOrNull() == origin
        private fun bounded(http: OkHttpClient) = http.newBuilder().cache(null)
            .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
            .callTimeout(8, TimeUnit.SECONDS).build()

        private fun request(auth: String) = Request.Builder()
            .url(origin.newBuilder().encodedPath("/api/v1/hosted-plan/").build())
            .header("Authorization", auth).header("Accept", "application/json").header("Cache-Control", "no-store")

        fun isLimit(bytes: ByteArray): Boolean = bytes.size <= 8192 &&
            (MfaMsgpack.decodeMap(bytes)?.get("code") == "hosted_limit" ||
                runCatching { JSONObject(bytes.toString(Charsets.UTF_8)).opt("code") == "hosted_limit" }.getOrDefault(false))

        fun parse(json: JSONObject): FreePlan? {
            when (json.get("plan")) {
                "premium", "legacy" -> return null
                "free" -> Unit
                else -> throw IllegalArgumentException()
            }
            fun ids(key: String): Set<String> {
                val list = json.getJSONArray(key)
                return (0 until list.length()).mapTo(HashSet()) {
                    (list.get(it) as String).also { uid -> require(uid.length in 1..43) }
                }
            }
            val percent = json.get("storagePercent") as Int
            val owned = ids("ownedCollections")
            val incoming = ids("incomingCollections")
            val editable = ids("editableCollections")
            require(percent in 0..100 && owned.none { it in incoming } && editable.all { it in owned || it in incoming })
            return FreePlan(percent, owned, incoming, editable)
        }
    }
}
