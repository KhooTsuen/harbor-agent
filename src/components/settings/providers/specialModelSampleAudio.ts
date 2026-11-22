/** 一秒单声道 8 位 PCM 静音，供转写接口验证 WAV 输入。 */
export function sampleAudio(): string {
  const rate = 8_000
  const bytes = new Uint8Array(44 + rate)
  const view = new DataView(bytes.buffer)
  for (const [offset, tag] of [
    [0, 'RIFF'],
    [8, 'WAVEfmt '],
    [36, 'data'],
  ] as const) {
    bytes.set(new TextEncoder().encode(tag), offset)
  }
  view.setUint32(4, bytes.length - 8, true)
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate, true)
  view.setUint16(32, 1, true)
  view.setUint16(34, 8, true)
  view.setUint32(40, rate, true)
  bytes.fill(128, 44)
  return btoa(String.fromCharCode(...bytes))
}
