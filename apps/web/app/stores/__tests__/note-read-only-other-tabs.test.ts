// @vitest-environment node
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * An offline note edit that replay held because this account can no longer edit the note's
 * notebook, in two tabs of one browser. Each tab is a fresh module graph (vi.resetModules()),
 * so each has its own page memory, while all of them share IndexedDB (fake-indexeddb), the
 * Etebase SDK (CommonJS, outside Vitest's module graph), the server stub, an in-memory
 * BroadcastChannel, named Web Locks and one jsdom window, as in
 * held-note-records-other-tabs.test.ts. All data is synthetic.
 */
const harness = vi.hoisted(() => {
  const nodeProcess = (globalThis as any).process
  const { createRequire } = nodeProcess.getBuiltinModule('node:module')
  const path = nodeProcess.getBuiltinModule('node:path')
  const requireWeb = createRequire(path.resolve(__dirname, '../../../package.json'))
  // IndexedDB belongs to Node's global, as in the node-environment store tests.
  requireWeb('fake-indexeddb/auto')
  const { JSDOM } = requireWeb('jsdom')
  const jsdom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' })
  const window = jsdom.window
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: window })
  return {
    /** Whether leaving now would ask first: the leave listeners of every open tab see the event. */
    leaveAsks(): boolean {
      const event = new window.Event('beforeunload', { cancelable: true })
      window.dispatchEvent(event)
      return event.defaultPrevented
    },
    /** The user comes back to the tabs from another window. */
    comeBack() {
      window.dispatchEvent(new window.Event('focus'))
    },
    restore() {
      if (previous) Object.defineProperty(globalThis, 'window', previous)
      else delete (globalThis as any).window
      window.close()
    },
  }
})

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn(), showWarningToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { _resetForTests as resetOfflineQueue, casStub, getAll } from '@/app/lib/offline-queue'
import { _resetKeptChangesForTests } from '@/app/lib/kept-changes'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'
import {
  installBroadcastChannels,
  installNamedLocks,
  type BroadcastChannels,
  type NamedLocks,
} from '@/app/lib/__tests__/web-locks-test-utils'
import { EtebaseRequest, FINGERPRINT, deleteDatabase, makeSavedNote, memoryPinStore, queueGuard, serverText } from './web744-sdk-fixture'
import { SharingServer, openRecordPayload } from './read-only-sharing-server'

vi.setConfig({ testTimeout: 30_000 })

const BASE_TITLE = 'Base title read-only tabs'
const BASE_BODY = 'BASE BODY read-only tabs'
const DRAFT_TITLE = 'PRIVATE TITLE TYPED OFFLINE'
const DRAFT_BODY = 'PRIVATE TEXT TYPED OFFLINE IN TAB A'
const A2_BODY = `${DRAFT_BODY} PRIVATE A2 MORE TYPED IN TAB A`
const B2_BODY = `${DRAFT_BODY} PRIVATE B2 MORE TYPED IN TAB B`
const SHARED = 'Shared notebook read-only tabs'
const OWN = 'Own notebook read-only tabs'
const PRIVATE_STRINGS = [DRAFT_TITLE, DRAFT_BODY, A2_BODY, B2_BODY, BASE_TITLE, BASE_BODY, SHARED, OWN, FINGERPRINT]
const HELD_RECORDS_CHANNEL = 'silentsuite-held-note-records'

/** What the device holds for the note: each record's id, revision, how it is held and the body it opens to. */
async function records(): Promise<{ id: string; rev: number | undefined; held: unknown; body: string | null }[]> {
  const all = await getAll(queueGuard())
  return Promise.all(all.map(async (record) => {
    const opened = await openRecordPayload(record, FINGERPRINT)
    return { id: record.id, rev: record.rev, held: record.held, body: opened?.body?.content ?? null }
  }))
}

/** Lets lock grants, presence updates and channel messages run. */
async function tasks() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

function rowOf(collection: any, item: any, content: string) {
  const at = new Date(1000)
  return { id: item.uid, uid: item.uid, title: BASE_TITLE, content, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }
}

const openTabs: (() => Promise<void>)[] = []

