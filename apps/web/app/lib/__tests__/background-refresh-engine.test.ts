import 'fake-indexeddb/auto'
import { beforeEach, expect, it, vi } from 'vitest'

/**
 * Android Background refresh, B9 through the real `SyncEngine` and the real offline-copy chain
 * (`OfflineResume`): concurrent collection reads answer in a scripted order, and a terminal
 * failure must stop every later copy write at once, not after its siblings settle. The local auth
 * restore is real too. Only the transport (a fake SDK account), the copy's disk format and the
 * admission are stand-ins.
 */
const io = vi.hoisted(() => ({
  responses: new Map<string, { promise: Promise<unknown>; resolve: (v: unknown) => void; reject: (e: unknown) => void }>(),
  written: [] as string[],
  failWrite: undefined as unknown,
}))
function deferred(key: string) {
  let resolve!: (v: unknown) => void, reject!: (e: unknown) => void
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  promise.catch(() => {})
  io.responses.set(key, { promise, resolve, reject })
}

vi.mock('@/app/lib/android-bundle', async (original) => ({ ...await original<object>(), isAndroidBundle: true }))
vi.mock('../offline-resume', async (original) => {
  const real = await original<typeof import('../offline-resume')>()
  // The real chain over a stand-in admission; the copy's disk format is mocked below.
  const access = { profile: 'p', generation: 'synthetic-generation', current: () => true }
  return { ...real, resumeOfflineCopy: async () => new real.OfflineResume({} as never, access as never) }
})
vi.mock('../offline-copy', async (original) => ({
  ...await original<object>(),
  readOfflineSnapshot: async (_access: unknown, _account: unknown, domain: string) => ({
    revision: 'rev-0', snapshot: { syncedAt: 1, collections: [{ collection: collection(domain === 'etebase.vevent' ? 'home' : 'list'), items: [], cursor: 'cursor' }] },
  }),
  prepareOfflineSnapshot: (_access: unknown, _account: unknown, domain: string, batch: { pages: { collection: { uid: string } }[] }) =>
    async () => {
      if (io.failWrite) throw io.failWrite
      io.written.push(...batch.pages.map(p => domain + ':' + p.collection.uid))
      return 'rev-' + io.written.length
    },
}))
vi.mock('@silentsuite/core', async (original) => {
  const core = await original<Record<string, unknown>>()
  // Every read waits for the response the test releases, so the order is the test's.
  const account = {
    getCollectionManager: () => ({
      fetch: (uid: string) => io.responses.get('fetch:' + uid)!.promise,
      getItemManager: (c: { uid: string }) => ({ list: () => io.responses.get('list:' + c.uid)!.promise }),
    }),
  }
  const listCollections = async () => new Map([['etebase.vevent', [{ uid: 'home', accessLevel: 1 }]], ['etebase.vtodo', [{ uid: 'list', accessLevel: 1 }]]])
  return { ...core, restoreSession: async () => account, getAccountFingerprint: () => 'synthetic account', setCollectionKeyPinStore: () => {}, listCollections }
})

import { OFFLINE_GENERATION } from '../offline-generation'
import { createRefreshRun } from '../background-refresh'
import { runBackgroundRefresh, useEtebaseStore } from '@/app/stores/use-etebase-store'
import { useAuthStore } from '@/app/stores/use-auth-store'

function collection(uid: string) {
  return { uid, accessLevel: 1, stoken: 's-' + uid, isDeleted: false, getMeta: () => ({}) }
}

async function start() {
  const run = createRefreshRun(['calendar', 'tasks'])
  const done = runBackgroundRefresh({
    session: 'synthetic session', offlineBinding: 'binding', types: ['calendar', 'tasks'], maxPages: 5,
    // As the document passes it: a recorded failure ends the run (page.tsx).
    host: run.host, active: () => !run.halted(), committed: run.committed,
  }).then(started => { if (started) run.finish(started); return started })
  return { run, done }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

beforeEach(() => {
  io.responses.clear()
  io.written.length = 0
  io.failWrite = undefined
  useEtebaseStore.setState({ account: null, accountFingerprint: null })
  // The real local auth restore, from a current remembered-device marker.
  useAuthStore.setState({ user: null, isAuthenticated: false })
  localStorage.setItem('silentsuite-hosted-validation-remembered', JSON.stringify({ userId: 'synthetic-owner', validatedAt: Date.now(), rememberDevice: true }))
  localStorage.setItem(OFFLINE_GENERATION, 'synthetic-generation')
  for (const uid of ['home', 'list']) { deferred('fetch:' + uid); deferred('list:' + uid) }
})

it.each([
  ['session_expired', Object.assign(new Error('refused'), { name: 'UnauthorizedError' })],
  ['key_pin', Object.assign(new Error('pin'), { name: 'CollectionKeyPinError' })],
])('a %s on the first read stops a slower sibling that succeeds afterwards from writing', async (code, error) => {
  const { run, done } = await start()
  await settle()
  io.responses.get('fetch:home')!.reject(error)
  await settle()
  await vi.waitFor(() => expect(run.halted()).toBe(true), { timeout: 2000 })
  io.responses.get('fetch:list')!.resolve(collection('list'))
  io.responses.get('list:list')!.resolve({ data: [], stoken: 'next', done: true })
  await done
  expect(io.written).toEqual([])
  expect(run.result()).toMatchObject({ code, types: { calendar: { state: 'failed' }, tasks: { state: 'skipped' } } })
  expect(run.remindersReplaceable('tasks', 'install:1')).toBe(false)
})

it('a full disk on the copy chain records storage_full and the other type writes nothing after it', async () => {
  const { run, done } = await start()
  await settle()
  io.failWrite = Object.assign(new Error('full'), { name: 'QuotaExceededError' })
  io.responses.get('fetch:home')!.resolve(collection('home'))
  io.responses.get('list:home')!.resolve({ data: [], stoken: 'next', done: true })
  await settle()
  await vi.waitFor(() => expect(run.halted()).toBe(true), { timeout: 2000 })
  io.failWrite = undefined
  io.responses.get('fetch:list')!.resolve(collection('list'))
  io.responses.get('list:list')!.resolve({ data: [], stoken: 'next', done: true })
  await done
  expect(io.written).toEqual([])
  expect(run.result().code).toBe('storage_full')
})

it('with no failure both listings commit, in either order', async () => {
  const { run, done } = await start()
  await settle()
  io.responses.get('fetch:list')!.resolve(collection('list'))
  io.responses.get('list:list')!.resolve({ data: [], stoken: 'next', done: true })
  await settle()
  io.responses.get('fetch:home')!.resolve(collection('home'))
  io.responses.get('list:home')!.resolve({ data: [], stoken: 'next', done: true })
  await done
  expect(io.written.sort()).toEqual(['etebase.vevent:home', 'etebase.vtodo:list'])
  expect(run.result().code).toBe('ok')
})
