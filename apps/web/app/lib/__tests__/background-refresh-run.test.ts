import 'fake-indexeddb/auto'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Android Background refresh, end to end through `runBackgroundRefresh`: the real store bootstrap,
 * page consumer, queue projection and run bookkeeping. Only the engine's network side (a scripted
 * poll that drives the consumer as `SyncEngine` does), the session restore and the copy chain's
 * storage are stand-ins.
 */
type Page = { items?: unknown[]; snapshot?: boolean; accessLevel?: number; fail?: Error; defer?: boolean }
const script = vi.hoisted(() => ({
  pages: new Map<string, Page>(),
  offline: undefined as unknown,
  engines: [] as { options: Record<string, unknown>; stopped: boolean }[],
}))

vi.mock('@/app/lib/android-bundle', async (original) => ({ ...await original<object>(), isAndroidBundle: true }))
vi.mock('@/app/stores/use-auth-store', async (original) => ({ ...await original<object>(), restoreBackgroundRefreshAuth: () => true }))
vi.mock('../offline-resume', async (original) => ({ ...await original<object>(), resumeOfflineCopy: async () => script.offline }))
const refusal = vi.hoisted(() => ({ endSessionOnSyncRefusal: vi.fn(async () => true) }))
vi.mock('../sync-session-refusal', async (original) => ({ ...await original<object>(), ...refusal }))
vi.mock('@silentsuite/core', async (original) => {
  const core = await original<Record<string, unknown>>()
  class ScriptedEngine {
    tracked: [string, string][] = []
    stopped = false
    constructor(public options: Record<string, unknown>, private onPoll: (ok: boolean) => void, private consumer: any) {
      script.engines.push(this)
    }
    trackCollection(type: string, uid: string) { this.tracked.push([type, uid]) }
    untrackCollection() {}
    setStoken() {}
    stop() { this.stopped = true }
    getStatus() { return 'synced' }
    onStatusChange() { return () => {} }
    // One poll, in the order `SyncEngine.readCollectionPages` drives a consumer for a delta listing.
    async start() {
      for (const [type, uid] of this.tracked) {
        const page = script.pages.get(uid) ?? {}
        if (page.defer) continue
        if (page.fail) { this.consumer.observeStage(type, 'download', false, Date.now(), page.fail); continue }
        const items = page.items ?? []
        try {
          const prepared = await this.consumer.begin(type, uid)(items, !!page.snapshot, () => true)
          if (prepared) { prepared.check(); prepared.publish() }
        } catch (error) {
          this.consumer.observeStage(type, 'apply', false, Date.now(), error)
          continue
        }
        this.consumer.accepted?.(type, [{ collection: { uid, accessLevel: page.accessLevel ?? 1 }, items,
          previous: 'cursor-' + uid, next: 'next-' + uid, done: true, snapshot: !!page.snapshot }], false)
      }
      this.onPoll(true)
    }
  }
  return { ...core, SyncEngine: ScriptedEngine, restoreSession: async () => ({}), getAccountFingerprint: () => ACCOUNT, setCollectionKeyPinStore: () => {} }
})

import { getAccountEpoch } from '@/app/lib/account-epoch'
import { OFFLINE_GENERATION } from '../offline-generation'
import { clearAll, enqueue, _resetForTests } from '../offline-queue'
import { ensureEncryptedEnvelope, ensureFingerprint, _resetForTests as resetDataCache } from '../data-cache'
import { createRefreshRun, REFRESH_TYPES, type RefreshType } from '../background-refresh'
import { runBackgroundRefresh, useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useCalendarStore } from '@/app/stores/use-calendar-store'
import { useTaskStore } from '@/app/stores/use-task-store'

const ACCOUNT = 'synthetic refresh account'
const OTHER = 'another synthetic account'
const GENERATION = 'synthetic-generation'
const guard = () => ({ accountEpoch: getAccountEpoch(), accountFingerprint: ACCOUNT })

const ics = (uid: string, title: string, start = 'DTSTART:20270101T100000Z\r\n') =>
  `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VEVENT\r\nUID:${uid}\r\nDTSTAMP:20260101T000000Z\r\n${start}` +
  `DTEND:20270101T110000Z\r\nSUMMARY:${title}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`
const vtodo = (uid: string, title: string) =>
  `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//test//EN\r\nBEGIN:VTODO\r\nUID:${uid}\r\nDTSTAMP:20260101T000000Z\r\nSUMMARY:${title}\r\nDUE:20270101T100000Z\r\nEND:VTODO\r\nEND:VCALENDAR\r\n`
function item(uid: string, content: string, revision = 'r-' + uid) {
  return { uid, isDeleted: false, etag: revision, encryptedItem: { lastEtag: revision }, getMeta: () => ({}), getContent: async () => content }
}
const collection = (uid: string, accessLevel = 1) => ({ uid, accessLevel, encryptedCollection: {} })

