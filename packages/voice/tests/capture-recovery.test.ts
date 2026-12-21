import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { CPAL_RETRY_MS, CpalCapture, captureRetryDelayMs } from '../src/capture.ts'
import { Engine } from '../src/child.ts'
import { DEFAULT_VOICE_SETTINGS } from '../src/settings.ts'

const fakeCapturePath = join(import.meta.dirname, 'fixtures', 'fake-capture.mjs')
const root = mkdtempSync(join(tmpdir(), 'orb-capture-recovery-'))
const kws = join(root, 'kws')
const paths = { kws, asrVad: join(root, 'silero_vad.onnx') }

// The fake native modules never read these files. Engine only checks that the model
// paths exist and tokenizes the wake phrase from tokens.txt / en.phone before it asks
// sherpa to build a KeywordSpotter.
mkdirSync(kws)
writeFileSync(join(kws, 'tokens.txt'), 'HH 0\nAH0 1\nL 2\nOW1 3\n')
writeFileSync(join(kws, 'en.phone'), 'HELLO HH AH0 L OW1\n')
writeFileSync(join(kws, 'encoder-epoch-13-avg-2-chunk-8-left-64.int8.onnx'), '')
writeFileSync(join(kws, 'decoder-epoch-13-avg-2-chunk-8-left-64.onnx'), '')
writeFileSync(join(kws, 'joiner-epoch-13-avg-2-chunk-8-left-64.int8.onnx'), '')
writeFileSync(paths.asrVad, '')
after(() => { rmSync(root, { recursive: true, force: true }) })

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, detail: () => string, timeout = 3000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error(`timed out: ${detail()}`)
    await sleep(15)
  }
}

function cpalError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

interface FakeStream {
  readonly attempt: number
  playCount: number
  closeCount: number
  closed: boolean
  play(): void
  close(): void
  emitError(error: unknown): void
  emitData(samples: Float32Array): void
}

function fakeCpal(options: { onPlay?: (stream: FakeStream) => void } = {}) {
  const streams: FakeStream[] = []
  const device: any = {
    id: () => 'fake-device',
    description: () => ({ name: () => 'Fake microphone' }),
    supportedInputConfigs: () => [{
      sampleFormat: () => 'f32',
      channels: () => 1,
      containsRate: (rate: number) => rate === 16000,
    }],
    defaultInputConfig: () => ({ config: () => ({ channels: 1, sampleRate: 16000 }) }),
    buildInputStream: (_config: unknown, _format: unknown, data: (samples: Float32Array) => void, error: (error: unknown) => void) => {
      const stream: FakeStream = {
        attempt: streams.length,
        playCount: 0,
        closeCount: 0,
        closed: false,
        play() {
          this.playCount += 1
          if (this.closed) throw cpalError('STREAM_CLOSED', 'Stream is closed')
          options.onPlay?.(this)
        },
        close() {
          if (this.closed) return
          this.closed = true
          this.closeCount += 1
        },
        emitError(err: unknown) { error(err) },
        emitData(samples: Float32Array) { data(samples) },
      }
      streams.push(stream)
      return stream
    },
  }
  const host: any = {
    defaultInputDevice: () => device,
    inputDevices: () => [device],
    deviceById: (id: string) => (id === 'fake-device' ? device : undefined),
  }
  const cpal: any = {
    SampleFormat: { F32: 'f32' },
    BufferSize: { Default: 'default' },
    StreamConfig: class { constructor(readonly config: unknown) {} },
    defaultHost: () => host,
  }
  return { cpal, device, host, streams }
}

function fakeSherpa() {
  const spotterConfigs: any[] = []
  const sherpa: any = {
    KeywordSpotter: class {
      constructor(config: any) { spotterConfigs.push(config) }
      createStream() {
        return {
          acceptWaveform() {},
          reset() {},
        }
      }
      reset() {}
      isReady() { return false }
      decode() {}
      getResult() { return {} }
    },
    Vad: class {
      acceptWaveform() {}
      isDetected() { return false }
      isEmpty() { return true }
      front() { return { start: 0, samples: new Float32Array(0) } }
      pop() {}
      flush() {}
    },
    LinearResampler: class { resample(samples: Float32Array) { return samples } },
  }
  return { sherpa, spotterConfigs }
}

