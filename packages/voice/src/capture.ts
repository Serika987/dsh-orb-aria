/**
 * Microphone capture for the voice child.
 * A native helper supplies echo-cancelled PCM when it is installed. Otherwise
 * node-cpal opens the default input and the host turns listening off while
 * our own speech is playing.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const TARGET_RATE = 16000
const READY_MS = 5000
/**
 * Delay before reopening node-cpal after a failure. The first attempt is quick because
 * most failures are a transient buffer or endpoint glitch; repeated failures back off
 * up to fifteen seconds so a missing device does not become a busy retry loop.
 */
export const CPAL_RETRY_MS = [500, 1000, 2000, 4000, 8000, 15_000] as const

export function captureRetryDelayMs(failures: number): number {
  const index = Math.max(0, Math.min(Math.trunc(failures), CPAL_RETRY_MS.length - 1))
  return CPAL_RETRY_MS[index] ?? CPAL_RETRY_MS[CPAL_RETRY_MS.length - 1]
}

export type CaptureFailure = 'mic-denied' | 'no-device' | 'unavailable' | 'failed' | 'crashed'

export interface CaptureHandlers {
  onPcm(samples: Float32Array): void
  onReady(info: { aec: boolean, device?: string }): void
  onFailure(reason: CaptureFailure, detail: string): void
}

export interface CaptureSource {
  start(handlers: CaptureHandlers): void
  close(): void
}

export interface CpalNative {
  cpal: any
  sherpa: { LinearResampler: new (from: number, to: number) => { resample(samples: Float32Array): Float32Array } }
}

/** The helper named by the test env, or the prebuild next to this file. */
export function captureBinary(): string | undefined {
  const fromEnv = process.env.DSH_ORB_CAPTURE_BIN
  if (fromEnv) return fromEnv
  const name = process.platform === 'win32'
    ? 'win32-x64/dsh-orb-voice-capture.exe'
    : 'darwin-universal/dsh-orb-voice-capture'
  for (const url of [new URL(`./prebuilds/${name}`, import.meta.url), new URL(`../prebuilds/${name}`, import.meta.url)]) {
    const path = fileURLToPath(url)
    if (existsSync(path)) return path
  }
  return undefined
}

export class NativeCapture implements CaptureSource {
  private child: ChildProcessWithoutNullStreams | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private settled = false
  private reportedError = false

  constructor(private readonly binary: string, private readonly deviceId = '') {}

  start(handlers: CaptureHandlers): void {
    const script = /\.(?:mjs|cjs|js)$/.test(this.binary)
    // The native helper reads `--device <id>` from argv. An empty id keeps its old
    // behaviour: the system default capture endpoint. Test scripts (fake-capture)
    // ignore argv.
    const deviceArgs = this.deviceId ? ['--device', this.deviceId] : []
    const args = script ? [this.binary, ...deviceArgs] : deviceArgs
    const child = spawn(script ? process.execPath : this.binary, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    this.timer = setTimeout(() => {
      this.fail(handlers, 'unavailable', 'capture ready timed out')
      child.kill()
    }, READY_MS)
    let pending = Buffer.alloc(0)
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.settled) return
      pending = Buffer.concat([pending, chunk])
      const usable = pending.length - (pending.length % 4)
      if (usable < 4) return
      const slice = Buffer.from(pending.subarray(0, usable))
      pending = Buffer.from(pending.subarray(usable))
      const samples = new Float32Array(slice.buffer, slice.byteOffset, usable / 4)
      handlers.onPcm(new Float32Array(samples))
    })
    const lines = createInterface({ input: child.stderr })
    lines.on('line', (line) => {
      let message: { event?: string, aec?: unknown, code?: unknown, message?: unknown, input?: unknown }
      try {
        message = JSON.parse(line) as typeof message
      } catch {
        process.stderr.write(`${line}\n`)
        return
      }
      if (message.event === 'ready') {
        if (this.settled) return
        if (this.timer) clearTimeout(this.timer)
        this.timer = undefined
        handlers.onReady({ aec: message.aec === true, ...(typeof message.input === 'string' ? { device: message.input } : {}) })
        return
      }
      if (message.event === 'error') {
        const code = message.code
        const reason: CaptureFailure = code === 'mic-denied' || code === 'no-device' || code === 'unavailable' || code === 'failed'
          ? code
          : 'failed'
        this.reportedError = true
        this.fail(handlers, reason, typeof message.message === 'string' ? message.message : reason)
      }
    })
    child.on('error', (error) => {
      this.fail(handlers, 'failed', error.message)
    })
    // Wait for `close`, which is emitted after stderr has been drained. `exit` can fire
    // before the helper's final `{"event":"error"}` line is read, which used to turn a
    // clear `mic-denied` into a generic crash and bypass the permission handling.
    child.on('close', () => {
      if (this.settled || this.reportedError) return
      this.fail(handlers, 'crashed', 'capture exited before ready')
    })
  }

  close(): void {
    this.settled = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    const child = this.child
    this.child = undefined
    if (!child) return
    child.stdin.end()
  }

  private fail(handlers: CaptureHandlers, reason: CaptureFailure, detail: string): void {
    if (this.settled) return
    this.settled = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    handlers.onFailure(reason, detail)
  }
}

