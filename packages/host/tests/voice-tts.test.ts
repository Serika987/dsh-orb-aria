/**
 * VoiceController flow tests for the new TTS backends (host side):
 *  - MiMo readiness only needs its key; the wake reply and question prompt are spoken;
 *  - custom endpoint readiness needs URL + voice;
 *  - official backend delegates each `speak` to synthesizeOfficial and streams PCM frames back.
 * Run with: node --experimental-transform-types --disable-warning=ExperimentalWarning --test packages/host/tests/voice-tts.test.ts
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_VOICE_SETTINGS } from '@dsh-orb/voice/settings'
import { VoiceController, type VoiceLink, type VoicePageMessage } from '../src/voice.ts'

function fakeChild() {
  const sent: Record<string, any>[] = []
  let handler: ((message: unknown) => void) | undefined
  const link: VoiceLink = {
    send(message) { sent.push(message as Record<string, any>) },
    close() {},
    onMessage(next) { handler = next },
    onExit() {},
  }
  return { link, sent, emit(message: unknown) { handler?.(message) } }
}

function settingsWith(patch: Partial<typeof DEFAULT_VOICE_SETTINGS> = {}) {
  return { ...DEFAULT_VOICE_SETTINGS, voiceEnabled: true, wakeEnabled: false, wakeWords: [], wakeReply: '', ttsEnabled: true, ttsBackend: 'mimo' as const, dismissReply: '', questionPrompt: '', ...patch }
}

function controller(settings: typeof DEFAULT_VOICE_SETTINGS, presence: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  const child = fakeChild()
  const page: VoicePageMessage[] = []
  const voice = new VoiceController({
    settings: () => settings,
    presence: () => ({ wake: true, asr: true, tts: false, ...presence }) as any,
    now: () => 0,
    send: (message) => { page.push(message) },
    open: () => child.link,
    ...extra,
  })
  return { child, page, voice }
}

describe('new TTS backends through VoiceController', () => {
  it('treats MiMo as ready with only its key and speaks the wake reply and question prompt', () => {
    const settings = settingsWith({ ttsBackend: 'mimo', mimoApiKey: 'sk-mimo', mimoVoice: '冰糖', wakeEnabled: true, wakeWords: ['你好大肥鱼'], wakeReply: '我在呢', questionPrompt: '请选一个' })
    const { child, voice } = controller(settings, { tts: false })
    voice.start()
    child.emit({ type: 'mic', open: true })
    child.emit({ type: 'wake' })
    const reply = child.sent.find((item) => item.type === 'speak' && item.text === '我在呢')
    assert.ok(reply, 'wake reply is queued for MiMo')
    assert.equal(child.sent.some((item) => item.type === 'stop-speak'), false)
    child.emit({ type: 'playback', id: reply.id, phase: 'end' })
    voice.questionOpened()
    assert.equal(child.sent.some((item) => item.type === 'speak' && item.text === '请选一个'), true, 'question prompt is queued for MiMo')
    voice.close()
  })

  it('keeps MiMo silent while its key is blank and starts speaking as soon as it is filled', () => {
    const settings = settingsWith({ ttsBackend: 'mimo', mimoApiKey: '', mimoVoice: '冰糖', wakeEnabled: true, wakeWords: ['你好大肥鱼'], wakeReply: '我在呢', questionPrompt: '请选一个', ttsEnabled: false })
    const { child, voice } = controller(settings, { tts: false })
    voice.start()
    child.emit({ type: 'mic', open: true })
    child.emit({ type: 'wake' })
    assert.equal(child.sent.some((item) => item.type === 'speak'), false, 'TTS disabled, no speech')
    voice.questionOpened()
    assert.equal(child.sent.some((item) => item.type === 'speak'), false, 'TTS disabled, prompt stays silent')
    voice.questionClosed()
    settings.ttsEnabled = true
    voice.applySettings()
    assert.equal(child.sent.some((item) => item.type === 'speak'), false, 'MiMo with a blank key is not ready, no speech')
    settings.mimoApiKey = 'sk-mimo'
    voice.applySettings()
    voice.questionOpened()
    assert.equal(child.sent.some((item) => item.type === 'speak' && item.text === '请选一个'), true, 'the key unblocks TTS live')
    voice.close()
  })

  it('treats custom TTS as ready only with URL and voice, without the local files', () => {
    const settings = settingsWith({ ttsBackend: 'custom', customTtsUrl: 'https://tts.example.com/v1', customTtsVoice: 'alloy', questionPrompt: '开始' })
    const { child, voice } = controller(settings, { tts: false })
    voice.start()
    child.emit({ type: 'mic', open: true })
    voice.questionOpened()
    assert.equal(child.sent.some((item) => item.type === 'speak' && item.text === '开始'), true)
    settings.customTtsVoice = ''
    voice.applySettings()
    assert.equal(voice.snapshot().queued.length, 0, 'clearing the voice stops the pending prompt')
    voice.close()
  })

  it('streams official synthesis back to the child as PCM16 frames and sends done', async () => {
    const settings = settingsWith({ ttsBackend: 'official', questionPrompt: '官方朗读', ttsVolume: 0.1 })
    let synth: { text: string, voice: string, signal: AbortSignal } | undefined
    const { child, page, voice } = controller(settings, { tts: false, officialTts: true, officialTtsReady: true }, {
      synthesizeOfficial: async (text: string, voiceName: string, signal: AbortSignal, onAudio: (samples: Float32Array, rate: number) => void) => {
        synth = { text, voice: voiceName, signal }
        onAudio(new Float32Array([0.5, -0.5]), 24000)
        onAudio(new Float32Array([0.25]), 24000)
      },
    })
    voice.start()
    child.emit({ type: 'mic', open: true })
    voice.questionOpened()
    const speak = child.sent.find((item) => item.type === 'speak')
    assert.ok(speak, 'official backend queues speech through the normal queue')
    assert.equal(speak.text, '官方朗读')
    // The child does not speak directly for official mode; it was told the same `speak` and will ask the host.
    child.emit({ type: 'official-speak', requestId: 7, text: speak.text, voice: 'tide' })
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.ok(synth, 'host delegated to textToSpeech')
    assert.equal(synth!.text, '官方朗读')
    assert.equal(synth!.voice, 'tide')
    const frames = child.sent.filter((item) => item.type === 'official-speech')
    assert.equal(frames.length, 3)
    assert.equal(frames[0].kind, 'audio')
    assert.equal(frames[0].sampleRate, 24000)
    assert.equal(frames[0].pcm16, Buffer.from([0x00, 0x40, 0x00, 0xc0]).toString('base64'))
    assert.equal(frames[1].pcm16, Buffer.from([0x00, 0x20]).toString('base64'))
    assert.deepEqual(frames[2], { type: 'official-speech', requestId: 7, kind: 'done' })
    voice.close()
  })

  it('reports an official synthesis failure as an error frame and a voice-error page message', async () => {
    const settings = settingsWith({ ttsBackend: 'official', questionPrompt: '官方朗读' })
    const { child, page, voice } = controller(settings, { tts: false, officialTts: true, officialTtsReady: true }, {
      synthesizeOfficial: async () => { const error = new Error('官方语音合成需要登录 DeepSeek 账号或配置 DeepSeek API Key'); throw error },
    })
    voice.start()
    child.emit({ type: 'mic', open: true })
    voice.questionOpened()
    const speak = child.sent.find((item) => item.type === 'speak')
    child.emit({ type: 'official-speak', requestId: 9, text: speak.text })
    await new Promise((resolve) => setTimeout(resolve, 30))
    const frame = child.sent.find((item) => item.type === 'official-speech')
    assert.equal(frame.kind, 'error')
    assert.match(frame.message, /登录 DeepSeek 账号/)
    assert.equal(page.some((message) => message.type === 'voice-error' && message.code === 'tts-failed'), true)
    voice.close()
  })

  it('cancels the official request when the child asks or the controller closes', async () => {
    const settings = settingsWith({ ttsBackend: 'official', questionPrompt: '官方朗读' })
    let aborted = false
    let release: (() => void) | undefined
    const { child, voice } = controller(settings, { tts: false, officialTts: true, officialTtsReady: true }, {
      synthesizeOfficial: async (_text: string, _voice: string, signal: AbortSignal) => {
        signal.addEventListener('abort', () => { aborted = true })
        await new Promise<void>((resolve) => { release = resolve; signal.addEventListener('abort', () => resolve()) })
      },
    })
    voice.start()
    child.emit({ type: 'mic', open: true })
    voice.questionOpened()
    child.emit({ type: 'official-speak', requestId: 11, text: '官方朗读' })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(aborted, false)
    child.emit({ type: 'official-speech-cancel', requestId: 11 })
    await new Promise((resolve) => setTimeout(resolve, 20))
    assert.equal(aborted, true, 'cancelling the child request aborts the official provider signal')
    assert.equal(child.sent.some((item) => item.type === 'official-speech'), false, 'a cancelled request sends no frames')
    release?.()
    voice.close()
  })

  it('keeps official TTS off when the registry is not mounted', () => {
    const settings = settingsWith({ ttsBackend: 'official', wakeEnabled: true, wakeWords: ['你好大肥鱼'], wakeReply: '我在呢' })
    const { child, voice } = controller(settings, { tts: true, officialTts: false, officialTtsReady: false })
    voice.start()
    child.emit({ type: 'mic', open: true })
    child.emit({ type: 'wake' })
    assert.equal(child.sent.some((item) => item.type === 'speak'), false)
    voice.close()
  })
})
