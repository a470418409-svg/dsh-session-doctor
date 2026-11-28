import { randomUUID } from 'node:crypto'

export const DEFAULT_KEEP_TURNS = 100
export const MAX_KEEP_TURNS = 100_000
export const MAX_SUMMARY_BYTES = 32_768

export function validateKeepTurns(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_KEEP_TURNS) {
    throw new Error(`keepTurns 必须是 1 到 ${MAX_KEEP_TURNS} 的整数`)
  }
  return value
}

function inspectLog(events) {
  const coveredThrough = new Float64Array(events.length)
  coveredThrough.fill(-1)
  const turns = []
  let openTurn = null
  let compactionOpen = false
  for (const event of events) {
    if (event.type === 'turn/start') openTurn = { turn: event.data.turn, seq: event.seq }
    if (event.type === 'turn/end') {
      if (openTurn?.turn !== event.data.turn) throw new Error('轮次边界不匹配')
      turns.push(openTurn)
      openTurn = null
    }
    if (event.type === 'compaction/start') compactionOpen = true
    if (event.type === 'compaction/end' || event.type === 'session/end-seed') compactionOpen = false

    // surfaceOp 的两种写法：'append' 字符串，或省略（老数据/测试数据按追加算）。
    // 替换节点是 { op: 'replace' } 对象，来源可能横跨整条会话。
    const op = event.surfaceOp
    if (op === 'append' || op == null) coveredThrough[event.seq] = event.seq
    else if (op.op === 'replace') {
      // A checkpoint stood in for its cited history. Other rewrites may carry
      // new material, so their own append time also participates in retention.
      let latest = -1
      for (const seq of event.sourceEventSeqs) latest = Math.max(latest, coveredThrough[seq])
      if (latest < 0) throw new Error(`替换节点 seq ${event.seq} 缺少可追溯的表面来源`)
      coveredThrough[event.seq] = isCheckpoint(event) ? latest : Math.max(event.seq, latest)
    }
  }
  return { turns, openTurn, compactionOpen, coveredThrough }
}

function messageOf(event) {
  return event.type === 'user/message' ? event.data : event.data.message
}

function balancedCuts(events, surface) {
  const pending = new Set()
  const cuts = [true]
  for (const seq of surface) {
    const event = events[seq]
    const message = messageOf(event)
    if (event.type === 'assistant/message') {
      for (const block of message.content) {
        if (block.type !== 'tool-call') continue
        if (pending.has(block.id)) throw new Error(`seq ${seq} 包含重复的未结工具调用`)
        pending.add(block.id)
      }
    }
    if (event.type === 'tool/result' && !pending.delete(message.toolCallId)) {
      throw new Error(`seq ${seq} 的工具回执缺少对应调用`)
    }
    cuts.push(pending.size === 0)
  }
  return cuts
}

function isCheckpoint(event) {
  return event.type === 'user/message' && event.data.source?.kind === 'compact-checkpoint'
}

