import { create } from 'zustand'
import type { UpdateChannel } from '../modules/profile/types'

interface LayoutState {
  sidebarCollapsed: boolean
  toggleSidebar: () => void
  setSidebarCollapsed: (collapsed: boolean) => void
  updateModalOpen: boolean
  setUpdateModalOpen: (open: boolean) => void
  updateChannel: UpdateChannel
  setUpdateChannel: (channel: UpdateChannel) => void
  updateResults: Record<UpdateChannel, boolean>
  setAppUpdateResult: (channel: string, available: boolean) => void
}

export const useLayoutStore = create<LayoutState>((set) => ({
  sidebarCollapsed: false,
  toggleSidebar: () => set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),
  setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
  updateModalOpen: false,
  setUpdateModalOpen: (updateModalOpen) => set({ updateModalOpen }),
  updateChannel: 'stable',
  setUpdateChannel: (updateChannel) => set({ updateChannel }),
  updateResults: { stable: false, preview: false },
  setAppUpdateResult: (channel, available) => {
    if (channel === 'stable' || channel === 'preview') {
      set((state) => ({ updateResults: { ...state.updateResults, [channel]: available } }))
    }
  },
}))
