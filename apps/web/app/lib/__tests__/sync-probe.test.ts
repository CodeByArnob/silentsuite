import { describe, expect, it } from 'vitest'
import { runProbe, type ProbeAccount, type ProbeItem, type Parsers } from '../sync-probe'

const item = (text: string, isDeleted = false): ProbeItem => ({ isDeleted, getContent: async () => text })
const parsers: Parsers = {
  calendar: (text) => { if (text === 'bad') throw new Error('parse') },
  contacts: () => undefined,
  tasks: () => undefined,
}

function account(pages: Record<string, { data: ProbeItem[]; stoken: string; done: boolean }[]>, seen: string[] = []): ProbeAccount {
  return {
    listCollections: async (type) => ({
      data: type === 'etebase.vevent' ? [{ uid: 'cal1', isDeleted: false }, { uid: 'gone', isDeleted: true }]
        : type === 'etebase.vcard' ? [{ uid: 'book1', isDeleted: false }] : [],
      stoken: null, done: true,
    }),
    listItems: async (collection, stoken) => {
      seen.push(`${collection.uid}:${stoken ?? '-'}`)
      return pages[collection.uid].shift()!
    },
  }
}

const base = { parsers, maxPages: 10, deadlineMs: 10_000, signal: new AbortController().signal }

describe('sync probe run', () => {
  it('counts items, parse failures and bytes, and returns the new cursors', async () => {
    const seen: string[] = []
    const result = await runProbe({ ...base, cursors: { book1: 'old' }, account: account({
      cal1: [{ data: [item('ok'), item('bad'), item('x', true)], stoken: 's1', done: false }, { data: [item('ok')], stoken: 's2', done: true }],
      book1: [{ data: [item('card')], stoken: 'b2', done: true }],
    }, seen) })
    expect(result.code).toBe('ok')
    expect(result.types.calendar).toEqual({ collections: 1, items: 3, bytes: 7, parseFailures: 1 })
    expect(result.types.contacts).toEqual({ collections: 1, items: 1, bytes: 4, parseFailures: 0 })
    expect(result.types.tasks.collections).toBe(0)
    expect(result.cursors).toEqual({ cal1: 's2', book1: 'b2' })
    expect(seen).toEqual(['cal1:-', 'cal1:s1', 'book1:old'])
  })

  it('stops at the page cap, reports partial and keeps cursors of unread collections', async () => {
    const result = await runProbe({ ...base, maxPages: 1, cursors: { book1: 'old' }, account: account({
      cal1: [{ data: [item('ok')], stoken: 's1', done: false }],
      book1: [],
    }) })
    expect(result.code).toBe('partial')
    expect(result.cursors).toEqual({ cal1: 's1', book1: 'old' })
  })

  it('ends with "timeout" when a read does not settle in time', async () => {
    const stuck: ProbeAccount = { listCollections: () => new Promise(() => {}), listItems: () => new Promise(() => {}) }
    const result = await runProbe({ ...base, deadlineMs: 20, cursors: {}, account: stuck })
    expect(result.code).toBe('timeout')
  })

  it('ends with "aborted" when the host tears the page down', async () => {
    const controller = new AbortController()
    const stuck: ProbeAccount = { listCollections: () => new Promise(() => {}), listItems: () => new Promise(() => {}) }
    const running = runProbe({ ...base, signal: controller.signal, cursors: {}, account: stuck })
    controller.abort()
    expect((await running).code).toBe('aborted')
  })

  it('classifies an expired session as "unauthorized" and drops malformed cursors', async () => {
    const error = Object.assign(new Error('x'), { name: 'UnauthorizedError' })
    const result = await runProbe({ ...base, cursors: { 'bad uid': 'x', ok: 'bad stoken!' },
      account: { listCollections: async () => { throw error }, listItems: async () => { throw error } } })
    expect(result.code).toBe('unauthorized')
    expect(result.cursors).toEqual({})
  })
})
