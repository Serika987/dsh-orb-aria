/**
 * Unit tests for the official textToSpeech bridge (host side).
 * Run with: node --experimental-transform-types --disable-warning=ExperimentalWarning --test packages/host/tests/official-tts.test.ts
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { officialTts, officialTtsView, synthesizeOfficial } from '../src/official-tts.ts'

function snapshot(overrides: Record<string, unknown> = {}) {
  return {
    selected: 'deepseek-tts',
    providers: [{
      id: 'deepseek-tts', name: 'DeepSeek', location: 'cloud', audio: { encoding: 'pcm-s16le', sampleRate: 24000 },
      maxCharacters: 5000, voices: ['stella', 'tide'], voice: 'stella', availability: { phase: 'ready' },
      ...overrides,
    }],
  }
}

function fakeService(snap = snapshot(), chunks: Uint8Array[] = []) {
  const calls: { resolve: unknown, synth: { spec: unknown, aborted: boolean } | undefined } = { resolve: undefined, synth: undefined }
  return {
    calls,
    snapshot: () => snap,
    resolve: (request: { text: string, voice?: string }) => {
      calls.resolve = request
      return { ...request, provider: { info: { id: 'deepseek-tts' } } }
    },
    async *synthesize(spec: unknown, signal: AbortSignal) {
      calls.synth = { spec, aborted: false }
      signal.addEventListener('abort', () => { if (calls.synth) calls.synth.aborted = true })
      for (const chunk of chunks) yield chunk
    },
  }
}

function pcm16(values: number[]): Uint8Array {
  const bytes = new Uint8Array(values.length * 2)
  const view = new DataView(bytes.buffer)
  values.forEach((value, index) => view.setInt16(index * 2, value, true))
  return bytes
}

describe('official textToSpeech bridge', () => {
  it('detects a mounted registry and reports readiness, voices and sample rate', () => {
    assert.equal(officialTts(undefined), undefined)
    assert.equal(officialTts({}), undefined)
    assert.equal(officialTts({ snapshot() {} }), undefined)
    const view = officialTtsView(fakeService())
    assert.equal(view.available, true)
    assert.equal(view.ready, true)
    assert.equal(view.providerId, 'deepseek-tts')
    assert.equal(view.providerName, 'DeepSeek')
    assert.equal(view.location, 'cloud')
    assert.equal(view.sampleRate, 24000)
    assert.equal(view.maxCharacters, 5000)
    assert.equal(view.voice, 'stella')
    assert.deepEqual(view.voices.map((item) => item.id), ['stella', 'tide'])
    assert.equal(view.detail, '')
  })

  it('explains an unavailable or failed provider', () => {
    const unavailable = officialTtsView(fakeService(snapshot({ availability: { phase: 'unavailable', reason: 'sign-in-required' } })))
    assert.equal(unavailable.ready, false)
    assert.match(unavailable.detail, /登录 DeepSeek 账号/)
    const failed = officialTtsView(fakeService(snapshot({ availability: { phase: 'failed', message: 'boom' } })))
    assert.equal(failed.ready, false)
    assert.equal(failed.detail, 'boom')
    const missing = officialTtsView(undefined)
    assert.equal(missing.available, false)
    assert.match(missing.detail, /没有启用官方语音合成服务/)
  })

  it('streams PCM16LE chunks as normalised floats at the provider rate', async () => {
    const service = fakeService(snapshot(), [pcm16([0, 16384]), pcm16([-16384, 8192])])
    const got: { samples: Float32Array, rate: number }[] = []
    await synthesizeOfficial(service, '你好', '', new AbortController().signal, (samples, rate) => { got.push({ samples, rate }) })
    assert.equal(got.length, 2)
    assert.equal(got[0]!.rate, 24000)
    assert.ok(Math.abs(got[0]!.samples[1]! - 0.5) < 1e-4)
    assert.ok(Math.abs(got[1]!.samples[0]! + 0.5) < 1e-4)
    assert.deepEqual(service.calls.resolve, { text: '你好' })
    const spec = service.calls.synth?.spec as { voice?: string }
    assert.equal(spec.voice, undefined)
  })

  it('names a voice the provider lists, and falls back to auto for unknown ones', async () => {
    const service = fakeService(snapshot(), [pcm16([1])])
    await synthesizeOfficial(service, 'hi', 'tide', new AbortController().signal, () => {})
    assert.equal((service.calls.synth?.spec as { voice?: string }).voice, 'tide')
    await synthesizeOfficial(service, 'hi', 'nope', new AbortController().signal, () => {})
    assert.equal((service.calls.synth?.spec as { voice?: string }).voice, undefined)
  })

  it('carries an odd trailing byte between chunks', async () => {
    const bytes = pcm16([1000, -1000])
    const service = fakeService(snapshot(), [bytes.subarray(0, 3), bytes.subarray(3)])
    const got: number[] = []
    await synthesizeOfficial(service, 'hi', '', new AbortController().signal, (samples) => { got.push(...samples) })
    assert.equal(got.length, 2)
    assert.ok(Math.abs(got[0]! - 1000 / 32768) < 1e-4)
    assert.ok(Math.abs(got[1]! + 1000 / 32768) < 1e-4)
  })

  it('rejects when the registry or provider is not ready, and maps classified failures', async () => {
    await assert.rejects(synthesizeOfficial(undefined, 'hi', '', new AbortController().signal, () => {}), /没有启用官方语音合成服务/)
    await assert.rejects(synthesizeOfficial(fakeService(snapshot({ availability: { phase: 'unavailable', reason: 'sign-in-required' } })), 'hi', '', new AbortController().signal, () => {}), /登录 DeepSeek 账号/)
    const failing = fakeService(snapshot(), [])
    failing.synthesize = async function* () { const error = new Error('HTTP 429'); (error as { code?: string }).code = 'rate-limited'; throw error }
    await assert.rejects(synthesizeOfficial(failing, 'hi', '', new AbortController().signal, () => {}), /请求过于频繁.*HTTP 429/)
  })

  it('stops pulling when the signal is aborted', async () => {
    const controller = new AbortController()
    const service = fakeService(snapshot(), [pcm16([1]), pcm16([2]), pcm16([3])])
    const got: number[] = []
    await synthesizeOfficial(service, 'hi', '', controller.signal, (samples) => { got.push(...samples); controller.abort() })
    assert.equal(got.length, 1)
    assert.equal(service.calls.synth?.aborted, true)
  })
})
