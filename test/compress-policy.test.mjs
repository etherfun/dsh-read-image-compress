import { test } from 'node:test'
import assert from 'node:assert/strict'

import { targetFor, shouldSkip, formatFor, encodePlan, summaryLine } from '../index.js'

/**
 * Pure policy tests for the compression stages. They need no Sharp, no image
 * bytes and no host: the target raster, the skip decision, the format choice,
 * the quality ladder and the footer line are all plain functions of facts.
 */

const BASE = Object.freeze({
  enabled: true,
  compressResolution: true,
  compressBitrate: true,
  quality: 85,
  resolutionScale: 1,
  format: 'auto',
  maxEdge: 1568,
  maxPixels: 1690000,
  maxBytes: 524288,
  minBytes: 131072,
  minResizeScale: 0.9,
  webpEffort: 4,
  jpegBackground: '#ffffff',
  cacheEntries: 128,
  downscaleWebp: true,
  skipGif: true,
  summaryMode: 'detailed',
  summaryLanguage: 'zh',
})

const WEBP_LARGE = Object.freeze({ mediaType: 'image/webp', width: 3200, height: 2000, bytes: 900000 })

test('targetFor resizes a large WebP only when downscaleWebp is on', () => {
  const on = targetFor(WEBP_LARGE, { ...BASE, downscaleWebp: true })
  assert.equal(on.resize, true)
  assert.deepEqual([on.width, on.height], [1568, 980])

  const off = targetFor(WEBP_LARGE, { ...BASE, downscaleWebp: false })
  assert.deepEqual(off, { width: 3200, height: 2000, scale: 1, resize: false })
})

test('downscaleWebp does not affect other input formats', () => {
  for (const mediaType of ['image/png', 'image/jpeg']) {
    const image = { ...WEBP_LARGE, mediaType }
    const target = targetFor(image, { ...BASE, downscaleWebp: false })
    assert.equal(target.resize, true, mediaType)
    assert.deepEqual([target.width, target.height], [1568, 980], mediaType)
  }
})

test('a WebP over the byte budget is still compressed at its original size', () => {
  const options = { ...BASE, downscaleWebp: false }
  const target = targetFor(WEBP_LARGE, options)
  assert.equal(target.resize, false)
  // The resolution stage must not resize it, but the bitrate stage still runs.
  assert.equal(shouldSkip(WEBP_LARGE, target, true, options), false)
  // Fidelity-only (bitrate off) has nothing to do without a resize or format change.
  assert.equal(shouldSkip(WEBP_LARGE, target, true, { ...options, compressBitrate: false }), true)
})

test('a WebP below the byte budget is skipped once nothing needs changing', () => {
  const options = { ...BASE, downscaleWebp: false }
  const small = { mediaType: 'image/webp', width: 800, height: 600, bytes: 200000 }
  const target = targetFor(small, options)
  assert.equal(target.resize, false)
  // Same codec (alpha keeps auto on WebP) and already under maxBytes: skip.
  assert.equal(shouldSkip(small, target, true, options), true)
  // An explicit format change is not skipped even when the bytes fit.
  assert.equal(shouldSkip(small, target, true, { ...options, format: 'png' }), false)
})

test('a resized WebP is not skipped merely because downscaleWebp is on and bytes are tiny', () => {
  const options = { ...BASE, downscaleWebp: true }
  const tiny = { ...WEBP_LARGE, bytes: 1024 }
  const target = targetFor(tiny, options)
  assert.equal(target.resize, true)
  assert.equal(shouldSkip(tiny, target, true, options), false)
})

test('formatFor keeps the source codec without the bitrate stage', () => {
  const fidelity = { ...BASE, compressBitrate: false }
  assert.equal(formatFor(false, fidelity, 'image/png'), 'png')
  assert.equal(formatFor(false, fidelity, 'image/webp'), 'webp')
  assert.equal(formatFor(false, fidelity, 'image/jpeg'), 'jpeg')
  // An explicit format always wins.
  assert.equal(formatFor(false, { ...fidelity, format: 'jpeg' }, 'image/png'), 'jpeg')
  // With the bitrate stage on, auto uses WebP for alpha and JPEG otherwise.
  assert.equal(formatFor(false, BASE, 'image/png'), 'jpeg')
  assert.equal(formatFor(true, BASE, 'image/png'), 'webp')
})

test('encodePlan uses maxBytes with the bitrate stage and the source size without it', () => {
  assert.deepEqual(encodePlan({ ...BASE, compressBitrate: true, quality: 85, maxBytes: 524288 }, 500000), {
    qualities: [85, 75, 65, 55, 45],
    budget: 524288,
  })
  assert.deepEqual(encodePlan({ ...BASE, compressBitrate: false }, 500000), {
    qualities: [100, 90, 80, 70, 60, 50, 40],
    budget: 499999,
  })
  // The fidelity ceiling never drops below a 1 KiB floor.
  assert.equal(encodePlan({ ...BASE, compressBitrate: false }, 512).budget, 1024)
})

test('summaryLine renders detailed, compact and off modes', () => {
  const source = { path: 'C:/photos/large.png', width: 2400, height: 1600, bytes: 800000 }
  const replacement = { mediaType: 'image/jpeg', width: 1568, height: 1045, bytes: 500000 }
  const image = { mediaType: 'image/png' }

  const detailed = summaryLine(image, replacement, source, BASE)
  assert.match(detailed, /^原图: 2400×1600 · 781 KB · PNG \| 压缩后: 1568×1045 · 488 KB · JPEG \| 压缩比: 1\.60×/)
  assert.match(detailed, /体积 ↓37\.5%/)
  assert.match(detailed, /分辨率 ↓34\.7%/)
  assert.match(detailed, /≈\d+ tokens$/)

  const compact = summaryLine(image, replacement, source, { ...BASE, summaryMode: 'compact' })
  assert.match(compact, /^2400×1600 781 KB → 1568×1045 488 KB · 1\.60× · ≈\d+ tokens$/)

  assert.equal(summaryLine(image, replacement, source, { ...BASE, summaryMode: 'off' }), undefined)
})
