'use client'

import { useEffect, useState } from 'react'
import { useAuthStore } from '@/app/stores/use-auth-store'
import type { CalendarSession } from './calendar-session'

/**
 * True while the user's own server is not known to have an optional feature: its API answers 404,
 * or the answer is still open. Hosted accounts are not asked. `ask` must be a stable function.
 */
export function useOwnServerLacks(session: CalendarSession | null, ask: (session: CalendarSession) => Promise<unknown>) {
  const own = useAuthStore((s) => s.user?.id === 'self-hosted')
  const [answer, setAnswer] = useState<{ session: CalendarSession; lacks: boolean } | null>(null)
  useEffect(() => {
    if (!own || !session) return
    let current = true
    void ask(session).then(() => false, (error: { status?: unknown } | null) => error?.status === 404)
      .then((lacks) => { if (current) setAnswer({ session, lacks }) })
    return () => { current = false }
  }, [own, session, ask])
  return own && (answer?.session === session ? answer.lacks : true)
}
