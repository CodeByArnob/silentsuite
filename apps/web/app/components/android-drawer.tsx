'use client'

import { useEffect, useRef } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { LogOut, RefreshCw, Settings, X } from 'lucide-react'
import { useNotesEnabled } from '@/app/hooks/use-notes-enabled'
import { useAndroidOverlayBack } from '@/app/lib/use-android-overlay-back'
import { openSyncOverview, useAndroidTabs } from './android-tabs'
import { isAndroidNavItemActive } from './navigation-items'

const row = 'flex min-h-12 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-medium hover:bg-[rgb(var(--surface))] focus-visible:ring-2 focus-visible:ring-emerald-500'

export function AndroidDrawer({ email, close, signOut }: {
  email?: string
  close: () => void
  signOut: () => void
}) {
  const t = useTranslations('Navigation')
  const android = useTranslations('AndroidSettings')
  const router = useRouter()
  const pathname = usePathname()
  const tabs = useAndroidTabs(useNotesEnabled())
  const dialog = useRef<HTMLDialogElement>(null)
  // Rewind the drawer's history entry before navigating, just like Android search.
  const destination = useRef<string | null>(null)
  useAndroidOverlayBack(true, () => {
    close()
    if (destination.current) router.push(destination.current)
  })
  useEffect(() => {
    const node = dialog.current!
    if (node.showModal) node.showModal()
    else node.open = true
    return () => node.close?.()
  }, [])

  function navigate(event: React.MouseEvent<HTMLAnchorElement>) {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    if (destination.current) return
    destination.current = event.currentTarget.getAttribute('href')
    window.history.back()
  }

  return (
    <dialog ref={dialog} onCancel={close} aria-label={t('mobileNavigation')}
      onClick={event => { if (event.target === event.currentTarget) close() }}
      className="m-0 h-full max-h-full w-[min(20rem,88vw)] max-w-none bg-[rgb(var(--background))] p-0 text-[rgb(var(--foreground))] shadow-xl backdrop:bg-black/50">
      <div className="min-h-full px-3 pb-4 pt-1">
        <div className="mb-2 flex items-center justify-between gap-2 pl-3">
          <span className="truncate text-sm text-[rgb(var(--muted))]">{email}</span>
          <button type="button" className="grid h-11 w-11 shrink-0 place-items-center" aria-label={t('closeMenu')} onClick={close}>
            <X size={18} />
          </button>
        </div>
        <nav aria-label={t('mobileNavigation')}>
          {tabs.filter(tab => tab.visible).map(({ labelKey, icon: Icon, href }) => (
            <a key={labelKey} href={href} onClick={navigate} aria-current={isAndroidNavItemActive(pathname, href) ? 'page' : undefined}
              className={row + ' aria-[current=page]:bg-[rgb(var(--primary))]/10 aria-[current=page]:text-[rgb(var(--primary-text))]'}>
              <Icon size={19} />{t(labelKey)}
            </a>
          ))}
          <a href="/settings/" onClick={navigate} className={row + ' mt-3'} aria-current={pathname.startsWith('/settings') ? 'page' : undefined}>
            <Settings size={19} />{t('settings')}
          </a>
        </nav>
        <button type="button" className={row} onClick={() => { close(); void openSyncOverview(android('controlUnavailable')) }}>
          <RefreshCw size={19} className="shrink-0" />{android('openSyncOverview')}
        </button>
        <button type="button" className={row} onClick={() => { close(); signOut() }}>
          <LogOut size={19} />{android('signOut')}
        </button>
      </div>
    </dialog>
  )
}
