/**
 * Integration tests for the modified voice runtime (built lib/child.js):
 * - native capture receives `--device <id>` and reopens when inputDeviceId changes;
 * - the official backend answers list-devices and does not try to load a local ASR model.
 *
 * Run with: node --test packages/voice/tests/voice-mod.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createInterface } from 'node:readline'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = join(here, '..')
const childPath = join(pkg, 'lib', 'child.js')
const fakeCapture = join(here, 'fixtures', 'fake-capture.mjs')

function launch(env) {
  const child = spawn(process.execPath, [childPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
  })
  const messages = []
  const stderr = []
  createInterface({ input: child.stdout }).on('line', (line) => {
    try { messages.push(JSON.parse(line)) } catch {}
  })
  createInterface({ input: child.stderr }).on('line', (line) => stderr.push(line))
  const send = (m) => child.stdin.write(`${JSON.stringify(m)}\n`)
  return { child, messages, stderr, send }
}

async function until(check, detail, timeout = 8000) {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error(`timed out: ${detail()}`)
    await new Promise((r) => setTimeout(r, 20))
  }
}

// A real Silero VAD model is required: sherpa-onnx's native VAD loader crashes the
// process on a corrupt/placeholder ONNX file. The official model dir already holds
// the verified file on this machine; the local SenseVoice weights are intentionally
// absent because the official backend must not load them.
const realVad = join(homedir(), '.dsh', 'speech-to-text', 'sensevoice', 'models', 'silero', 'silero_vad.onnx')
const hasVad = existsSync(realVad)
function fakeTree(dir) {
  return { asrModel: join(dir, 'missing-model.onnx'), asrTokens: join(dir, 'missing-tokens.txt'), asrVad: realVad }
}

const settings = {
  voiceEnabled: true,
  wakeEnabled: false,
  wakeWords: [],
  wakeThreshold: 0.25,
  wakeScore: 1,
  wakeChunk: 8,
  wakeCooldownMs: 1500,
  wakeReply: '',
  commandEnabled: true,
  asrBackend: 'local',
  inputDeviceId: '',
  interjectKeyword: '大肥鱼',
  dismissPhrases: ['退下吧'],
  dismissReply: '',
  ttsEnabled: false,
  ttsBackend: 'local',
  qwenApiKey: '',
  qwenVoice: 'Cherry',
  qwenSpeed: 1.4,
  questionPrompt: '',
  ttsSpeed: 1.5,
  ttsVolume: 1,
  idleMs: 30000,
}

function loggedArgs(log) {
  return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

test('native capture receives --device and reopens when the selected microphone changes', { skip: !hasVad }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orb-voice-mod-'))
  const log = join(dir, 'argv.log')
  const paths = fakeTree(dir)
  const session = launch({ DSH_ORB_CAPTURE_BIN: fakeCapture, DSH_ORB_CAPTURE_ARGS_LOG: log })
  try {
    const devA = 'wasapi:{0.0.1.00000000}.{aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa}'
    const devB = 'wasapi:{0.0.1.00000000}.{bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb}'
    session.send({ type: 'configure', settings: { ...settings, asrBackend: 'official', inputDeviceId: devA }, paths })
    session.send({ type: 'listen', mode: 'command', seedMs: 0, device: true })
    await until(() => existsSync(log) && loggedArgs(log).length === 1 && session.messages.some((m) => m.type === 'mic' && m.open === true), () => session.stderr.join('\n'))
    assert.deepEqual(loggedArgs(log).at(-1), ['--device', devA], 'first capture gets the configured device id')
    session.send({ type: 'configure', settings: { ...settings, asrBackend: 'official', inputDeviceId: devB }, paths })
    await until(() => loggedArgs(log).length === 2, () => 'capture not reopened')
    assert.deepEqual(loggedArgs(log).at(-1), ['--device', devB], 'reopened capture gets the new device id')
    session.send({ type: 'configure', settings: { ...settings, asrBackend: 'official', inputDeviceId: '' }, paths })
    await until(() => loggedArgs(log).length === 3, () => 'capture not reopened for default')
    assert.deepEqual(loggedArgs(log).at(-1), [], 'empty id keeps the default endpoint')
  } finally {
    session.child.kill()
  }
})

test('official backend lists devices and does not need the local SenseVoice weights', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orb-voice-mod-'))
  const paths = { asrModel: join(dir, 'missing-model.onnx'), asrTokens: join(dir, 'missing-tokens.txt'), asrVad: join(dir, 'missing-vad.onnx') }
  const session = launch({ DSH_ORB_CAPTURE_BIN: fakeCapture })
  try {
    session.send({ type: 'configure', settings: { ...settings, asrBackend: 'official' }, paths })
    session.send({ type: 'list-devices', requestId: 7 })
    await until(() => session.messages.some((m) => m.type === 'input-devices' && m.requestId === 7), () => session.stderr.join('\n'))
    const answer = session.messages.find((m) => m.type === 'input-devices' && m.requestId === 7)
    assert.ok(Array.isArray(answer.devices) && answer.devices.length > 0, 'device list has entries')
    assert.ok(answer.devices.every((d) => typeof d.id === 'string' && typeof d.name === 'string'))
  } finally {
    session.child.kill()
  }
})