/** A copy-chain stand-in: one write per accepted call, committed in order unless `failing` names the type. */
function copy(snapshots: Record<string, { uid: string; items: ReturnType<typeof item>[] }[]>, failing?: string) {
  let revision = 0
  let pending = Promise.resolve()
  const written: string[] = []
  const offline: Record<string, any> = {
    generation: GENERATION, current: () => true, allowed: () => true, covered: new Set(), members: new Map(),
    coverageEpoch: () => 0, chains: new Map(),
    async read(domain: string) {
      const collections = snapshots[domain]
      if (!collections) return undefined
      offline.members.set(domain, new Set(collections.map(c => c.uid)))
      return { syncedAt: 1, collections: collections.map(c => ({ collection: collection(c.uid), items: c.items, cursor: 'cursor-' + c.uid })) }
    },
    accepted(domain: string, pages: { collection: { uid: string } }[]) {
      pending = pending.then(async () => {
        if (failing === domain) throw new Error('synthetic storage failure')
        written.push(...pages.map(p => domain + ':' + p.collection.uid))
        offline.onCommitted?.(domain, 'rev-' + ++revision)
      }).catch(() => {})
    },
    settled: () => pending,
  }
  script.offline = offline
  return written
}

function rawQueue(): Promise<string> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('silentsuite-offline-queue')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const request = open.result.transaction('mutations', 'readonly').objectStore('mutations').getAll()
      request.onsuccess = () => { open.result.close(); resolve(JSON.stringify(request.result)) }
    }
  })
}

async function refresh(types: RefreshType[] = ['calendar', 'tasks']) {
  const run = createRefreshRun(types)
  const started = await runBackgroundRefresh({
    session: 'synthetic session', offlineBinding: 'synthetic binding', types, maxPages: 3,
    host: run.host, active: () => true, committed: run.committed,
  })
  if (started) run.finish(started)
  return { run, started, result: run.result() }
}

beforeEach(async () => {
  script.pages.clear()
  script.engines.length = 0
  refusal.endSessionOnSyncRefusal.mockClear()
  useEtebaseStore.setState({ account: null, accountFingerprint: null })
  useCalendarStore.setState({ events: [] })
  useTaskStore.setState({ tasks: [] })
  localStorage.setItem(OFFLINE_GENERATION, GENERATION)
  await _resetForTests()
  await resetDataCache()
  await clearAll()
  await ensureFingerprint(ACCOUNT, getAccountEpoch())
  expect(await ensureEncryptedEnvelope(getAccountEpoch())).toBe(true)
})

