package io.silentsuite.sync

import androidx.test.ext.junit.runners.AndroidJUnit4
import io.silentsuite.sync.ui.setup.MfaMsgpack
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class HostedPlanRuntimeTest {
    private val free = """{"plan":"free","storagePercent":32,"ownedCollections":["a","b"],"incomingCollections":["c"],"editableCollections":["a","c"]}"""

    @Test fun planScopeAndSelections() {
        assertTrue(HostedPlan.hosted("https://server.silentsuite.io"))
        assertFalse(HostedPlan.hosted("https://server.silentsuite.io.example"))
        assertFalse(HostedPlan.hosted("http://server.silentsuite.io"))
        assertFalse(HostedPlan.hosted("https://server.silentsuite.io/other"))
        val plan = requireNotNull(HostedPlan.parse(JSONObject(free)))
        assertTrue(plan.paused("b"))
        assertFalse(plan.paused("c"))
        assertFalse(plan.paused("unknown"))
        assertTrue(runCatching { HostedPlan.parse(JSONObject(free).put("storagePercent", 101)) }.isFailure)
        assertNull(HostedPlan.parse(JSONObject("""{"plan":"legacy"}""")))
        assertNotSame(HostedPlan.forId("old"), HostedPlan.forId("replacement"))
    }

    @Test fun outageAndMalformedDataPreserveTheLastDecision() {
        val auth = "Token " + "a".repeat(40)
        val state = HostedPlan()
        var status = 200
        var body = free
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            assertEquals("GET", request.method)
            assertEquals("https://server.silentsuite.io/api/v1/hosted-plan/", request.url.toString())
            assertEquals(auth, request.header("Authorization"))
            assertEquals("no-store", request.header("Cache-Control"))
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(status)
                .message("test").body(body.toResponseBody()).build()
        }.build()
        assertTrue(state.refresh(client, auth, true))
        status = 503
        body = """{"plan":"premium"}"""
        assertFalse(state.refresh(client, auth, true))
        status = 200
        body = """{"plan":"free"}"""
        assertFalse(state.refresh(client, auth, true))
        assertEquals(32, state.free.value?.percent)
        body = """{"plan":"premium"}"""
        assertTrue(state.refresh(client, auth, true))
        assertNull(state.free.value)
    }

    @Test fun onlyPlanRefusalsUseTemporaryErrorHandling() {
        val state = HostedPlan()
        val stub = OkHttpClient.Builder().addInterceptor { chain ->
            if (chain.request().url.encodedPath != "/api/v1/hosted-plan/") chain.proceed(chain.request())
            else Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(200)
                .message("test").body(free.toResponseBody()).build()
        }.build()
        val client = state.observe(stub).newBuilder().addInterceptor { chain ->
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(403)
                .message("test").body(MfaMsgpack.encodeStrings(mapOf("code" to chain.request().url.pathSegments.last())).toResponseBody()).build()
        }.build()
        fun code(reason: String): Int {
            val request = Request.Builder().url("https://server.silentsuite.io/$reason")
                .header("Authorization", "Token " + "b".repeat(40)).build()
            return client.newCall(request).execute().use { it.code }
        }
        assertEquals(403, code("permission_denied"))
        assertEquals(503, code("hosted_limit"))
        assertTrue(state.limited.value)
    }
}
