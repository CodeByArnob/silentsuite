'use client'

import { useEffect } from 'react'
import { isAndroidBundle } from '@/app/lib/android-bundle'

/**
 * UI-less document of Android Background refresh. Only the app's headless host view loads it and
 * only that view has the `silentsuiteRefresh` channel; anywhere else it renders nothing and does
 * nothing. It has no queue dispatcher and no provider operation; every host call carries the lease.
 */
interface RefreshChannel {
  postMessage(message: string): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
}

type Adopted = {
  ok: true; lease: string; session: string; offlineBinding: string; types: string[]
  reminders: { calendar: string; tasks: string }; maxPages: number; deadlineMs: number
}

export default function BackgroundRefreshPage() {
  useEffect(() => {
    const channel = (window as unknown as { silentsuiteRefresh?: RefreshChannel }).silentsuiteRefresh
    const token = /^#t=([A-Za-z0-9_-]{43})$/.exec(window.location.hash)?.[1]
    // The token is single use; drop it from the address before anything else runs.
    history.replaceState(null, '', window.location.pathname)
    if (!isAndroidBundle || !channel || !token) return
    let adopted = false
    channel.addEventListener('message', (event) => {
      if (adopted || typeof event.data !== 'string') return
      adopted = true
      void run(channel, event.data)
    })
    channel.postMessage(JSON.stringify({ v: 1, op: 'adopt', token }))
  }, [])
  return null
}

async function run(channel: RefreshChannel, raw: string) {
  let reply: Adopted | { ok: false }
  try { reply = JSON.parse(raw) } catch { return }
  if (!reply.ok) return
  const { createRefreshRun } = await import('@/app/lib/background-refresh')
  // The engine run (open app's SyncEngine, page consumer and offline-copy chain with the host parts
  // from createRefreshRun) is not started by this document yet: until it is, every run writes nothing
  // and reports "not eligible".
  const refresh = createRefreshRun([])
  channel.postMessage(JSON.stringify({ v: 1, op: 'report', lease: reply.lease, result: refresh.result() }))
}
