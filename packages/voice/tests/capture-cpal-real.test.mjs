/**
 * Opt-in smoke test against the real node-cpal addon and default input endpoint.
 * It opens the actual microphone, so it is skipped unless DSH_ORB_TEST_REAL_MIC=1.
 *
 * Run with:
 *   DSH_ORB_TEST_REAL_MIC=1 node --experimental-transform-types --disable-warning=ExperimentalWarning --test packages/voice/tests/capture-cpal-real.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { CpalCapture } from '../src/capture.ts'

const here = dirname(fileURLToPath(import.meta.url))
const require = createRequire(join(here, '..', 'package.json'))
let native
try {
  native = { cpal: require('node-cpal'), sherpa: require('sherpa-onnx-node') }
} catch {
  native = undefined
}
const skip = process.env.DSH_ORB_TEST_REAL_MIC !== '1' || native === undefined

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('real node-cpal capture survives the initial XRUN and delivers PCM without replays', { skip, timeout: 20_000 }, async () => {
  const source = new CpalCapture(native, '')
  const ready = []
  const failures = []
  let frames = 0
  let samples = 0
  let nonzero = 0
  source.start({
    onPcm(chunk) {
      frames += 1
      samples += chunk.length
      if (chunk.some((value) => value !== 0)) nonzero += 1
    },
    onReady(info) { ready.push(info) },
    onFailure(reason, detail) { failures.push({ reason, detail }) },
  })
  try {
    const started = Date.now()
    while (frames < 250 && Date.now() - started < 8000 && failures.length === 0) await sleep(50)
    assert.deepEqual(failures, [], 'a healthy real microphone must not be reported as failed')
    assert.equal(ready.length, 1, 'the stream becomes ready once')
    assert.equal(ready[0].aec, false)
    assert.equal(typeof ready[0].device, 'string')
    assert.ok(frames >= 250, `expected at least 250 callbacks, got ${frames}`)
    assert.ok(samples > 0)
    // Real silence is allowed, but the callback must still be delivering frames over time.
    const before = frames
    await sleep(500)
    assert.ok(frames > before, `capture stalled after XRUN: frames stayed at ${before}`)
  } finally {
    source.close()
  }
})

test('a real CpalCapture ignores errors after close', { skip, timeout: 10_000 }, async () => {
  const source = new CpalCapture(native, '')
  const failures = []
  let frames = 0
  source.start({
    onPcm() { frames += 1 },
    onReady() {},
    onFailure(reason, detail) { failures.push({ reason, detail }) },
  })
  const started = Date.now()
  while (frames < 30 && Date.now() - started < 5000) await sleep(50)
  assert.ok(frames >= 30, `capture never started delivering frames (${frames})`)
  source.close()
  const afterClose = frames
  await sleep(400)
  assert.deepEqual(failures, [])
  assert.equal(frames, afterClose, 'no audio may arrive after close')
})
