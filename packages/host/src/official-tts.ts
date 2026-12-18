/**
 * Bridge to DeepSeek Harness's official speech-synthesis registry `ctx.textToSpeech`.
 *
 * The registry owns provider selection, credentials and the actual synthesis; it
 * yields 16-bit signed little-endian mono PCM at the provider's declared rate.
 * The orb only resolves a request, pulls that stream and converts it to floats.
 * The read-aloud bundle is not required to be enabled: only the registry and its
 * provider rows (`text-to-speech` + `text-to-speech-deepseek`) have to be mounted.
 */

export interface SynthesisAudioFormatLike {
  readonly encoding: string
  readonly sampleRate: number
}

export interface SynthesisProviderInfoLike {
  readonly id: string
  readonly name?: string
  readonly location?: string
  readonly audio?: SynthesisAudioFormatLike
  readonly maxCharacters?: number
  readonly voices?: readonly string[]
}

export interface SynthesisAvailabilityLike {
  readonly phase?: string
  readonly reason?: string
  readonly message?: string
}

export interface SynthesisProviderViewLike extends SynthesisProviderInfoLike {
  readonly availability?: SynthesisAvailabilityLike
  readonly voice?: string
}

export interface SynthesisSnapshotLike {
  readonly providers?: readonly SynthesisProviderViewLike[]
  readonly selected?: string
}

export interface SynthesisSpecLike {
  readonly text?: string
  readonly voice?: string
  readonly provider?: unknown
}

/** The slice of `ctx.textToSpeech` the orb uses. */
export interface TextToSpeechLike {
  snapshot(): SynthesisSnapshotLike
  resolve(request: { text: string; voice?: string }): SynthesisSpecLike
  synthesize(spec: SynthesisSpecLike, signal: AbortSignal): AsyncIterable<Uint8Array>
}

export interface OfficialTtsVoiceView {
  readonly id: string
  readonly name: string
  readonly label: string
}

/** What the settings page shows about the official synthesizer. */
export interface OfficialTtsView {
  readonly available: boolean
  readonly providerId: string
  readonly providerName: string
  readonly location: string
  readonly phase: string
  readonly ready: boolean
  readonly detail: string
  readonly sampleRate: number
  readonly maxCharacters: number
  /** Voice the registry will use when none is named. */
  readonly voice: string
  readonly voices: readonly OfficialTtsVoiceView[]
}

const READY_PHASES = new Set(['ready', 'standby', 'waking'])

/** Duck-type the registry so the orb does not depend on a private package copy. */
export function officialTts(service: unknown): TextToSpeechLike | undefined {
  if (!service || typeof service !== 'object') return undefined
  const candidate = service as Partial<TextToSpeechLike>
  if (typeof candidate.snapshot !== 'function' || typeof candidate.resolve !== 'function' || typeof candidate.synthesize !== 'function') return undefined
  return candidate as TextToSpeechLike
}

export function officialTtsView(service: unknown): OfficialTtsView {
  const speech = officialTts(service)
  if (!speech) {
    return { available: false, providerId: '', providerName: '', location: '', phase: 'unavailable', ready: false, detail: '当前 DeepSeek Harness 没有启用官方语音合成服务', sampleRate: 0, maxCharacters: 0, voice: '', voices: [] }
  }
  let snapshot: SynthesisSnapshotLike
  try { snapshot = speech.snapshot() } catch (error) {
    return { available: false, providerId: '', providerName: '', location: '', phase: 'failed', ready: false, detail: errorMessage(error), sampleRate: 0, maxCharacters: 0, voice: '', voices: [] }
  }
  const providers = snapshot.providers ?? []
  const selected = providers.find((item) => String(item.id) === String(snapshot.selected ?? '')) ?? providers[0]
  const phase = selected?.availability?.phase ?? 'unavailable'
  const ready = selected !== undefined && READY_PHASES.has(phase)
  let detail = ''
  if (!selected) detail = '官方语音合成服务中没有已注册的合成器'
  else if (!ready) detail = availabilityDetail(phase, selected.availability)
  const voiceIds = Array.isArray(selected?.voices) ? selected.voices.map(String) : []
  const activeVoice = selected?.voice && voiceIds.includes(String(selected.voice)) ? String(selected.voice) : (voiceIds[0] ?? '')
  return {
    available: true,
    providerId: selected ? String(selected.id) : '',
    providerName: selected?.name ?? (selected ? String(selected.id) : ''),
    location: selected?.location ?? '',
    phase,
    ready,
    detail,
    sampleRate: selected?.audio?.sampleRate ?? 0,
    maxCharacters: selected?.maxCharacters ?? 0,
    voice: activeVoice,
    voices: voiceIds.map((id) => ({ id, name: id, label: id })),
  }
}

