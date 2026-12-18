/**
 * End-to-end tests for the built voice child (lib/child.js) and the new TTS backends.
 * Uses a loopback HTTP server as a fake MiMo endpoint and a fake OpenAI-compatible
 * custom endpoint, plus a scripted host for the official backend.
 *
 * Run with: node --test packages/voice/tests/tts-child.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const here = dirname(fileURLToPath(import.meta.url))
const childPath = join(here, '..', 'lib', 'child.js')

/** 24 kHz mono PCM16LE sine wave, `ms` milliseconds, split into `chunks` pieces. */
function tone(ms, chunks, freq = 440, amplitude = 0.2) {
  const rate = 24000
  const samples = Math.round(rate * ms / 1000)
  const pcm = Buffer.alloc(samples * 2)
  for (let i = 0; i < samples; i += 1) pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * i / rate) * amplitude * 32767), i * 2)
  const pieces = []
  const size = Math.ceil(pcm.length / chunks)
  for (let offset = 0; offset < pcm.length; offset += size) pieces.push(pcm.subarray(offset, offset + size))
  return pieces
}

function wavFile(pcm, rate = 24000) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8); header.write('fmt ', 12)
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22); header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(rate * 2, 28); header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

function launch() {
  const child = spawn(process.execPath, [childPath], { stdio: ['pipe', 'pipe', 'pipe'] })
  const messages = []
  const stderr = []
  createInterface({ input: child.stdout }).on('line', (line) => { try { messages.push(JSON.parse(line)) } catch { /* ignore */ } })
  createInterface({ input: child.stderr }).on('line', (line) => stderr.push(line))
  const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`)
  return { child, messages, stderr, send }
}

async function until(check, detail, timeout = 12000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error(`timed out: ${detail()}`)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

const baseSettings = {
  voiceEnabled: true, wakeEnabled: false, wakeWords: [], wakeThreshold: 0.25, wakeScore: 1, wakeChunk: 8, wakeCooldownMs: 1500, wakeReply: '',
  commandEnabled: false, asrBackend: 'official', inputDeviceId: '', interjectKeyword: '大肥鱼', dismissPhrases: [], dismissReply: '',
  ttsEnabled: true, ttsBackend: 'mimo', mimoApiKey: '', mimoVoice: '冰糖', mimoContext: '', mimoBaseUrl: '', customTtsUrl: '', customTtsApiKey: '', customTtsModel: '', customTtsVoice: '', customTtsFormat: 'wav', officialTtsVoice: '',
  qwenApiKey: '', qwenVoice: 'Cherry', qwenSpeed: 1.4, questionPrompt: '', ttsSpeed: 1.5, ttsVolume: 0.1, idleMs: 30000,
}

test('MiMo backend streams SSE PCM through the child and finishes playback', async () => {
  const pieces = tone(350, 3)
  let seen
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', async () => {
      seen = { url: req.url, auth: req.headers.authorization, body: JSON.parse(body) }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const piece of pieces) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { audio: { data: piece.toString('base64') } } }] })}\n\n`)
        await new Promise((r) => setTimeout(r, 30))
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const session = launch()
  try {
    session.send({ type: 'configure', settings: { ...baseSettings, ttsBackend: 'mimo', mimoApiKey: 'sk-mimo-loopback', mimoContext: '活泼一点', mimoBaseUrl: `http://127.0.0.1:${port}/v1` }, paths: {} })
    await new Promise((r) => setTimeout(r, 300))
    session.send({ type: 'speak', id: 'mimo-1', text: '你好，这是一段流式测试。' })
    await until(() => session.messages.some((m) => m.type === 'playback' && m.id === 'mimo-1' && m.phase === 'end'), () => JSON.stringify(session.messages) + '\n' + session.stderr.join('\n'))
    const start = session.messages.find((m) => m.type === 'playback' && m.id === 'mimo-1' && m.phase === 'start')
    const end = session.messages.find((m) => m.type === 'playback' && m.id === 'mimo-1' && m.phase === 'end')
    assert.ok(start, 'playback started')
    assert.ok(end, 'playback ended')
    assert.notEqual(end.stopped, true)
    assert.ok(seen, 'server received a request')
    assert.equal(seen.url, '/v1/chat/completions')
    assert.equal(seen.auth, 'Bearer sk-mimo-loopback')
    assert.equal(seen.body.model, 'mimo-v2.5-tts')
    assert.equal(seen.body.stream, true)
    assert.deepEqual(seen.body.audio, { format: 'pcm16', voice: '冰糖' })
    assert.deepEqual(seen.body.messages, [{ role: 'user', content: '活泼一点' }, { role: 'assistant', content: '你好，这是一段流式测试。' }])
  } finally {
    session.child.kill()
    server.close()
  }
})

