/**
 * Xiaomi MiMo V2.5 TTS (preset voices) over its OpenAI-chat-compatible endpoint.
 *
 * Protocol (https://api.xiaomimimo.com/v1/chat/completions):
 *   POST JSON { model: 'mimo-v2.5-tts', messages: [user?(style), assistant(text)],
 *               audio: { format: 'pcm16', voice }, stream: true }
 * With `stream: true` the answer is Server-Sent Events; every chunk's audio lives
 * in `choices[0].delta.audio.data` as base64 PCM16LE, 24 kHz mono. Some gateways
 * ignore `stream` and return one JSON body with `choices[0].message.audio.data`.
 *
 * Voice design and voice cloning are intentionally not supported here: only the
 * preset voices of `mimo-v2.5-tts` are offered.
 */

import { stripMarkdown } from './speak-text.ts'
import { splitQwenText } from './qwen-tts.ts'
import { MIMO_MODEL, MIMO_SAMPLE_RATE, MIMO_TEXT_LIMIT } from './mimo.ts'

const FIRST_AUDIO_TIMEOUT_MS = 20_000
const IDLE_TIMEOUT_MS = 30_000
const RETRY_DELAY_MS = 300

/** Resolve the user-configured base URL to the chat-completions endpoint. Empty uses the official endpoint. */
export function mimoEndpoint(baseUrl?: string): string {
  let raw = typeof baseUrl === 'string' ? baseUrl.trim() : ''
  if (raw === '') raw = 'https://api.xiaomimimo.com/v1'
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error('MiMo 接口地址无效')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('MiMo 接口地址必须使用 http 或 https')
  let path = url.pathname.replace(/\/+$/, '')
  if (!path.endsWith('/chat/completions')) {
    if (!path.endsWith('/v1')) path += '/v1'
    path += '/chat/completions'
  }
  url.pathname = path
  return url.toString()
}