/** A tab: a fresh module graph signed in to the same account, showing the server's row in a writable shared notebook. */
async function openTab(account: any, shared: any, own: any, cachedItem: any) {
  vi.resetModules()
  const core = await import('@silentsuite/core')
  core.setCollectionKeyPinStore(memoryPinStore())
  const etebase = await import('../use-etebase-store')
  const notes = await import('../use-note-store')
  const notebooks = await import('../use-notebook-store')
  const auth = await import('../use-auth-store')
  const localOnly = await import('@/app/lib/local-only-changes')
  const queue = await import('@/app/lib/offline-queue')
  const cache = await import('@/app/lib/data-cache')
  const kept = await import('@/app/lib/kept-changes')
  const epochs = await import('@/app/lib/account-epoch')
  etebase.useEtebaseStore.setState(etebase.useEtebaseStore.getInitialState(), true)
  etebase.useEtebaseStore.setState({
    account,
    accountFingerprint: FINGERPRINT,
    collections: { calendar: [], tasks: [], contacts: [], notes: [shared, own], preferences: [] },
    itemCache: new Map([[cachedItem.uid, cachedItem._clone()]]),
    itemTypeMap: new Map([[cachedItem.uid, 'notes']]),
    itemCollectionMap: new Map([[cachedItem.uid, shared.uid]]),
    domainLoadState: { calendar: 'loaded', tasks: 'loaded', contacts: 'loaded', notes: 'loaded', preferences: 'unknown' },
    isInitialized: true,
    syncEngine: null,
  } as any)
  auth.useAuthStore.setState({ canWrite: () => true } as any)
  const listNotebooks = (sharedAccess: number) => notebooks.useNotebookStore.setState({
    activeListId: 'all',
    lists: [
      { id: shared.uid, name: SHARED, color: '#fff', visible: true, accessLevel: sharedAccess },
      { id: own.uid, name: OWN, color: '#fff', visible: true, accessLevel: 2 },
    ],
  } as any)
  listNotebooks(2)
  notes.useNoteStore.setState({ notes: [rowOf(shared, cachedItem, BASE_BODY)] } as any)
  let closed = false
  const close = async () => {
    if (closed) return
    closed = true
    // A record write or a notebook list read still running ends first: one that ran on after the
    // connections closed would open the database again and block the next test's delete of it.
    await Promise.race([notes.settleNoteTextForCount(), new Promise((resolve) => setTimeout(resolve, 5000))])
    await Promise.race([etebase._settleDeletedNotebookReconcileForTests(), new Promise((resolve) => setTimeout(resolve, 5000))])
    notes.resetNoteLifecycle()
    await etebase._resetDeletedNotebooksForTests()
    await queue._resetForTests()
    await cache._resetForTests()
    await kept._resetKeptChangesForTests()
    await tasks()
  }
  openTabs.push(close)
  const guard = { accountEpoch: epochs.getAccountEpoch(), accountFingerprint: FINGERPRINT }
  return { notes, etebase, notebooks, localOnly, queue, guard, listNotebooks, close }
}

type Tab = Awaited<ReturnType<typeof openTab>>

/** What decides a tab's leave prompt and its Log out: its page-only note ids and its own Log out count. */
async function beliefOf(tab: Tab) {
  const changes = await tab.localOnly.readLocalOnlyChanges(tab.localOnly.captureSignOutAccount())
  return { pageOnlyNoteIds: [...tab.notes.noteIdsWithTextOnlyInPage()], logOutCount: changes?.count ?? null }
}

/** This tab runs replay, as the sync store does once it is online. */
async function replayIn(tab: Tab) {
  const results = await tab.queue.replay(
    (queued, checkpoint) => tab.etebase.useEtebaseStore.getState().replayQueuedMutation(queued, tab.guard, checkpoint),
    tab.guard,
  )
  return results.map((result) => ({ success: result.success, error: result.error ?? null }))
}

/** A save in `tab` that the list refuses as read-only, with nothing sent, held as the editor holds it. */
async function readOnlySave(tab: Tab, id: string, draft: { title: string; content: string }, base: any) {
  const reasons: unknown[] = []
  expect(await tab.notes.useNoteStore.getState().updateNote(id, draft, { base, onRefused: (reason) => reasons.push(reason) })).toBe(false)
  expect(reasons).toEqual(['read-only'])
  tab.notes.holdNoteDraft(id, { draft, base, failed: 'read-only' })
  await tab.notes.settleNoteTextForCount()
}

