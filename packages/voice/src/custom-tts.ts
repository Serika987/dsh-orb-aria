/**
 * OpenAI-compatible custom TTS endpoint: POST {baseUrl}/audio/speech with a JSON
 * body { model, input, voice, response_format } and `Authorization: Bearer <key>`.
 * The response is streamed to the caller as it arrives: raw PCM (pcm16le, 24 kHz
 * mono) or a RIFF/WAVE file (the header is stripped and PCM16 chunks are emitted).
 * Anything else (for example an MP3 body) is rejected with a clear message.
 *
 * `baseUrl` may be the API root (`https://host/v1`), the origin (`https://host`) or
 * the full speech URL (`https://host/v1/audio/speech`); all three normalize to the
 * speech endpoint.
 */

export type CustomAudioFormat = 'wav' | 'pcm'

export interface CustomSpeechOptions {
  readonly text: string
  /** API root or full speech URL. */
  readonly baseUrl: string
  readonly apiKey?: string
  readonly model?: string
  readonly voice: string
  /** `wav` (default; RIFF header stripped) or `pcm` (headerless PCM16LE, 24 kHz mono). */
  readonly format?: CustomAudioFormat
  readonly onAudio: (samples: Float32Array, sampleRate: number) => void
  readonly onDone: () => void
  readonly onError?: (message: string) => void
  readonly firstAudioTimeoutMs?: number
  readonly idleTimeoutMs?: number
  /** Test seam; production uses the runtime's global fetch. */
  readonly fetch?: typeof fetch
}

export interface CustomSpeech {
  cancel(): void
}

const FIRST_AUDIO_TIMEOUT_MS = 20_000
const IDLE_TIMEOUT_MS = 30_000
/** Text longer than this is split at sentence boundaries and synthesized sequentially. */
export const CUSTOM_TEXT_LIMIT = 2000
/** Default sample rate for headerless PCM, the rate used by OpenAI-compatible speech APIs. */
export const CUSTOM_PCM_RATE = 24000
/** WAV files carry their own rate; anything outside this range is treated as a mislabelled or compressed stream. */
const WAV_RATE_MIN = 8000
const WAV_RATE_MAX = 96000

/** Normalize an API root, origin or full speech URL to the `/audio/speech` endpoint. */
export function speechEndpoint(baseUrl: string): string {
  const raw = typeof baseUrl === 'string' ? baseUrl.trim() : ''
  if (raw === '') throw new Error('未配置自定义 TTS 接口地址')
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('自定义 TTS 接口地址无效')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('自定义 TTS 接口地址必须使用 http 或 https')
  let path = url.pathname.replace(/\/+$/, '')
  if (path.endsWith('/audio/speech')) {
    // already the full endpoint
  } else if (path.endsWith('/v1')) {
    path += '/audio/speech'
  } else if (path === '') {
    path = '/v1/audio/speech'
  } else {
    path += '/audio/speech'
  }
  url.pathname = path
  return url.toString()
}

/** Request body for one chunk. Optional model/voice fields are omitted when blank so strict servers accept them. */
export function speechRequestBody(text: string, voice: string, model: string | undefined, format: CustomAudioFormat): Record<string, unknown> {
  const body: Record<string, unknown> = { input: text, voice, response_format: format }
  if (model && model.trim() !== '') body.model = model.trim()
  return body
}