/** The previous node-cpal input. It does not cancel echo. */
export class CpalCapture implements CaptureSource {
  private stream: { close(): void, play(): void } | undefined
  private closed = false

  constructor(private readonly native: CpalNative, private readonly deviceId = '') {}

  start(handlers: CaptureHandlers): void {
    try {
      const { cpal, sherpa } = this.native
      const host = cpal.defaultHost()
      // A configured device id is matched against the host's own device list (CPAL ids
      // look like `wasapi:{0.0.1.00000000}.{guid}`). If it is gone, fall back to the
      // default input rather than leaving the user without a microphone.
      let device: any
      if (this.deviceId) {
        try { device = host.deviceById?.(this.deviceId) ?? undefined } catch { device = undefined }
        if (!device) {
          for (const candidate of host.inputDevices()) {
            let id = ''
            try { id = String(candidate.id()) } catch { /* unreadable id is not a match */ }
            if (id === this.deviceId) { device = candidate; break }
          }
        }
      }
      if (!device) device = host.defaultInputDevice()
      if (!device) {
        handlers.onFailure('no-device', 'no input device')
        return
      }
      let deviceName: string | undefined
      try { deviceName = String(device.description().name()) } catch { deviceName = undefined }
      const capture = pickCapture(cpal, device)
      const resampler = capture.needsResample ? new sherpa.LinearResampler(capture.rate, TARGET_RATE) : undefined
      const stream = device.buildInputStream(
        capture.config,
        cpal.SampleFormat.F32,
        (data: Float32Array) => {
          if (this.closed) return
          let mono = toMono(data, capture.channels)
          if (resampler) mono = resampler.resample(mono)
          handlers.onPcm(mono)
        },
        (error: unknown) => {
          if (this.closed) return
          const message = error instanceof Error ? error.message : String(error)
          if (errorCode(error) === 'XRUN' || message.includes('underrun') || message.includes('overrun')) {
            // An XRUN is a dropped buffer, not a dead endpoint. The callback keeps
            // delivering after it, and replaying a stream that was closed in the
            // meantime would act on a capture this instance no longer owns.
            try {
              this.stream?.play()
            } catch (playError) {
              this.fail(handlers, 'failed', errorMessage(playError))
            }
            return
          }
          this.fail(handlers, errorCode(error) === 'PERMISSION_DENIED' ? 'mic-denied' : 'failed', message)
        },
      )
      // A synchronous error callback during buildInputStream has already reported
      // the failure and closed this instance; do not start or announce that stream.
      if (this.closed) {
        try { stream.close() } catch { /* already closed by the failing callback */ }
        return
      }
      this.stream = stream
      stream.play()
      if (this.closed) {
        try { stream.close() } catch { /* already closed by the failing callback */ }
        return
      }
      handlers.onReady({ aec: false, ...(deviceName ? { device: deviceName } : {}) })
    } catch (error) {
      this.fail(handlers, errorCode(error) === 'PERMISSION_DENIED' ? 'mic-denied' : 'failed', errorMessage(error))
    }
  }

  private fail(handlers: CaptureHandlers, reason: CaptureFailure, message: string): void {
    if (this.closed) return
    this.closed = true
    const stream = this.stream
    this.stream = undefined
    try { stream?.close() } catch { /* the device may already be gone */ }
    handlers.onFailure(reason, message)
  }

  close(): void {
    this.closed = true
    const stream = this.stream
    this.stream = undefined
    try { stream?.close() } catch { /* the device may already be gone */ }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorCode(error: unknown): string | undefined {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  return typeof code === 'string' ? code : undefined
}

function toMono(data: Float32Array, channels: number): Float32Array {
  if (channels <= 1) return data
  const frames = Math.floor(data.length / channels)
  const out = new Float32Array(frames)
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0
    for (let channel = 0; channel < channels; channel += 1) sum += data[frame * channels + channel] ?? 0
    out[frame] = sum / channels
  }
  return out
}

function pickCapture(cpal: any, device: any): { config: unknown, channels: number, rate: number, needsResample: boolean } {
  const ranges = [...device.supportedInputConfigs()]
  const f32 = ranges.filter((range: any) => range.sampleFormat() === cpal.SampleFormat.F32)
  const exact = f32.find((range: any) => range.channels() === 1 && range.containsRate(TARGET_RATE))
    ?? f32.find((range: any) => range.containsRate(TARGET_RATE))
  if (exact) {
    return {
      config: new cpal.StreamConfig({ channels: exact.channels(), sampleRate: TARGET_RATE, bufferSize: cpal.BufferSize.Default }),
      channels: exact.channels(),
      rate: TARGET_RATE,
      needsResample: false,
    }
  }
  const fallback = device.defaultInputConfig()
  const config = fallback.config()
  return { config, channels: config.channels, rate: config.sampleRate, needsResample: config.sampleRate !== TARGET_RATE }
}
