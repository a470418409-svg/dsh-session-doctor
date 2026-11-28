// 会话体检：逐帧解、边解边统计，不保留全文。
//
// 只读。两条硬约束：
//   1. 不把整份内容同时留在内存里（文件 → 解压文本 → 事件数组 → 再序列化，那是四份）。
//   2. 有显式体积上限，超过就只做帧级检查，不整份解压——不靠 catch OOM 兜底。
import { readFileSync, statSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import { listFrames } from './zstd-frames.mjs'

/** 粗略估 token。没有官方 meter 时用它，宁高不宁低。 */
export function roughTokens(text) {
  return Math.ceil(Buffer.byteLength(text ?? '', 'utf8') / 2.2) + 1
}

/**
 * 整份解压的上限。
 * 78 MB 的会话解出来约 1 GB，这是本机能吃下的量级；再往上就该让调用方
 * 明确抬预算，而不是默默把内存吃光。
 */
export const DEFAULT_MAX_BYTES = 256 * 1024 * 1024

/**
 * 体检一个会话文件。
 * @param {string} file - session.v4.jsonl.zstd 的绝对路径
 * @param {{maxBytes?: number}} [options]
 */
export function diagnose(file, { maxBytes = DEFAULT_MAX_BYTES } = {}) {
  const bytes = statSync(file).size
  const buf = readFileSync(file)
  const { frames, consumed, trailing } = listFrames(buf)

  const base = {
    file,
    bytes,
    frames: frames.length,
    frameBytesConsumed: consumed,
    // 尾部有解不完的字节 = 上次写入被打断（断电、进程被杀）
    trailingBytes: trailing,
    truncated: false,
  }

  if (bytes > maxBytes) {
    return {
      ...base,
      truncated: true,
      verdict: 'too_large',
      budgetBytes: maxBytes,
      note: `${(bytes / 1048576).toFixed(1)} MB 超过本次解压预算 ${(maxBytes / 1048576).toFixed(0)} MB，`
        + '只做了帧级检查、没有整份解压。要深查就显式抬 maxBytes。',
    }
  }

  const kinds = new Map()
  let events = 0
  let badLines = 0
  let turns = 0
  let openTurns = 0
  let hasFold = false
  let lastSeq = -1
  let firstSeq = null
  let seqGaps = 0
  let contentBytes = 0
  const pendingTools = new Set()
  let unpaired = 0

  // 逐帧解压、逐行喂进去，解完一帧就把那一段文本丢掉。
  // 只有正在处理的那一帧的文本在内存里，不累积。
  const scanText = text => {
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      if (!line) continue
      let event
      try { event = JSON.parse(line) } catch { badLines++; continue }
      events++
      contentBytes += Buffer.byteLength(line, 'utf8') + 1

      kinds.set(event.type, (kinds.get(event.type) || 0) + 1)
      if (event.type === 'turn/start') { turns++; openTurns++ }
      if (event.type === 'turn/end') openTurns--
      if (event.type === 'compaction/summary' || event.type === 'compaction/start') hasFold = true
      if (typeof event.seq === 'number') {
        if (firstSeq === null) firstSeq = event.seq
        if (lastSeq >= 0 && event.seq !== lastSeq + 1) seqGaps++
        lastSeq = event.seq
      }
      if (event.type === 'assistant/message') {
        for (const block of event.data?.message?.content ?? []) {
          if (block.type === 'tool-call' && block.id) pendingTools.add(block.id)
        }
      }
      if (event.type === 'tool/result') {
        const id = event.data?.message?.toolCallId
        if (id && !pendingTools.delete(id)) unpaired++
      }
    }
  }

  for (const [offset, length] of frames) {
    const magic = buf.readUInt32LE(offset)
    // skippable 帧里没有会话内容（DSH 偶尔塞元信息进去），跳过不解
    if (magic >= 0x184D2A50 && magic <= 0x184D2A5F) continue
    scanText(zstdDecompressSync(buf.subarray(offset, offset + length)).toString('utf8'))
  }

  return {
    ...base,
    events,
    badLines,
    turns: Math.max(turns, 0),
    openTurns: Math.max(openTurns, 0),
    alreadyFolded: hasFold,
    seqGaps,
    seqRange: [firstSeq, lastSeq >= 0 ? lastSeq : null],
    unpairedToolResults: unpaired,
    openToolCalls: pendingTools.size,
    lastSeq,
    // 用累加出来的字节数估，不再把整份事件重新序列化一遍
    tokens: Math.ceil(contentBytes / 2.2),
    kinds: Object.fromEntries([...kinds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)),
    // 一句话判死：有这些现象，就别指望「折叠一下」能救
    verdict: trailing > 0 ? 'tail_damaged'
      : badLines > 0 ? 'bad_lines'
        : seqGaps > 0 ? 'seq_gap'
          : 'readable',
  }
}