function availabilityDetail(phase: string, availability: SynthesisAvailabilityLike | undefined): string {
  switch (phase) {
    case 'unavailable':
      return availability?.reason === 'sign-in-required'
        ? '需要登录 DeepSeek 账号或配置 DeepSeek API Key'
        : '官方合成器当前不可用'
    case 'failed':
      return availability?.message || '官方合成器准备失败'
    default:
      return `官方合成器状态：${phase}`
  }
}

const FAILURE_TEXT: Record<string, string> = {
  'sign-in-required': '官方语音合成需要登录 DeepSeek 账号或配置 DeepSeek API Key',
  'api-key-invalid': '官方语音合成的 DeepSeek API Key 无效',
  'rate-limited': '官方语音合成请求过于频繁，请稍后再试',
  'quota-exceeded': '官方语音合成额度不足',
  'service-unavailable': '官方语音合成服务暂不可用',
  'text-rejected': '官方语音合成拒绝了这段文本',
  'timeout': '官方语音合成超时',
  'service-error': '官方语音合成服务出错',
}

/**
 * Pull one sentence from the official registry and hand PCM16LE blocks to `onAudio`.
 * Resolves when the provider's stream ends; rejects with a readable Error on refusal.
 */
export async function synthesizeOfficial(
  service: unknown,
  text: string,
  voice: string | undefined,
  signal: AbortSignal,
  onAudio: (samples: Float32Array, sampleRate: number) => void,
): Promise<void> {
  const speech = officialTts(service)
  if (!speech) throw new Error('当前 DeepSeek Harness 没有启用官方语音合成服务')
  const view = officialTtsView(speech)
  if (!view.available) throw new Error(view.detail || '官方语音合成服务不可用')
  if (!view.ready) throw new Error(`${view.detail}（${view.providerName || view.providerId}）`)
  const chosen = typeof voice === 'string' && voice.trim() !== '' && view.voices.some((item) => item.id === voice.trim()) ? voice.trim() : undefined
  const spec = speech.resolve(chosen ? { text, voice: chosen } : { text })
  const sampleRate = view.sampleRate > 0 ? view.sampleRate : 24000
  let carry: Uint8Array | undefined
  try {
    for await (const chunk of speech.synthesize(spec, signal)) {
      if (signal.aborted) return
      if (!(chunk instanceof Uint8Array) || chunk.length === 0) continue
      const joined = carry && carry.length > 0 ? concatBytes(carry, chunk) : chunk
      const usable = joined.length - (joined.length % 2)
      const samples = new Float32Array(usable / 2)
      for (let i = 0; i < samples.length; i += 1) {
        const value = joined[i * 2]! | (joined[i * 2 + 1]! << 8)
        samples[i] = (value >= 0x8000 ? value - 0x10000 : value) / 32768
      }
      carry = usable === joined.length ? undefined : joined.slice(usable)
      if (samples.length > 0) onAudio(samples, sampleRate)
    }
  } catch (error) {
    if (signal.aborted) return
    const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : ''
    const label = FAILURE_TEXT[code]
    const message = errorMessage(error)
    throw new Error(label ? `${label}（${message}）` : message)
  }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
