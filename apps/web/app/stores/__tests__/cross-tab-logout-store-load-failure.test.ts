// A logout in another tab, seen from a signed-in tab where one account store's module does not load,
// as a chunk the page has not fetched yet fails to (offline, or after a new deploy). In its own file
// because the module mock changes the module registry for the tests that would run after it.
// All data is synthetic.
import 'fake-indexeddb/auto'
import { expect, it, vi } from 'vitest'
import { waitFor } from '@testing-library/react'

const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn(), clearToasts: vi.fn() }))
vi.mock('@/app/stores/use-toast-store', () => toastMock)
vi.stubGlobal('BroadcastChannel', undefined)

import { useAuthStore, watchSignedOutElsewhere } from '../use-auth-store'
import { useEtebaseStore } from '../use-etebase-store'
import { useNoteStore } from '../use-note-store'
import { establishLogoutGeneration, LOGOUT_GENERATION_KEY } from '@/app/lib/account-epoch'

const OLD_GENERATION = 'synthetic-generation-old'
const NEW_GENERATION = 'synthetic-generation-new'

it('still empties the signed-out account\'s notes and toasts in this tab when a store module does not load', async () => {
  // As AuthProvider does: this tab watches for a logout elsewhere, with account A bound under the stored generation.
  const stop = watchSignedOutElsewhere()
  localStorage.setItem(LOGOUT_GENERATION_KEY, OLD_GENERATION)
  useAuthStore.setState({ user: { id: 'self-hosted', email: '', planId: 'self-hosted', isAdmin: true, onboardedAt: null }, isAuthenticated: true })
  useEtebaseStore.setState({ account: { synthetic: 'account-A' }, accountFingerprint: 'synthetic-fingerprint-A' } as never)
  establishLogoutGeneration(OLD_GENERATION)
  useNoteStore.setState({ notes: [{ content: 'Private draft' } as ReturnType<typeof useNoteStore.getState>['notes'][number]] })
  vi.doMock('@/app/stores/use-label-color-store', () => { throw new Error('synthetic chunk load failure') })
  try {
    // Precondition: the store's module does not load.
    await expect(import('@/app/stores/use-label-color-store')).rejects.toThrow('error when mocking a module')

    localStorage.setItem(LOGOUT_GENERATION_KEY, NEW_GENERATION)
    window.dispatchEvent(new StorageEvent('storage', { key: LOGOUT_GENERATION_KEY, oldValue: OLD_GENERATION, newValue: NEW_GENERATION, storageArea: localStorage }))

    await waitFor(() => expect(useEtebaseStore.getState().account).toBeNull(), { timeout: 1500 })
  } finally {
    vi.doUnmock('@/app/stores/use-label-color-store')
    stop()
  }
  expect(useAuthStore.getState().user).toBeNull()
  expect(useNoteStore.getState().notes).toEqual([])
  expect(toastMock.clearToasts).toHaveBeenCalledTimes(1)
})
