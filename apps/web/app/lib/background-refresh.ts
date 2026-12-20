/**
 * Android Background refresh (Settings > Experimental, off by default): the decisions of one run
 * of the UI-less refresh document. The run itself uses the open app's engine and page consumer;
 * this module supplies the host parts that consumer takes (see `PageConsumerHost`) and decides,
 * per type, whether the stored reminder schedule may be replaced.
 */
import type { PageConsumerHost } from './sync-page-consumer'
import { readQueueProjection } from './offline-queue'

export const REFRESH_TYPES = { calendar: 'etebase.vevent', contacts: 'etebase.vcard', tasks: 'etebase.vtodo' } as const
export type RefreshType = keyof typeof REFRESH_TYPES
export type RefreshCode = 'ok' | 'partial' | 'not_eligible' | 'too_large' | 'membership_changed' | 'unauthorized' |
  'key_pin' | 'deadline' | 'inactive' | 'storage_full' | 'network' | 'failed' | 'aborted'
export type TypeState = 'ok' | 'skipped' | 'not_eligible' | 'too_large' | 'membership_changed' | 'failed'
export interface TypeResult { state: TypeState; pages: number; omitted: number }
export interface RefreshResult { code: RefreshCode; wallMs: number; types: Record<RefreshType, TypeResult> }

const typeOf = (collectionType: string) =>
  (Object.keys(REFRESH_TYPES) as RefreshType[]).find(type => REFRESH_TYPES[type] === collectionType)

/** A fixed code for a failure; never its message. */
export function classifyFailure(error: unknown): RefreshCode {
  const name = (error as { name?: unknown } | null)?.name
  switch (name) {
    case 'UnauthorizedError': return 'unauthorized'
    case 'CollectionKeyPinError': return 'key_pin'
    case 'QuotaExceededError': return 'storage_full'
    case 'PaymentRequiredError': return 'inactive'
    case 'NetworkError': case 'TemporaryServerError': case 'ServerError': return 'network'
    case 'AbortError': return 'aborted'
    default: return 'failed'
  }
}

/**
 * One run's bookkeeping. Types outside `eligible` stay "not_eligible" and are never written. A type
 * stops at its first failure, membership change or oversized listing and stays stopped for the run.
 */
export function createRefreshRun(eligible: readonly RefreshType[], now: () => number = () => performance.now()) {
  const started = now()
  const types = Object.fromEntries((Object.keys(REFRESH_TYPES) as RefreshType[]).map(type =>
    [type, { state: eligible.includes(type) ? 'skipped' : 'not_eligible', pages: 0, omitted: 0 }])) as Record<RefreshType, TypeResult>
  const committed = new Set<RefreshType>()
  let failure: RefreshCode | undefined

  const stop = (collectionType: string, state: TypeState) => {
    const type = typeOf(collectionType)
    if (type && types[type].state !== 'not_eligible' && types[type].state !== 'failed') types[type].state = state
  }

  const host: PageConsumerHost = {
    queue: readQueueProjection,
    failed(collectionType, error) {
      // A listing past the page cap was abandoned before anything was applied; the app catches up.
      if ((error as { name?: unknown } | null)?.name === 'SyncListingTooLargeError') return stop(collectionType, 'too_large')
      // Recorded only: the open app handles a refused session or a key-pin mismatch as it does today.
      failure ??= classifyFailure(error)
      stop(collectionType, 'failed')
    },
    membershipChanged: collectionType => stop(collectionType, 'membership_changed'),
    omitted(collectionType) {
      const type = typeOf(collectionType)
      if (type) types[type].omitted++
    },
    stopped(collectionType) {
      const type = typeOf(collectionType)
      return !type || (types[type].state !== 'skipped' && types[type].state !== 'ok')
    },
  }

  return {
    host,
    page(collectionType: string) {
      const type = typeOf(collectionType)
      if (type) types[type].pages++
    },
    /** The offline-copy chain resolved a write of this run (`OfflineResume.onCommitted`). */
    committed(domain: string, revision: string | null) {
      const type = typeOf(domain)
      if (type && revision && types[type].state === 'skipped') committed.add(type)
    },
    /**
     * After the poll and the copy chain settled. A started type is "ok" only when no failure,
     * cap or membership change stopped it and its copy committed in this run; anything else
     * stays "skipped" and the run reports "partial".
     */
    finish(started: readonly string[]) {
      for (const domain of started) {
        const type = typeOf(domain)
        if (type && types[type].state === 'skipped' && committed.has(type)) types[type].state = 'ok'
      }
    },
    /**
     * Two positive signals for this run and type: nothing was omitted as unreadable, and the copy
     * committed. A finished poll alone is not enough, and only types the host offered a stored
     * schedule for (`offered`) qualify.
     */
    remindersReplaceable(type: RefreshType, offered: string) {
      return (type === 'calendar' || type === 'tasks') && offered !== '' && !failure &&
        types[type].state === 'ok' && types[type].omitted === 0 && committed.has(type)
    },
    result(code?: RefreshCode): RefreshResult {
      const states = Object.values(types).map(t => t.state)
      const derived: RefreshCode = failure ?? (states.every(s => s === 'not_eligible') ? 'not_eligible'
        : states.includes('membership_changed') ? 'membership_changed'
          : states.includes('too_large') ? 'too_large'
            : states.includes('skipped') ? 'partial' : 'ok')
      return { code: code ?? derived, wallMs: Math.round(now() - started), types: structuredClone(types) }
    },
  }
}