/** Markdown out, one line of speakable text in; MiMo audio tags such as (唱歌) and [吸气] are kept. */
export function prepareMimoText(text: string): string {
  return stripMarkdown(String(text))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Base64 PCM16LE into normalised floats. Returns the samples plus an unpaired trailing byte, if any. */
export function decodePcm16Base64(delta: string, carry?: Uint8Array): { samples: Float32Array, rest?: Uint8Array } {
  const fresh = Buffer.from(delta, 'base64')
  const bytes = carry && carry.length > 0 ? Buffer.concat([Buffer.from(carry), fresh]) : fresh
  const usable = bytes.length - (bytes.length % 2)
  const count = usable / 2
  const samples = new Float32Array(count)
  for (let i = 0; i < count; i += 1) samples[i] = bytes.readInt16LE(i * 2) / 32768
  return usable === bytes.length ? { samples } : { samples, rest: Uint8Array.from(bytes.subarray(usable)) }
}

export interface MimoSpeechOptions {
  readonly text: string
  readonly apiKey: string
  readonly voice: string
  /** Optional natural-language style instruction sent as the `user` message; never spoken. */
  readonly context?: string
  /** Optional endpoint override; empty uses the official MiMo endpoint. */
  readonly baseUrl?: string
  readonly onAudio: (samples: Float32Array, sampleRate: number) => void
  readonly onDone: () => void
  readonly onError?: (message: string) => void
  readonly onRetry?: (message: string, attempt: number) => void
  readonly firstAudioTimeoutMs?: number
  readonly idleTimeoutMs?: number
  /** Extra attempts after a timeout or network failure that produced no audio. Factory 1. */
  readonly retries?: number
  /** Test seam; production uses the runtime's global fetch. */
  readonly fetch?: typeof fetch
}

export interface MimoSpeech {
  cancel(): void
}

/** Request body for one text segment. */
export function mimoRequestBody(text: string, voice: string, context?: string): Record<string, unknown> {
  const messages: { role: 'user' | 'assistant', content: string }[] = []
  const style = typeof context === 'string' ? context.trim() : ''
  if (style) messages.push({ role: 'user', content: style })
  messages.push({ role: 'assistant', content: text })
  return {
    model: MIMO_MODEL,
    messages,
    audio: { format: 'pcm16', voice },
    stream: true,
  }
}

/**
 * Speak one queue item with MiMo. Text longer than one request is sent as ordered
 * segments over one playback; `onDone` fires after the last segment produced audio.
 */
export function speakMimo(options: MimoSpeechOptions): MimoSpeech {
  const apiKey = options.apiKey.trim()
  const segments = splitQwenText(prepareMimoText(options.text), MIMO_TEXT_LIMIT)
  const firstAudioTimeoutMs = options.firstAudioTimeoutMs ?? FIRST_AUDIO_TIMEOUT_MS
  const idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS
  const retries = Math.max(0, Math.floor(options.retries ?? 1))
  let settled = false
  let current: { cancel(): void } | undefined

  const fail = (message: string): void => {
    if (settled) return
    settled = true
    current = undefined
    const text = message.trim() === '' ? '小米 MiMo 语音合成失败' : message
    options.onError?.(redact(text, apiKey))
  }
  const complete = (): void => {
    if (settled) return
    settled = true
    current = undefined
    options.onDone()
  }
  const start = (index: number, retry = 0): void => {
    if (settled) return
    const text = segments[index]
    if (text === undefined) {
      complete()
      return
    }
    let gotAudio = false
    current = openSegment(text, {
      apiKey,
      voice: options.voice,
      context: options.context,
      baseUrl: options.baseUrl,
      firstAudioTimeoutMs,
      idleTimeoutMs,
      fetch: options.fetch,
      onAudio: (samples, sampleRate) => {
        gotAudio = true
        options.onAudio(samples, sampleRate)
      },
      onComplete: () => start(index + 1),
      onFailure: (message, retryable) => {
        if (settled) return
        if (retryable && !gotAudio && retry < retries) {
          current = undefined
          options.onRetry?.(message, retry + 1)
          setTimeout(() => { if (!settled) start(index, retry + 1) }, RETRY_DELAY_MS)
          return
        }
        fail(message)
      },
    })
  }

  if (segments.length === 0) {
    queueMicrotask(() => { if (!settled) complete() })
  } else if (apiKey === '') {
    queueMicrotask(() => { if (!settled) fail('未配置小米 MiMo API Key') })
  } else {
    start(0)
  }

  return {
    cancel() {
      if (settled) return
      settled = true
      const active = current
      current = undefined
      active?.cancel()
    },
  }
}

interface SegmentOptions {
  readonly apiKey: string
  readonly voice: string
  readonly context?: string
  readonly baseUrl?: string
  readonly firstAudioTimeoutMs: number
  readonly idleTimeoutMs: number
  readonly fetch?: typeof fetch
  readonly onAudio: (samples: Float32Array, sampleRate: number) => void
  readonly onComplete: () => void
  /** `retryable` is true only when the attempt produced no audio. */
  readonly onFailure: (message: string, retryable: boolean) => void
}

/** One HTTP request for one text segment. All callbacks fire at most once. */
function openSegment(text: string, options: SegmentOptions): { cancel(): void } {
  const controller = new AbortController()
  let settled = false
  let gotAudio = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let carry: Uint8Array | undefined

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
  const complete = (): void => {
    if (!take()) return
    options.onComplete()
  }
  const fail = (message: string, retryable = false): void => {
    if (!take()) return
    try { controller.abort() } catch { /* already gone */ }
    options.onFailure(message, retryable)
  }
  const arm = (ms: number, retryable: boolean): void => {
    clearTimer()
    timer = setTimeout(() => fail('小米 MiMo 语音合成超时', retryable), ms)
    timer.unref?.()
  }
  const emitAudio = (samples: Float32Array, sampleRate: number): void => {
    if (settled || samples.length === 0) return
    gotAudio = true
    options.onAudio(samples, sampleRate)
  }
  const consumeJson = (value: unknown): void => {
    if (typeof value !== 'object' || value === null) return
    const record = value as Record<string, any>
    if (record.error !== undefined) {
      fail(mimoErrorMessage(record.error))
      return
    }
    const choice = Array.isArray(record.choices) ? record.choices[0] : undefined
    const data = choice?.delta?.audio?.data ?? choice?.message?.audio?.data
    if (typeof data !== 'string' || data === '') return
    try {
      const decoded = decodePcm16Base64(data, carry)
      carry = decoded.rest
      emitAudio(decoded.samples, MIMO_SAMPLE_RATE)
      arm(options.idleTimeoutMs, false)
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
    }
  }

  const run = async (): Promise<void> => {
    let endpoint: string
    try {
      endpoint = mimoEndpoint(options.baseUrl)
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error))
      return
    }
    arm(options.firstAudioTimeoutMs, true)
    const fetcher = options.fetch ?? fetch
    let response: Response
    try {
      response = await fetcher(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${options.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
        },
        body: JSON.stringify(mimoRequestBody(text, options.voice, options.context)),
        signal: controller.signal,
      })
    } catch (error) {
      if (settled) return
      fail(gotAudio ? '小米 MiMo 语音连接中断' : '小米 MiMo 语音连接失败', !gotAudio)
      return
    }
    if (settled) {
      try { await response.body?.cancel() } catch { /* ignored */ }
      return
    }
    if (!response.ok) {
      let detail = ''
      try { detail = (await response.text()).slice(0, 800) } catch { /* ignored */ }
      fail(mimoHttpError(response.status, detail))
      return
    }
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    try {
      if (contentType.includes('application/json')) {
        const parsed = JSON.parse(await response.text()) as unknown
        arm(options.idleTimeoutMs, false)
        consumeJson(parsed)
        if (!settled) {
          if (gotAudio) complete()
          else fail('小米 MiMo 语音合成未返回音频')
        }
        return
      }
      if (!response.body) {
        fail('小米 MiMo 语音合成未返回响应体')
        return
      }
      const reader = response.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let buffer = ''
      let doneSeen = false
      const handleLine = (rawLine: string): void => {
        const line = rawLine.trim()
        if (line === '' || line.startsWith(':')) return
        if (!line.startsWith('data:')) return
        const payload = line.slice(5).trim()
        if (payload === '') return
        if (payload === '[DONE]') {
          doneSeen = true
          return
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(payload) as unknown
        } catch {
          return
        }
        consumeJson(parsed)
      }
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        if (settled) {
          try { await reader.cancel() } catch { /* ignored */ }
          return
        }
        arm(gotAudio ? options.idleTimeoutMs : options.firstAudioTimeoutMs, !gotAudio)
        buffer += decoder.decode(value, { stream: true })
        let newline = buffer.indexOf('\n')
        while (newline >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          handleLine(line)
          if (settled) break
          newline = buffer.indexOf('\n')
        }
        if (settled) return
        if (doneSeen) {
          try { await reader.cancel() } catch { /* ignored */ }
          break
        }
      }
      if (settled) return
      buffer += decoder.decode()
      if (buffer.trim() !== '') handleLine(buffer)
      if (settled) return
      if (gotAudio) complete()
      else fail('小米 MiMo 语音合成未返回音频', true)
    } catch (error) {
      if (settled) return
      fail(gotAudio ? '小米 MiMo 语音连接中断' : (error instanceof Error ? error.message : String(error)), !gotAudio)
    }
  }
  void run()
  return { cancel() { if (!take()) return; try { controller.abort() } catch { /* ignored */ } } }
}

