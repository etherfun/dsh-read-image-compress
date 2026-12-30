/**
 * Real Sharp encoding tests for the compression pipeline.
 *
 * The plugin loads Sharp from the running DSH installation, which plain
 * `node --test` cannot require when Sharp only sits inside Electron's
 * `app.asar`. These tests resolve a require-able Sharp dynamically (profile
 * `node_modules`, `DSH_SHARP_PATH`, ...) and inject it into the exported
 * `encodeSharpBuffer()` — the same function the hook calls after fetching the
 * source bytes. When no Sharp can be loaded every test is skipped with the
 * paths that were tried, so the rest of the suite still runs offline.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  encodeSharpBuffer,
  targetFor,
  shouldSkip,
  summaryLine,
  estimateTokens,
} from '../index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(here, '..')
const requireFromTest = createRequire(import.meta.url)

function uniquePaths(paths) {
  const seen = new Set()
  const result = []
  for (const entry of paths) {
    if (typeof entry !== 'string' || entry.length === 0) continue
    const resolved = path.resolve(entry)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    seen.add(key)
    result.push(resolved)
  }
  return result
}

/** Candidate locations for a require-able Sharp, without hard-coded drives. */
function sharpCandidatePaths() {
  const candidates = []
  if (process.env.DSH_SHARP_PATH) candidates.push(process.env.DSH_SHARP_PATH)
  candidates.push('sharp')
  candidates.push(path.join(projectRoot, 'node_modules', 'sharp'))

  const profileDirs = []
  if (process.env.DSH_PROFILE_DIR) profileDirs.push(process.env.DSH_PROFILE_DIR)
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const profilesDir = path.join(dshHome, 'profiles')
  try {
    for (const entry of readdirSync(profilesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) profileDirs.push(path.join(profilesDir, entry.name))
    }
  } catch {
    // A host without a DSH profile simply has no profile Sharp to load.
  }
  for (const name of ['web', 'desktop', 'work', 'headless']) {
    profileDirs.push(path.join(profilesDir, name))
  }
  for (const dir of profileDirs) {
    candidates.push(path.join(dir, 'node_modules', 'sharp'))
  }

  // An unpacked DSH install (not inside app.asar) can also be pointed at.
  for (const root of [process.env.DSH_ROOT, process.env.DSH_INSTALL_DIR]) {
    if (!root) continue
    candidates.push(path.join(root, 'resources', 'app.asar.unpacked', 'dsh', 'node_modules', 'sharp'))
    candidates.push(path.join(root, 'dsh', 'node_modules', 'sharp'))
  }
  return uniquePaths(candidates)
}

function resolveSharp() {
  const tried = []
  for (const candidate of sharpCandidatePaths()) {
    try {
      const loaded = requireFromTest(candidate)
      if (typeof loaded === 'function' && loaded.versions !== undefined) {
        return { sharp: loaded, path: candidate, tried }
      }
      tried.push(`${candidate} (该模块不是 sharp)`)
    } catch (error) {
      const code = error?.code ?? error?.message ?? String(error)
      tried.push(`${candidate} (${code})`)
    }
  }
  const detail = tried.length <= 4
    ? tried.join('; ')
    : `${tried.slice(0, 4).join('; ')}; ... 共 ${tried.length} 个路径`
  return {
    sharp: undefined,
    reason: `未找到可 require 的 sharp, 已尝试: ${detail}`,
    tried,
  }
}

const resolvedSharp = resolveSharp()
const sharp = resolvedSharp.sharp
const needSharp = sharp === undefined ? `跳过 Sharp 编码测试: ${resolvedSharp.reason}` : false

// --- Fixtures ---------------------------------------------------------------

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

function opts(overrides = {}) {
  return { ...BASE, ...overrides }
}

/** Deterministic LCG so every run encodes the same pixels and bytes. */
function noise(width, height, channels, seed, alphaAt) {
  let state = seed >>> 0
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state >>> 24
  }
  const data = Buffer.alloc(width * height * channels)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = (y * width + x) * channels
      const base = Math.floor((x / width) * 120 + (y / height) * 100) % 256
      data[index] = (base + (next() % 80)) & 0xff
      data[index + 1] = (base * 0.7 + (next() % 80)) & 0xff
      data[index + 2] = (base * 0.4 + (next() % 80)) & 0xff
      if (channels === 4) data[index + 3] = alphaAt ? alphaAt(x, y) : 255
    }
  }
  return data
}

