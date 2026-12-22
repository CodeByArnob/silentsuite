'use client'

import { useEffect, useState } from 'react'

/** How long a check may run before the busy box draws its placeholder bars. */
export const PLACEHOLDER_DELAY_MS = 300

// Widths of the three bars: a few lines of text of uneven length.
const BAR_WIDTHS = ['w-3/4', 'w-full', 'w-2/3']

/**
 * The preview while its code, its worker or its check is still pending: an empty
 * box marked busy, which draws three gray bars only once the wait passes
 * `PLACEHOLDER_DELAY_MS`, so an answer that comes quickly never flashes them.
 * The bars are decoration (hidden from assistive technology, no motion) and carry
 * no text. This file imports nothing heavy, so the notes page can show it while
 * the preview's own code is still loading.
 */
export function NotePreviewPending() {
  const [bars, setBars] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setBars(true), PLACEHOLDER_DELAY_MS)
    return () => clearTimeout(timer)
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
