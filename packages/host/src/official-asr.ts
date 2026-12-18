/**
 * Bridge from the orb's voice child to DeepSeek Harness's official speechToText
 * service. The official registry owns provider selection, readiness, credentials,
 * cancellation and the actual transcription (cloud DeepSeek ASR or local
 * SenseVoice). This module only turns the child's 16 kHz Float32 segment into the
 * canonical PCM16 WAV the service requires and maps its failures to readable text.
 */

export interface SpeechProviderPreparationLike {
  readonly phase?: string
  readonly message?: string
  readonly reason?: string
  readonly completedBytes?: number
  readonly totalBytes?: number
}

export interface SpeechProviderLike {
  readonly id: string
  readonly name?: string
  readonly location?: string
  readonly languages?: readonly string[]
  readonly downloadSources?: readonly string[]
  readonly preparation?: SpeechProviderPreparationLike
}

export interface SpeechSnapshotLike {
  readonly providers?: readonly SpeechProviderLike[]
  readonly selection?: { readonly mode?: string; readonly providerId?: string; readonly language?: string }
}

export interface SpeechSpecLike {
  readonly audio: Uint8Array
  readonly language?: string
  readonly provider?: unknown
}

/** The slice of `ctx.speechToText` the orb uses. */
export interface SpeechToTextLike {
  snapshot(): SpeechSnapshotLike
  resolve(request: { audio: Uint8Array; providerId?: string; language?: string }): SpeechSpecLike
  transcribe(spec: SpeechSpecLike, signal: AbortSignal): Promise<{ readonly text?: string }>
  prepare?(id: string): void
}

/** What the settings page shows about the official recognizer. */
export interface OfficialAsrView {
  /** The Host has a speechToText service with the methods the orb needs. */
  readonly available: boolean
  /** Provider the official service will use right now (its saved selection). */
  readonly providerId: string
  readonly providerName: string
  readonly location: string
  readonly language: string
  readonly phase: string
  readonly ready: boolean
  /** Human-readable reason when the selected provider is not ready. */
  readonly detail: string
  readonly providers: readonly { readonly id: string; readonly name: string; readonly location: string; readonly phase: string; readonly ready: boolean }[]
}

const READY_PHASES = new Set(['ready', 'standby', 'waking'])

/** Duck-type the registry so the orb does not depend on a private package copy. */
export function officialSpeech(service: unknown): SpeechToTextLike | undefined {
  if (!service || typeof service !== 'object') return undefined
  const candidate = service as Partial<SpeechToTextLike>
  if (typeof candidate.snapshot !== 'function' || typeof candidate.resolve !== 'function' || typeof candidate.transcribe !== 'function') return undefined
  return candidate as SpeechToTextLike
}

export function officialAsrView(service: unknown): OfficialAsrView {
  const speech = officialSpeech(service)
  if (!speech) {
    return { available: false, providerId: '', providerName: '', location: '', language: 'auto', phase: 'unavailable', ready: false, detail: '当前 DeepSeek Harness 没有官方语音识别服务', providers: [] }
  }
  let snapshot: SpeechSnapshotLike
  try { snapshot = speech.snapshot() } catch (error) {
    return { available: false, providerId: '', providerName: '', location: '', language: 'auto', phase: 'failed', ready: false, detail: errorMessage(error), providers: [] }
  }
  const providers = (snapshot.providers ?? []).map((item) => {
    const phase = item.preparation?.phase ?? 'ready'
    return { id: String(item.id), name: item.name ?? String(item.id), location: item.location ?? '', phase, ready: READY_PHASES.has(phase) }
  })
  const providerId = snapshot.selection?.providerId ?? ''
  const selected = providers.find((item) => item.id === providerId)
  const phase = selected?.phase ?? 'unavailable'
  const ready = selected !== undefined && READY_PHASES.has(phase)
  let detail = ''
  if (!selected) detail = `官方语音识别服务中没有可用的识别器（${providerId || '未选择'}）`
  else if (!ready) detail = phaseDetail(phase, snapshot.providers?.find((item) => String(item.id) === providerId)?.preparation)
  return {
    available: true,
    providerId,
    providerName: selected?.name ?? providerId,
    location: selected?.location ?? '',
    language: snapshot.selection?.language ?? 'auto',
    phase,
    ready,
    detail,
    providers,
  }
}