function settingsWith(patch: Partial<typeof DEFAULT_VOICE_SETTINGS> = {}): typeof DEFAULT_VOICE_SETTINGS {
  return {
    ...DEFAULT_VOICE_SETTINGS,
    voiceEnabled: true,
    wakeEnabled: true,
    wakeWords: ['HELLO'],
    commandEnabled: true,
    asrBackend: 'official',
    ttsEnabled: false,
    inputDeviceId: '',
    ...patch,
  }
}

class TestEngine extends Engine {
  readonly sent: Record<string, any>[] = []

  constructor(native: any) { super(native) }

  protected emit(message: unknown): void { this.sent.push(message as Record<string, any>) }

  micStates(): unknown[] {
    return this.sent.filter((message) => message.type === 'mic').map((message) => message.open)
  }
}

async function withEnv<T>(patch: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {}
  for (const key of Object.keys(patch)) {
    saved[key] = process.env[key]
    if (patch[key] === undefined) delete process.env[key]
    else process.env[key] = patch[key]
  }
  try {
    return await run()
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

function startCapture(fake = fakeCpal()) {
  const source = new CpalCapture({ cpal: fake.cpal, sherpa: fakeSherpa().sherpa }, '')
  const ready: { aec: boolean, device?: string }[] = []
  const failures: { reason: string, detail: string }[] = []
  const pcm: Float32Array[] = []
  source.start({
    onPcm: (samples) => pcm.push(samples),
    onReady: (info) => ready.push(info),
    onFailure: (reason, detail) => failures.push({ reason, detail }),
  })
  return { source, ready, failures, pcm, streams: fake.streams }
}

describe('node-cpal capture errors', () => {
  it('replays the stream after XRUN and ignores callbacks once closed', () => {
    const capture = startCapture()
    const stream = capture.streams[0]!
    assert.deepEqual(capture.ready, [{ aec: false, device: 'Fake microphone' }])
    assert.equal(stream.playCount, 1)

    stream.emitError(cpalError('XRUN', 'A buffer underrun or overrun occurred.'))
    assert.deepEqual(capture.failures, [])
    assert.equal(stream.playCount, 2)
    assert.equal(stream.closed, false)

    stream.emitData(new Float32Array([0.5, 0.25]))
    assert.equal(capture.pcm.length, 1)
    assert.deepEqual([...capture.pcm[0]!], [0.5, 0.25])

    capture.source.close()
    assert.equal(stream.closed, true)
    stream.emitError(cpalError('XRUN', 'A buffer underrun or overrun occurred.'))
    stream.emitError(cpalError('DEVICE_NOT_AVAILABLE', 'The input device is gone.'))
    stream.emitData(new Float32Array([0.1]))
    assert.equal(stream.playCount, 2, 'a closed stream is never replayed')
    assert.deepEqual(capture.failures, [], 'late callbacks from a closed capture are ignored')
    assert.equal(capture.pcm.length, 1, 'audio after close is not delivered')
  })

  it('reports a non-XRUN error once and closes the stream', () => {
    const capture = startCapture()
    const stream = capture.streams[0]!
    stream.emitError(cpalError('DEVICE_NOT_AVAILABLE', 'The input device is no longer available.'))
    assert.deepEqual(capture.failures, [{ reason: 'failed', detail: 'The input device is no longer available.' }])
    assert.equal(stream.closed, true)
    assert.equal(stream.closeCount, 1)
    stream.emitError(cpalError('BACKEND_ERROR', 'second error'))
    assert.equal(capture.failures.length, 1)
  })

  it('reports failure when replaying XRUN throws', () => {
    const fake = fakeCpal({
      onPlay: (stream) => {
        if (stream.playCount === 2) throw cpalError('BACKEND_ERROR', 'replay rejected')
      },
    })
    const capture = startCapture(fake)
    const stream = capture.streams[0]!
    stream.emitError(cpalError('XRUN', 'A buffer underrun or overrun occurred.'))
    assert.deepEqual(capture.failures, [{ reason: 'failed', detail: 'replay rejected' }])
    assert.equal(stream.closed, true)
    assert.equal(stream.playCount, 2)
  })

  it('does not announce ready when play fails or reports an error synchronously', () => {
    const throwing = startCapture(fakeCpal({
      onPlay: (stream) => { if (stream.attempt === 0) throw cpalError('BACKEND_ERROR', 'cannot start') },
    }))
    assert.deepEqual(throwing.ready, [])
    assert.deepEqual(throwing.failures, [{ reason: 'failed', detail: 'cannot start' }])
    assert.equal(throwing.streams[0]!.closed, true)

    const callback = startCapture(fakeCpal({
      onPlay: (stream) => { stream.emitError(cpalError('DEVICE_NOT_AVAILABLE', 'device vanished')) },
    }))
    assert.deepEqual(callback.ready, [])
    assert.deepEqual(callback.failures, [{ reason: 'failed', detail: 'device vanished' }])
    assert.equal(callback.streams[0]!.closed, true)
  })

  it('reports no-device when there is no input endpoint', () => {
    const fake = fakeCpal()
    fake.host.defaultInputDevice = () => undefined
    fake.host.inputDevices = () => []
    const capture = startCapture(fake)
    assert.deepEqual(capture.ready, [])
    assert.deepEqual(capture.failures, [{ reason: 'no-device', detail: 'no input device' }])
  })

  it('backs off retries up to a fifteen second ceiling', () => {
    assert.deepEqual(CPAL_RETRY_MS, [500, 1000, 2000, 4000, 8000, 15_000])
    assert.deepEqual([-3, 0, 1, 2, 3, 4, 5, 6, 99].map(captureRetryDelayMs), [500, 500, 1000, 2000, 4000, 8000, 15_000, 15_000, 15_000])
  })

  it('reports a rerouted device so the engine can reopen on the new route', () => {
    const capture = startCapture()
    const stream = capture.streams[0]!
    stream.emitError(cpalError('DEVICE_CHANGED', 'The audio route changed. The stream was automatically rerouted to a different device.'))
    assert.deepEqual(capture.failures, [{
      reason: 'failed',
      detail: 'The audio route changed. The stream was automatically rerouted to a different device.',
    }])
    assert.equal(stream.playCount, 1)
    assert.equal(stream.closed, true)
  })

  it('maps a permission refusal to mic-denied instead of retrying it', () => {
    const capture = startCapture()
    const stream = capture.streams[0]!
    stream.emitError(cpalError('PERMISSION_DENIED', 'Permission denied. Grant the required access and retry.'))
    assert.deepEqual(capture.failures, [{ reason: 'mic-denied', detail: 'Permission denied. Grant the required access and retry.' }])
    assert.equal(stream.closed, true)
  })
})

describe('voice engine capture recovery', () => {
  it('reopens node-cpal after an error even when the host answers mic false with listen off', async () => {
    const fake = fakeCpal()
    const engine = new TestEngine({ cpal: fake.cpal, sherpa: fakeSherpa().sherpa })
    try {
      engine.configure({ type: 'configure', settings: settingsWith(), paths })
      engine.listen('wake', 0, true)
      assert.equal(fake.streams.length, 1)
      assert.deepEqual(engine.micStates(), [true])

      const first = fake.streams[0]!
      const failedAt = Date.now()
      first.emitError(cpalError('DEVICE_NOT_AVAILABLE', 'The input device is no longer available.'))
      assert.deepEqual(engine.micStates(), [true, false])
      assert.equal(first.closed, true)

      // What the real host sends in reply to `mic: false`: the listen mode becomes off,
      // but the device is still wanted. That must not bypass or cancel the scheduled retry.
      engine.listen('off', 0, true)
      assert.equal(fake.streams.length, 1, 'the retry waits for its backoff instead of reopening immediately')

      await until(
        () => fake.streams.length === 2 && engine.micStates().at(-1) === true,
        () => JSON.stringify({ streams: fake.streams.length, mic: engine.micStates() }),
      )
      assert.ok(Date.now() - failedAt >= 450, 'the first retry waits about half a second')
      const second = fake.streams[1]!
      assert.equal(second.playCount, 1)
      assert.equal(second.closed, false)

      engine.listen('wake', 0, true)
      assert.equal(fake.streams.length, 2)
      second.emitData(new Float32Array([0, 0, 0]))
      assert.equal(engine.micStates().at(-1), true)
      second.emitError(cpalError('XRUN', 'A buffer underrun or overrun occurred.'))
      assert.equal(second.playCount, 2, 'XRUN is recovered in place without replacing the capture')
      assert.equal(second.closed, false)
      assert.equal(engine.micStates().at(-1), true)
    } finally {
      engine.close()
    }
  })

  it('backs off repeated failures and recovers once a later stream stays up', async () => {
    const attempts: number[] = []
    const fake = fakeCpal({
      onPlay: (stream) => {
        attempts.push(Date.now())
        if (stream.attempt < 2) throw cpalError('BACKEND_ERROR', `attempt ${stream.attempt + 1} failed`)
      },
    })
    const engine = new TestEngine({ cpal: fake.cpal, sherpa: fakeSherpa().sherpa })
    try {
      engine.configure({ type: 'configure', settings: settingsWith(), paths })
      engine.listen('wake', 0, true)
      assert.equal(fake.streams.length, 1)
      assert.deepEqual(engine.micStates(), [false])

      await until(() => fake.streams.length === 2, () => `streams=${fake.streams.length}`)
      assert.deepEqual(engine.micStates(), [false, false])
      assert.ok(attempts[1]! - attempts[0]! >= 450, 'the first retry uses the short delay')
      await sleep(250)
      assert.equal(fake.streams.length, 2, 'the second retry waits longer than the first')

      await until(
        () => fake.streams.length === 3 && engine.micStates().at(-1) === true,
        () => JSON.stringify({ streams: fake.streams.length, mic: engine.micStates() }),
      )
      assert.ok(attempts[2]! - attempts[1]! >= 900, 'the second retry waits about one second')
      assert.deepEqual(engine.micStates(), [false, false, true])
      assert.equal(fake.streams[2]!.closed, false)
    } finally {
      engine.close()
    }
  })

  it('cancels a pending retry when the microphone is released and opens on the next request', async () => {
    const fake = fakeCpal()
    const engine = new TestEngine({ cpal: fake.cpal, sherpa: fakeSherpa().sherpa })
    try {
      engine.configure({ type: 'configure', settings: settingsWith(), paths })
      engine.listen('wake', 0, true)
      fake.streams[0]!.emitError(cpalError('BACKEND_ERROR', 'lost'))
      assert.deepEqual(engine.micStates(), [true, false])

      engine.listen('off', 0, false)
      await sleep(700)
      assert.equal(fake.streams.length, 1, 'no reopen after the device was released')

      engine.listen('wake', 0, true)
      assert.equal(fake.streams.length, 2)
      assert.deepEqual(engine.micStates(), [true, false, true])
    } finally {
      engine.close()
    }
  })

  it('waits out the backoff when listen toggles off and on during a pending retry', async () => {
    const fake = fakeCpal()
    const engine = new TestEngine({ cpal: fake.cpal, sherpa: fakeSherpa().sherpa })
    try {
      engine.configure({ type: 'configure', settings: settingsWith(), paths })
      engine.listen('wake', 0, true)
      fake.streams[0]!.emitError(cpalError('BACKEND_ERROR', 'lost'))
      assert.deepEqual(engine.micStates(), [true, false])
      engine.listen('off', 0, true)
      engine.listen('wake', 0, true)
      assert.equal(fake.streams.length, 1, 'the short listen toggle must not reset or bypass the retry delay')
      await until(
        () => fake.streams.length === 2 && engine.micStates().at(-1) === true,
        () => JSON.stringify({ streams: fake.streams.length, mic: engine.micStates() }),
      )
      assert.deepEqual(engine.micStates(), [true, false, true])
    } finally {
      engine.close()
    }
  })

  it('does not reopen node-cpal on its own after a permission refusal', async () => {
    const fake = fakeCpal()
    const engine = new TestEngine({ cpal: fake.cpal, sherpa: fakeSherpa().sherpa })
    try {
      engine.configure({ type: 'configure', settings: settingsWith(), paths })
      engine.listen('wake', 0, true)
      fake.streams[0]!.emitError(cpalError('PERMISSION_DENIED', 'Permission denied. Grant the required access and retry.'))
      assert.deepEqual(engine.micStates(), [true, false])
      engine.listen('off', 0, true)
      engine.listen('wake', 0, true)
      await sleep(800)
      assert.equal(fake.streams.length, 1, 'a denied node-cpal capture waits for the user to save settings')
      engine.configure({ type: 'configure', settings: settingsWith(), paths })
      assert.equal(fake.streams.length, 2)
      assert.deepEqual(engine.micStates(), [true, false, true])
    } finally {
      engine.close()
    }
  })

  it('retries immediately when the settings are saved again', () => {
    const fake = fakeCpal()
    const engine = new TestEngine({ cpal: fake.cpal, sherpa: fakeSherpa().sherpa })
    try {
      engine.configure({ type: 'configure', settings: settingsWith(), paths })
      engine.listen('wake', 0, true)
      fake.streams[0]!.emitError(cpalError('BACKEND_ERROR', 'lost'))
      assert.deepEqual(engine.micStates(), [true, false])
      engine.configure({ type: 'configure', settings: settingsWith(), paths })
      assert.equal(fake.streams.length, 2)
      assert.deepEqual(engine.micStates(), [true, false, true])
    } finally {
      engine.close()
    }
  })

  it('ignores late errors and audio from a stream replaced by a device switch', () => {
    const fake = fakeCpal()
    const engine = new TestEngine({ cpal: fake.cpal, sherpa: fakeSherpa().sherpa })
    try {
      engine.configure({ type: 'configure', settings: settingsWith({ inputDeviceId: 'fake-device' }), paths })
      engine.listen('wake', 0, true)
      assert.equal(fake.streams.length, 1)
      assert.deepEqual(engine.micStates(), [true])
      const old = fake.streams[0]!
      old.emitData(new Float32Array([0.25, 0.25]))
      const ring = (engine as unknown as { ring: { last(ms: number): Float32Array } }).ring
      assert.deepEqual([...ring.last(1000)], [0.25, 0.25], 'the active stream feeds audio')

      engine.configure({ type: 'configure', settings: settingsWith({ inputDeviceId: '' }), paths })
      assert.equal(old.closed, true)
      assert.equal(fake.streams.length, 2)
      assert.deepEqual(engine.micStates(), [true, true])
      assert.equal(ring.last(1000).length, 0, 'changing device clears the old audio')

      old.emitError(cpalError('DEVICE_NOT_AVAILABLE', 'late error from the old stream'))
      old.emitData(new Float32Array([0.2, 0.2]))
      assert.deepEqual(engine.micStates(), [true, true], 'the replaced stream cannot report the new capture closed')
      assert.equal(fake.streams[1]!.closed, false)
      assert.equal(ring.last(1000).length, 0, 'audio from the replaced stream is dropped')
    } finally {
      engine.close()
    }
  })

  it('does not retry a denied native microphone until the settings are saved again', async () => {
    const fake = fakeCpal()
    const logDir = mkdtempSync(join(tmpdir(), 'orb-capture-denied-'))
    const log = join(logDir, 'args.log')
    const settings = settingsWith({ wakeEnabled: false, commandEnabled: true })
    await withEnv({ DSH_ORB_CAPTURE_BIN: fakeCapturePath, FAKE_CAPTURE: 'denied', DSH_ORB_CAPTURE_ARGS_LOG: log }, async () => {
      const engine = new TestEngine({ cpal: fake.cpal, sherpa: fakeSherpa().sherpa })
      try {
        engine.configure({ type: 'configure', settings, paths })
        engine.listen('command', 0, true)
        await until(
          () => engine.micStates().length === 1 && engine.micStates()[0] === false,
          () => JSON.stringify(engine.sent),
        )
        assert.equal(fake.streams.length, 0, 'a denied native microphone must not fall back to node-cpal')
        assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1)
        await sleep(700)
        assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1, 'no automatic retry while permission is denied')

        engine.configure({ type: 'configure', settings, paths })
        await until(
          () => readFileSync(log, 'utf8').trim().split('\n').length === 2,
          () => readFileSync(log, 'utf8'),
        )
        assert.deepEqual(engine.micStates(), [false, false])
      } finally {
        engine.close()
        rmSync(logDir, { recursive: true, force: true })
      }
    })
  })

  it('reopens a native capture after a permission denial when the settings are saved again', async () => {
    const fake = fakeCpal()
    const logDir = mkdtempSync(join(tmpdir(), 'orb-capture-native-'))
    const log = join(logDir, 'args.log')
    const settings = settingsWith({ wakeEnabled: false, commandEnabled: true })
    await withEnv({ DSH_ORB_CAPTURE_BIN: fakeCapturePath, FAKE_CAPTURE: 'denied', DSH_ORB_CAPTURE_ARGS_LOG: log }, async () => {
      const engine = new TestEngine({ cpal: fake.cpal, sherpa: fakeSherpa().sherpa })
      try {
        engine.configure({ type: 'configure', settings, paths })
        engine.listen('command', 0, true)
        await until(
          () => engine.micStates().length === 1 && engine.micStates()[0] === false,
          () => JSON.stringify(engine.sent),
        )
        // The host normally sends listen off after mic:false. A denied mark must survive it.
        engine.listen('off', 0, true)
        engine.listen('command', 0, true)
        await sleep(250)
        assert.equal(readFileSync(log, 'utf8').trim().split('\n').length, 1)
        delete process.env.FAKE_CAPTURE
        engine.configure({ type: 'configure', settings, paths })
        await until(
          () => engine.micStates().at(-1) === true && readFileSync(log, 'utf8').trim().split('\n').length === 2,
          () => JSON.stringify({ mic: engine.micStates(), log: readFileSync(log, 'utf8') }),
        )
        assert.deepEqual(engine.micStates(), [false, true])
        assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)), [[], []])
      } finally {
        engine.close()
        rmSync(logDir, { recursive: true, force: true })
      }
    })
  })

  it('falls back to node-cpal when the native helper cannot start and keeps retrying cpal', async () => {
    const fake = fakeCpal()
    const settings = settingsWith({ wakeEnabled: false, commandEnabled: true })
    await withEnv({ DSH_ORB_CAPTURE_BIN: join(root, 'no-such-capture-helper.exe') }, async () => {
      const engine = new TestEngine({ cpal: fake.cpal, sherpa: fakeSherpa().sherpa })
      try {
        engine.configure({ type: 'configure', settings, paths })
        engine.listen('command', 0, true)
        await until(
          () => fake.streams.length === 1 && engine.micStates().at(-1) === true,
          () => JSON.stringify(engine.micStates()),
        )
        fake.streams[0]!.emitError(cpalError('BACKEND_ERROR', 'cpal lost'))
        assert.deepEqual(engine.micStates(), [true, false])
        await until(
          () => fake.streams.length === 2 && engine.micStates().at(-1) === true,
          () => JSON.stringify({ streams: fake.streams.length, mic: engine.micStates() }),
        )
        assert.deepEqual(engine.micStates(), [true, false, true])
      } finally {
        engine.close()
      }
    })
  })

  it('creates the wake keyword spotter with a single decode thread', () => {
    const fake = fakeCpal()
    const sherpa = fakeSherpa()
    const engine = new TestEngine({ cpal: fake.cpal, sherpa: sherpa.sherpa })
    try {
      engine.configure({ type: 'configure', settings: settingsWith(), paths })
      assert.equal(sherpa.spotterConfigs.length, 1)
      const config = sherpa.spotterConfigs[0]!
      assert.equal(config.modelConfig.numThreads, 1)
      assert.equal(config.modelConfig.provider, 'cpu')
      assert.equal(config.modelConfig.transducer.encoder, join(kws, 'encoder-epoch-13-avg-2-chunk-8-left-64.int8.onnx'))
    } finally {
      engine.close()
    }
  })
})
