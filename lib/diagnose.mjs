// 会话体检：解出所有 zstd 帧，数事件、数轮次、找坏帧。
//
// 只读。不解压超过 maxBytes 的文件（那会把内存撑爆），直接报「太大，别在这层解」。
import { readFileSync, statSync } from 'node:fs'
import { listFrames, decodeLines } from './zstd-frames.mjs'

/** 粗略估 token。没有官方 meter 时用它，宁高不宁低。 */
export function roughTokens(text) {
  return Math.ceil(Buffer.byteLength(text ?? '', 'utf8') / 2.2) + 1
}

// 默认不设上限：一个 78 MB 的会话解开约 1 GB，对现在的机器不算什么。
// 留着 maxBytes 参数是给「我只想知道帧数、别解压」这种场景用的，不是安全阀。
// 真的读到 OOM，交给调用方 catch 并给一句人话。
const DEFAULT_MAX_BYTES = Number.POSITIVE_INFINITY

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
      note: `${(bytes / 1048576).toFixed(1)} MB 超过本次上限 ${(maxBytes / 1048576).toFixed(0)} MB，`
        + '只做了帧级检查、没有整份解压（解压这个尺寸要 GB 级内存）。'
        + '要深查就传更大的 maxBytes。',
    }
  }

  const { lines, badLines } = decodeLines(buf)
  const kinds = new Map()
  let turns = 0
  let openTurns = 0
  let hasFold = false
  let lastSeq = -1
  let seqGaps = 0
  const pendingTools = new Set()
  let unpaired = 0

  for (const event of lines) {
    kinds.set(event.type, (kinds.get(event.type) || 0) + 1)
    if (event.type === 'turn/start') { turns++; openTurns++ }
    if (event.type === 'turn/end') openTurns--
    if (event.type === 'compaction/summary' || event.type === 'compaction/start') hasFold = true
    if (typeof event.seq === 'number') {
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

  return {
    ...base,
    events: lines.length,
    badLines,
    turns: Math.max(turns, 0),
    openTurns: Math.max(openTurns, 0),
    alreadyFolded: hasFold,
    seqGaps,
    unpairedToolResults: unpaired,
    openToolCalls: pendingTools.size,
    lastSeq,
    tokens: roughTokens(lines.map(e => JSON.stringify(e)).join('\n')),
    kinds: Object.fromEntries([...kinds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)),
    // 一句话判死：有这些现象，就别指望「折叠一下」能救
    verdict: trailing > 0 ? 'tail_damaged'
      : badLines > 0 ? 'bad_lines'
        : seqGaps > 0 ? 'seq_gap'
          : 'readable',
  }
}
