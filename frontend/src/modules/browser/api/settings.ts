import type { BrowserSettings } from '../types'
import { createDefaultBrowserSettings, getBindings } from './runtime'

export async function fetchBrowserSettings(): Promise<BrowserSettings> {
  const bindings: any = await getBindings()
  if (bindings?.GetBrowserSettings) {
    const settings = await bindings.GetBrowserSettings()
    if (settings) {
      return { ...settings, bridgeCustomDns: settings.bridgeCustomDns ?? '' }
    }
  }
  return createDefaultBrowserSettings()
}

export async function saveBrowserSettings(settings: BrowserSettings): Promise<boolean> {
  const bindings: any = await getBindings()
  if (bindings?.SaveBrowserSettings) {
    await bindings.SaveBrowserSettings(settings)
    return true
  }
  return true
}