describe('runBackgroundRefresh', () => {
  it('B6/B7: a complete poll commits every listing and allows the reminder transfer; the copy keeps the stored access level', async () => {
    const written = copy({ 'etebase.vevent': [{ uid: 'home', items: [item('e1', ics('e1', 'Dentist'))] }] })
    script.pages.set('home', { items: [item('e2', ics('e2', 'Added remotely'))] })
    const { run, result } = await refresh(['calendar'])
    expect(result).toMatchObject({ code: 'ok', types: { calendar: { state: 'ok', omitted: 0 } } })
    expect(written).toEqual(['etebase.vevent:home'])
    expect(useCalendarStore.getState().events.map(e => e.title).sort()).toEqual(['Added remotely', 'Dentist'])
    expect(run.remindersReplaceable('calendar', 'install:1')).toBe(true)
    expect(script.engines[0]).toMatchObject({ stopped: true, options: { maxListPages: 3 } })
  })

  it('B6/B7 (d): a partial poll, one sibling listing never finished, writes that sibling nothing and blocks reminders', async () => {
    const written = copy({ 'etebase.vevent': [{ uid: 'home', items: [] }, { uid: 'work', items: [] }] })
    script.pages.set('work', { defer: true })
    const { run, result } = await refresh(['calendar'])
    expect(written).toEqual(['etebase.vevent:home'])
    expect(result).toMatchObject({ code: 'partial', types: { calendar: { state: 'skipped' } } })
    expect(run.remindersReplaceable('calendar', 'install:1')).toBe(false)
  })

  it('B7: an item a full listing omits as unparsable, or one the copy cannot parse, blocks the replacement', async () => {
    copy({ 'etebase.vevent': [{ uid: 'home', items: [] }] })
    script.pages.set('home', { snapshot: true, items: [item('ok', ics('ok', 'Fine')), item('bad', ics('bad', 'No start', ''))] })
    const listed = await refresh(['calendar'])
    expect(listed.result.types.calendar.omitted).toBe(1)
    expect(listed.run.remindersReplaceable('calendar', 'install:1')).toBe(false)

    useEtebaseStore.setState({ account: null })
    copy({ 'etebase.vevent': [{ uid: 'home', items: [item('bad', ics('bad', 'No start', ''))] }] })
    script.pages.clear()
    const stored = await refresh(['calendar'])
    expect(stored.result.types.calendar).toMatchObject({ state: 'ok', omitted: 1 })
    expect(stored.run.remindersReplaceable('calendar', 'install:1')).toBe(false)
  })

  it('B7: a failed final copy commit after a successful projection blocks the replacement', async () => {
    const written = copy({ 'etebase.vevent': [{ uid: 'home', items: [] }] }, 'etebase.vevent')
    script.pages.set('home', { items: [item('e2', ics('e2', 'Added'))] })
    const { run, result } = await refresh(['calendar'])
    expect(written).toEqual([])
    expect(result.types.calendar.state).toBe('skipped')
    expect(run.remindersReplaceable('calendar', 'install:1')).toBe(false)
  })

  it('B6: an oversized listing writes nothing for its type and is recorded as too large', async () => {
    const written = copy({ 'etebase.vevent': [{ uid: 'home', items: [] }], 'etebase.vtodo': [{ uid: 'list', items: [] }] })
    script.pages.set('home', { fail: Object.assign(new Error('cap'), { name: 'SyncListingTooLargeError' }) })
    const { run, result } = await refresh()
    expect(written).toEqual(['etebase.vtodo:list'])
    expect(result).toMatchObject({ code: 'too_large', types: { calendar: { state: 'too_large' }, tasks: { state: 'ok' } } })
    expect(run.remindersReplaceable('calendar', 'install:1')).toBe(false)
    expect(run.remindersReplaceable('tasks', 'install:1')).toBe(true)
  })

  it('B6: a changed access level stops the type without a write', async () => {
    const written = copy({ 'etebase.vevent': [{ uid: 'home', items: [] }] })
    script.pages.set('home', { accessLevel: 0 })
    const { result } = await refresh(['calendar'])
    expect(written).toEqual([])
    expect(result.types.calendar.state).toBe('membership_changed')
  })

  it('B4/B5 (b): pending creates and edits reach the reminder view, a newer remote revision does not replace them, the raw queue (legacy rows of two accounts included) is unchanged', async () => {
    copy({ 'etebase.vevent': [{ uid: 'home', items: [item('e1', ics('e1', 'Old title'))] }], 'etebase.vtodo': [{ uid: 'list', items: [item('t1', vtodo('t1', 'Task'))] }] })
    await enqueue({ type: 'delete', collectionType: 'tasks', collectionUid: 'list', itemUid: 't1' }, guard())
    const legacy = (id: string, accountFingerprint: string) => ({ id, accountFingerprint, type: 'update', collectionType: 'calendar',
      collectionUid: 'home', itemUid: 'legacy-' + id, content: ics('legacy-' + id, 'Legacy ' + accountFingerprint), status: 'pending', retries: 0, createdAt: 1 })
    await new Promise<void>((resolve) => {
      const open = indexedDB.open('silentsuite-offline-queue')
      open.onsuccess = () => {
        const tx = open.result.transaction('mutations', 'readwrite')
        tx.objectStore('mutations').put(legacy('a', ACCOUNT))
        tx.objectStore('mutations').put(legacy('b', OTHER))
        // Stored as the queue stores calendar content where encrypted persistence is available.
        tx.objectStore('mutations').put({ ...legacy('create', ACCOUNT), type: 'create', itemUid: undefined, tempId: 'temp-1', content: ics('temp-1', 'Pending create'), createdAt: 2 })
        tx.objectStore('mutations').put({ ...legacy('edit', ACCOUNT), itemUid: 'e1', content: ics('e1', 'Pending edit'), createdAt: 3 })
        tx.oncomplete = () => { open.result.close(); resolve() }
      }
    })
    const before = await rawQueue()
    script.pages.set('home', { items: [item('e1', ics('e1', 'Newer remote title'), 'r-e1-2')] })

    const { run, result } = await refresh()

    expect(await rawQueue()).toBe(before)
    expect(result.code).toBe('ok')
    const titles = useCalendarStore.getState().events.map(e => e.title).sort()
    // Only this account's legacy plaintext row, kept as the open app shows it before replay.
    expect(titles).toEqual(['Legacy ' + ACCOUNT, 'Pending create', 'Pending edit'])
    expect(useTaskStore.getState().tasks).toEqual([])
    expect(run.remindersReplaceable('calendar', 'install:1')).toBe(true)
  })

  it('B9: a refused poll is recorded only; it never reaches the sign-out path and leaves sign-in storage alone', async () => {
    copy({ 'etebase.vevent': [{ uid: 'home', items: [] }] })
    script.pages.set('home', { fail: Object.assign(new Error('refused'), { name: 'UnauthorizedError' }) })
    const stored = JSON.stringify({ ...localStorage })
    const { result } = await refresh(['calendar'])
    expect(result).toMatchObject({ code: 'unauthorized', types: { calendar: { state: 'failed' } } })
    expect(refusal.endSessionOnSyncRefusal).not.toHaveBeenCalled()
    expect(JSON.stringify({ ...localStorage })).toBe(stored)
  })

  it('B1: a pending rebuild or delete marker, or no stored copy, is not eligible and starts no engine', async () => {
    copy({})
    localStorage.setItem(OFFLINE_GENERATION, 'rebuild:' + GENERATION)
    expect((await refresh()).started).toBeNull()
    localStorage.setItem(OFFLINE_GENERATION, GENERATION)
    expect((await refresh()).started).toBeNull()
    expect(script.engines).toHaveLength(0)
    expect(REFRESH_TYPES.calendar).toBe('etebase.vevent')
  })
})
