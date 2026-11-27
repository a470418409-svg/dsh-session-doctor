// 多帧 zstd 读取。
//
// 为什么需要它：DSH 的 session.v4.jsonl.zstd 是一帧一个事件拼起来的。
// Node 24 内置的 zstdDecompressSync / createZstdDecompress 只解第一帧就停，
// 一个 43 KB 的会话只能解出 331 字节一行——所以得自己走帧边界。
//
// 只依赖 node:zlib，不 import DSH 的任何包；插件、独立脚本都能用这份。
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const SKIPPABLE_MIN = 0x184d2a50
const SKIPPABLE_MAX = 0x184d2a5f

/** 单帧长度；返回 0 表示数据不够 / 不认识。 */
export function frameLength(buf, offset = 0) {
  if (offset + 8 > buf.length) return 0
  const magic = buf.readUInt32LE(offset)

  // 可跳过帧：4 字节 magic + 4 字节长度 + 数据
  if (magic >= SKIPPABLE_MIN && magic <= SKIPPABLE_MAX) {
    const size = buf.readUInt32LE(offset + 4)
    if (offset + 8 + size > buf.length) return 0
    return 8 + size
  }
  if (magic !== ZSTD_MAGIC) return 0

  let p = offset + 4
  if (p + 1 > buf.length) return 0
  const descriptor = buf[p++]
  const fcsFlag = descriptor >>> 6
  const singleSegment = (descriptor >>> 5) & 1
  const checksum = (descriptor >>> 2) & 1
  const dictFlag = descriptor & 3
  if ((descriptor >>> 3) & 1) return 0 // 保留位必须为 0

  if (!singleSegment) p += 1 // Window_Descriptor
  p += [0, 1, 2, 4][dictFlag] // Dictionary_ID
  p += fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag]

  // 走 block 直到 Last_Block
  for (;;) {
    if (p + 3 > buf.length) return 0
    const blockHeader = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16)
    p += 3
    const last = blockHeader & 1
    const type = (blockHeader >>> 1) & 3
    const size = blockHeader >>> 3
    if (type === 3) return 0 // 保留类型，说明走错了
    p += type === 1 ? 1 : size // RLE 块只存 1 字节
    if (p > buf.length) return 0
    if (last) break
  }

  if (checksum) p += 4
  if (p > buf.length) return 0
  return p - offset
}

/** 拆出所有帧的 [offset, length]。 */
export function listFrames(buf) {
  const frames = []
  let offset = 0
  while (offset < buf.length) {
    const length = frameLength(buf, offset)
    if (length <= 0) break
    frames.push([offset, length])
    offset += length
  }
  return { frames, consumed: offset, trailing: buf.length - offset }
}

/** 解出所有帧拼起来的文本（等价于 DSH 看到的 JSONL）。 */
export function decodeAll(buf) {
  const { frames } = listFrames(buf)
  const chunks = []
  for (const [offset, length] of frames) {
    const magic = buf.readUInt32LE(offset)
    if (magic >= SKIPPABLE_MIN && magic <= SKIPPABLE_MAX) continue
    chunks.push(zstdDecompressSync(buf.subarray(offset, offset + length)))
  }
  return { text: Buffer.concat(chunks).toString('utf8'), frameCount: frames.length }
}

/** 按行切 JSONL，坏行留着标记但不抛。 */
export function decodeLines(buf) {
  const { text, frameCount } = decodeAll(buf)
  const lines = []
  let bad = 0
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (!line) continue
    try { lines.push(JSON.parse(line)) }
    catch { bad++ }
  }
  return { lines, frameCount, badLines: bad, text }
}