/** Raw little-endian PCM16 bytes become normalised Float32 samples. */
export function pcm16ToFloat32(bytes: Uint8Array, carry?: Uint8Array): { samples: Float32Array, rest?: Uint8Array } {
  const joined = carry && carry.length > 0 ? concatBytes(carry, bytes) : bytes
  const usable = joined.length - (joined.length % 2)
  const count = usable / 2
  const samples = new Float32Array(count)
  for (let i = 0; i < count; i += 1) {
    const value = joined[i * 2]! | (joined[i * 2 + 1]! << 8)
    samples[i] = (value >= 0x8000 ? value - 0x10000 : value) / 32768
  }
  return usable === joined.length ? { samples } : { samples, rest: joined.slice(usable) }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

/** The parts of a RIFF/WAVE header the player needs, or undefined while more bytes are required. */
interface WavInfo {
  readonly sampleRate: number
  readonly channels: number
  readonly bits: number
  readonly format: number
  readonly dataOffset: number
  readonly dataBytes?: number
}

/**
 * Incrementally parse a RIFF/WAVE stream. Returns:
 *  - `undefined` while more header bytes are needed;
 *  - `{ error }` for a non-WAV or unsupported encoding;
 *  - `{ info, consumed }` once the `data` chunk header is reached, where `consumed` is the
 *    offset of the first PCM byte. Trailing chunks after `data` are ignored.
 */
function parseWavHeader(buffer: Uint8Array, final: boolean): { info?: WavInfo, error?: string, consumed?: number } {
  const head3 = buffer.length >= 3 ? String.fromCharCode(buffer[0]!, buffer[1]!, buffer[2]!) : ''
  if (head3 === 'ID3' || (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1]! & 0xe0) === 0xe0)) {
    return { error: '自定义 TTS 返回了 MP3 音频，当前只支持 wav 或 pcm 格式，请把服务端输出格式改为 wav/pcm' }
  }
  if (buffer.length < 12) {
    if (final) return { error: '自定义 TTS 返回的数据不是有效的 WAV 或 PCM 音频' }
    return {}
  }
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  const ascii = (offset: number, length: number): string => {
    let text = ''
    for (let i = 0; i < length; i += 1) text += String.fromCharCode(buffer[offset + i]!)
    return text
  }
  const riff = ascii(0, 4)
  const wave = ascii(8, 4)
  if (riff !== 'RIFF' || wave !== 'WAVE') {
    // Some servers return JSON errors with 200 or plain non-WAV bytes. Surface a readable hint.
    return { error: '自定义 TTS 返回的数据不是 WAV 或 PCM 音频；请确认服务端支持 response_format=wav 或 pcm' }
  }
  let offset = 12
  let format = 0
  let channels = 0
  let sampleRate = 0
  let bits = 0
  for (;;) {
    if (offset + 8 > buffer.length) {
      if (final) return { error: '自定义 TTS 返回的 WAV 头部不完整' }
      return {}
    }
    const id = ascii(offset, 4)
    const size = view.getUint32(offset + 4, true)
    if (id === 'fmt ') {
      if (size < 16) return { error: '自定义 TTS 返回的 WAV fmt 块无效' }
      if (offset + 8 + 16 > buffer.length) {
        if (final) return { error: '自定义 TTS 返回的 WAV 头部不完整' }
        return {}
      }
      format = view.getUint16(offset + 8, true)
      channels = view.getUint16(offset + 10, true)
      sampleRate = view.getUint32(offset + 12, true)
      bits = view.getUint16(offset + 22, true)
      // WAVE_FORMAT_EXTENSIBLE: the real format is the first two bytes of the subformat GUID.
      if (format === 0xfffe && size >= 40 && offset + 8 + 40 <= buffer.length) format = view.getUint16(offset + 8 + 24, true)
      offset += 8 + size + (size % 2)
      continue
    }
    if (id === 'data') {
      if (format === 0 || channels === 0 || sampleRate === 0) return { error: '自定义 TTS 返回的 WAV 缺少 fmt 块' }
      if (format !== 1 || bits !== 16) return { error: `自定义 TTS 的 WAV 编码不受支持（format=${format}, bits=${bits}），需要 16 位 PCM` }
      if (channels !== 1) return { error: `自定义 TTS 的 WAV 为 ${channels} 声道，当前只支持单声道` }
      if (sampleRate < WAV_RATE_MIN || sampleRate > WAV_RATE_MAX) return { error: `自定义 TTS 的 WAV 采样率 ${sampleRate} Hz 不受支持` }
      return { info: { sampleRate, channels, bits, format, dataOffset: offset + 8, dataBytes: size }, consumed: offset + 8 }
    }
    // Unknown chunk: skip it. A zero/odd size is suspicious; require at least the header.
    if (size === 0 && id !== 'LIST' && id !== 'JUNK') {
      if (final) return { error: '自定义 TTS 返回的 WAV 头部无法解析' }
      return {}
    }
    offset += 8 + size + (size % 2)
    if (offset > 1024 * 1024) return { error: '自定义 TTS 返回的 WAV 头部过大' }
  }
}