/** Plan against the official Session surface, in surface order. */
export function planSession(session, {
  keepTurns = DEFAULT_KEEP_TURNS,
  replaceCheckpoint = false,
  // 默认按「来源」判新旧。开着这个开关就改按「在表面上的位置」判——
  // 只要排在被保留窗口前面就能折，哪怕它是最近才编辑过的节点。
  // 74MB 那条会话表面上有大段近期替换，按来源判永远平安，但也永远折不动。
  foldRecentEdits = false,
  estimateEvent,
  events = session.snapshotEvents(),
} = {}) {
  validateKeepTurns(keepTurns)
  // 救援模式自动带上「替换旧检查点」。
  // 原来两个开关必须同时给，只给 --fold-recent-edits 时一遇到旧检查点就 no_safe_span，
  // 白跑一轮才知道——那是纯坑，不是安全边界。
  if (foldRecentEdits) replaceCheckpoint = true
  const surface = session.surface.nodes
  const { turns, openTurn, compactionOpen, coveredThrough } = inspectLog(events)
  const canApply = openTurn === null && !compactionOpen
  const blocked = compactionOpen ? 'open_compaction' : openTurn ? 'open_turn' : null
  const result = {
    sessionId: session.id,
    events: events.length,
    surfaceNodes: surface.length,
    completedTurns: turns.length,
    lastSeq: events.length - 1,
    canApply,
    blocked,
    plan: null,
  }
  if (turns.length <= keepTurns) return { ...result, reason: 'retention_window' }

  const keepFrom = turns[turns.length - keepTurns]
  // 保留窗口的边界：表面上第一个「来源已经进到保留窗里」的节点。
  // 不能拿 keepFrom.seq 直接 indexOf——那是 turn/start 的 seq，不是表面节点。
  // 边界只看「追加」节点的位置：替换节点的来源可能横跨整条会话
  // （系统头自己就是一次重写，来源能铺到末尾），拿来源判会把边界压到 idx 0。
  //
  // 找不到锚点时必须拒绝：那样 keepIndex 会停在 surface.length，
  // 于是每个节点都被判成「在保留窗口之前」，等于把最近的历史也一起折掉。
  //
  // 「追加节点」的判法：DSH 写盘时给每个表面事件带 surfaceOp。
  //   - 'append' 字符串 = 追加
  //   - 缺省（老数据/测试数据）= 按追加算
  //   - { op: 'replace' } = 替换，来源可能横跨整条会话，不能拿来当边界
  let keepIndex = -1
  for (let i = 1; i < surface.length; i++) {
    const ev = events[surface[i]]
    const op = ev?.surfaceOp
    const isAppend = op === 'append' || op == null
    if (isAppend && surface[i] >= keepFrom.seq) { keepIndex = i; break }
  }
  if (keepIndex < 0) {
    return { ...result, reason: 'no_retention_anchor', protectedCheckpoints: 0 }
  }
  const cuts = balancedCuts(events, surface)
  const prices = surface.map(seq => estimateEvent ? estimateEvent(events[seq]) : 1)
  let start = -1
  let weight = 0
  let best = { start: 0, end: 0, weight: 0 }
  let protectedCheckpoints = 0
  for (let i = 0; i < surface.length; i++) {
    const seq = surface[i]
    const event = events[seq]
    const checkpoint = isCheckpoint(event)
    const preRetention = foldRecentEdits
      ? i < keepIndex
      : coveredThrough[seq] < keepFrom.seq
    if (preRetention && checkpoint && !replaceCheckpoint) protectedCheckpoints++
    // 救援模式（foldRecentEdits）连中途注入的 system/developer 也一起折——
    // 那些是热记忆、runtime-context 之类的注入，正是要折掉的东西。
    // 系统头永远保住（i > 0），其余按普通节点处理。
    const eligible = foldRecentEdits
      ? i > 0 && preRetention && (!checkpoint || replaceCheckpoint)
      : preRetention
        && event.type !== 'system/message'
        && event.type !== 'developer/message'
        && (!checkpoint || replaceCheckpoint)
    if (!eligible) {
      start = -1
      weight = 0
      continue
    }
    if (start === -1 && cuts[i]) start = i
    if (start === -1) continue
    weight += prices[i]
    if (cuts[i + 1] && weight > best.weight) best = { start, end: i + 1, weight }
  }
  if (best.start === best.end) {
    return { ...result, protectedCheckpoints, reason: 'no_safe_span' }
  }

  const span = surface.slice(best.start, best.end)
  return {
    ...result,
    protectedCheckpoints,
    plan: {
      span,
      startSeq: span[0],
      endSeq: span.at(-1),
      keepFrom: keepFrom.turn,
      keepTo: turns.at(-1).turn,
      keepFromSeq: keepFrom.seq,
      keptNodes: surface.length - span.length,
      afterNodes: surface.length - span.length + 1,
      replacedCheckpoints: span.filter(seq => isCheckpoint(events[seq])).length,
      recentEditsFolded: span.filter(seq => coveredThrough[seq] >= keepFrom.seq).length,
      // 救援模式会连中途注入的 system/developer 一起折掉，
      // 那是热记忆、runtime-context 之类——必须让人知道，不能只给一个数字。
      injectedSystemFolded: span.filter(seq => {
        const t = events[seq]?.type
        return t === 'system/message' || t === 'developer/message'
      }).length,
      shadowedTokenCount: estimateEvent ? best.weight : null,
      surfaceTokens: estimateEvent ? prices.reduce((sum, price) => sum + price, 0) : null,
    },
  }
}

// Model-facing preview never returns the full seq list or message text.
export function summarizePlan(result) {
  if (!result.plan) return result
  const { span, ...plan } = result.plan
  return { ...result, plan: { ...plan, foldedNodes: span.length } }
}

export function getSummary(plan, supplied) {
  const text = supplied === undefined
    ? `部分早期对话已从当前上下文折叠，原始事件仍可按 seq 查阅。本次未提供历史摘要。保留最近已结束轮次 ${plan.keepFrom}–${plan.keepTo}。`
    : supplied.trim()
  if (!text || Buffer.byteLength(text, 'utf8') > MAX_SUMMARY_BYTES || text.includes('\0')) {
    throw new Error(`摘要须为非空 UTF-8 文本，最多 ${MAX_SUMMARY_BYTES} 字节`)
  }
  if (plan.replacedCheckpoints && supplied === undefined) {
    throw new Error('合并旧摘要必须提供已核对的 --summary 文件')
  }
  return text
}

/** RC.5 standalone transaction. The backend assigns physical framing. */
export function buildTruncationEvents({ plan, lastSeq, summary, estimateMessage, now = Date.now() }) {
  const { span, startSeq, endSeq, shadowedTokenCount } = plan
  const id = randomUUID()
  const lifecycle = { compactionId: id, turn: null }
  const body = [{ type: 'text', text: summary }]
  const checkpoint = {
    content: [
      { type: 'text', text: '以下为从本会话早期记录整理的历史摘要，供续接参考。旧记录可按 seq 查阅。' },
      ...body,
    ],
    source: { kind: 'compact-checkpoint', compactionId: id },
    role: 'user',
    id: randomUUID(),
  }
  const checkpointTokens = estimateMessage(checkpoint)
  if (!Number.isSafeInteger(shadowedTokenCount) || checkpointTokens >= shadowedTokenCount) {
    throw new Error(`摘要未减少上下文占用（约 ${checkpointTokens} ≥ ${shadowedTokenCount} tokens）`)
  }
  const event = (type, offset, data) => ({ type, seq: lastSeq + offset, time: now, data })
  return {
    checkpointTokens,
    events: [
      event('compaction/start', 1, lifecycle),
      event('compaction/summary', 2, {
        compactionId: id,
        summary: body,
        shadowedRange: { start: startSeq, end: endSeq },
        shadowedSeqs: span,
        shadowedTokenCount,
        provider: 'manual',
        model: 'manual',
      }),
      {
        ...event('user/message', 3, checkpoint),
        surfaceOp: { op: 'replace', startSeq, endSeq },
        sourceEventSeqs: [lastSeq + 1, lastSeq + 2, ...span],
      },
      event('compaction/end', 4, lifecycle),
    ],
  }
}
