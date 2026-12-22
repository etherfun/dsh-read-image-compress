import { test } from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../index.js'

/**
 * The DSH 0.3.0 attachment store replaced the request-image target's `maxBytes`
 * with a hard `maxImageBytes` plus a preferred `imageTargetBytes`. These tests
 * run the host hook with Sharp unavailable, so it falls back to the store
 * encoder and the target object it sends is what a real host would validate.
 */

function fakeContext() {
  let listener
  const requests = []
  const saved = []
  const ctx = {
    on(event, fn) {
      if (event === 'tools/post-execute') listener = fn
      return () => {}
    },
    inject() {},
    effect(fn) {
      return fn()
    },
    logger: { warn() {} },
    attachments: {
      async readImage() {
        throw new Error('the fallback path must not call readImage')
      },
      async readImageRequest(image, target) {
        requests.push({ image, target })
        return { data: new Uint8Array([1, 2, 3]), mediaType: 'image/jpeg', bytes: 500000, width: 1568, height: 1045 }
      },
      async saveImage(input) {
        saved.push(input)
        return {
          attachmentId: 'new-attachment',
          mediaType: input.mediaType,
          bytes: 500000,
          width: 1568,
          height: 1045,
          ...(input.name === undefined ? {} : { name: input.name }),
        }
      },
    },
  }
  return { ctx, get listener() { return listener }, requests, saved }
}

const IMAGE = {
  attachmentId: 'source-attachment',
  mediaType: 'image/png',
  bytes: 800000,
  width: 2400,
  height: 1600,
  name: 'large.png',
}

function readImageResult() {
  return {
    isError: false,
    content: [
      { type: 'text', text: '<path>C:/photos/large.png</path><type>image</type><content>' },
      { type: 'image', attachment: { ...IMAGE } },
      { type: 'text', text: '</content>' },
    ],
    meta: { path: 'C:/photos/large.png' },
    value: { path: 'C:/photos/large.png', image: { ...IMAGE } },
  }
}

const accept = async () => ({ kind: 'accept' })

test('the store-encoder fallback sends the 0.3.0 ImageRequestTarget fields', async () => {
  const harness = fakeContext()
  apply(harness.ctx, {})
  const { listener, requests } = harness
  assert.equal(typeof listener, 'function')

  const decision = await listener(
    { name: 'read_image', signal: new AbortController().signal },
    readImageResult(),
    accept,
  )

  assert.equal(requests.length, 1)
  const { target } = requests[0]
  assert.deepEqual(Object.keys(target).sort(), ['height', 'imageTargetBytes', 'maxImageBytes', 'width'])
  assert.deepEqual(target, {
    width: 1568,
    height: 1045,
    maxImageBytes: 524288,
    imageTargetBytes: 524288,
  })
  assert.equal(Object.hasOwn(target, 'maxBytes'), false)

  assert.equal(decision.kind, 'accept')
  assert.equal(decision.content.length, 4)
  assert.deepEqual(decision.content[1], {
    type: 'image',
    attachment: {
      attachmentId: 'new-attachment',
      mediaType: 'image/jpeg',
      bytes: 500000,
      width: 1568,
      height: 1045,
      name: 'large.png',
    },
  })
  assert.equal(decision.content[3].type, 'text')
  assert.match(decision.content[3].text, /^原图: 2400×1600/)
})

test('with the bitrate stage off the fallback ceiling is the source byte size', async () => {
  const harness = fakeContext()
  apply(harness.ctx, { compressBitrate: false })

  await harness.listener(
    { name: 'read_image', signal: new AbortController().signal },
    readImageResult(),
    accept,
  )

  assert.equal(harness.requests.length, 1)
  const { target } = harness.requests[0]
  assert.equal(target.maxImageBytes, IMAGE.bytes)
  assert.equal(target.imageTargetBytes, IMAGE.bytes)
})

