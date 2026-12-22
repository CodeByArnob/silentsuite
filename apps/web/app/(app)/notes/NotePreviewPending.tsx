'use client'

import { useEffect, useState } from 'react'

/** How long a check may run before the busy box draws its placeholder bars. */
export const PLACEHOLDER_DELAY_MS = 300

// Widths of the three bars: a few lines of text of uneven length.
const BAR_WIDTHS = ['w-3/4', 'w-full', 'w-2/3']

// The start of the wait now in progress. The box shown while the preview's code loads and the box shown while
// its check runs are two components in turn, and the second takes the first one's place in the same commit;
// it carries on from this start, so the bars neither vanish nor start another 300 ms. No timer is involved:
// a box that mounts while another is mounted, or within SAME_WAIT_MS of the last one going away, is the same wait.
let waitingSince = 0
let mounted = 0
let goneAt = -Infinity
const SAME_WAIT_MS = 50

function inSameWait(now: number): boolean {
  return mounted > 0 || (now - goneAt >= 0 && now - goneAt <= SAME_WAIT_MS)
}

/** Tests only: no wait in progress. */
export function resetNotePreviewPendingForTests(): void {
  waitingSince = 0
  mounted = 0
  goneAt = -Infinity
}

/**
 * The preview while its code, its worker or its check is still pending: an empty
 * box marked busy, which draws three gray bars only once the wait passes
 * `PLACEHOLDER_DELAY_MS`, so an answer that comes quickly never flashes them.
 * The bars are decoration (hidden from assistive technology, no motion) and carry
 * no text. This file imports nothing heavy, so the notes page can show it while
 * the preview's own code is still loading.
 */
export function NotePreviewPending() {
  const [bars, setBars] = useState(() => {
    const now = Date.now()
    return mounted > 0 && now - waitingSince >= PLACEHOLDER_DELAY_MS
  })
  useEffect(() => {
    const now = Date.now()
    if (!inSameWait(now)) waitingSince = now
    mounted += 1
    const timer = setTimeout(() => setBars(true), Math.max(0, PLACEHOLDER_DELAY_MS - (Date.now() - waitingSince)))
    return () => {
      clearTimeout(timer)
      mounted -= 1
      goneAt = Date.now()
    }
  }, [])
  return (
    <div aria-busy="true" data-note-preview="pending" className={bars ? 'space-y-3 pt-1' : undefined}>
      {bars &&
        BAR_WIDTHS.map((width) => (
          <div
            key={width}
            aria-hidden="true"
            className={`h-3 rounded border border-[rgb(var(--border))] bg-[rgb(var(--surface))] ${width}`}
          />
        ))}
    </div>
  )
}