function phaseDetail(phase: string, preparation: SpeechProviderPreparationLike | undefined): string {
  switch (phase) {
    case 'unavailable':
      return preparation?.reason === 'sign-in-required'
        ? '需要登录 DeepSeek 账号或配置 DeepSeek API Key'
        : '官方识别器当前不可用'
    case 'failed':
      return preparation?.message || '官方识别器准备失败'
    case 'unprepared':
    case 'cancelled':
      return '官方识别模型尚未准备'
    case 'downloading':
      return '官方识别模型正在下载'
    case 'checking':
    case 'loading':
    case 'waking':
    case 'cancelling':
      return '官方识别器正在准备'
    default:
      return ''
  }
}

/**
 * Canonical 16 kHz mono PCM16 WAV expected by speechToText providers.
 * Float32 samples are clamped to [-1, 1] and quantised to signed 16-bit little-endian.
 */
export function encodeWave(samples: Float32Array): Uint8Array {
  const length = samples.length
  if (length === 0) throw new Error('Audio segment is empty')
  if (length > 120 * 16000) throw new Error('Audio segment exceeds 120 seconds')
  const dataBytes = length * 2
  const buffer = new Uint8Array(44 + dataBytes)
  const view = new DataView(buffer.buffer)
  const ascii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i += 1) buffer[offset + i] = text.charCodeAt(i)
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, 16000, true)
  view.setUint32(28, 32000, true) // byte rate
  view.setUint16(32, 2, true) // block align
  view.setUint16(34, 16, true) // bits per sample
  ascii(36, 'data')
  view.setUint32(40, dataBytes, true)
  for (let i = 0; i < length; i += 1) {
    const value = Math.max(-1, Math.min(1, samples[i] ?? 0))
    view.setInt16(44 + i * 2, Math.round(value < 0 ? value * 0x8000 : value * 0x7fff), true)
  }
  return buffer
}

const FAILURE_TEXT: Record<string, string> = {
  'sign-in-required': '官方语音识别需要登录 DeepSeek 账号或配置 DeepSeek API Key',
  'api-key-invalid': '官方语音识别的 DeepSeek API Key 无效',
  'rate-limited': '官方语音识别请求过于频繁，请稍后再试',
  'quota-exceeded': '官方语音识别额度不足',
  'service-unavailable': '官方语音识别服务暂不可用',
  'invalid-audio': '官方语音识别拒绝了这段音频',
  'timeout': '官方语音识别超时',
  'service-error': '官方语音识别服务出错',
}

/**
 * Send one complete recording through the official registry. The saved official
 * selection decides the provider (for example deepseek-asr, or sensevoice-local);
 * no provider is chosen here and no fallback is attempted.
 */
export async function transcribeOfficial(service: unknown, samples: Float32Array, signal: AbortSignal): Promise<string> {
  const speech = officialSpeech(service)
  if (!speech) throw new Error('当前 DeepSeek Harness 没有官方语音识别服务')
  const view = officialAsrView(speech)
  if (!view.available) throw new Error(view.detail || '官方语音识别服务不可用')
  if (!view.ready) {
    // A local official provider may simply be unprepared: start its official preparation
    // so the next phrase works, and report why this one could not be recognized.
    if (view.phase === 'unprepared' || view.phase === 'cancelled') {
      try { speech.prepare?.(view.providerId) } catch { /* the error below still explains the state */ }
      throw new Error(`${view.detail}（${view.providerName || view.providerId}），已开始准备，请稍后再试`)
    }
    throw new Error(`${view.detail}（${view.providerName || view.providerId}）`)
  }
  const audio = encodeWave(samples)
  const spec = speech.resolve({ audio })
  try {
    const result = await speech.transcribe(spec, signal)
    return typeof result?.text === 'string' ? result.text.trim() : ''
  } catch (error) {
    if (signal.aborted) throw error
    const code = typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : ''
    const label = FAILURE_TEXT[code]
    const message = errorMessage(error)
    throw new Error(label ? `${label}（${message}）` : message)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
