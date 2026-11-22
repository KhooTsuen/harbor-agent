/* 生成每次请求独立的随机色条挑战。 */
const { randomInt } = require('node:crypto')
const { crc32, deflateSync } = require('node:zlib')

/** @type {[string, number][] } */
const COLORS = [
  ['R', 0xe60000],
  ['G', 0x00a000],
  ['B', 0x0000ee],
  ['Y', 0xffff00],
  ['K', 0x000000],
]
const STRIPES = 6

function pngChunk(type, data) {
  const chunk = Buffer.alloc(data.length + 12)
  chunk.writeUInt32BE(data.length, 0)
  chunk.write(type, 4, 'ascii')
  data.copy(chunk, 8)
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
  return chunk
}

function makeVisionChallenge() {
  const stripeWidth = 24
  const width = STRIPES * stripeWidth
  const height = 72
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2 // RGB

  const row = Buffer.alloc(1 + width * 3) // 每行首字节为 PNG filter 0
  let previous = -1
  let answer = ''
  for (let stripe = 0; stripe < STRIPES; stripe += 1) {
    const choice = randomInt(COLORS.length - Number(previous >= 0))
    const index = previous >= 0 && choice >= previous ? choice + 1 : choice
    const [letter, rgb] = COLORS[index]
    answer += letter
    for (let x = stripe * stripeWidth; x < (stripe + 1) * stripeWidth; x += 1) {
      row.writeUIntBE(rgb, 1 + x * 3, 3)
    }
    previous = index
  }
  const pixels = Buffer.alloc(row.length * height)
  for (let y = 0; y < height; y += 1) row.copy(pixels, y * row.length)
  const png = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(pixels)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  const content = [
    {
      type: 'text',
      text: `Read the ${STRIPES} vertical stripes in the image from left to right. Use R for red, G for green, B for blue, Y for yellow, and K for black. Reply with only the letters in order, without spaces.`,
    },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
  ]
  return { content, answer }
}

module.exports = { makeVisionChallenge }