test('custom OpenAI-compatible endpoint streams a WAV file through the child', async () => {
  const pcm = Buffer.concat(tone(300, 2))
  const file = wavFile(pcm)
  let seen
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', async () => {
      seen = { url: req.url, auth: req.headers.authorization, body: JSON.parse(body) }
      res.writeHead(200, { 'content-type': 'audio/wav' })
      for (let offset = 0; offset < file.length; offset += 1024) {
        res.write(file.subarray(offset, offset + 1024))
        await new Promise((r) => setTimeout(r, 5))
      }
      res.end()
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const session = launch()
  try {
    session.send({ type: 'configure', settings: { ...baseSettings, ttsBackend: 'custom', customTtsUrl: `http://127.0.0.1:${port}/v1`, customTtsApiKey: 'sk-custom-loopback', customTtsModel: 'tts-1', customTtsVoice: 'alloy', customTtsFormat: 'wav' }, paths: {} })
    await new Promise((r) => setTimeout(r, 300))
    session.send({ type: 'speak', id: 'custom-1', text: 'hello from custom endpoint' })
    await until(() => session.messages.some((m) => m.type === 'playback' && m.id === 'custom-1' && m.phase === 'end'), () => JSON.stringify(session.messages) + '\n' + session.stderr.join('\n'))
    const end = session.messages.find((m) => m.type === 'playback' && m.id === 'custom-1' && m.phase === 'end')
    assert.notEqual(end.stopped, true)
    assert.ok(session.messages.some((m) => m.type === 'playback' && m.id === 'custom-1' && m.phase === 'start'))
    assert.equal(seen.url, '/v1/audio/speech')
    assert.equal(seen.auth, 'Bearer sk-custom-loopback')
    assert.deepEqual(seen.body, { input: 'hello from custom endpoint', voice: 'alloy', response_format: 'wav', model: 'tts-1' })
  } finally {
    session.child.kill()
    server.close()
  }
})

test('official backend delegates to the host and plays the streamed PCM frames', async () => {
  const pieces = tone(300, 3)
  const session = launch()
  try {
    session.send({ type: 'configure', settings: { ...baseSettings, ttsBackend: 'official' }, paths: {} })
    await new Promise((r) => setTimeout(r, 300))
    session.send({ type: 'speak', id: 'official-1', text: '官方语音合成测试' })
    await until(() => session.messages.some((m) => m.type === 'official-speak'), () => JSON.stringify(session.messages) + '\n' + session.stderr.join('\n'))
    const request = session.messages.find((m) => m.type === 'official-speak')
    assert.equal(request.text, '官方语音合成测试')
    assert.equal(typeof request.requestId, 'number')
    for (const piece of pieces) {
      session.send({ type: 'official-speech', requestId: request.requestId, kind: 'audio', sampleRate: 24000, pcm16: piece.toString('base64') })
      await new Promise((r) => setTimeout(r, 20))
    }
    session.send({ type: 'official-speech', requestId: request.requestId, kind: 'done' })
    await until(() => session.messages.some((m) => m.type === 'playback' && m.id === 'official-1' && m.phase === 'end'), () => JSON.stringify(session.messages) + '\n' + session.stderr.join('\n'))
    const end = session.messages.find((m) => m.type === 'playback' && m.id === 'official-1' && m.phase === 'end')
    assert.notEqual(end.stopped, true)
    assert.ok(session.messages.some((m) => m.type === 'playback' && m.id === 'official-1' && m.phase === 'start'))
  } finally {
    session.child.kill()
  }
})

test('stop-speak cancels an in-flight custom request and reports stopped playback', async () => {
  let closed = false
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'audio/wav' })
    // Send a WAV header and a little audio, then stall without ending.
    const pcm = Buffer.concat(tone(120, 1))
    res.write(wavFile(pcm))
    req.on('close', () => { closed = true })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  const session = launch()
  try {
    session.send({ type: 'configure', settings: { ...baseSettings, ttsBackend: 'custom', customTtsUrl: `http://127.0.0.1:${port}/v1`, customTtsVoice: 'alloy', customTtsFormat: 'wav' }, paths: {} })
    await new Promise((r) => setTimeout(r, 300))
    session.send({ type: 'speak', id: 'cut-1', text: 'stop me' })
    await until(() => session.messages.some((m) => m.type === 'playback' && m.id === 'cut-1' && m.phase === 'start'), () => JSON.stringify(session.messages))
    session.send({ type: 'stop-speak' })
    await until(() => session.messages.some((m) => m.type === 'playback' && m.id === 'cut-1' && m.phase === 'end' && m.stopped === true), () => JSON.stringify(session.messages), 5000)
    await until(() => closed, () => 'server connection was not closed')
  } finally {
    session.child.kill()
    server.close()
  }
})
