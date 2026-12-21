/**
 * Voice child process.
 * One microphone is shared by wake and command; it is released when neither column
 * can run. SenseVoice decode runs on a worker thread. This thread resamples, mixes,
 * and runs VAD.
 */

import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { Worker } from 'node:worker_threads'
import { appendFileSync, existsSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { contextFromFiles, keywordLines, tokenizeKeyword } from './keywords.ts'
import { LevelMeter } from './level.ts'
import { needsMicrophone, transcribing, wantsNativeCapture, type ListenMode } from './listen.ts'
import { isEcho, type SpokenLine } from './echo.ts'
import { speakQwen as startQwenSpeech, type QwenSpeech } from './qwen-tts.ts'
import { speakMimo as startMimoSpeech, type MimoSpeech } from './mimo-tts.ts'
import { speakCustom as startCustomSpeech, type CustomSpeech, type CustomAudioFormat } from './custom-tts.ts'
import { DEFAULT_MIMO_VOICE } from './mimo.ts'
import { decodePcm16Base64 } from './mimo-tts.ts'
import { DEFAULT_QWEN_SPEED, DEFAULT_QWEN_VOICE } from './qwen.ts'
import { isRecoverableSpeakerError } from './speaker.ts'
import { DEFAULT_TTS_VOLUME, scaledSample } from './volume.ts'
import { captureBinary, captureRetryDelayMs, CpalCapture, NativeCapture, type CaptureSource } from './capture.ts'
import { type AsrBackend, type VoiceSettings } from './settings.ts'

const require = createRequire(import.meta.url)
const TARGET_RATE = 16000
const RING_SAMPLES = TARGET_RATE / 2

/** Label of the interject keyword inside the spotter's keyword list. */
const INTERJECT_LABEL = 'interject'

const VOICE_DEBUG_MARKER = join(tmpdir(), 'dsh-orb-voice-debug.on')
const VOICE_DEBUG_LOG = join(tmpdir(), 'dsh-orb-voice-debug.log')

/** Opt-in tracing shared with the host; inert unless the marker file exists. */
function debug(message: string): void {
  if (!existsSync(VOICE_DEBUG_MARKER)) return
  try {
    appendFileSync(VOICE_DEBUG_LOG, `${new Date().toISOString()} child ${message}\n`)
  } catch {
    // Diagnostics must never take speech down.
  }
}

interface ConfigureMessage {
  readonly type: 'configure'
  readonly settings?: VoiceSettings
  readonly paths?: {
    readonly kws?: string
    readonly asrModel?: string
    readonly asrTokens?: string
    readonly asrVad?: string
    readonly tts?: string
  }
}

const emit = (message: unknown) => {
  // A pipe buffers process.stdout, so the host would not see a wake or a
  // playback edge until the buffer filled. The protocol is one line at a time.
  // Segments sent to the official recognizer are much larger than a control line, so
  // write all bytes and retry on EAGAIN instead of assuming one write completes.
  const line = Buffer.from(`${JSON.stringify(message)}\n`, 'utf8')
  let offset = 0
  while (offset < line.length) {
    try {
      offset += writeSync(1, line, offset, line.length - offset)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') throw error
    }
  }
}

/** 16 kHz mono Float32 samples as little-endian PCM16, base64-encoded for the host. */
function pcm16Base64(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < samples.length; i += 1) {
    const value = Math.max(-1, Math.min(1, samples[i] ?? 0))
    view.setInt16(i * 2, Math.round(value < 0 ? value * 0x8000 : value * 0x7fff), true)
  }
  return Buffer.from(bytes.buffer).toString('base64')
}

const fail = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`dsh-orb voice: ${message}\n`)
}

class Ring {
  private readonly samples = new Float32Array(RING_SAMPLES)
  private writeAt = 0
  private filled = 0

  push(chunk: Float32Array): void {
    for (let i = 0; i < chunk.length; i += 1) {
      this.samples[this.writeAt] = chunk[i] ?? 0
      this.writeAt = (this.writeAt + 1) % RING_SAMPLES
      if (this.filled < RING_SAMPLES) this.filled += 1
    }
  }

  /** The newest `ms` of audio, in order. */
  last(ms: number): Float32Array {
    const count = Math.min(this.filled, Math.round((TARGET_RATE * ms) / 1000))
    const out = new Float32Array(count)
    const start = (this.writeAt - count + RING_SAMPLES) % RING_SAMPLES
    for (let i = 0; i < count; i += 1) out[i] = this.samples[(start + i) % RING_SAMPLES] ?? 0
    return out
  }

  /** Forget pre-playback audio, so the next command does not inherit the speaker's echo. */
  clear(): void {
    this.writeAt = 0
    this.filled = 0
  }
}

class VadEar {
  private detector: { acceptWaveform(samples: Float32Array): void, isDetected(): boolean, isEmpty(): boolean, front(copy: boolean): { start: number, samples: Float32Array }, pop(): void, flush(): void }
  private readonly frameSize = 512
  private readonly padSamples: number
  private readonly minSilenceSamples: number
  private absFed = 0
  private carry = new Float32Array(0)
  private history: { abs: number, samples: Float32Array }[] = []
  private lastEnd = -Infinity
  private detected = false
  private preroll: Float32Array | undefined
  /** True while the VAD has an open phrase; the keyword spotter only arms inside one. */
  get speaking(): boolean {
    return this.detected
  }
  private readonly onSpeech: (open: boolean) => void
  private readonly onSegment: (samples: Float32Array) => void

  constructor(vad: VadEar['detector'], padSeconds: number, minSilence: number, onSpeech: (open: boolean) => void, onSegment: (samples: Float32Array) => void) {
    this.detector = vad
    this.padSamples = Math.round(padSeconds * TARGET_RATE)
    this.minSilenceSamples = Math.round(minSilence * TARGET_RATE)
    this.onSpeech = onSpeech
    this.onSegment = onSegment
  }

  /** Keep the audio from just before the switch, and attach it to the next phrase only. */
  seed(samples: Float32Array): void {
    if (samples.length === 0) return
    this.preroll = samples
  }

  push(samples: Float32Array): void {
    if (samples.length === 0) return
    this.history.push({ abs: this.absFed, samples })
    this.absFed += samples.length
    const all = this.carry.length ? concat(this.carry, samples) : samples
    let index = 0
    for (; index + this.frameSize <= all.length; index += this.frameSize) {
      this.detector.acceptWaveform(all.subarray(index, index + this.frameSize))
      this.noteDetected()
      this.drain()
    }
    this.carry = all.slice(index)
    this.trim()
  }

  private noteDetected(): void {
    const now = this.detector.isDetected()
    if (now === this.detected) return
    this.detected = now
    // Both edges matter: the host uses the close edge to unpause its idle clock even
    // when the segment was too short to produce an utterance.
    this.onSpeech(now)
  }

  /**
   * The mode left transcription while the user may still be talking. Keep the phrase
   * that is already open — it was captured while listening was on — then clear state.
   */
  flush(): void {
    if (!this.detected) {
      this.reset()
      return
    }
    this.detector.flush()
    this.drain()
    this.reset()
  }

  /** The listening mode changed away from commands. Drop state that must not leak into the next phrase. */
  reset(): void {
    const wasSpeaking = this.detected
    this.detected = false
    this.preroll = undefined
    this.carry = new Float32Array(0)
    this.history = []
    this.lastEnd = -Infinity
    // Discard a segment the old mode had already produced; it must not become an utterance
    // after the mode changed.
    while (!this.detector.isEmpty()) this.detector.pop()
    if (wasSpeaking) this.onSpeech(false)
  }

  private drain(): void {
    while (!this.detector.isEmpty()) {
      const segment = this.detector.front(false)
      const start = segment.start
      const end = start + segment.samples.length
      let speech = segment.samples
      const gap = start - this.lastEnd
      const needsPad = this.padSamples > 0 && (this.lastEnd === -Infinity || gap >= this.minSilenceSamples)
      if (this.preroll && this.preroll.length > 0) {
        speech = concat(this.preroll, speech)
        this.preroll = undefined
      } else if (needsPad) {
        const head = this.slice(Math.max(0, start - this.padSamples), start)
        if (head.length) speech = concat(head, segment.samples)
      }
      this.lastEnd = end
      this.detector.pop()
      this.onSegment(speech)
    }
  }