describe('an offline note edit held as read-only, in two tabs of one browser', () => {
  const originalRequest = EtebaseRequest.default
  const onLineDescriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
  let server: SharingServer
  let channels: BroadcastChannels
  let locks: NamedLocks

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await _resetKeptChangesForTests()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    await deleteDatabase('silentsuite-kept-changes')
    server = new SharingServer()
    EtebaseRequest.default = (url: string, options: unknown) => server.handle(url, options)
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
    channels = installBroadcastChannels()
    locks = installNamedLocks()
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const close of openTabs.splice(0)) await close()
    EtebaseRequest.default = originalRequest
    if (onLineDescriptor) Object.defineProperty(globalThis.navigator, 'onLine', onLineDescriptor)
    else delete (globalThis.navigator as any).onLine
    channels.restore()
    locks.restore()
  })

  afterAll(() => {
    harness.restore()
  })

  /**
   * A note in a shared notebook, open in tabs A and B after their page starts, and the member's notebook.
   * With `aOnNotes` false, tab A shows another page: it has no Notes page start.
   */
  async function twoTabsOnSharedNote(aOnNotes = true) {
    const { account, collection: shared, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(shared, [item])
    const own = await account.getCollectionManager().create('etebase.md.note', { name: OWN, mtime: 1 }, '')
    own.encryptedCollection.__markSaved()
    server.seed(own, [])
    const id = item.uid as string
    // Replay's dynamic imports resolve in the module graph opened last: A, which runs it, opens last.
    const B = await openTab(account, shared, own, item)
    await B.notes.reopenHeldNoteText()
    const A = await openTab(account, shared, own, item)
    if (aOnNotes) await A.notes.reopenHeldNoteText()
    const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
    return { account, shared, own, item, id, A, B, base }
  }

  /**
   * Tab A saves an edit while offline (queued as a v1 record), the owner makes the notebook read-only,
   * and A's replay holds the edit as the note's held text; both tabs have taken it in.
   */
  async function bothTabsHoldReplayedText(aOnNotes = true) {
    const setup = await twoTabsOnSharedNote(aOnNotes)
    const { id, A, B, base, shared } = setup
    server.offline = true
    expect(await A.notes.useNoteStore.getState().updateNote(id, { title: DRAFT_TITLE, content: DRAFT_BODY }, { base })).toBe(true)
    server.offline = false
    const [queued] = await getAll(queueGuard())
    expect(await openRecordPayload(queued, FINGERPRINT)).toMatchObject({ v: 1, body: { content: DRAFT_BODY } })
    server.readOnly.add(shared.uid)

    expect(await replayIn(A)).toEqual([{ success: false, error: expect.any(String) }])

    expect(server.writes().map((request) => request.status)).toEqual([403])
    const held = { draft: { title: DRAFT_TITLE, content: DRAFT_BODY }, failed: 'read-only' }
    expect(A.notes.getHeldNoteDraft(id)).toMatchObject(held)
    await vi.waitFor(() => expect(B.notes.getHeldNoteDraft(id)).toMatchObject(held))
    const [record] = await records()
    expect(record).toEqual({ id: queued!.id, rev: (queued!.rev as number) + 1, held: 'retry-exhausted', body: DRAFT_BODY })
    // A's replay read the notebook list again: A's list shows it read-only.
    await A.etebase._settleDeletedNotebookReconcileForTests()
    expect(A.notebooks.useNotebookStore.getState().lists.find((list) => list.id === shared.uid)?.accessLevel).toBe(0)
    return { ...setup, record: record! }
  }

  it('T11: replay in one tab brings the held text back in the other tab too, told by note and record id only', async () => {
    const { id, A, B, record } = await bothTabsHoldReplayedText()

    const told = channels.posted.filter((message) => message.name === HELD_RECORDS_CHANNEL).map((message) => message.data)
    expect(told).toEqual([{ type: 'held-record-read-only', noteId: id, recordId: record.id }])
    for (const text of PRIVATE_STRINGS) expect(JSON.stringify(channels.posted)).not.toContain(text)
    // Only that note's editor reopens in each tab; the page-start generation stays.
    expect(A.notes.useNoteStore.getState().heldTextReopenedNotes).toEqual({ [id]: 1 })
    expect(B.notes.useNoteStore.getState().heldTextReopenedNotes).toEqual({ [id]: 1 })
  })

  it('T11: each tab counts the text as kept in the rewritten record, also when the user comes back to it', async () => {
    const { A, B } = await bothTabsHoldReplayedText()

    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    expect(harness.leaveAsks()).toBe(false)

    // Coming back reads the record again and compares it with what each tab took in: still the same text.
    harness.comeBack()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await tasks()
    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    expect(harness.leaveAsks()).toBe(false)
  })

  it('T11: after a Retry that replay holds again, each tab still counts the text as kept, and its next edit is stored in the record', async () => {
    const { id, A, B, record } = await bothTabsHoldReplayedText()

    // The banner's Retry while the notebook is still read-only: replay holds the record again at once.
    expect(await casStub(record.id, record.rev, { held: undefined, retryCount: 0 }, queueGuard())).toBe(true)
    expect(await replayIn(A)).toEqual([{ success: false, error: expect.any(String) }])
    const [again] = await records()
    expect(again).toEqual({ id: record.id, rev: record.rev! + 2, held: 'retry-exhausted', body: DRAFT_BODY })

    // Coming back compares the record's text with what each tab took in: the same, at a later revision.
    harness.comeBack()
    await new Promise((resolve) => setTimeout(resolve, 400))
    await tasks()
    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })

    // A types more: its text goes into that record, at its current revision.
    await readOnlySave(A, id, { title: DRAFT_TITLE, content: A2_BODY }, A.notes.getHeldNoteDraft(id)!.base)
    expect(await records()).toEqual([{ id: record.id, rev: record.rev! + 3, held: 'retry-exhausted', body: A2_BODY }])
    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
  })

  it('T11: a tab that took the text in on another page hears the other tab store newer text in the record', async () => {
    const { id, A, B, record } = await bothTabsHoldReplayedText(false)
    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })

    // B types more on the text; its save is refused as read-only and stored in the record.
    B.listNotebooks(0)
    await readOnlySave(B, id, { title: DRAFT_TITLE, content: B2_BODY }, B.notes.getHeldNoteDraft(id)!.base)
    expect(await records()).toEqual([{ id: record.id, rev: record.rev! + 1, held: 'retry-exhausted', body: B2_BODY }])
    await tasks()

    // A no longer counts its text as kept in the record: closing A asks first, and its Log out counts the note.
    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [id], logOutCount: 1 })
    expect(harness.leaveAsks()).toBe(true)
  })

  /**
   * What an open editor of the note does once the list shows the notebook writable again
   * (page.tsx): it saves its held text from the held record's base, and releases it once saved.
   */
  async function editorResends(tab: Tab, id: string): Promise<boolean> {
    const held = tab.notes.getHeldNoteDraft(id)!
    const saved = await tab.notes.useNoteStore.getState().updateNote(id, held.draft, { base: held.base })
    if (saved) tab.notes.releaseHeldNoteDraft(id)
    await tab.notes.settleNoteTextForCount()
    return saved
  }

  it('T16: both tabs send the text they took in once the notebook is writable again: one write lands, and the other tab finds the text saved', async () => {
    const { account, shared, item, id, A, B } = await bothTabsHoldReplayedText()
    server.readOnly.delete(shared.uid)
    A.listNotebooks(2)
    B.listNotebooks(2)
    const writesBefore = server.writes().length

    // Both tabs' editors send it at once, as the list turns writable in each.
    const saved = await Promise.all([editorResends(A, id), editorResends(B, id)])
    await tasks()

    // One write lands. The other is conditional on the same revision, so the server refuses it,
    // and that tab finds the server already holding exactly its text: its save ends accepted too.
    expect(saved).toEqual([true, true])
    expect(server.writes().slice(writesBefore).map((request) => request.status).sort()).toEqual([200, 409])
    expect(await serverText(account, shared, item.uid)).toBe(DRAFT_BODY)
    // Neither tab holds the text any more, nor counts it as only in its page, and the record is gone.
    expect([A.notes.getHeldNoteDraft(id), B.notes.getHeldNoteDraft(id)]).toEqual([undefined, undefined])
    expect([[...A.notes.noteIdsWithTextOnlyInPage()], [...B.notes.noteIdsWithTextOnlyInPage()]]).toEqual([[], []])
    expect(await records()).toEqual([])
  })

  it('T15: text one tab stores in the record after both took it in is never replaced by the other tab\'s', async () => {
    const { account, shared, own, item, id, A, B, record } = await bothTabsHoldReplayedText()

    // A types more on the text; its save is refused as read-only and stored in the record.
    await readOnlySave(A, id, { title: DRAFT_TITLE, content: A2_BODY }, A.notes.getHeldNoteDraft(id)!.base)
    expect(await records()).toEqual([{ id: record.id, rev: record.rev! + 1, held: 'retry-exhausted', body: A2_BODY }])
    await tasks()
    // B is told: the record no longer holds B's text.
    expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])

    // B types more on the text it took in; its list shows the notebook read-only too, as its next sync does.
    B.listNotebooks(0)
    await readOnlySave(B, id, { title: DRAFT_TITLE, content: B2_BODY }, B.notes.getHeldNoteDraft(id)!.base)

    // The record keeps A's text, and B's text counts as only in B's page.
    expect(await records()).toEqual([{ id: record.id, rev: record.rev! + 1, held: 'retry-exhausted', body: A2_BODY }])
    expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [id], logOutCount: 1 })
    expect(await beliefOf(A)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    expect(harness.leaveAsks()).toBe(true)
    // Nothing reached the server.
    expect(server.writes().map((request) => request.status)).toEqual([403])

    // A new tab, once A and B are closed, reopens A's text.
    await A.close()
    await B.close()
    const C = await openTab(account, shared, own, item)
    await C.notes.reopenHeldNoteText()
    expect(C.notes.getHeldNoteDraft(id)?.draft.content).toBe(A2_BODY)
  })

  it('T11: a tab told of another tab\'s held record reopens that record as it is now, and only that one', async () => {
    const { shared, id, B, base } = await twoTabsOnSharedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    // Another tab's replay held the note's edit as read-only text; its message has not come yet.
    const ref = await B.etebase.writeHeldNoteRecord(id, shared.uid, draft, base, undefined, undefined, 'retry-exhausted')
    if (!ref || typeof ref !== 'object') throw new Error('precondition: the held record was written')
    const gen = B.notes.useNoteStore.getState().heldTextReopenGen
    const otherTab = new BroadcastChannel(HELD_RECORDS_CHANNEL)
    try {
      otherTab.postMessage({ type: 'held-record-read-only', noteId: id, recordId: 'another-record-id' })
      otherTab.postMessage({ type: 'held-record-read-only', noteId: 'another-note-uid', recordId: ref.id })
      otherTab.postMessage({ type: 'held-record-read-only', noteId: id, recordId: '' })
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(B.notes.getHeldNoteDraft(id)).toBeUndefined()
      expect(B.notes.useNoteStore.getState().heldTextReopenedNotes).toEqual({})

      // The replaying tab may have stored its text in the record again since it posted.
      expect(await casStub(ref.id, ref.rev, { retryCount: 0 }, queueGuard())).toBe(true)
      otherTab.postMessage({ type: 'held-record-read-only', noteId: id, recordId: ref.id })
      await vi.waitFor(() => expect(B.notes.getHeldNoteDraft(id)).toMatchObject({ draft, failed: 'read-only' }))
      expect(B.notes.useNoteStore.getState().heldTextReopenedNotes).toEqual({ [id]: 1 })
      expect(B.notes.useNoteStore.getState().heldTextReopenGen).toBe(gen)
      // Taken in at the record's revision now: B counts its text as kept there.
      expect(await beliefOf(B)).toEqual({ pageOnlyNoteIds: [], logOutCount: 1 })
    } finally {
      otherTab.close()
    }
  })

  /**
   * Tab B is told of a record held as read-only; `meanwhile` runs after B's open read the record and
   * before B takes it in, as another tab's change can land then.
   */
  async function takeInWith(B: Tab, id: string, recordId: string, meanwhile: () => Promise<void>) {
    const open = B.etebase.openHeldNoteRecords
    let ran = false
    vi.spyOn(B.etebase, 'openHeldNoteRecords').mockImplementationOnce(async (only) => {
      const opened = await open(only)
      await meanwhile()
      ran = true
      return opened
    })
    const otherTab = new BroadcastChannel(HELD_RECORDS_CHANNEL)
    try {
      otherTab.postMessage({ type: 'held-record-read-only', noteId: id, recordId })
      await vi.waitFor(() => expect(ran).toBe(true))
      await tasks()
    } finally {
      otherTab.close()
    }
  }

  it('T11: held records another tab removes for good while a tab takes the text in count as gone there once it ends', async () => {
    const { shared, id, B, base } = await twoTabsOnSharedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    const ref = await B.etebase.writeHeldNoteRecord(id, shared.uid, draft, base, undefined, undefined, 'retry-exhausted')
    if (!ref || typeof ref !== 'object') throw new Error('precondition: the held record was written')

    await takeInWith(B, id, ref.id, async () => {
      expect(await casStub(ref.id, ref.rev, 'delete', queueGuard())).toBe(true)
      const otherTab = new BroadcastChannel(HELD_RECORDS_CHANNEL)
      otherTab.postMessage({ type: 'held-records-removed' })
      otherTab.close()
      await tasks()
    })

    // B took the text in, then read its records again: the record is gone, so the text is only in B's page.
    expect(B.notes.getHeldNoteDraft(id)).toMatchObject({ draft, failed: 'read-only' })
    await vi.waitFor(() => expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id]))
    expect(harness.leaveAsks()).toBe(true)
  })

  it('T11: a record another tab discards while a tab takes it in is not counted as holding that tab\'s typing', async () => {
    const { shared, id, B, base } = await twoTabsOnSharedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    const ref = await B.etebase.writeHeldNoteRecord(id, shared.uid, draft, base, undefined, undefined, 'retry-exhausted')
    if (!ref || typeof ref !== 'object') throw new Error('precondition: the held record was written')
    // B's editor has typing on exactly the record's text (typed on it, then back to it).
    const lineage: { base: any } = { base: { title: DRAFT_TITLE, content: DRAFT_BODY, revision: null } }
    let rebased = false
    const unregister = B.notes.registerNoteEditor(id, {
      periodGen: () => 0,
      isClean: () => false,
      chainIdle: () => true,
      base: () => lineage.base,
      draft: () => draft,
      rebase: (from, to) => {
        if (lineage.base !== from) return false
        lineage.base = to
        rebased = true
        return true
      },
      flushAndWait: async () => {},
    })
    try {
      await takeInWith(B, id, ref.id, async () => {
        expect(await casStub(ref.id, ref.rev, 'delete', queueGuard())).toBe(true)
        const otherTab = new BroadcastChannel(HELD_RECORDS_CHANNEL)
        otherTab.postMessage({ type: 'held-record-discarded', noteId: id, recordId: ref.id })
        otherTab.close()
        await tasks()
      })

      // Precondition: B took the record in for its typing (its lineage goes on from the record's base).
      expect(rebased).toBe(true)
      // The record is gone: B's typing is only in its page.
      expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([id])
      expect(harness.leaveAsks()).toBe(true)
    } finally {
      unregister()
    }
  })

  it('T11: a record a save its text went into deletes while a tab takes it in brings nothing back there', async () => {
    const { shared, id, B, base } = await twoTabsOnSharedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    const ref = await B.etebase.writeHeldNoteRecord(id, shared.uid, draft, base, undefined, undefined, 'retry-exhausted')
    if (!ref || typeof ref !== 'object') throw new Error('precondition: the held record was written')
    const gen = B.notes.useNoteStore.getState().heldTextReopenGen

    // After B's open read the record, a save in this tab landed and deleted it, as the store does.
    await takeInWith(B, id, ref.id, async () => {
      expect(await casStub(ref.id, ref.rev, 'delete', queueGuard())).toBe(true)
      B.notes.heldNoteRecordDiscarded(id, ref.id)
    })

    expect(B.notes.getHeldNoteDraft(id)).toBeUndefined()
    expect(B.notes.useNoteStore.getState().heldTextReopenedNotes).toEqual({})
    expect(B.notes.useNoteStore.getState().heldTextReopenGen).toBe(gen)
    expect([...B.notes.noteIdsWithTextOnlyInPage()]).toEqual([])
  })

  it('T11: a message naming a record held for another reason changes nothing', async () => {
    const { shared, id, B, base } = await twoTabsOnSharedNote()
    const draft = { title: DRAFT_TITLE, content: DRAFT_BODY }
    // Text refused because the note changed elsewhere: its reason is kept.
    const ref = await B.etebase.writeHeldNoteRecord(id, shared.uid, draft, base, undefined, undefined, 'base-changed')
    if (!ref || typeof ref !== 'object') throw new Error('precondition: the held record was written')
    const otherTab = new BroadcastChannel(HELD_RECORDS_CHANNEL)
    try {
      otherTab.postMessage({ type: 'held-record-read-only', noteId: id, recordId: ref.id })
      await new Promise((resolve) => setTimeout(resolve, 300))
    } finally {
      otherTab.close()
    }
    expect(B.notes.getHeldNoteDraft(id)).toBeUndefined()
    expect(B.notes.useNoteStore.getState().heldTextReopenedNotes).toEqual({})
  })
})
