/**
 * MiMo TTS constants and the preset voice catalogue.
 * Only preset voices of `mimo-v2.5-tts` are offered; voice design and voice
 * cloning are intentionally out of scope.
 */

export interface MimoVoiceView {
  /** Value sent as `audio.voice`; exact case matters. */
  readonly voice: string
  readonly label: string
  readonly language: '中文' | 'English'
}

export const MIMO_MODEL = 'mimo-v2.5-tts'
export const MIMO_DEFAULT_BASE_URL = 'https://api.xiaomimimo.com/v1'
/** Streaming output is pcm16, 24 kHz, mono, signed 16-bit little-endian. */
export const MIMO_SAMPLE_RATE = 24000
/** The skill recommends generating in one shot up to ~2500 characters; split beyond 2000. */
export const MIMO_TEXT_LIMIT = 2000

export const MIMO_PRESET_VOICES: readonly MimoVoiceView[] = [
  { voice: '冰糖', label: '冰糖 · 女 · 活泼少女（中文）', language: '中文' },
  { voice: '茉莉', label: '茉莉 · 女 · 知性女声（中文）', language: '中文' },
  { voice: '苏打', label: '苏打 · 男 · 阳光少年（中文）', language: '中文' },
  { voice: '白桦', label: '白桦 · 男 · 成熟男声（中文）', language: '中文' },
  { voice: 'Mia', label: 'Mia · Female · Lively girl', language: 'English' },
  { voice: 'Chloe', label: 'Chloe · Female · Sweet Dreamy', language: 'English' },
  { voice: 'Milo', label: 'Milo · Male · Sunny boy', language: 'English' },
  { voice: 'Dean', label: 'Dean · Male · Steady Gentle', language: 'English' },
  { voice: 'mimo_default', label: 'MiMo 默认音色', language: '中文' },
]

export const DEFAULT_MIMO_VOICE = '冰糖'

export function isMimoVoice(value: unknown): value is string {
  return typeof value === 'string' && MIMO_PRESET_VOICES.some((item) => item.voice === value)
}

/** What the settings page renders for the voice picker. */
export function mimoVoiceViews(): MimoVoiceView[] {
  return MIMO_PRESET_VOICES.map((item) => ({ ...item }))
}