/** Build a small source image of the given codec using the real Sharp. */
async function fixture(format, width, height, { seed = 7, alpha = false } = {}) {
  const channels = alpha ? 4 : 3
  const alphaAt = alpha ? (x) => (x < width / 2 ? 0 : 255) : undefined
  const raw = noise(width, height, channels, seed, alphaAt)
  let pipeline = sharp(raw, { raw: { width, height, channels } })
  if (format === 'png') pipeline = pipeline.png({ compressionLevel: 6 })
  else if (format === 'jpeg') pipeline = pipeline.jpeg({ quality: 85 })
  else if (format === 'webp') pipeline = pipeline.webp({ quality: 80 })
  else throw new Error(`unsupported fixture format: ${format}`)
  const data = await pipeline.toBuffer()
  return { data, bytes: data.length }
}

function imageFacts(mediaType, width, height, bytes) {
  return { mediaType, width, height, bytes }
}

async function encode(data, image, options) {
  return encodeSharpBuffer(sharp, data, image, options)
}

// --- Four switch combinations ----------------------------------------------

test('both stages on: downscales and encodes within maxBytes', { skip: needSharp }, async () => {
  const source = await fixture('png', 640, 480)
  const image = imageFacts('image/png', 640, 480, source.bytes)
  const options = opts({ maxEdge: 320, maxBytes: 1000000 })
  const result = await encode(source.data, image, options)

  assert.ok(result.encoded, 'expected an encoded result')
  const { encoded } = result
  assert.equal(encoded.mediaType, 'image/jpeg')
  assert.deepEqual([encoded.width, encoded.height], [320, 240])
  assert.equal(encoded.quality, 85, 'a generous budget keeps the configured quality')
  assert.ok(encoded.bytes <= options.maxBytes)
  assert.ok(encoded.bytes < source.bytes)
  const meta = await sharp(encoded.data).metadata()
  assert.equal(meta.format, 'jpeg')
  assert.deepEqual([meta.width, meta.height], [320, 240])
})

test('resolution only: auto keeps PNG lossless and ignores maxBytes', { skip: needSharp }, async () => {
  const source = await fixture('png', 640, 480)
  const image = imageFacts('image/png', 640, 480, source.bytes)
  const options = opts({ compressBitrate: false, maxEdge: 320, maxBytes: 1024 })
  const result = await encode(source.data, image, options)

  assert.ok(result.encoded)
  const { encoded } = result
  assert.equal(encoded.mediaType, 'image/png')
  assert.equal(encoded.quality, null, 'PNG is a single lossless pass')
  assert.deepEqual([encoded.width, encoded.height], [320, 240])
  assert.ok(encoded.bytes < source.bytes, 'maxBytes is ignored, the smaller raster still shrinks')

  const expected = await sharp(source.data)
    .rotate()
    .toColourspace('srgb')
    .resize({ width: 320, height: 240, fit: 'inside', withoutEnlargement: true })
    .raw()
    .toBuffer()
  const actual = await sharp(encoded.data).raw().toBuffer()
  assert.deepEqual(actual, expected, 'resolution-only PNG must stay pixel-identical')
})

test('bitrate only: pixels stay untouched and the encoder fits maxBytes', { skip: needSharp }, async () => {
  const source = await fixture('png', 480, 360)
  const image = imageFacts('image/png', 480, 360, source.bytes)

  // Measure the configured-quality candidate first, then demand one byte less
  // so the ladder is guaranteed to step below quality 85.
  const reference = await encode(source.data, image, opts({ maxBytes: 10000000, minBytes: 0 }))
  assert.ok(reference.encoded)
  assert.equal(reference.encoded.quality, 85)
  assert.deepEqual([reference.encoded.width, reference.encoded.height], [480, 360])

  const budget = reference.encoded.bytes - 1
  const options = opts({ compressResolution: false, maxEdge: 120, maxBytes: budget, minBytes: 0 })
  assert.equal(targetFor(image, options).resize, false)
  assert.equal(shouldSkip(image, targetFor(image, options), false, options), false)

  const result = await encode(source.data, image, options)
  assert.ok(result.encoded)
  const { encoded } = result
  assert.deepEqual([encoded.width, encoded.height], [480, 360], 'no pixel may be resized')
  assert.equal(encoded.mediaType, 'image/jpeg')
  assert.equal(encoded.quality, 75, 'the next ladder rung fits the reduced budget')
  assert.ok(encoded.bytes <= budget)
})

