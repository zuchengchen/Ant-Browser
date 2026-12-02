import * as bindings from '../../wailsjs/go/main/App'
import type { AppUpdatePreferences } from './types'

export async function loadCurrentAppVersion(): Promise<string> {
  const config = await bindings.GetAppConfig()
  return typeof config?.version === 'string' ? config.version.trim() : ''
}

export const checkAppUpdateVersion = (preferences: AppUpdatePreferences, version: string) =>
  bindings.CheckAppUpdateVersion(preferences.proxyConfig, preferences.proxyId, preferences.channel, version)

export const getAppUpdatePreferences = bindings.GetAppUpdatePreferences
export const saveAppUpdatePreferences = (preferences: AppUpdatePreferences) =>
  bindings.SaveAppUpdatePreferences(preferences.proxyConfig, preferences.proxyId, preferences.channel)

export const getDownloadedAppUpdate = bindings.GetDownloadedAppUpdate
export const getPendingAppUpdate = bindings.GetPendingAppUpdate
export const clearDownloadedAppUpdate = bindings.ClearDownloadedAppUpdate
export const clearPendingAppUpdate = bindings.ClearPendingAppUpdate
export const openUpdatePackageLocation = bindings.OpenUpdatePackageLocation
export const applyAppUpdate = (version: string) => bindings.ApplyAppUpdate(version, '')
export const applyPendingAppUpdate = bindings.ApplyPendingAppUpdate
export const quitForAppUpdate = bindings.ForceQuit

export const downloadAppUpdate = (version: string, preferences: AppUpdatePreferences) =>
  bindings.DownloadAppUpdateWithChannel(version, '', preferences.proxyConfig, preferences.proxyId, preferences.channel)