  private slice(from: number, to: number): Float32Array {
    const parts: Float32Array[] = []
    for (const chunk of this.history) {
      const start = Math.max(chunk.abs, from)
      const end = Math.min(chunk.abs + chunk.samples.length, to)
      if (end > start) parts.push(chunk.samples.subarray(start - chunk.abs, end - chunk.abs))
    }
    return concat(...parts)
  }

  private trim(): void {
    const keepFrom = this.absFed - (30 + 0.3 + 1) * TARGET_RATE
    while (this.history.length > 0) {
      const first = this.history[0]
      if (!first || first.abs + first.samples.length >= keepFrom) break
      this.history.shift()
    }
  }
}

function concat(...parts: Float32Array[]): Float32Array {
  let total = 0
  for (const part of parts) total += part.length
  const out = new Float32Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

interface Native {
  sherpa: any
  cpal: any
}

function loadNative(): Native | undefined {
  try {
    return { sherpa: require('sherpa-onnx-node'), cpal: require('node-cpal') }
  } catch (error) {
    fail(error)
    return undefined
  }
}

export class Engine {
  private mode: ListenMode = 'off'
  private settings: VoiceSettings | undefined
  private paths: ConfigureMessage['paths']
  private readonly ring = new Ring()
  private kws: any
  private kwsStream: any
  private kwsKey = ''
  private lastWake = 0
  /** The acoustic keyword spotter fired inside the open phrase; the ASR text need not repeat it. */
  private armedKeyword = false
  private vad: VadEar | undefined
  private worker: Worker | undefined
  private workerReady = false
  /** Which recognizer the command column currently targets. */
  private asrBackend: AsrBackend = 'local'
  private jobs: { samples: Float32Array, mode: ListenMode, from: number, to: number, keyword: boolean }[] = []
  private decoding = false
  private jobId = 0
  private readonly pending = new Map<number, { mode: ListenMode, from: number, to: number, keyword: boolean }>()
  /** The mode at the moment this utterance opened. command and interject share one segment. */
  private segmentMode: ListenMode = 'off'
  private capture: CaptureSource | undefined
  /** False until the host's first listen, so a restart during a question card does not flash the mic. */
  private hostDevice = false
  /** Which source backs the current capture. A mode change can swap it. */
  private captureKind: 'native' | 'cpal' | undefined
  /** Once native capture cannot be used, this process stays on node-cpal. */
  private useCpal = false
  /** The capture device the current native helper was opened with, so a change reopens it. */
  private captureDeviceId = ''
  /** Native capture has been ready at least once; a failure after that is retried. */
  private nativeReady = false
  private captureFailures: number[] = []
  /** node-cpal failures since its last healthy stretch, for bounded retry backoff. */
  private cpalFailures = 0
  /** When the current capture reported ready, so a healthy stream clears the cpal backoff. */
  private captureOpenedAt = 0
  /** A denied permission is not retried until the settings are saved again. */
  private captureDenied = false
  private relaunchTimer: ReturnType<typeof setTimeout> | undefined
  /** Which source the pending {@link relaunchTimer} belongs to. */
  private retryKind: 'native' | 'cpal' | undefined
  private spoken: SpokenLine[] = []
  private audioHost: any
  private ttsWorker: Worker | undefined
  private readonly ttsWait = new Map<number, (message: { samples?: ArrayBuffer, sampleRate?: number, error?: string }) => void>()
  private ttsSeq = 0
  private speakToken = 0
  /** A segment accepted by the synthesizer and not yet handed to the speaker. */
  private armed: { id: string, token: number } | undefined
  private player: { stop(): void } | undefined
  /** The cloud request for the current sentence, so a stop can close it. */
  private qwen: QwenSpeech | undefined
  /** The MiMo request for the current sentence, so a stop can cancel it. */
  private mimo: MimoSpeech | undefined
  /** The custom OpenAI-compatible request for the current sentence. */
  private custom: CustomSpeech | undefined
  /** The official textToSpeech request delegated to the host. */
  private officialSpeech: {
    requestId: number
    id: string
    token: number
    player?: StreamPlayer
    line?: { text: string, startedAt: number, endedAt: number | undefined }
    ended?: boolean
  } | undefined
  private officialSpeechSeq = 0
  /** Smoothed microphone level for the input meter. Commands only; never wake or playback. */
  private readonly meter = new LevelMeter()

  constructor(private readonly native: Native) {}

  /** Protocol line to the host. Tests subclass Engine and capture these without stdout. */
  protected emit(message: unknown): void {
    emit(message)
  }

  configure(message: ConfigureMessage): void {
    this.settings = message.settings
    this.paths = message.paths
    debug(`configure backend=${this.settings?.ttsBackend ?? 'local'} key=${this.settings?.qwenApiKey?.trim() ? 'yes' : 'no'} voice=${this.settings?.qwenVoice ?? ''} speed=${this.settings?.qwenSpeed ?? ''} volume=${this.settings?.ttsVolume ?? DEFAULT_TTS_VOLUME} tts=${this.settings?.ttsEnabled === true}`)
    // The user picked a different microphone: release the current capture and let
    // syncMic reopen the requested device (the native helper reads it at launch).
    const wantedDevice = this.settings?.inputDeviceId ?? ''
    if (wantedDevice !== this.captureDeviceId) {
      this.captureDeviceId = wantedDevice
      this.useCpal = false
      this.nativeReady = false
      this.captureFailures = []
      if (this.capture) {
        const capture = this.capture
        this.capture = undefined
        this.captureKind = undefined
        try { capture.close() } catch (error) { fail(error) }
      }
      this.ring.clear()
    }
    // Saving settings is an explicit attempt to recover: drop the old backoff and any
    // denied mark so the capture below opens now instead of waiting for its timer.
    this.clearCaptureRetry()
    this.cpalFailures = 0
    this.captureDenied = false
    this.captureOpenedAt = 0
    // Build the recognizers before the microphone callback starts. Loading them
    // on the audio thread makes CoreAudio drop the stream.
    this.ensureKws()
    this.ensureAsr()
    // Releasing the device when both listening columns are off is what clears the
    // macOS microphone indicator. It also stops paying for an open input stream.
    this.syncMic()
  }

  listen(mode: ListenMode, seedMs: number, device = true): void {
    const previous = this.mode
    this.mode = mode
    const wasTranscribing = transcribing(previous)
    const nowTranscribing = transcribing(mode)
    if (previous !== mode) debug(`listen ${previous}->${mode} device=${device}`)
    if (wasTranscribing && !nowTranscribing) {
      // Playback just ended under a collapsed ball, or listen turned off mid-sentence.
      // Keep the phrase the user already spoke instead of dropping it with the mode.
      this.vad?.flush()
      this.emit({ type: 'level', value: 0 })
    }
    if (mode === 'wake' && previous !== 'wake' && this.kws && this.kwsStream) this.kws.reset(this.kwsStream)
    // Leaving wake stops the wake phrase from being spotted again until the next raise.
    if (previous === 'wake' && mode !== 'wake' && this.kws && this.kwsStream) this.kws.reset(this.kwsStream)
    if (mode !== 'interject') this.armedKeyword = false
    if (!wasTranscribing && nowTranscribing) {
      this.meter.reset()
      if (seedMs > 0) this.vad?.seed(this.ring.last(seedMs))
    }
    this.hostDevice = device
    this.syncMic()
  }

  speak(id: string, text: string): void {
    // The host normally serializes sentences, but a new command can arrive while an old
    // player is still draining. Make the new sentence the only audio before it starts.
    this.stopSpeak()
    const token = ++this.speakToken
    debug(`speak id=${id} backend=${this.settings?.ttsBackend ?? 'local'} chars=${text.length}`)
    this.cancelQwen()
    this.cancelMimo()
    this.cancelCustom()
    this.cancelOfficialSpeech()
    const backend = this.settings?.ttsBackend ?? 'local'
    if (backend === 'qwen') {
      this.speakWithQwen(id, text, token)
      return
    }
    if (backend === 'mimo') {
      this.speakWithMimo(id, text, token)
      return
    }
    if (backend === 'custom') {
      this.speakWithCustom(id, text, token)
      return
    }
    if (backend === 'official') {
      this.speakWithOfficial(id, text, token)
      return
    }
    const speed = this.settings?.ttsSpeed ?? 1.5
    const volume = this.settings?.ttsVolume ?? DEFAULT_TTS_VOLUME
    const worker = this.ensureTts()
    if (!worker) {
      debug(`local id=${id} no-worker`)
      this.emit({ type: 'playback', id, phase: 'start' })
      this.emit({ type: 'playback', id, phase: 'end' })
      return
    }
    this.armed = { id, token }
    const job = ++this.ttsSeq
    worker.postMessage({ id: job, text, speed })
    this.ttsWait.set(job, (message) => {
      if (token !== this.speakToken) return
      if (this.armed?.token === token) this.armed = undefined
      const samples = message.samples ? new Float32Array(message.samples) : new Float32Array(0)
      const sampleRate = message.sampleRate ?? 22050
      if (message.error || samples.length === 0) {
        debug(`local id=${id} error=${String(message.error ?? 'empty')} samples=${samples.length}`)
        if (message.error) fail(new Error(message.error))
        this.emit({ type: 'playback', id, phase: 'start' })
        this.emit({ type: 'playback', id, phase: 'end' })
        return
      }
      this.emit({ type: 'playback', id, phase: 'start' })
      debug(`local id=${id} play samples=${samples.length} rate=${sampleRate}`)
      try {
        const line = { text, startedAt: Date.now(), endedAt: undefined as number | undefined }
        this.noteSpoken(line)
        this.player = playPcm(this.native.cpal, this.ensureHost(), samples, sampleRate, volume, (stopped) => {
          this.player = undefined
          line.endedAt = Date.now()
          // The command that follows must not seed the recognizer with the speaker's own tail.
          this.ring.clear()
          if (token !== this.speakToken && !stopped) return
          this.emit({ type: 'playback', id, phase: 'end', ...(stopped ? { stopped: true } : {}) })
        })
      } catch (error) {
        fail(error)
        this.ring.clear()
        this.emit({ type: 'playback', id, phase: 'end' })
      }
    })
  }

  /**
   * One queued sentence on the cloud backend. Voice and speed are read here, so a
   * settings change reaches the next sentence and never the one already speaking.
   */
  private speakWithQwen(id: string, text: string, token: number): void {
    const apiKey = this.settings?.qwenApiKey ?? ''
    debug(`qwen id=${id} key=${apiKey.trim() ? 'yes' : 'no'} chars=${text.length}`)
    if (!apiKey.trim() || !text.trim()) {
      debug(`qwen id=${id} skipped empty`)
      this.emit({ type: 'playback', id, phase: 'end' })
      return
    }
    const voice = this.settings?.qwenVoice ?? DEFAULT_QWEN_VOICE
    const speed = this.settings?.qwenSpeed ?? DEFAULT_QWEN_SPEED
    const volume = this.settings?.ttsVolume ?? DEFAULT_TTS_VOLUME
    let player: StreamPlayer | undefined
    let line: { text: string, startedAt: number, endedAt: number | undefined } | undefined
    let job: QwenSpeech | undefined
    let settled = false
    this.armed = { id, token }

    const finish = (stopped: boolean): void => {
      settled = true
      debug(`qwen id=${id} finish stopped=${stopped} player=${player !== undefined}`)
      if (player && this.player === player) this.player = undefined
      if (this.qwen === job) this.qwen = undefined
      if (line) line.endedAt = Date.now()
      this.ring.clear()
      if (token !== this.speakToken && !stopped) return
      this.emit({ type: 'playback', id, phase: 'end', ...(stopped ? { stopped: true } : {}) })
    }

    job = startQwenSpeech({
      text,
      apiKey,
      voice,
      speed,
      onAudio: (samples, sampleRate) => {
        if (token !== this.speakToken) return
        if (!player) {
          this.armed = undefined
          try {
            player = createStreamPlayer(this.native.cpal, this.ensureHost(), sampleRate, volume, (stopped) => finish(stopped))
          } catch (error) {
            fail(error)
            this.armed = undefined
            job?.cancel()
            finish(true)
            return
          }
          this.player = player
          debug(`qwen id=${id} first-audio rate=${sampleRate} first=${samples.length}`)
          const started = { text, startedAt: Date.now(), endedAt: undefined as number | undefined }
          line = started
          this.noteSpoken(started)
          this.emit({ type: 'playback', id, phase: 'start' })
        }
        player.push(samples)
      },
      onDone: () => {
        if (token !== this.speakToken) return
        debug(`qwen id=${id} done player=${player !== undefined}`)
        settled = true
        this.qwen = undefined
        if (this.armed?.id === id) this.armed = undefined
        if (player) player.end()
        else finish(false)
      },
      onRetry: (message, attempt) => {
        debug(`qwen id=${id} retry=${attempt} ${message.slice(0, 80)}`)
      },
      onError: (message) => {
        if (token !== this.speakToken) return
        debug(`qwen id=${id} error ${message.slice(0, 120)}`)
        settled = true
        this.qwen = undefined
        if (this.armed?.id === id) this.armed = undefined
        fail(new Error(message))
        if (player) player.stop()
        else finish(false)
      },
    })
    this.qwen = job
    if (settled) {
      job.cancel()
      this.qwen = undefined
    }
  }

  private cancelQwen(): void {
    const job = this.qwen
    this.qwen = undefined
    job?.cancel()
  }

  /**
   * MiMo V2.5 preset-voice streaming backend. Chunks arrive as 24 kHz PCM16LE over SSE
   * and are handed to the same StreamPlayer as Qwen; the optional style context goes in
   * the request's `user` message and is never spoken.
   */
  private speakWithMimo(id: string, text: string, token: number): void {
    const apiKey = this.settings?.mimoApiKey ?? ''
    debug(`mimo id=${id} key=${apiKey.trim() ? 'yes' : 'no'} chars=${text.length}`)
    if (!apiKey.trim() || !text.trim()) {
      debug(`mimo id=${id} skipped empty`)
      this.emit({ type: 'playback', id, phase: 'end' })
      return
    }
    const voice = this.settings?.mimoVoice ?? DEFAULT_MIMO_VOICE
    const volume = this.settings?.ttsVolume ?? DEFAULT_TTS_VOLUME
    let player: StreamPlayer | undefined
    let line: { text: string, startedAt: number, endedAt: number | undefined } | undefined
    let job: MimoSpeech | undefined
    let settled = false
    this.armed = { id, token }

    const finish = (stopped: boolean): void => {
      settled = true
      debug(`mimo id=${id} finish stopped=${stopped} player=${player !== undefined}`)
      if (player && this.player === player) this.player = undefined
      if (this.mimo === job) this.mimo = undefined
      if (line) line.endedAt = Date.now()
      this.ring.clear()
      if (token !== this.speakToken && !stopped) return
      this.emit({ type: 'playback', id, phase: 'end', ...(stopped ? { stopped: true } : {}) })
    }

    job = startMimoSpeech({
      text,
      apiKey,
      voice,
      context: this.settings?.mimoContext ?? '',
      baseUrl: this.settings?.mimoBaseUrl ?? '',
      onAudio: (samples, sampleRate) => {
        if (token !== this.speakToken) return
        if (!player) {
          this.armed = undefined
          try {
            player = createStreamPlayer(this.native.cpal, this.ensureHost(), sampleRate, volume, (stopped) => finish(stopped))
          } catch (error) {
            fail(error)
            this.armed = undefined
            job?.cancel()
            finish(true)
            return
          }
          this.player = player
          debug(`mimo id=${id} first-audio rate=${sampleRate} first=${samples.length}`)
          const started = { text, startedAt: Date.now(), endedAt: undefined as number | undefined }
          line = started
          this.noteSpoken(started)
          this.emit({ type: 'playback', id, phase: 'start' })
        }
        player.push(samples)
      },
      onDone: () => {
        if (token !== this.speakToken) return
        debug(`mimo id=${id} done player=${player !== undefined}`)
        settled = true
        this.mimo = undefined
        if (this.armed?.id === id) this.armed = undefined
        if (player) player.end()
        else finish(false)
      },
      onRetry: (message, attempt) => {
        debug(`mimo id=${id} retry=${attempt} ${message.slice(0, 80)}`)
      },
      onError: (message) => {
        if (token !== this.speakToken) return
        debug(`mimo id=${id} error ${message.slice(0, 120)}`)
        settled = true
        this.mimo = undefined
        if (this.armed?.id === id) this.armed = undefined
        fail(new Error(message))
        this.emit({ type: 'voice-error', code: 'tts-failed', message })
        if (player) player.stop()
        else finish(false)
      },
    })
    this.mimo = job
    if (settled) {
      job.cancel()
      this.mimo = undefined
    }
  }

  private cancelMimo(): void {
    const job = this.mimo
    this.mimo = undefined
    job?.cancel()
  }

  /**
   * OpenAI-compatible custom TTS endpoint. Streams raw PCM or a WAV file from the
   * endpoint's response; the player is created on the first audio chunk, so the
   * sentence starts as soon as the server sends data.
   */
  private speakWithCustom(id: string, text: string, token: number): void {
    const baseUrl = this.settings?.customTtsUrl ?? ''
    const voice = this.settings?.customTtsVoice ?? ''
    debug(`custom id=${id} url=${baseUrl.trim() ? 'yes' : 'no'} voice=${voice.trim() ? 'yes' : 'no'} chars=${text.length}`)
    if (!baseUrl.trim() || !voice.trim() || !text.trim()) {
      debug(`custom id=${id} skipped empty`)
      this.emit({ type: 'playback', id, phase: 'end' })
      return
    }
    const volume = this.settings?.ttsVolume ?? DEFAULT_TTS_VOLUME
    const format: CustomAudioFormat = this.settings?.customTtsFormat === 'pcm' ? 'pcm' : 'wav'
    let player: StreamPlayer | undefined
    let line: { text: string, startedAt: number, endedAt: number | undefined } | undefined
    let job: CustomSpeech | undefined
    let settled = false
    this.armed = { id, token }

    const finish = (stopped: boolean): void => {
      settled = true
      debug(`custom id=${id} finish stopped=${stopped} player=${player !== undefined}`)
      if (player && this.player === player) this.player = undefined
      if (this.custom === job) this.custom = undefined
      if (line) line.endedAt = Date.now()
      this.ring.clear()
      if (token !== this.speakToken && !stopped) return
      this.emit({ type: 'playback', id, phase: 'end', ...(stopped ? { stopped: true } : {}) })
    }

    job = startCustomSpeech({
      text,
      baseUrl,
      apiKey: this.settings?.customTtsApiKey ?? '',
      model: this.settings?.customTtsModel ?? '',
      voice,
      format,
      onAudio: (samples, sampleRate) => {
        if (token !== this.speakToken) return
        if (!player) {
          this.armed = undefined
          try {
            player = createStreamPlayer(this.native.cpal, this.ensureHost(), sampleRate, volume, (stopped) => finish(stopped))
          } catch (error) {
            fail(error)
            this.armed = undefined
            job?.cancel()
            finish(true)
            return
          }
          this.player = player
          debug(`custom id=${id} first-audio rate=${sampleRate} first=${samples.length}`)
          const started = { text, startedAt: Date.now(), endedAt: undefined as number | undefined }
          line = started
          this.noteSpoken(started)
          this.emit({ type: 'playback', id, phase: 'start' })
        }
        player.push(samples)
      },
      onDone: () => {
        if (token !== this.speakToken) return
        debug(`custom id=${id} done player=${player !== undefined}`)
        settled = true
        this.custom = undefined
        if (this.armed?.id === id) this.armed = undefined
        if (player) player.end()
        else finish(false)
      },
      onError: (message) => {
        if (token !== this.speakToken) return
        debug(`custom id=${id} error ${message.slice(0, 120)}`)
        settled = true
        this.custom = undefined
        if (this.armed?.id === id) this.armed = undefined
        fail(new Error(message))
        this.emit({ type: 'voice-error', code: 'tts-failed', message })
        if (player) player.stop()
        else finish(false)
      },
    })
    this.custom = job
    if (settled) {
      job.cancel()
      this.custom = undefined
    }
  }

  private cancelCustom(): void {
    const job = this.custom
    this.custom = undefined
    job?.cancel()
  }

  /**
   * Official DeepSeek Harness speech synthesis. The host owns `ctx.textToSpeech`
   * (provider selection, credentials, streaming); the child only asks for a sentence
   * to be spoken and plays the PCM16LE chunks the host sends back. One request per
   * child `speak`, identified by requestId.
   */
  private speakWithOfficial(id: string, text: string, token: number): void {
    debug(`official-tts id=${id} chars=${text.length}`)
    if (!text.trim()) {
      this.emit({ type: 'playback', id, phase: 'end' })
      return
    }
    const requestId = ++this.officialSpeechSeq
    this.armed = { id, token }
    this.officialSpeech = { requestId, id, token }
    const voice = this.settings?.officialTtsVoice ?? ''
    this.emit({ type: 'official-speak', requestId, id, text, ...(voice ? { voice } : {}) })
  }

  /** A PCM chunk streamed from the host's official synthesizer for one sentence. */
  acceptOfficialSpeech(requestId: number, kind: 'audio' | 'done' | 'error', pcm16Base64?: string, sampleRate = 24000, message = ''): void {
    const active = this.officialSpeech
    if (!active || active.requestId !== requestId || active.token !== this.speakToken) return
    const finish = (stopped: boolean): void => {
      if (active.ended) return
      active.ended = true
      if (active.player && this.player === active.player) this.player = undefined
      if (this.officialSpeech === active) this.officialSpeech = undefined
      if (active.line) active.line.endedAt = Date.now()
      this.ring.clear()
      if (this.armed?.id === active.id) this.armed = undefined
      this.emit({ type: 'playback', id: active.id, phase: 'end', ...(stopped ? { stopped: true } : {}) })
    }
    if (kind === 'error') {
      active.ended = true
      if (this.officialSpeech === active) this.officialSpeech = undefined
      if (this.armed?.id === active.id) this.armed = undefined
      fail(new Error(message || '官方语音合成失败'))
      this.emit({ type: 'voice-error', code: 'tts-failed', message: message || '官方语音合成失败' })
      const player = active.player
      if (player && this.player === player) this.player = undefined
      if (player) player.stop()
      else this.emit({ type: 'playback', id: active.id, phase: 'end' })
      return
    }
    if (kind === 'audio' && typeof pcm16Base64 === 'string') {
      let samples: Float32Array
      try {
        samples = decodePcm16Base64(pcm16Base64).samples
      } catch (error) {
        fail(error)
        return
      }
      if (samples.length === 0) return
      let player = active.player
      if (!player) {
        try {
          player = createStreamPlayer(this.native.cpal, this.ensureHost(), sampleRate, this.settings?.ttsVolume ?? DEFAULT_TTS_VOLUME, (stopped) => finish(stopped))
        } catch (error) {
          fail(error)
          return
        }
        active.player = player
        this.player = player
        const started = { text: '', startedAt: Date.now(), endedAt: undefined as number | undefined }
        active.line = started
        this.noteSpoken(started)
        this.armed = undefined
        this.emit({ type: 'playback', id: active.id, phase: 'start' })
      }
      player.push(samples)
      return
    }
    if (kind === 'done') {
      if (active.player) active.player.end()
      else finish(false)
    }
  }

  private cancelOfficialSpeech(): void {
    const job = this.officialSpeech
    this.officialSpeech = undefined
    if (job) this.emit({ type: 'official-speech-cancel', requestId: job.requestId })
  }

  stopSpeak(): void {
    debug(`stop-speak armed=${this.armed?.id ?? 'none'} player=${this.player !== undefined}`)
    this.speakToken += 1
    this.cancelQwen()
    this.cancelMimo()
    this.cancelCustom()
    this.cancelOfficialSpeech()
    const armed = this.armed
    this.armed = undefined
    const player = this.player
    this.player = undefined
    this.ring.clear()
    if (player) player.stop()
    else if (armed) this.emit({ type: 'playback', id: armed.id, phase: 'end', stopped: true })
  }

  /** Keep the input device only while the host asked for it and a listening column can run. */
  private micWanted(): boolean {
    if (!this.hostDevice) return false
    const settings = this.settings
    const paths = this.paths
    if (!settings || !paths) return false
    const kws = paths.kws ? kwsFiles(paths.kws, settings.wakeChunk) : undefined
    const wakeModel = kws !== undefined && existsSync(kws.tokens)
    const localModel = Boolean(
      paths.asrModel && paths.asrTokens && paths.asrVad
      && existsSync(paths.asrModel) && existsSync(paths.asrTokens) && existsSync(paths.asrVad),
    )
    // The official recognizer only needs VAD locally to cut phrases; its provider owns
    // the model or the cloud call. Without a VAD there is nothing to send.
    const vadModel = Boolean(paths.asrVad && existsSync(paths.asrVad))
    const official = settings.asrBackend === 'official'
    const asrModel = official ? vadModel : localModel
    return needsMicrophone({
      wakeEnabled: settings.wakeEnabled,
      wakeWords: settings.wakeWords,
      wakeModel,
      commandEnabled: settings.commandEnabled,
      asrModel,
    })
  }

  private syncMic(): void {
    if (!this.micWanted()) {
      this.stopMic()
      return
    }
    // A denied microphone stays closed; only a new configure() clears this mark.
    if (this.captureDenied) return
    const kind = this.wantsNative() ? 'native' : 'cpal'
    if (this.capture !== undefined && this.captureKind === kind) return
    // A retry is already waiting for this source. Do not let the host's automatic
    // `listen off` reply to `mic: false` reopen it immediately and bypass the backoff.
    if (this.capture === undefined && this.relaunchTimer !== undefined && this.retryKind === kind) return
    this.switchMic(kind)
  }

  /**
   * Native VPIO only while transcription is on. `command` is only reachable while the panel
   * is pinned, and `interject` only while a running turn or a held closing line keeps it
   * open; `wake` is the collapsed state. VPIO ducks the whole system output, so keeping it
   * off in `wake` is what leaves the user's music and games alone.
   */
  private wantsNative(): boolean {
    return wantsNativeCapture(this.mode, this.useCpal, captureBinary() !== undefined)
  }

  /**
   * Swap the capture source without clearing the ring: the 300 ms before a wake→command
   * switch seeds the first phrase after the native unit starts.
   */
  private switchMic(kind: 'native' | 'cpal'): void {
    this.clearCaptureRetry()
    const capture = this.capture
    this.capture = undefined
    this.captureKind = undefined
    this.captureOpenedAt = 0
    this.cpalFailures = 0
    try { capture?.close() } catch (error) { fail(error) }
    if (this.micWanted()) this.startMic(kind)
  }

  private stopMic(): void {
    this.clearCaptureRetry()
    const capture = this.capture
    this.capture = undefined
    this.captureKind = undefined
    this.captureOpenedAt = 0
    this.cpalFailures = 0
    this.ring.clear()
    try { capture?.close() } catch (error) { fail(error) }
  }

  private clearCaptureRetry(): void {
    if (this.relaunchTimer) clearTimeout(this.relaunchTimer)
    this.relaunchTimer = undefined
    this.retryKind = undefined
  }

  private scheduleCaptureRetry(kind: 'native' | 'cpal', delay: number): void {
    this.clearCaptureRetry()
    this.retryKind = kind
    this.relaunchTimer = setTimeout(() => {
      this.relaunchTimer = undefined
      this.retryKind = undefined
      if (!this.micWanted() || this.captureDenied) return
      this.startMic(this.wantsNative() ? 'native' : 'cpal')
    }, delay)
  }

  startMic(kind: 'native' | 'cpal' = 'cpal'): void {
    if (this.capture) return
    if (kind === 'native' && !this.useCpal) {
      const binary = captureBinary()
      if (binary !== undefined) {
        this.openNative(binary)
        return
      }
      this.useCpal = true
      debug('capture helper missing; node-cpal has no echo cancellation')
    }
    this.openCpal()
  }

  private openNative(binary: string): void {
    const source = new NativeCapture(binary, this.captureDeviceId)
    this.capture = source
    this.captureKind = 'native'
    this.captureOpenedAt = 0
    source.start({
      onPcm: (samples) => { if (this.capture === source) this.onAudio(samples) },
      onReady: ({ aec, device }) => {
        if (this.capture !== source) return
        this.nativeReady = true
        this.captureOpenedAt = Date.now()
        debug(`mic open source=native aec=${aec} device=${device ?? 'default'}`)
        this.emit({ type: 'mic', open: true, aec, ...(device ? { device } : {}) })
      },
      onFailure: (reason, detail) => { if (this.capture === source) this.onCaptureFailure(reason, detail) },
    })
  }

  private openCpal(): void {
    const source = new CpalCapture(this.native, this.captureDeviceId)
    this.capture = source
    this.captureKind = 'cpal'
    this.captureOpenedAt = 0
    source.start({
      onPcm: (samples) => { if (this.capture === source) this.onAudio(samples) },
      onReady: ({ aec, device }) => {
        if (this.capture !== source) return
        this.captureOpenedAt = Date.now()
        debug(`mic open source=cpal aec=${aec} device=${device ?? 'default'}`)
        this.emit({ type: 'mic', open: true, aec, ...(device ? { device } : {}) })
      },
      onFailure: (reason, detail) => { if (this.capture === source) this.onCaptureFailure(reason, detail) },
    })
  }

  private onCaptureFailure(reason: 'mic-denied' | 'no-device' | 'unavailable' | 'failed' | 'crashed', detail: string): void {
    const capture = this.capture
    const kind = this.captureKind
    this.capture = undefined
    this.captureKind = undefined
    this.captureOpenedAt = 0
    try { capture?.close() } catch { /* already closing */ }
    if (reason === 'mic-denied') {
      this.captureDenied = true
      this.emit({ type: 'mic', open: false })
      return
    }
    if (kind !== 'native') {
      // node-cpal also backs normal wake listening and every mode once native capture
      // is unavailable. A transient buffer or endpoint error must not silence the rest
      // of the session: report the closed mic, then reopen with a bounded backoff.
      this.cpalFailures = Math.min(this.cpalFailures + 1, 1000)
      this.emit({ type: 'mic', open: false })
      if (!this.micWanted()) return
      const delay = captureRetryDelayMs(this.cpalFailures - 1)
      debug(`mic retry source=cpal delay=${delay}ms failures=${this.cpalFailures} reason=${reason} detail=${detail.slice(0, 120)}`)
      this.scheduleCaptureRetry('cpal', delay)
      return
    }
    const now = Date.now()
    this.captureFailures = this.captureFailures.filter((at) => now - at < 60_000)
    this.captureFailures.push(now)
    if (!this.nativeReady || this.captureFailures.length >= 3) {
      this.useCpal = true
      this.nativeReady = false
      fail(new Error(`capture fallback: ${reason} ${detail}`))
      if (this.micWanted()) this.startMic('cpal')
      return
    }
    this.scheduleCaptureRetry('native', 1000)
  }

  close(): void {
    this.stopSpeak()
    this.stopMic()
    this.stopAsr()
    void this.ttsWorker?.terminate()
  }

  private ensureHost(): any {
    this.audioHost ??= this.native.cpal.defaultHost()
    return this.audioHost
  }

  /** Active capture endpoints for the settings page (same ids the capture uses). */
  listInputDevices(): { id: string, name: string, isDefault: boolean }[] {
    const devices: { id: string, name: string, isDefault: boolean }[] = []
    try {
      const host = this.ensureHost()
      let defaultId = ''
      try { defaultId = String(host.defaultInputDevice()?.id() ?? '') } catch { defaultId = '' }
      const seen = new Set<string>()
      for (const device of host.inputDevices()) {
        let id = ''
        let name = ''
        try { id = String(device.id()) } catch { continue }
        if (!id || seen.has(id)) continue
        seen.add(id)
        try { name = String(device.description().name()) } catch { name = id }
        devices.push({ id, name, isDefault: id === defaultId })
      }
      devices.sort((a, b) => Number(b.isDefault) - Number(a.isDefault))
    } catch (error) {
      fail(error)
    }
    return devices
  }

  private ensureTts(): Worker | undefined {
    if (this.ttsWorker) return this.ttsWorker
    const root = this.paths?.tts
    if (!root) return undefined
    const beside = new URL('./tts-worker.js', import.meta.url)
    const source = new URL('./tts-worker.ts', import.meta.url)
    const url = existsSync(fileURLToPath(beside)) ? beside : source
    let worker: Worker
    try {
      worker = new Worker(url, { workerData: { tts: root } })
    } catch (error) {
      fail(error)
      return undefined
    }
    worker.on('message', (message: { id?: number, samples?: ArrayBuffer, sampleRate?: number, error?: string }) => {
      if (typeof message.id !== 'number') return
      const done = this.ttsWait.get(message.id)
      this.ttsWait.delete(message.id)
      done?.(message)
    })
    worker.on('error', (error) => {
      fail(error)
      for (const done of this.ttsWait.values()) done({ error: error.message })
      this.ttsWait.clear()
      this.ttsWorker = undefined
    })
    this.ttsWorker = worker
    return worker
  }

  /** 16 kHz mono PCM from the capture source. */
  private onAudio(samples: Float32Array): void {
    // A stream that has delivered audio for a few seconds is healthy again; the next
    // unrelated failure starts from the short retry delay instead of the old backoff.
    if (this.captureKind === 'cpal' && this.cpalFailures > 0 && this.captureOpenedAt > 0 && Date.now() - this.captureOpenedAt >= 5000) {
      this.cpalFailures = 0
    }
    this.ring.push(samples)
    if (this.mode === 'wake') {
      this.feedKeywords(samples)
      return
    }
    if (!transcribing(this.mode)) return
    const level = this.meter.push(samples, Date.now())
    if (level !== undefined) this.emit({ type: 'level', value: level })
    this.vad?.push(samples)
    // The ASR text of a short name is unreliable («下培鱼» for «大肥鱼»), so an
    // acoustic hit inside the open phrase is what makes an interjection stick.
    this.feedKeywords(samples)
  }

  private feedKeywords(samples: Float32Array): void {
    const spotter = this.kws
    const stream = this.kwsStream
    if (!spotter || !stream) return
    stream.acceptWaveform({ sampleRate: TARGET_RATE, samples })
    while (spotter.isReady(stream)) {
      spotter.decode(stream)
      const result = spotter.getResult(stream)
      if (!result?.keyword) continue
      spotter.reset(stream)
      const label = String(result.keyword)
      const now = Date.now()
      if (this.mode === 'wake') {
        if (label === INTERJECT_LABEL) continue
        const cooldown = this.settings?.wakeCooldownMs ?? 1500
        if (now - this.lastWake < cooldown) continue
        this.lastWake = now
        this.emit({ type: 'wake' })
        continue
      }
      if (label !== INTERJECT_LABEL) continue
      if (this.vad?.speaking !== true) continue
      if (!this.armedKeyword) debug(`kws armed label=${label} mode=${this.mode}`)
      this.armedKeyword = true
    }
  }

  private ensureKws(): void {
    const settings = this.settings
    const dir = this.paths?.kws
    const keyword = settings?.interjectKeyword?.trim() ?? ''
    const wantsWake = settings?.wakeEnabled === true
    const wantsInterject = settings?.commandEnabled === true && keyword !== ''
    if ((!wantsWake && !wantsInterject) || !dir) {
      this.clearKws()
      return
    }
    const files = kwsFiles(dir, settings.wakeChunk)
    if (!files || !existsSync(files.tokens)) {
      this.clearKws()
      return
    }
    let lines: string[] = []
    try {
      const ctx = contextFromFiles(dir)
      lines = wantsWake ? keywordLines(settings.wakeWords, ctx) : []
      // The interject keyword rides the same spotter as a separate label: the ASR
      // text of a short name is the weak link, the acoustic hit is not.
      if (wantsInterject) {
        try {
          lines.push(tokenizeKeyword(keyword, ctx, INTERJECT_LABEL))
        } catch {
          // A keyword the model cannot tokenize still works through the transcript.
        }
      }
    } catch (error) {
      fail(error)
      // The configured phrase cannot be built. Keeping the previous list would make the
      // removed phrase keep waking the ball.
      this.clearKws()
      return
    }
    // An empty list means the user removed every wake word. Keeping the spotter built from
    // the old list would still fire on the old phrase.
    if (lines.length === 0) {
      this.clearKws()
      return
    }
    const key = `${settings.wakeChunk}:${settings.wakeThreshold}:${settings.wakeScore}:${lines.join('|')}`
    if (key === this.kwsKey && this.kws) return
    const keywordsFile = join(tmpdir(), `dsh-orb-kws-${process.pid}.txt`)
    writeFileSync(keywordsFile, `${lines.join('\n')}\n`)
    try {
      const spotter = new this.native.sherpa.KeywordSpotter({
        featConfig: { sampleRate: TARGET_RATE, featureDim: 80 },
        modelConfig: {
          transducer: { encoder: files.encoder, decoder: files.decoder, joiner: files.joiner },
          tokens: files.tokens,
          // One thread decodes wake audio comfortably faster than real time. With two
          // threads ONNX Runtime's intra-op pool spin-waits between the tiny chunks:
          // measured wake listening burned ~0.6 CPU cores with two threads versus ~0.03
          // with one, while decode latency was practically the same. Keep this at 1.
          numThreads: 1,
          provider: 'cpu',
          debug: 0,
        },
        keywordsFile,
        keywordsScore: settings.wakeScore,
        keywordsThreshold: settings.wakeThreshold,
      })
      this.kws = spotter
      this.kwsStream = spotter.createStream()
      this.kwsKey = key
    } catch (error) {
      fail(error)
      this.clearKws()
    }
  }

  private clearKws(): void {
    this.kws = undefined
    this.kwsStream = undefined
    this.kwsKey = ''
  }

  private ensureAsr(): void {
    const model = this.paths?.asrModel
    const tokens = this.paths?.asrTokens
    const vadModel = this.paths?.asrVad
    const backend: AsrBackend = this.settings?.asrBackend === 'official' ? 'official' : 'local'
    const vadReady = Boolean(vadModel && existsSync(vadModel))
    const localReady = Boolean(model && tokens && existsSync(model) && existsSync(tokens))
    const enabled = Boolean(this.settings?.commandEnabled && vadReady && (backend === 'official' || localReady))
    if (!enabled) {
      // Switching voice input off should release the recognizer's memory too, not
      // only stop feeding it.
      this.stopAsr()
      return
    }
    if (this.asrBackend !== backend) {
      // Backend changed: drop the old worker and its queue; keep the VAD (reused below).
      this.stopAsr(true)
    }
    this.asrBackend = backend
    if (!this.vad) {
      try {
        const detector = new this.native.sherpa.Vad({
          sileroVad: {
            model: vadModel as string,
            threshold: 0.5,
            minSilenceDuration: 0.5,
            minSpeechDuration: 0.25,
            maxSpeechDuration: 30,
            windowSize: 512,
          },
          sampleRate: TARGET_RATE,
          numThreads: 1,
          provider: 'cpu',
          debug: 0,
        }, 31.5)
        this.vad = new VadEar(detector, 0.3, 0.5, (open) => {
          if (open) this.segmentMode = this.mode
          debug(`vad open=${open} mode=${this.mode} segment=${this.segmentMode}`)
          this.emit({ type: 'speech', open })
        }, (samples) => this.enqueue(samples))
      } catch (error) {
        fail(error)
      }
    }
    if (backend === 'official') {
      // Official mode: the host recognizes each segment through speechToText.
      if (this.worker) {
        const worker = this.worker
        this.worker = undefined
        this.workerReady = false
        void worker.terminate()
      }
      this.workerReady = true
      this.pump()
      return
    }
    if (this.worker) return
    if (!model || !tokens) return
    let worker: Worker
    try {
      worker = new Worker(new URL('./decode-worker.mjs', import.meta.url), { workerData: { model, tokens } })
    } catch (error) {
      fail(error)
      return
    }
    worker.on('message', (message: { ready?: boolean, id?: number, text?: string, error?: string }) => {
      if (this.worker !== worker) return
      if (message.ready) {
        this.workerReady = true
        this.pump()
        return
      }
      this.decoding = false
      const meta = typeof message.id === 'number' ? this.pending.get(message.id) : undefined
      if (typeof message.id === 'number') this.pending.delete(message.id)
      if (message.error) fail(message.error)
      else if (message.text) {
        // An acoustic keyword hit inside this segment is the user, not the speaker:
        // the echo canceller already removed the playback before the spotter saw it.
        const echo = meta !== undefined && meta.keyword !== true && isEcho(message.text, this.spoken, { from: meta.from, to: meta.to }, [
          this.settings?.interjectKeyword ?? '',
          ...(this.settings?.dismissPhrases ?? []),
        ])
        if (echo) {
          debug(`asr echo-dropped mode=${meta?.mode} text=${message.text.slice(0, 60)}`)
          process.stderr.write('echo dropped\n')
        } else {
          debug(`asr text mode=${meta?.mode} keyword=${meta?.keyword === true} text=${message.text.slice(0, 80)}`)
          this.emit({
            type: 'utterance',
            text: message.text,
            ...(meta ? { mode: meta.mode } : {}),
            ...(meta?.keyword === true ? { keyword: true } : {}),
          })
        }
      }
      this.emit({ type: 'speech', open: false })
      this.pump()
    })
    worker.on('error', (error) => {
      if (this.worker === worker) fail(error)
    })
    this.worker = worker
  }

  /** Drop the recognizer and its queued segments; a later enable rebuilds them. */
  private stopAsr(keepVad = false): void {
    const worker = this.worker
    this.worker = undefined
    this.workerReady = false
    if (!keepVad) this.vad = undefined
    this.jobs = []
    this.decoding = false
    this.pending.clear()
    if (worker) void worker.terminate()
  }

  private enqueue(samples: Float32Array): void {
    const copy = new Float32Array(samples)
    const mode = transcribing(this.segmentMode) ? this.segmentMode : this.mode
    const keyword = this.armedKeyword
    this.armedKeyword = false
    debug(`segment mode=${mode} samples=${copy.length} keyword=${keyword}`)
    this.jobs.push({
      samples: copy,
      mode,
      from: Date.now() - samples.length / 16 - 500,
      to: Date.now(),
      keyword,
    })
    this.pump()
  }

  private pump(): void {
    if (!this.workerReady || this.decoding || this.jobs.length === 0) return
    const job = this.jobs.shift()
    if (!job) return
    this.decoding = true
    const id = ++this.jobId
    this.pending.set(id, { mode: job.mode, from: job.from, to: job.to, keyword: job.keyword })
    if (this.asrBackend === 'official') {
      // The host performs speechToText.transcribe() and answers with an `asr-result`.
      this.emit({
        type: 'asr-segment',
        id,
        mode: job.mode,
        keyword: job.keyword,
        pcm16: pcm16Base64(job.samples),
      })
      return
    }
    if (!this.worker) {
      this.decoding = false
      return
    }
    const bytes = new ArrayBuffer(job.samples.byteLength)
    new Uint8Array(bytes).set(new Uint8Array(job.samples.buffer, job.samples.byteOffset, job.samples.byteLength))
    this.worker.postMessage({ id, samples: bytes }, [bytes])
  }

  /** A host-side official recognition finished. Same filtering as the local worker's result. */
  acceptRecognition(id: number, text: string, error?: string): void {
    const meta = this.pending.get(id)
    if (meta === undefined) return
    this.pending.delete(id)
    this.decoding = false
    if (error) fail(error)
    else if (text) {
      const echo = meta !== undefined && meta.keyword !== true && isEcho(text, this.spoken, { from: meta.from, to: meta.to }, [
        this.settings?.interjectKeyword ?? '',
        ...(this.settings?.dismissPhrases ?? []),
      ])
      if (echo) {
        debug(`asr echo-dropped mode=${meta?.mode} text=${text.slice(0, 60)}`)
        process.stderr.write('echo dropped\n')
      } else {
        debug(`asr text mode=${meta?.mode} keyword=${meta?.keyword === true} text=${text.slice(0, 80)}`)
        this.emit({
          type: 'utterance',
          text,
          ...(meta ? { mode: meta.mode } : {}),
          ...(meta?.keyword === true ? { keyword: true } : {}),
        })
      }
    }
    this.emit({ type: 'speech', open: false })
    this.pump()
  }

  private noteSpoken(line: SpokenLine): void {
    const cutoff = Date.now() - 30_000
    this.spoken = this.spoken.filter((item) => item.endedAt === undefined || item.endedAt >= cutoff)
    this.spoken.push(line)
  }
}

function kwsFiles(dir: string, chunk: 8 | 16): { encoder: string, decoder: string, joiner: string, tokens: string } | undefined {
  const tag = `chunk-${chunk}`
  const files = {
    encoder: join(dir, `encoder-epoch-13-avg-2-${tag}-left-64.int8.onnx`),
    decoder: join(dir, `decoder-epoch-13-avg-2-${tag}-left-64.onnx`),
    joiner: join(dir, `joiner-epoch-13-avg-2-${tag}-left-64.int8.onnx`),
    tokens: join(dir, 'tokens.txt'),
  }
  if (!existsSync(files.encoder) || !existsSync(files.decoder) || !existsSync(files.joiner)) return undefined
  return files
}

interface StreamPlayer {
  push(samples: Float32Array): void
  /** No more samples will come; finish after the buffer drains. */
  end(): void
  stop(): void
}

/**
 * The speaker end of a cloud sentence. Chunks arrive while the stream is already
 * running; the callback pulls across them and writes silence when the network is
 * behind playback. One call to `onEnded`, exactly like {@link playPcm}.
 */
function createStreamPlayer(
  cpal: any,
  host: any,
  sampleRate: number,
  volume: number,
  onEnded: (stopped: boolean) => void,
): StreamPlayer {
  const chunks: Float32Array[] = []
  let head = 0
  let headOffset = 0
  let ended = false
  let finished = false
  let rate = sampleRate
  let stream: { close(): void, play(): void } | undefined

  const finish = (stopped: boolean, defer = false): void => {
    if (finished) return
    finished = true
    const close = (): void => {
      try { stream?.close() } catch { /* already closed */ }
      onEnded(stopped)
    }
    // Closing from inside the audio callback throws in the native addon.
    if (defer) setImmediate(close)
    else close()
  }

  const device = host.defaultOutputDevice()
  if (!device) {
    finished = true
    setImmediate(() => onEnded(false))
    return { push() {}, end() {}, stop() {} }
  }

  const pull = (): number | undefined => {
    while (head < chunks.length) {
      const chunk = chunks[head]
      if (chunk === undefined) {
        head += 1
        headOffset = 0
        continue
      }
      if (headOffset < chunk.length) {
        const value = chunk[headOffset] ?? 0
        headOffset += 1
        if (headOffset >= chunk.length) {
          head += 1
          headOffset = 0
        }
        return scaledSample(value, volume)
      }
      head += 1
      headOffset = 0
    }
    return undefined
  }

  try {
    const chosen = pickOutput(cpal, device, sampleRate)
    rate = chosen.rate
    const config = chosen.config
    const output = device.buildOutputStream(
      config,
      cpal.SampleFormat.F32,
      (data: Float32Array) => {
        const channels = config.channels
        const frames = Math.floor(data.length / channels)
        for (let frame = 0; frame < frames; frame += 1) {
          const sample = pull()
          for (let channel = 0; channel < channels; channel += 1) {
            data[frame * channels + channel] = sample ?? 0
          }
        }
        if (ended && head >= chunks.length) finish(false, true)
      },
      (error: unknown) => {
        // A streaming source underruns whenever the network pauses; the callback
        // already writes silence, so this notice must not end the sentence.
        if (isRecoverableSpeakerError(error)) return
        fail(error)
        finish(true, true)
      },
    )
    stream = output
    output.play()
  } catch (error) {
    fail(error)
    finish(true)
  }

  return {
    push(samples) {
      if (finished || samples.length === 0) return
      chunks.push(rate === sampleRate ? samples : resampleLinear(samples, sampleRate, rate))
    },
    end() {
      if (finished) return
      ended = true
      if (head >= chunks.length) finish(false)
    },
    stop() {
      finish(true)
    },
  }
}

function playPcm(
  cpal: any,
  host: any,
  samples: Float32Array,
  sampleRate: number,
  volume: number,
  onEnded: (stopped: boolean) => void,
): { stop(): void } {
  const device = host.defaultOutputDevice()
  if (!device) {
    onEnded(false)
    return { stop() {} }
  }
  const chosen = pickOutput(cpal, device, sampleRate)
  const config = chosen.config
  const pcm = chosen.rate === sampleRate ? samples : resampleLinear(samples, sampleRate, chosen.rate)
  let cursor = 0
  let ended = false
  let stream: { close(): void, play(): void }
  const finish = (stopped: boolean) => {
    if (ended) return
    ended = true
    try { stream.close() } catch { /* already closed */ }
    onEnded(stopped)
  }
  stream = device.buildOutputStream(
    config,
    cpal.SampleFormat.F32,
    (data: Float32Array) => {
      const channels = config.channels
      const frames = Math.floor(data.length / channels)
      for (let frame = 0; frame < frames; frame += 1) {
        const sample = scaledSample(cursor < pcm.length ? pcm[cursor] ?? 0 : 0, volume)
        for (let channel = 0; channel < channels; channel += 1) data[frame * channels + channel] = sample
        cursor += 1
      }
      if (cursor >= pcm.length) setImmediate(() => finish(false))
    },
    (error: unknown) => {
      fail(error)
      finish(true)
    },
  )
  stream.play()
  return { stop() { finish(true) } }
}

function pickOutput(cpal: any, device: any, sampleRate: number): { config: { channels: number, sampleRate: number }, rate: number } {
  const ranges = [...device.supportedOutputConfigs()]
  const f32 = ranges.filter((range: any) => range.sampleFormat() === cpal.SampleFormat.F32)
  const exact = f32.find((range: any) => range.channels() === 1 && range.containsRate(sampleRate))
    ?? f32.find((range: any) => range.containsRate(sampleRate))
  if (exact) {
    const supported = exact.tryWithSampleRate?.(sampleRate) ?? exact
    const config = typeof supported.config === 'function' ? supported.config() : new cpal.StreamConfig({
      channels: exact.channels(),
      sampleRate,
      bufferSize: cpal.BufferSize.Default,
    })
    return { config, rate: config.sampleRate ?? sampleRate }
  }
  const fallback = device.defaultOutputConfig()
  return { config: fallback.config(), rate: fallback.config().sampleRate }
}

function resampleLinear(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to || samples.length === 0) return samples
  const length = Math.max(1, Math.round((samples.length * to) / from))
  const out = new Float32Array(length)
  for (let i = 0; i < length; i += 1) {
    const position = (i * from) / to
    const left = Math.floor(position)
    const right = Math.min(left + 1, samples.length - 1)
    const mix = position - left
    out[i] = (samples[left] ?? 0) + ((samples[right] ?? 0) - (samples[left] ?? 0)) * mix
  }
  return out
}