/** Readable message for an HTTP failure; never echoes the request or key. */
export function mimoHttpError(status: number, body: string): string {
  let detail = ''
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } | string, message?: unknown }
    if (typeof parsed.error === 'string') detail = parsed.error
    else if (parsed.error && typeof parsed.error === 'object' && typeof parsed.error.message === 'string') detail = parsed.error.message
    else if (typeof parsed.message === 'string') detail = parsed.message
  } catch {
    detail = body.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
  }
  detail = detail.slice(0, 160)
  const label = status === 401 || status === 403 ? '小米 MiMo API Key 无效或无权限'
    : status === 402 ? '小米 MiMo 账户余额不足'
      : status === 429 ? '小米 MiMo 请求过于频繁或额度不足'
        : status === 404 ? '小米 MiMo 接口或模型不存在'
          : status >= 500 ? '小米 MiMo 服务暂不可用'
            : `小米 MiMo 语音合成失败（HTTP ${status}）`
  return detail ? `${label}：${detail}` : label
}

function mimoErrorMessage(error: unknown): string {
  if (typeof error === 'string') return `小米 MiMo 语音合成失败：${error.slice(0, 160)}`
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>
    const message = typeof record.message === 'string' ? record.message : typeof record.code === 'string' ? record.code : ''
    if (message) return `小米 MiMo 语音合成失败：${message.slice(0, 160)}`
  }
  return '小米 MiMo 语音合成失败'
}

function redact(message: string, secret: string): string {
  if (!secret || !message.includes(secret)) return message
  return message.split(secret).join('***')
}