test('both stages off: encoding is skipped without decoding', { skip: needSharp }, async () => {
  const source = await fixture('png', 200, 100)
  const image = imageFacts('image/png', 200, 100, source.bytes)
  const options = opts({ compressResolution: false, compressBitrate: false })
  const result = await encode(source.data, image, options)
  assert.deepEqual(result, { skipped: true })
})

// --- Formats and alpha ------------------------------------------------------

test('format auto/jpeg/webp/png picks the requested codec', { skip: needSharp }, async () => {
  const source = await fixture('png', 320, 240)
  const image = imageFacts('image/png', 320, 240, source.bytes)
  const expected = [
    ['auto', 'image/jpeg', 'jpeg'],
    ['jpeg', 'image/jpeg', 'jpeg'],
    ['webp', 'image/webp', 'webp'],
    ['png', 'image/png', 'png'],
  ]
  for (const [format, mediaType, sharpFormat] of expected) {
    const options = opts({ format, maxEdge: 160, maxBytes: 1000000 })
    const result = await encode(source.data, image, options)
    assert.ok(result.encoded, format)
    assert.equal(result.encoded.mediaType, mediaType, format)
    assert.deepEqual([result.encoded.width, result.encoded.height], [160, 120], format)
    const meta = await sharp(result.encoded.data).metadata()
    assert.equal(meta.format, sharpFormat, format)
    if (format === 'png') assert.equal(result.encoded.quality, null)
  }
})

test('PNG alpha: auto keeps WebP alpha, jpeg flattens onto jpegBackground', { skip: needSharp }, async () => {
  const source = await fixture('png', 320, 240, { alpha: true })
  const image = imageFacts('image/png', 320, 240, source.bytes)

  const autoResult = await encode(source.data, image, opts({ maxEdge: 160, maxBytes: 1000000 }))
  assert.ok(autoResult.encoded)
  assert.equal(autoResult.encoded.mediaType, 'image/webp')
  assert.deepEqual([autoResult.encoded.width, autoResult.encoded.height], [160, 120])
  const webpMeta = await sharp(autoResult.encoded.data).metadata()
  assert.equal(webpMeta.format, 'webp')
  assert.equal(webpMeta.hasAlpha, true, 'auto must not throw away transparency')

  const explicitWebp = await encode(source.data, image, opts({ format: 'webp', maxEdge: 160, maxBytes: 1000000 }))
  assert.equal(explicitWebp.encoded.mediaType, 'image/webp')
  assert.equal((await sharp(explicitWebp.encoded.data).metadata()).hasAlpha, true)

  const jpegResult = await encode(
    source.data,
    image,
    opts({ format: 'jpeg', jpegBackground: '#ff0000', maxEdge: 160, maxBytes: 1000000 }),
  )
  assert.ok(jpegResult.encoded)
  assert.equal(jpegResult.encoded.mediaType, 'image/jpeg')
  const jpegMeta = await sharp(jpegResult.encoded.data).metadata()
  assert.equal(jpegMeta.format, 'jpeg')
  assert.equal(jpegMeta.hasAlpha, false)

  const { data: raw, info } = await sharp(jpegResult.encoded.data).raw().toBuffer({ resolveWithObject: true })
  const [r, g, b] = [raw[0], raw[1], raw[2]]
  assert.equal(info.channels, 3)
  assert.ok(r > 220 && g < 40 && b < 40, `transparent pixels must flatten to red, got rgb(${r},${g},${b})`)
})

// --- Quality ladder and geometry -------------------------------------------