function main(): void {
  const native = loadNative()
  const engine = native ? new Engine(native) : undefined
  if (!engine) emit({ type: 'mic', open: false })

  const lines = createInterface({ input: process.stdin })
  lines.on('line', (line) => {
    let message: { type?: string, mode?: ListenMode, seedMs?: number, device?: boolean, id?: number | string, requestId?: number, kind?: string, sampleRate?: number, pcm16?: string, voice?: string, text?: string, error?: string, message?: string, settings?: VoiceSettings, paths?: ConfigureMessage['paths'] }
    try {
      message = JSON.parse(line) as typeof message
    } catch {
      return
    }
    try {
      if (message.type === 'configure') {
        engine?.configure(message as ConfigureMessage)
        return
      }
      if (message.type === 'list-devices') {
        // The host asks the voice child (which owns node-cpal in the installed bundle)
        // for the capture endpoint list. Answer even when the engine failed to load.
        const requestId = (message as { requestId?: unknown }).requestId
        emit({ type: 'input-devices', requestId, devices: engine ? engine.listInputDevices() : [] })
        return
      }
      if (message.type === 'listen' && (message.mode === 'off' || message.mode === 'wake' || message.mode === 'command' || message.mode === 'interject')) {
        engine?.listen(message.mode, message.seedMs ?? 0, message.device !== false)
        return
      }
      if (message.type === 'speak' && typeof message.id === 'string') {
        const spoken = typeof (message as { text?: unknown }).text === 'string' ? (message as { text: string }).text : ''
        debug(`stdin speak id=${message.id} chars=${spoken.length}`)
        if (engine) engine.speak(message.id, spoken)
        else {
          emit({ type: 'playback', id: message.id, phase: 'start' })
          emit({ type: 'playback', id: message.id, phase: 'end' })
        }
        return
      }
      if (message.type === 'stop-speak') engine?.stopSpeak()
      else if (message.type === 'asr-result' && typeof message.id === 'number') {
        engine?.acceptRecognition(message.id, typeof message.text === 'string' ? message.text : '', typeof message.error === 'string' ? message.error : undefined)
      } else if (message.type === 'official-speech' && typeof message.requestId === 'number') {
        const kind = (message as { kind?: unknown }).kind
        if (kind === 'audio' || kind === 'done' || kind === 'error') {
          const rate = typeof (message as { sampleRate?: unknown }).sampleRate === 'number' ? (message as { sampleRate: number }).sampleRate : 24000
          engine?.acceptOfficialSpeech(
            message.requestId,
            kind,
            typeof (message as { pcm16?: unknown }).pcm16 === 'string' ? (message as { pcm16: string }).pcm16 : undefined,
            rate,
            typeof (message as { message?: unknown }).message === 'string' ? (message as { message: string }).message : '',
          )
        }
      }
    } catch (error) {
      // One bad command must not take the microphone down for the rest of the session.
      fail(error)
      // A play request that never started still needs its end, or the host queue waits forever.
      if (message.type === 'speak' && typeof message.id === 'string') {
        emit({ type: 'playback', id: message.id, phase: 'end' })
      }
    }
  })
  lines.on('close', () => {
    try { engine?.close() } catch { /* native streams may already be gone */ }
    process.exit(0)
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    // Closing the microphone from a signal handler throws inside the native addon
    // and aborts the process. Exiting lets the operating system release the device.
    process.on(signal, () => { process.exit(0) })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
