// @vitest-environment node
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { _resetForTests as resetOfflineQueue, getAll } from '@/app/lib/offline-queue'
import { _resetForTests as resetDataCache } from '@/app/lib/data-cache'

/**
 * Text typed into a note stays reachable when the note is moved. Store level, with the real note
 * store, Etebase store, queue and SDK; the reference server is the transport.
 */

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.mock('@/app/stores/use-label-suggestions-store', () => ({
  useLabelSuggestionsStore: { getState: () => ({ recordUsage: vi.fn() }) },
}))

import { openHeldNoteRecords, useEtebaseStore } from '../use-etebase-store'
import {
  beginClosingNoteSave,
  endClosingNoteSave,
  holdNoteDraft,
  resetNoteLifecycle,
  settleNoteTextForCount,
  useNoteStore,
  type HeldNoteDraft,
} from '../use-note-store'
import { useNotebookStore } from '../use-notebook-store'
import { useAuthStore } from '../use-auth-store'
import {
  EtebaseRequest,
  ReferenceServer,
  deleteDatabase,
  installNoteAccount,
  makeSavedNote,
  queueGuard,
} from './web744-sdk-fixture'

vi.setConfig({ testTimeout: 20_000 })

const BASE_TITLE = 'Base title held text'
const BASE_BODY = 'BASE BODY R0 held text'
const DRAFT_TITLE = 'PRIVATE TITLE held text'
const DRAFT_BODY = 'PRIVATE BODY held text'
const MOVE_REFUSED_TOAST = 'Note not moved: its latest text is not saved yet. Open the note, then move it again after it saves.'

describe('held note text stays reachable after Move, Delete and Retry', () => {
  const originalRequest = EtebaseRequest.default
  let server: ReferenceServer
  /** Every write the server was sent, as `method path`. */
  let writes: string[]

  beforeEach(async () => {
    await resetOfflineQueue()
    await resetDataCache()
    await deleteDatabase('silentsuite-offline-queue')
    await deleteDatabase('silentsuite-data-cache')
    resetNoteLifecycle()
    toastMock.showErrorToast.mockReset()
    server = new ReferenceServer()
    writes = []
    EtebaseRequest.default = (url: string, options: any) => {
      if (String(options?.method ?? 'get').toLowerCase() !== 'get') writes.push(`${String(options.method).toLowerCase()} ${new URL(url).pathname}`)
      return server.handle(url, options)
    }
    useAuthStore.setState({ canWrite: () => true } as any)
    const onLine = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine')
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, get: () => true })
    onTestFinished(() => {
      if (onLine) Object.defineProperty(globalThis.navigator, 'onLine', onLine)
      else delete (globalThis.navigator as any).onLine
    })
  })

  afterEach(async () => {
    await settleNoteTextForCount()
    EtebaseRequest.default = originalRequest
    resetNoteLifecycle()
    useEtebaseStore.setState(useEtebaseStore.getInitialState(), true)
    useNoteStore.setState({ notes: [] })
  })

  /** One saved note shown in its notebook, plus a second writable notebook to move to. */
  async function shownNote() {
    const { account, collection, item } = await makeSavedNote(BASE_TITLE, BASE_BODY)
    server.seed(collection, [item])
    installNoteAccount(account, collection, item)
    const target = await account.getCollectionManager().create('etebase.md.note', { name: 'Target held text', mtime: 1 }, '')
    target.encryptedCollection.__markSaved()
    server.seed(target, [])
    useEtebaseStore.setState((state) => ({ collections: { ...state.collections, notes: [...state.collections.notes, target] } }) as any)
    useNotebookStore.setState({
      lists: [
        { id: collection.uid, name: 'Notebook held text', color: '#fff', visible: true, accessLevel: 2 },
        { id: target.uid, name: 'Target held text', color: '#fff', visible: true, accessLevel: 2 },
      ],
    } as any)
    showServerRow(collection, item, BASE_BODY)
    const base = { title: BASE_TITLE, content: BASE_BODY, revision: item.etag as string }
    return { account, collection, item, target, base }
  }

  function showServerRow(collection: any, item: any, content: string) {
    const at = new Date(1000)
    useNoteStore.setState({
      notes: [{ id: item.uid, uid: item.uid, title: BASE_TITLE, content, notebookId: collection.uid, created_at: at, updated_at: at, revision: item.etag }],
    } as any)
  }

  const listed = () => useNoteStore.getState().notes.map((note) => [note.id, note.notebookId])

  async function queueSummary() {
    return (await getAll(queueGuard())).map((entry) => `${entry.type}:${entry.itemUid}:${entry.collectionUid}${entry.held ? `:held ${entry.held}` : ''}`)
  }

  /** The held note texts the queue gives back after a reload: what a restarted page reopens. */
  async function reopenableTexts() {
    const reopened = await openHeldNoteRecords()
    return reopened === 'not-ready' ? reopened : reopened.map((held) => held.draft.content)
  }

  /** Text whose save failed while the browser was online, held as the editor holds it. */
  function heldText(base: HeldNoteDraft['base'], content = DRAFT_BODY): HeldNoteDraft {
    return { draft: { title: DRAFT_TITLE, content }, base, failed: 'error' }
  }

  describe('Move', () => {
    it('refuses to move a note whose text is held, with no editor open, and sends nothing', async () => {
      const { collection, item, target, base } = await shownNote()
      holdNoteDraft(item.uid, heldText(base))
      await settleNoteTextForCount()
      expect(await queueSummary()).toEqual([`sealed-update:${item.uid}:${collection.uid}:held retry-exhausted`])
      writes = []

      expect(await useNoteStore.getState().moveNote(item.uid, target.uid)).toBeNull()

      expect(writes).toEqual([])
      expect(listed()).toEqual([[item.uid, collection.uid]])
      expect(toastMock.showErrorToast).toHaveBeenCalledWith(MOVE_REFUSED_TOAST)
      expect(await reopenableTexts()).toEqual([DRAFT_BODY])
    })

    it('refuses to move a note while the last save of its closed editor runs, and sends nothing', async () => {
      const { collection, item, target } = await shownNote()
      beginClosingNoteSave(item.uid)
      onTestFinished(() => endClosingNoteSave(item.uid))
      writes = []

      expect(await useNoteStore.getState().moveNote(item.uid, target.uid)).toBeNull()

      expect(writes).toEqual([])
      expect(listed()).toEqual([[item.uid, collection.uid]])
      expect(toastMock.showErrorToast).toHaveBeenCalledWith(MOVE_REFUSED_TOAST)
    })
  })
})