export function speakCustom(options: CustomSpeechOptions): CustomSpeech {
  const controller = new AbortController()
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const format: CustomAudioFormat = options.format === 'pcm' ? 'pcm' : 'wav'
  const firstAudioTimeoutMs = options.firstAudioTimeoutMs ?? FIRST_AUDIO_TIMEOUT_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS
  const apiKey = (options.apiKey ?? '').trim()
  const text = String(options.text ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').replace(/\s+/g, ' ').trim()

  const clearTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  const take = (): boolean => {
    if (settled) return false
    settled = true
    clearTimer()
    return true
  }
  const finish = (): void => {
    if (!take()) return
    options.onDone()
  }
  const fail = (message: string): void => {
    if (!take()) return
    try { controller.abort() } catch { /* already gone */ }
    options.onError?.(redact(message.trim() === '' ? '自定义 TTS 语音合成失败' : message, apiKey))
  }
  const arm = (ms: number): void => {
    clearTimer()
    timer = setTimeout(() => fail('自定义 TTS 语音合成超时'), ms)
    timer.unref?.()
  }

  const run = async (): Promise<void> => {
    if (text === '') {
      queueMicrotask(() => { if (!settled) finish() })
      return
    }
    if ((options.voice ?? '').trim() === '') {
      fail('未配置自定义 TTS 音色（voice）')
      return
    }
    let endpoint: string
    try {
      endpoint = speechEndpoint(options.baseUrl)
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
      return
    }
    arm(firstAudioTimeoutMs)
    const fetcher = options.fetch ?? fetch
    let response: Response
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: format === 'pcm' ? 'audio/pcm, application/octet-stream, */*' : 'audio/wav, audio/x-wav, audio/wave, application/octet-stream, */*' }
      if (apiKey !== '') headers.Authorization = `Bearer ${apiKey}`
      response = await fetcher(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(speechRequestBody(text, options.voice.trim(), options.model, format)),
        signal: controller.signal,
      })
    } catch (error) {
      if (settled) return
      fail(error instanceof Error && error.name === 'AbortError' ? '自定义 TTS 请求已取消' : '自定义 TTS 连接失败')
      return
    }
    if (settled) {
      try { await response.body?.cancel() } catch { /* ignored */ }
      return
    }
    if (!response.ok) {
      let detail = ''
      try { detail = (await response.text()).slice(0, 600) } catch { /* ignored */ }
      fail(httpError(response.status, detail))
      return
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    const isJson = contentType.includes('application/json') || contentType.includes('application/problem+json') || contentType.includes('text/html')
    if (isJson) {
      // Some OpenAI-compatible servers return JSON errors with HTTP 200.
      let detail = ''
      try { detail = (await response.text()).slice(0, 600) } catch { /* ignored */ }
      let message = ''
      try {
        const parsed = JSON.parse(detail) as { error?: { message?: unknown } | string, message?: unknown, detail?: unknown }
        if (typeof parsed.error === 'string') message = parsed.error
        else if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') message = parsed.error.message
        else if (typeof parsed.message === 'string') message = parsed.message
        else if (typeof parsed.detail === 'string') message = parsed.detail
      } catch { /* not JSON */ }
      fail(message ? `自定义 TTS 返回错误：${message.slice(0, 160)}` : '自定义 TTS 返回了 JSON/HTML 而不是音频；请检查接口地址、模型名、音色和 response_format')
      return
    }
    if (!response.body) {
      fail('自定义 TTS 未返回响应体')
      return
    }
    try {
      const reader = response.body.getReader()
      let header: Uint8Array = new Uint8Array(0)
      let wav: WavInfo | undefined
      let carry: Uint8Array | undefined
      let bytesEmitted = 0
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        if (settled) {
          try { await reader.cancel() } catch { /* ignored */ }
          return
        }
        arm(idleTimeoutMs)
        let chunk: Uint8Array = value
        if (format === 'wav' && wav === undefined) {
          header = concatBytes(header, chunk)
          const parsed = parseWavHeader(header, false)
          if (parsed.error) {
            try { await reader.cancel() } catch { /* ignored */ }
            fail(parsed.error)
            return
          }
          if (!parsed.info) continue
          wav = parsed.info
          chunk = header.slice(parsed.consumed ?? 0)
          header = new Uint8Array(0)
        }
        if (chunk.length === 0) continue
        const rate = wav?.sampleRate ?? CUSTOM_PCM_RATE
        const decoded = pcm16ToFloat32(chunk, carry)
        carry = decoded.rest
        bytesEmitted += chunk.length
        if (decoded.samples.length > 0) {
          options.onAudio(decoded.samples, rate)
          arm(idleTimeoutMs)
        }
      }
      if (settled) return
      if (format === 'wav' && wav === undefined) {
        const parsed = parseWavHeader(header, true)
        if (parsed.error) {
          fail(parsed.error)
          return
        }
        if (!parsed.info) {
          fail('自定义 TTS 返回的 WAV 头部不完整')
          return
        }
      }
      if (bytesEmitted === 0) {
        fail('自定义 TTS 返回的音频为空')
        return
      }
      finish()
    } catch (error) {
      if (settled) return
      if (controller.signal.aborted) return
      fail('自定义 TTS 音频流中断')
    }
  }
  void run()
  return {
    cancel() {
      if (!take()) return
      try { controller.abort() } catch { /* ignored */ }
    },
  }
}

function httpError(status: number, body: string): string {
  let detail = ''
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string, message?: unknown, detail?: unknown }
    if (typeof parsed.error === 'string') detail = parsed.error
    else if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') detail = parsed.error.message
    else if (typeof parsed.message === 'string') detail = parsed.message
    else if (typeof parsed.detail === 'string') detail = parsed.detail
  } catch {
    detail = body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
  }
  detail = detail.slice(0, 160)
  const label = status === 401 || status === 403 ? '自定义 TTS 鉴权失败（API Key 无效或无权限）'
    : status === 402 ? '自定义 TTS 账户余额不足'
      : status === 429 ? '自定义 TTS 请求过于频繁或额度不足'
        : status === 404 ? '自定义 TTS 接口不存在（请检查接口地址）'
          : status >= 500 ? '自定义 TTS 服务暂不可用'
            : `自定义 TTS 语音合成失败（HTTP ${status}）`
  return detail ? `${label}：${detail}` : label
}

function redact(message: string, secret: string): string {
  if (!secret || !message.includes(secret)) return message
  return message.split(secret).join('***')
}
