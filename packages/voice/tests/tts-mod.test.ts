/**
 * Unit tests for the new TTS backends:
 *  - MiMo V2.5 preset-voice streaming (SSE delta.audio.data, base64 PCM16LE 24 kHz);
 *  - OpenAI-compatible custom endpoint (raw PCM and streaming RIFF/WAVE parsing).
 *
 * Run with: node --experimental-transform-types --disable-warning=ExperimentalWarning --test packages/voice/tests/tts-mod.test.ts
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_MIMO_VOICE, isMimoVoice, MIMO_MODEL, MIMO_PRESET_VOICES, MIMO_SAMPLE_RATE, mimoVoiceViews,
} from '../src/mimo.ts'
import {
  decodePcm16Base64, mimoEndpoint, mimoHttpError, mimoRequestBody, prepareMimoText, speakMimo,
} from '../src/mimo-tts.ts'
import {
  CUSTOM_PCM_RATE, pcm16ToFloat32, speakCustom, speechEndpoint, speechRequestBody,
} from '../src/custom-tts.ts'
import { DEFAULT_VOICE_SETTINGS, parseVoiceSettings, ttsReady } from '../src/settings.ts'

function pcm16(values: number[]): Uint8Array {
  const bytes = new Uint8Array(values.length * 2)
  const view = new DataView(bytes.buffer)
  values.forEach((value, index) => view.setInt16(index * 2, value, true))
  return bytes
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

function sseBody(chunks: string[], opts: { splitBytes?: number } = {}): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const all = encoder.encode(chunks.join(''))
  return new ReadableStream({
    start(controller) {
      const step = opts.splitBytes ?? all.length
      for (let offset = 0; offset < all.length; offset += step) {
        controller.enqueue(all.slice(offset, offset + step))
      }
      controller.close()
    },
  })
}

function wavHeader(rate: number, dataBytes: number, channels = 1, bits = 16, format = 1): Uint8Array {
  const bytes = new Uint8Array(44)
  const view = new DataView(bytes.buffer)
  const ascii = (offset: number, text: string): void => { for (let i = 0; i < text.length; i += 1) bytes[offset + i] = text.charCodeAt(i) }
  ascii(0, 'RIFF'); view.setUint32(4, 36 + dataBytes, true); ascii(8, 'WAVE'); ascii(12, 'fmt ')
  view.setUint32(16, 16, true); view.setUint16(20, format, true); view.setUint16(22, channels, true)
  view.setUint32(24, rate, true); view.setUint32(28, rate * channels * bits / 8, true); view.setUint16(32, channels * bits / 8, true)
  view.setUint16(34, bits, true); ascii(36, 'data'); view.setUint32(40, dataBytes, true)
  return bytes
}

describe('MiMo preset voice catalogue and helpers', () => {
  it('offers the skill preset voices exactly as spelled, with no design/clone models', () => {
    const voices = MIMO_PRESET_VOICES.map((item) => item.voice)
    assert.deepEqual(voices, ['冰糖', '茉莉', '苏打', '白桦', 'Mia', 'Chloe', 'Milo', 'Dean', 'mimo_default'])
    assert.equal(DEFAULT_MIMO_VOICE, '冰糖')
    assert.equal(MIMO_MODEL, 'mimo-v2.5-tts')
    assert.equal(MIMO_SAMPLE_RATE, 24000)
    assert.equal(isMimoVoice('冰糖'), true)
    assert.equal(isMimoVoice('Mia'), true)
    assert.equal(isMimoVoice('mia'), false)
    assert.equal(isMimoVoice('voicedesign'), false)
    assert.equal(mimoVoiceViews().length, 9)
  })

  it('normalizes the endpoint to /chat/completions', () => {
    assert.equal(mimoEndpoint(''), 'https://api.xiaomimimo.com/v1/chat/completions')
    assert.equal(mimoEndpoint('https://api.xiaomimimo.com/v1'), 'https://api.xiaomimimo.com/v1/chat/completions')
    assert.equal(mimoEndpoint('https://api.xiaomimimo.com/v1/'), 'https://api.xiaomimimo.com/v1/chat/completions')
    assert.equal(mimoEndpoint('https://api.xiaomimimo.com'), 'https://api.xiaomimimo.com/v1/chat/completions')
    assert.equal(mimoEndpoint('https://gw.example.com/openai/v1'), 'https://gw.example.com/openai/v1/chat/completions')
    assert.equal(mimoEndpoint('https://gw.example.com/v1/chat/completions'), 'https://gw.example.com/v1/chat/completions')
    assert.throws(() => mimoEndpoint('ftp://x'), /http/)
    assert.throws(() => mimoEndpoint('not a url'), /无效/)
  })

  it('builds the chat body with assistant text and optional user style', () => {
    assert.deepEqual(mimoRequestBody('你好', '冰糖', ''), {
      model: 'mimo-v2.5-tts',
      messages: [{ role: 'assistant', content: '你好' }],
      audio: { format: 'pcm16', voice: '冰糖' },
      stream: true,
    })
    assert.deepEqual(mimoRequestBody('Hello', 'Mia', '  cheerful  ').messages, [
      { role: 'user', content: 'cheerful' },
      { role: 'assistant', content: 'Hello' },
    ])
  })

  it('cleans markdown but keeps MiMo audio tags', () => {
    assert.equal(prepareMimoText('**你好** (唱歌)歌词 [吸气]'), '你好 (唱歌)歌词 [吸气]')
    assert.equal(prepareMimoText('`code`\n\n世界'), 'code 世界')
  })

  it('decodes PCM16LE base64 and carries an unpaired byte', () => {
    const bytes = pcm16([0, 16384, -16384])
    const decoded = decodePcm16Base64(b64(bytes.subarray(0, 5)))
    assert.equal(decoded.samples.length, 2)
    assert.ok(Math.abs(decoded.samples[0]! - 0) < 1e-6)
    assert.ok(Math.abs(decoded.samples[1]! - 0.5) < 1e-4)
    assert.deepEqual(Array.from(decoded.rest ?? []), [0])
    const next = decodePcm16Base64(b64(bytes.subarray(5)), decoded.rest)
    assert.equal(next.samples.length, 1)
    assert.ok(Math.abs(next.samples[0]! + 0.5) < 1e-4)
  })

  it('maps HTTP failures to readable messages', () => {
    assert.match(mimoHttpError(401, '{"error":{"message":"bad key"}}'), /API Key 无效.*bad key/)
    assert.match(mimoHttpError(402, ''), /余额不足/)
    assert.match(mimoHttpError(429, ''), /频繁|额度/)
    assert.match(mimoHttpError(500, ''), /暂不可用/)
  })
})

describe('MiMo streaming synthesis', () => {
  it('streams SSE audio chunks in order and completes once', async () => {
    const a = [100, -100, 3000]
    const b = [4000, -5000]
    const events = [
      `data: ${JSON.stringify({ choices: [{ delta: { audio: { data: b64(pcm16(a.slice(0, 2))) } } }] })}\n\n`,
      ': keep-alive comment\n\n',
      `data: ${JSON.stringify({ choices: [{ delta: { audio: { data: b64(pcm16([a[2]!])) } } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { audio: { data: b64(pcm16(b)) } } }] })}\n\n`,
      'data: [DONE]\n\n',
    ]
    let request: { url: string, init: RequestInit } | undefined
    const received: number[] = []
    const rates: number[] = []
    let done = 0
    let errors: string[] = []
    await new Promise<void>((resolve) => {
      const speech = speakMimo({
        text: '你好', apiKey: ' sk-mimo-test ', voice: '冰糖', context: '温柔', baseUrl: 'https://gw.example.com/v1',
        onAudio: (samples, rate) => { received.push(...samples); rates.push(rate) },
        onDone: () => { done += 1; resolve() },
        onError: (message) => { errors.push(message); resolve() },
        retries: 0,
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          request = { url: String(url), init: init ?? {} }
          return new Response(sseBody(events, { splitBytes: 17 }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
        }) as typeof fetch,
      })
      void speech
    })
    assert.deepEqual(errors, [])
    assert.equal(done, 1)
    assert.equal(received.length, 5)
    assert.equal(rates[0], 24000)
    assert.ok(Math.abs(received[0]! - 100 / 32768) < 1e-6)
    assert.ok(Math.abs(received[3]! - 4000 / 32768) < 1e-6)
    assert.ok(request)
    assert.equal(request!.url, 'https://gw.example.com/v1/chat/completions')
    const headers = request!.init.headers as Record<string, string>
    assert.equal(headers.Authorization, 'Bearer sk-mimo-test')
    const body = JSON.parse(String(request!.init.body))
    assert.equal(body.model, 'mimo-v2.5-tts')
    assert.equal(body.stream, true)
    assert.deepEqual(body.audio, { format: 'pcm16', voice: '冰糖' })
    assert.deepEqual(body.messages, [{ role: 'user', content: '温柔' }, { role: 'assistant', content: '你好' }])
  })

  it('accepts a non-streaming JSON body from gateways that ignore stream=true', async () => {
    const received: number[] = []
    let done = 0
    await new Promise<void>((resolve) => {
      speakMimo({
        text: 'hello', apiKey: 'k', voice: 'Mia',
        onAudio: (samples) => { received.push(...samples) },
        onDone: () => { done += 1; resolve() },
        onError: (message) => { assert.fail(message) },
        retries: 0,
        fetch: (async () => new Response(JSON.stringify({ choices: [{ message: { audio: { data: b64(pcm16([1000, -2000])) } } }] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
      })
    })
    assert.equal(done, 1)
    assert.equal(received.length, 2)
    assert.ok(Math.abs(received[1]! + 2000 / 32768) < 1e-6)
  })

  it('reports an HTTP error without leaking the key', async () => {
    let error = ''
    await new Promise<void>((resolve) => {
      speakMimo({
        text: '你好', apiKey: 'sk-secret-key', voice: '冰糖',
        onAudio: () => { assert.fail('no audio expected') },
        onDone: () => { assert.fail('no done expected') },
        onError: (message) => { error = message; resolve() },
        retries: 0,
        fetch: (async () => new Response(JSON.stringify({ error: { message: 'invalid api key sk-secret-key' } }), { status: 401, headers: { 'content-type': 'application/json' } })) as typeof fetch,
      })
    })
    assert.match(error, /API Key 无效/)
    assert.equal(error.includes('sk-secret-key'), false, 'the key must be redacted')
  })

  it('cancels the in-flight request and reports nothing afterwards', async () => {
    let aborted = false
    let settled = 0
    let speech: { cancel(): void } | undefined
    speech = speakMimo({
      text: '你好', apiKey: 'k', voice: '冰糖', retries: 0,
      onAudio: () => { settled += 1 },
      onDone: () => { settled += 1 },
      onError: () => { settled += 1 },
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        init?.signal?.addEventListener('abort', () => { aborted = true })
        return await new Promise<Response>(() => {})
      }) as typeof fetch,
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    speech.cancel()
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(aborted, true)
    assert.equal(settled, 0)
  })

  it('rejects a missing key without making a request', async () => {
    let requested = false
    let error = ''
    await new Promise<void>((resolve) => {
      speakMimo({
        text: '你好', apiKey: '   ', voice: '冰糖',
        onAudio: () => { requested = true },
        onDone: () => { assert.fail('no done') },
        onError: (message) => { error = message; resolve() },
        fetch: (async () => { requested = true; return new Response('') }) as typeof fetch,
      })
    })
    assert.equal(requested, false)
    assert.match(error, /API Key/)
  })
})

describe('custom OpenAI-compatible TTS', () => {
  it('normalizes base URL, origin and full speech URL', () => {
    assert.equal(speechEndpoint('https://api.openai.com/v1'), 'https://api.openai.com/v1/audio/speech')
    assert.equal(speechEndpoint('https://api.openai.com/v1/'), 'https://api.openai.com/v1/audio/speech')
    assert.equal(speechEndpoint('https://api.openai.com'), 'https://api.openai.com/v1/audio/speech')
    assert.equal(speechEndpoint('https://api.openai.com/v1/audio/speech'), 'https://api.openai.com/v1/audio/speech')
    assert.equal(speechEndpoint('http://127.0.0.1:8880/v1'), 'http://127.0.0.1:8880/v1/audio/speech')
    assert.equal(speechEndpoint('http://127.0.0.1:8880/custom/v1'), 'http://127.0.0.1:8880/custom/v1/audio/speech')
    assert.throws(() => speechEndpoint(''), /未配置/)
    assert.throws(() => speechEndpoint('ftp://x'), /http/)
    assert.throws(() => speechEndpoint('nope'), /无效/)
  })

  it('builds the OpenAI speech body, omitting blank optional fields', () => {
    assert.deepEqual(speechRequestBody('你好', 'alloy', 'tts-1', 'wav'), { input: '你好', voice: 'alloy', response_format: 'wav', model: 'tts-1' })
    assert.deepEqual(speechRequestBody('你好', 'alloy', '', 'pcm'), { input: '你好', voice: 'alloy', response_format: 'pcm' })
    assert.deepEqual(speechRequestBody('你好', 'alloy', '   ', 'wav'), { input: '你好', voice: 'alloy', response_format: 'wav' })
  })

  it('decodes raw PCM16 to floats with carry', () => {
    const bytes = pcm16([16384, -16384])
    const first = pcm16ToFloat32(bytes.subarray(0, 3))
    assert.equal(first.samples.length, 1)
    assert.ok(Math.abs(first.samples[0]! - 0.5) < 1e-4)
    const second = pcm16ToFloat32(bytes.subarray(3), first.rest)
    assert.equal(second.samples.length, 1)
    assert.ok(Math.abs(second.samples[0]! + 0.5) < 1e-4)
  })

  it('streams raw pcm16 with Bearer auth and the configured model/voice', async () => {
    const samples: number[] = []
    const rates: number[] = []
    let request: { url: string, init: RequestInit } | undefined
    let done = 0
    await new Promise<void>((resolve) => {
      speakCustom({
        text: '你好', baseUrl: 'https://tts.example.com/v1', apiKey: 'sk-custom', model: 'tts-1', voice: 'alloy', format: 'pcm',
        onAudio: (chunk, rate) => { samples.push(...chunk); rates.push(rate) },
        onDone: () => { done += 1; resolve() },
        onError: (message) => { assert.fail(message) },
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          request = { url: String(url), init: init ?? {} }
          const bytes = pcm16([100, 200, -300, 400])
          return new Response(new ReadableStream({ start(c) { c.enqueue(bytes.slice(0, 3)); c.enqueue(bytes.slice(3)); c.close() } }), { status: 200, headers: { 'content-type': 'application/octet-stream' } })
        }) as typeof fetch,
      })
    })
    assert.equal(done, 1)
    assert.equal(samples.length, 4)
    assert.equal(rates[0], CUSTOM_PCM_RATE)
    assert.ok(Math.abs(samples[2]! + 300 / 32768) < 1e-6)
    assert.equal(request!.url, 'https://tts.example.com/v1/audio/speech')
    const headers = request!.init.headers as Record<string, string>
    assert.equal(headers.Authorization, 'Bearer sk-custom')
    assert.deepEqual(JSON.parse(String(request!.init.body)), { input: '你好', voice: 'alloy', response_format: 'pcm', model: 'tts-1' })
  })

  it('streams a RIFF/WAVE file chunk-by-chunk, stripping the header and using its sample rate', async () => {
    const header = wavHeader(22050, 8)
    const data = pcm16([1000, -1000, 2000, -2000])
    const file = new Uint8Array(header.length + data.length)
    file.set(header, 0); file.set(data, header.length)
    const samples: number[] = []
    const rates: number[] = []
    let done = 0
    await new Promise<void>((resolve) => {
      speakCustom({
        text: 'hello', baseUrl: 'http://127.0.0.1:8880/v1', voice: 'nova', format: 'wav',
        onAudio: (chunk, rate) => { samples.push(...chunk); rates.push(rate) },
        onDone: () => { done += 1; resolve() },
        onError: (message) => { assert.fail(message) },
        fetch: (async () => new Response(new ReadableStream({
          start(controller) {
            // Dribble the header in 7-byte pieces, then the PCM.
            for (let offset = 0; offset < file.length; offset += 7) controller.enqueue(file.slice(offset, offset + 7))
            controller.close()
          },
        }), { status: 200, headers: { 'content-type': 'audio/wav' } })) as typeof fetch,
      })
    })
    assert.equal(done, 1)
    assert.equal(samples.length, 4)
    assert.equal(rates[0], 22050)
    assert.ok(Math.abs(samples[1]! + 1000 / 32768) < 1e-6)
  })

  it('sends no Authorization header when the key is empty', async () => {
    let headers: Record<string, string> | undefined
    await new Promise<void>((resolve) => {
      speakCustom({
        text: 'hi', baseUrl: 'http://127.0.0.1:8880/v1', apiKey: '  ', voice: 'alloy', format: 'pcm',
        onAudio: () => {}, onDone: () => resolve(), onError: (message) => assert.fail(message),
        fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
          headers = init?.headers as Record<string, string>
          return new Response(pcm16([1, 2]), { status: 200, headers: { 'content-type': 'application/octet-stream' } })
        }) as typeof fetch,
      })
    })
    assert.equal(headers?.Authorization, undefined)
  })

  it('rejects MP3 and JSON error bodies with clear messages', async () => {
    const mp3 = new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
    let error = ''
    await new Promise<void>((resolve) => {
      speakCustom({
        text: 'hi', baseUrl: 'http://x/v1', voice: 'alloy', format: 'wav',
        onAudio: () => assert.fail('no audio'),
        onDone: () => assert.fail('no done'),
        onError: (message) => { error = message; resolve() },
        fetch: (async () => new Response(mp3, { status: 200, headers: { 'content-type': 'audio/mpeg' } })) as typeof fetch,
      })
    })
    assert.match(error, /MP3/)
    await new Promise<void>((resolve) => {
      speakCustom({
        text: 'hi', baseUrl: 'http://x/v1', voice: 'alloy', format: 'wav',
        onAudio: () => assert.fail('no audio'),
        onDone: () => assert.fail('no done'),
        onError: (message) => { error = message; resolve() },
        fetch: (async () => new Response(JSON.stringify({ error: { message: 'unknown voice' } }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
      })
    })
    assert.match(error, /unknown voice/)
  })

  it('maps HTTP errors and redacts the key', async () => {
    let error = ''
    await new Promise<void>((resolve) => {
      speakCustom({
        text: 'hi', baseUrl: 'http://x/v1', voice: 'alloy', format: 'wav', apiKey: 'sk-topsecret',
        onAudio: () => {}, onDone: () => assert.fail('no done'),
        onError: (message) => { error = message; resolve() },
        fetch: (async () => new Response('bad key sk-topsecret', { status: 401 })) as typeof fetch,
      })
    })
    assert.match(error, /鉴权失败/)
    assert.equal(error.includes('sk-topsecret'), false)
  })

  it('rejects missing URL or voice before any request', async () => {
    let requested = false
    const errors: string[] = []
    await new Promise<void>((resolve) => {
      speakCustom({ text: 'hi', baseUrl: '', voice: 'alloy', onAudio: () => {}, onDone: () => {}, onError: (m) => { errors.push(m); resolve() }, fetch: (async () => { requested = true; return new Response('') }) as typeof fetch })
    })
    await new Promise<void>((resolve) => {
      speakCustom({ text: 'hi', baseUrl: 'http://x/v1', voice: ' ', onAudio: () => {}, onDone: () => {}, onError: (m) => { errors.push(m); resolve() }, fetch: (async () => { requested = true; return new Response('') }) as typeof fetch })
    })
    assert.equal(requested, false)
    assert.match(errors[0]!, /未配置/)
    assert.match(errors[1]!, /音色/)
  })
})

describe('TTS settings fields', () => {
  it('parses MiMo, custom and official fields with safe defaults', () => {
    const empty = parseVoiceSettings(undefined)
    assert.equal(empty.ttsBackend, 'local')
    assert.equal(empty.mimoApiKey, '')
    assert.equal(empty.mimoVoice, '冰糖')
    assert.equal(empty.mimoBaseUrl, 'https://api.xiaomimimo.com/v1')
    assert.equal(empty.customTtsFormat, 'wav')
    const parsed = parseVoiceSettings({
      ttsBackend: 'mimo', mimoApiKey: '  sk-mimo \n', mimoVoice: 'Chloe', mimoContext: ' 轻快 ', mimoBaseUrl: 'https://gw.example.com/v1',
      customTtsUrl: 'https://tts.example.com/v1', customTtsApiKey: ' sk-custom ', customTtsModel: ' tts-1 ', customTtsVoice: ' alloy ', customTtsFormat: 'pcm',
      officialTtsVoice: 'stella',
    })
    assert.equal(parsed.ttsBackend, 'mimo')
    assert.equal(parsed.mimoApiKey, 'sk-mimo')
    assert.equal(parsed.mimoVoice, 'Chloe')
    assert.equal(parsed.mimoContext, '轻快')
    assert.equal(parsed.mimoBaseUrl, 'https://gw.example.com/v1')
    assert.equal(parsed.customTtsUrl, 'https://tts.example.com/v1')
    assert.equal(parsed.customTtsApiKey, 'sk-custom')
    assert.equal(parsed.customTtsModel, 'tts-1')
    assert.equal(parsed.customTtsVoice, 'alloy')
    assert.equal(parsed.customTtsFormat, 'pcm')
    assert.equal(parsed.officialTtsVoice, 'stella')
    assert.equal(parseVoiceSettings({ ttsBackend: 'custom' }).ttsBackend, 'custom')
    assert.equal(parseVoiceSettings({ ttsBackend: 'official' }).ttsBackend, 'official')
    assert.equal(parseVoiceSettings({ ttsBackend: 'bogus' }).ttsBackend, 'local')
    assert.equal(parseVoiceSettings({ mimoVoice: 'voicedesign' }).mimoVoice, '冰糖')
    assert.equal(parseVoiceSettings({ customTtsUrl: 'javascript:alert(1)' }).customTtsUrl, '')
    assert.equal(parseVoiceSettings({ mimoBaseUrl: 'ftp://bad' }).mimoBaseUrl, 'https://api.xiaomimimo.com/v1')
    assert.equal(parseVoiceSettings({ customTtsFormat: 'mp3' }).customTtsFormat, 'wav')
  })

  it('reads readiness per backend', () => {
    const base = { ...DEFAULT_VOICE_SETTINGS, ttsEnabled: true }
    assert.equal(ttsReady({ ...base, ttsBackend: 'mimo', mimoApiKey: 'sk-x', mimoVoice: '冰糖' }, false), true)
    assert.equal(ttsReady({ ...base, ttsBackend: 'mimo', mimoApiKey: '  ', mimoVoice: '冰糖' }, true), false)
    assert.equal(ttsReady({ ...base, ttsBackend: 'mimo', mimoApiKey: 'sk-x', mimoVoice: 'bad' }, true), false)
    assert.equal(ttsReady({ ...base, ttsBackend: 'custom', customTtsUrl: 'https://x/v1', customTtsVoice: 'alloy' }, false), true)
    assert.equal(ttsReady({ ...base, ttsBackend: 'custom', customTtsUrl: '', customTtsVoice: 'alloy' }, true), false)
    assert.equal(ttsReady({ ...base, ttsBackend: 'custom', customTtsUrl: 'https://x/v1', customTtsVoice: '' }, true), false)
    assert.equal(ttsReady({ ...base, ttsBackend: 'official' }, false, true), true)
    assert.equal(ttsReady({ ...base, ttsBackend: 'official' }, true, false), false)
    assert.equal(ttsReady({ ...base, ttsBackend: 'official', ttsEnabled: false }, false, true), false)
    assert.equal(ttsReady({ ...base, ttsBackend: 'local' }, true, true), true)
    assert.equal(ttsReady({ ...base, ttsBackend: 'local' }, false, true), false)
  })
})