test('quality ladder steps down to maxBytes and bottoms out at 40', { skip: needSharp }, async () => {
  const source = await fixture('png', 480, 360)
  const image = imageFacts('image/png', 480, 360, source.bytes)

  const reference = await encode(source.data, image, opts({ maxBytes: 10000000, minBytes: 0 }))
  assert.ok(reference.encoded)
  assert.equal(reference.encoded.quality, 85)

  const ladder = await encode(source.data, image, opts({ maxBytes: reference.encoded.bytes - 1, minBytes: 0 }))
  assert.ok(ladder.encoded)
  assert.equal(ladder.encoded.quality, 75)
  assert.ok(ladder.encoded.bytes <= reference.encoded.bytes - 1)

  const floor = await encode(source.data, image, opts({ maxBytes: 1024, minBytes: 0 }))
  assert.ok(floor.encoded)
  assert.equal(floor.encoded.quality, 45, 'the last rung is quality 45')
  assert.ok(floor.encoded.bytes > 1024, 'returns the smallest candidate when no rung fits')
})

test('maxEdge and maxPixels both cap the target, the tighter one wins', { skip: needSharp }, async () => {
  const edgeSource = await fixture('png', 800, 600)
  const edgeImage = imageFacts('image/png', 800, 600, edgeSource.bytes)
  const edgeResult = await encode(
    edgeSource.data,
    edgeImage,
    opts({ compressBitrate: false, maxEdge: 400, maxPixels: 10000000 }),
  )
  assert.ok(edgeResult.encoded)
  assert.deepEqual([edgeResult.encoded.width, edgeResult.encoded.height], [400, 300])

  const pixelSource = await fixture('png', 800, 600)
  const pixelImage = imageFacts('image/png', 800, 600, pixelSource.bytes)
  const pixelOptions = opts({ compressBitrate: false, maxEdge: 1568, maxPixels: 30000 })
  const pixelTarget = targetFor(pixelImage, pixelOptions)
  assert.deepEqual([pixelTarget.width, pixelTarget.height], [200, 150])
  const pixelResult = await encode(pixelSource.data, pixelImage, pixelOptions)
  assert.ok(pixelResult.encoded)
  assert.deepEqual([pixelResult.encoded.width, pixelResult.encoded.height], [200, 150])
  assert.ok(pixelResult.encoded.width * pixelResult.encoded.height <= 30000)
})

test('minResizeScale leaves marginal downscales alone', { skip: needSharp }, async () => {
  const source = await fixture('png', 1000, 500)
  const image = imageFacts('image/png', 1000, 500, source.bytes)
  const options = opts({ compressBitrate: false, maxEdge: 920 })
  const target = targetFor(image, options)
  assert.equal(target.resize, false, '920/1000 = 0.92 is above minResizeScale 0.9')

  const skipped = await encode(source.data, image, options)
  assert.deepEqual(skipped, { skipped: true })

  // An explicit format change still encodes, at the untouched raster.
  const explicit = await encode(source.data, image, { ...options, format: 'jpeg' })
  assert.ok(explicit.encoded)
  assert.deepEqual([explicit.encoded.width, explicit.encoded.height], [1000, 500])
  assert.equal(explicit.encoded.mediaType, 'image/jpeg')
})

test('small images are never enlarged', { skip: needSharp }, async () => {
  const source = await fixture('png', 120, 90)
  const image = imageFacts('image/png', 120, 90, source.bytes)
  const options = opts({ compressBitrate: false, format: 'jpeg' })
  assert.deepEqual(targetFor(image, options), { width: 120, height: 90, scale: 1, resize: false })

  const result = await encode(source.data, image, options)
  assert.ok(result.encoded)
  assert.deepEqual([result.encoded.width, result.encoded.height], [120, 90])
})

test('downscaleWebp:false keeps WebP pixels, true resizes them', { skip: needSharp }, async () => {
  const source = await fixture('webp', 400, 300)
  const image = imageFacts('image/webp', 400, 300, source.bytes)

  const offOptions = opts({ maxEdge: 200, downscaleWebp: false })
  assert.equal(targetFor(image, offOptions).resize, false)
  assert.equal(targetFor(image, { ...offOptions, downscaleWebp: true }).resize, true)

  const resolutionOnly = opts({ maxEdge: 200, compressBitrate: false, downscaleWebp: false })
  assert.deepEqual(await encode(source.data, image, resolutionOnly), { skipped: true })

  // With the bitrate stage on the untouched raster is still re-encoded.
  const bitrateOnly = opts({
    maxEdge: 200,
    compressResolution: false,
    compressBitrate: true,
    format: 'webp',
    maxBytes: source.bytes - 1,
    minBytes: 0,
    downscaleWebp: false,
  })
  const kept = await encode(source.data, image, bitrateOnly)
  assert.ok(kept.encoded)
  assert.deepEqual([kept.encoded.width, kept.encoded.height], [400, 300])
  assert.equal(kept.encoded.mediaType, 'image/webp')

  const resized = await encode(
    source.data,
    image,
    opts({ maxEdge: 200, compressBitrate: false, downscaleWebp: true }),
  )
  assert.ok(resized.encoded)
  assert.deepEqual([resized.encoded.width, resized.encoded.height], [200, 150])
  assert.equal(resized.encoded.mediaType, 'image/webp')
})

