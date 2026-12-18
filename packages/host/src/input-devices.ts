/**
 * Enumerate active capture endpoints for the settings page. The device ids match the
 * CPAL ids the voice child uses (`wasapi:{...}` on Windows), so a choice saved here is
 * directly usable by both the native capture helper and the node-cpal fallback.
 */

import { createRequire } from 'node:module'
import { join } from 'node:path'

export interface InputDeviceView {
  readonly id: string
  readonly name: string
  readonly isDefault: boolean
}

function loadCpal(): any | undefined {
  const bases: (() => NodeRequire)[] = [
    () => createRequire(import.meta.url),
    () => {
      const dir = process.env.DSH_PROFILE_DIR
      if (!dir) throw new Error('no profile dir')
      return createRequire(join(dir, 'node_modules', 'dsh-orb-aria', 'package.json'))
    },
    () => createRequire(new URL('../../voice/package.json', import.meta.url)),
  ]
  for (const base of bases) {
    try {
      return base()('node-cpal')
    } catch {
      // Try the next resolution base: installed bundle, profile install, workspace dev.
    }
  }
  return undefined
}

let cache: { at: number; devices: readonly InputDeviceView[] } | undefined
const CACHE_MS = 1500

/** Active input devices. Returns an empty list when enumeration is unavailable. */
export function listInputDevices(): readonly InputDeviceView[] {
  const now = Date.now()
  if (cache !== undefined && now - cache.at < CACHE_MS) return cache.devices
  let devices: InputDeviceView[] = []
  try {
    const cpal = loadCpal()
    if (cpal) {
      const host = cpal.defaultHost()
      let defaultId = ''
      try { defaultId = String(host.defaultInputDevice()?.id() ?? '') } catch { defaultId = '' }
      const seen = new Set<string>()
      for (const device of host.inputDevices()) {
        let id = ''
        let name = ''
        try { id = String(device.id()) } catch { continue }
        if (!id || seen.has(id)) continue
        seen.add(id)
        try { name = String(device.description().name()) } catch { name = id }
        devices.push({ id, name, isDefault: id === defaultId })
      }
      // Keep the default device first, then physical-looking devices, then the rest in
      // their enumeration order. Names are not reliable enough to hide anything.
      devices.sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    }
  } catch {
    devices = []
  }
  cache = { at: now, devices }
  return devices
}

export function resetInputDeviceCache(): void {
  cache = undefined
}
