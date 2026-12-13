import { ReactNode } from 'react'
import { useLocation } from 'react-router-dom'
import { Sidebar } from './Sidebar'

interface LayoutProps {
  children: ReactNode
  closeControl: ReactNode
}

export function Layout({ children, closeControl }: LayoutProps) {
  const keyWorkspace = useLocation().pathname === "/key"
  return (
    <div className="flex h-screen bg-[var(--color-bg-base)]">
      <Sidebar />
      <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <div className={keyWorkspace ? "absolute right-1 top-3 z-10" : "flex h-8 shrink-0 items-center justify-end px-1"}>
          {closeControl}
        </div>
        <main className={keyWorkspace ? "flex min-h-0 flex-1 flex-col" : "min-h-0 min-w-0 flex-1 overflow-auto px-4 pb-4 pt-1"}>
          {children}
        </main>
      </div>
    </div>
  )
}