// --- Footer summary and token estimate -------------------------------------

test('token estimate matches the documented DeepSeek reference values', () => {
  assert.equal(estimateTokens(1568, 980), 938)
  assert.equal(estimateTokens(1300, 1300), 994)
  assert.equal(estimateTokens(544, 544), 184)
  assert.equal(estimateTokens(1024, 1024), 652)
  assert.equal(estimateTokens(1920, 1080), 1224, 'uncapped estimate')
  assert.equal(estimateTokens(3200, 2000), 3746, 'uncapped estimate')
  assert.equal(estimateTokens(5000, 5000), 14522)
})

test('summaryLine reports the real encoded bytes, ratio and token estimate', { skip: needSharp }, async () => {
  const source = await fixture('png', 800, 600)
  const image = imageFacts('image/png', 800, 600, source.bytes)
  const result = await encode(source.data, image, opts({ maxEdge: 400, maxBytes: 10000000 }))
  assert.ok(result.encoded)
  const { encoded } = result
  assert.deepEqual([encoded.width, encoded.height], [400, 300])

  const sourceFacts = { path: 'C:/photos/scene.png', width: 800, height: 600, bytes: source.bytes }
  const replacement = { mediaType: encoded.mediaType, width: encoded.width, height: encoded.height, bytes: encoded.bytes }
  const ratio = source.bytes / encoded.bytes
  const ratioText = `${ratio >= 10 ? ratio.toFixed(1) : ratio.toFixed(2)}×`
  const tokens = estimateTokens(400, 300)

  const detailed = summaryLine(image, replacement, sourceFacts, opts())
  assert.match(detailed, /^原图: 800×600 · \d+(?:\.\d+)? (?:B|KB|MB) · PNG \| 压缩后: 400×300 · \d+(?:\.\d+)? (?:B|KB|MB) · JPEG \| 压缩比: /u)
  assert.ok(detailed.includes(`压缩比: ${ratioText}（`) || detailed.includes(`压缩比: ${ratioText} |`), detailed)
  assert.ok(detailed.includes('分辨率 ↓50.0%'), detailed)
  assert.ok(detailed.endsWith(`≈${tokens} tokens`), detailed)

  const compact = summaryLine(image, replacement, sourceFacts, opts({ summaryMode: 'compact' }))
  assert.ok(compact.includes(`→ 400×300 `), compact)
  assert.ok(compact.endsWith(`· ${ratioText} · ≈${tokens} tokens`), compact)

  const english = summaryLine(image, replacement, sourceFacts, opts({ summaryLanguage: 'en' }))
  assert.match(english, /^Original: 800×600 · /u)
  assert.ok(english.includes(`Ratio: ${ratioText}`), english)
  assert.ok(english.endsWith(`≈${tokens} tokens`), english)

  // An oversized raster shows the uncapped estimate plus the cap warning.
  const bigSource = { path: 'C:/photos/big.jpg', width: 3200, height: 2000, bytes: 4000000 }
  const bigReplacement = { mediaType: 'image/jpeg', width: 1920, height: 1080, bytes: 500000 }
  const capped = summaryLine({ mediaType: 'image/jpeg' }, bigReplacement, bigSource, opts())
  assert.ok(capped.endsWith('≈1224 tokens（大于 DeepSeek 单张 1024 tokens 上限，服务端可能二次压缩）'), capped)
  const cappedCompact = summaryLine(
    { mediaType: 'image/jpeg' },
    bigReplacement,
    bigSource,
    opts({ summaryMode: 'compact' }),
  )
  assert.ok(cappedCompact.includes('· ≈1224 tokens（大于 DeepSeek 单张 1024 tokens 上限，服务端可能二次压缩）'), cappedCompact)
})
