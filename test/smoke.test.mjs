// 自包含测试：不依赖 DSH，造一套假数据来跑。
// 运行：node --test test/smoke.test.mjs
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

import { frameLength, listFrames, decodeAll, decodeLines } from '../lib/zstd-frames.mjs'
import { listSessions, resolveSession, workspaceNames, sessionTitle, humanBytes } from '../lib/scan.mjs'
import { diagnose, roughTokens } from '../lib/diagnose.mjs'
import { planSession, buildTruncationEvents, getSummary } from '../lib/fold.mjs'

// ---------- 造数据的小工具 ----------

/** 把一串 JSON 事件压成「一帧一条」的格式，跟 DSH 写盘时一样。 */
function multiframe(events) {
  return Buffer.concat(events.map(e => zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n', 'utf8'))))
}

function makeHome() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-doctor-'))
  const project = '--C-Users-test-my-workspace--'
  const sessionDir = join(home, 'sessions', project, 'session-aaaaaaaa-1111-2222-3333-444444444444')
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(join(home, 'storages', 'session_projcache', 'sessions'), { recursive: true })

  const events = [
    { type: 'session', version: 4, id: 'aaaaaaaa-1111-2222-3333-444444444444', cwd: 'C:\\Users\\test\\my-workspace' },
    { type: 'sandbox/mode', seq: 0, time: 1, data: { mode: 'danger-full-access' } },
    { type: 'turn/start', seq: 1, time: 2, data: { turn: 0 } },
    { type: 'user/message', seq: 2, time: 3, data: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
    { type: 'assistant/message', seq: 3, time: 4, data: { message: { content: [{ type: 'text', text: 'hi' }] } } },
    { type: 'turn/end', seq: 4, time: 5, data: { turn: 0 } },
  ]
  writeFileSync(join(sessionDir, 'session.v4.jsonl.zstd'), multiframe(events))

  writeFileSync(join(home, 'storages', 'workspace.json'), JSON.stringify({
    unit: 'workspace',
    global: { initialized: true, defaultWorkspaceId: 'ws-1', workspaceIds: ['ws-1'] },
    tables: {
      workspaces: {
        'ws-1': {
          path: 'C:\\Users\\test\\my-workspace',
          title: 'my-workspace',
          sessionIds: ['session-aaaaaaaa-1111-2222-3333-444444444444'],
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      },
    },
  }, null, 2))

  // 标题缓存刻意写成「格式化过的 JSON」——用正则去抠会失败的正是这种
  writeFileSync(join(home, 'storages', 'session_projcache', 'sessions', 'aaaaaaaa-1111-2222-3333-444444444444.json'),
    JSON.stringify({ version: 1, record: { rows: { title: { val: 'Test session' } } } }, null, 2))

  return { home, sessionDir, project }
}

// ---------- zstd 帧解析 ----------

test('单帧：内置 API 和多帧解析器结果一致', () => {
  const one = zstdCompressSync(Buffer.from('{"a":1}\n'))
  assert.equal(frameLength(one, 0), one.length)
  assert.equal(decodeAll(one).text, '{"a":1}\n')
})

test('多帧：本包解出全部帧（内置 API 的行为随 Node 版本而变）', () => {
  const events = [{ n: 1 }, { n: 2 }, { n: 3 }]
  const buf = multiframe(events)

  // Node 22.x：zstdDecompressSync 只解第一帧（静默截断）。
  // Node 24.x：会解开全部帧。
  // 所以只记录它，不拿它当断言——本包自己走帧边界，两种版本都得对。
  const builtinLines = zstdDecompressSync(buf).toString('utf8').trim().split('\n').filter(Boolean).length
  assert.ok(builtinLines >= 1 && builtinLines <= events.length,
    `内置 API 解出 ${builtinLines} 帧，超出 1..${events.length} 的预期范围`)

  const { frames } = listFrames(buf)
  assert.equal(frames.length, 3)

  const all = decodeAll(buf)
  assert.equal(all.frameCount, 3)
  const lines = all.text.trim().split('\n').map(l => JSON.parse(l))
  assert.deepEqual(lines.map(l => l.n), [1, 2, 3])
})

test('帧边界覆盖整个文件，不留尾巴', () => {
  const buf = multiframe([{ a: 1 }, { a: 2 }, { a: 3 }, { a: 4 }])
  const { consumed, trailing } = listFrames(buf)
  assert.equal(consumed, buf.length)
  assert.equal(trailing, 0)
})

test('残帧：尾部多出半个帧时 trailing 不为 0', () => {
  const buf = multiframe([{ a: 1 }, { a: 2 }])
  const chopped = Buffer.concat([buf, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00])])
  const { frames, trailing } = listFrames(chopped)
  assert.equal(frames.length, 2)
  assert.ok(trailing > 0)
})

test('decodeLines 遇到坏 JSON 只计数，不抛', () => {
  const buf = Buffer.concat([
    zstdCompressSync(Buffer.from('{"ok":true}\n')),
    zstdCompressSync(Buffer.from('{not json}\n')),
  ])
  const result = decodeLines(buf)
  assert.equal(result.lines.length, 1)
  assert.equal(result.badLines, 1)
})

// ---------- 扫目录 ----------

test('扫会话：找得到、按体积降序、标题解析得出来', () => {
  const { home } = makeHome()
  try {
    const all = listSessions(home)
    assert.equal(all.length, 1)
    assert.equal(all[0].title, 'Test session')
    assert.equal(all[0].workspace, 'my-workspace')
    assert.equal(all[0].level, 'ok')
    assert.ok(all[0].bytes > 0)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('模糊匹配：唯一命中就返回，多命中就报歧义', () => {
  const { home } = makeHome()
  try {
    const hit = resolveSession(home, 'Test session')
    assert.equal(hit.id, 'session-aaaaaaaa-1111-2222-3333-444444444444')
    assert.throws(() => resolveSession(home, 'no such thing'), /没有找到/)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('workspace.json 缺失时不影响扫会话', () => {
  const { home } = makeHome()
  try {
    rmSync(join(home, 'storages', 'workspace.json'))
    assert.equal(workspaceNames(home).size, 0)
    assert.equal(sessionTitle(home, 'aaaaaaaa-1111-2222-3333-444444444444'), 'Test session')
    assert.equal(listSessions(home).length, 1)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

// ---------- 体检 ----------

test('体检：健康会话判 readable', () => {
  const { home, sessionDir } = makeHome()
  try {
    const report = diagnose(join(sessionDir, 'session.v4.jsonl.zstd'))
    assert.equal(report.verdict, 'readable')
    assert.equal(report.events, 6)
    assert.equal(report.turns, 1)
    assert.equal(report.seqGaps, 0)
    assert.equal(report.badLines, 0)
    assert.equal(report.alreadyFolded, false)
    assert.ok(report.tokens > 0)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('体检：尾部残帧判 tail_damaged', () => {
  const { home, sessionDir } = makeHome()
  try {
    const file = join(sessionDir, 'session.v4.jsonl.zstd')
    appendFileSync(file, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00]))
    const report = diagnose(file)
    assert.equal(report.verdict, 'tail_damaged')
    assert.ok(report.trailingBytes > 0)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('体检：超大数据不解压，直接标记 truncated 且 verdict 不是 undefined', () => {
  const { home, sessionDir } = makeHome()
  try {
    const report = diagnose(join(sessionDir, 'session.v4.jsonl.zstd'), { maxBytes: 10 })
    assert.equal(report.truncated, true)
    assert.equal(report.events, undefined)
    assert.equal(report.verdict, 'too_large', 'verdict 必须有值，不能是 undefined')
    assert.ok(report.frames > 0, '不解压也要能报帧数')
    assert.ok(typeof report.note === 'string' && report.note.length > 0)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

// ---------- 折叠规划（用假的 session 对象） ----------

/**
 * 造一条 n 轮的干净会话。
 * 注意：DSH 的 events 数组**不含 header**——header 是 handle.header 单独给的。
 * 所以 seq 从 0 开始，正好等于数组下标，planSession 就是按下标索取的。
 */
function turnsSession(n) {
  const events = [
    { type: 'sandbox/mode', seq: 0, time: 1, data: { mode: 'danger-full-access' } },
  ]
  let seq = 1
  for (let t = 0; t < n; t++) {
    events.push({ type: 'turn/start', seq: seq++, time: 1, data: { turn: t } })
    events.push({ type: 'user/message', seq: seq++, time: 1, data: { role: 'user', content: [{ type: 'text', text: 'q' + t }] } })
    events.push({ type: 'assistant/message', seq: seq++, time: 1, data: { message: { content: [{ type: 'text', text: 'a' + t }] } } })
    events.push({ type: 'turn/end', seq: seq++, time: 1, data: { turn: t } })
  }
  return events
}

/** 没折过的会话：所有事件都在表面上 */
function plainSession(events) {
  return {
    id: 'x',
    surface: { nodes: events.map(e => e.seq) },
    snapshotEvents: () => events,
  }
}

const costOne = () => 1

test('折叠：轮次不够就拒绝', () => {
  const events = turnsSession(5)
  const result = planSession(plainSession(events), { keepTurns: 20, foldRecentEdits: true, estimateEvent: costOne, events })
  assert.equal(result.plan, null)
  assert.equal(result.reason, 'retention_window')
  assert.equal(result.completedTurns, 5)
})

test('折叠：正常规划，保住会话初始化事件', () => {
  const events = turnsSession(30)
  const result = planSession(plainSession(events), { keepTurns: 10, foldRecentEdits: true, estimateEvent: costOne, events })
  assert.equal(result.canApply, true)
  assert.ok(result.plan, '应该能折')
  assert.equal(result.plan.keepFrom, 20)
  assert.equal(result.plan.keepTo, 29)
  // 不能折掉 seq 0 的初始化事件
  assert.ok(!result.plan.span.includes(0), '初始化事件必须保住')
  assert.ok(result.plan.afterNodes < result.surfaceNodes)
})

test('折叠：半开的工具调用处不下刀', () => {
  const events = turnsSession(30)
  // 在中间塞一个永远没有回执的工具调用
  const target = events.find(e => e.type === 'assistant/message' && e.data.message.content[0].text === 'a3')
  target.data.message.content.push({ type: 'tool-call', id: 'never-returns' })
  const result = planSession(plainSession(events), { keepTurns: 10, foldRecentEdits: true, estimateEvent: costOne, events })
  if (result.plan) {
    assert.ok(!result.plan.span.includes(target.seq), '不能把未结的工具调用折进去')
  } else {
    assert.ok(['unbalanced_tools', 'no_safe_span', 'retention_window'].includes(result.reason))
  }
})

test('折叠：生成的四条事件 seq 连续、surfaceOp 正确', () => {
  const events = turnsSession(30)
  const result = planSession(plainSession(events), { keepTurns: 10, foldRecentEdits: true, estimateEvent: costOne, events })
  assert.ok(result.plan)
  const plan = result.plan

  const built = buildTruncationEvents({
    plan,
    lastSeq: result.lastSeq,
    summary: 'test summary',
    estimateMessage: costOne,
  })

  assert.equal(built.events.length, 4)
  assert.deepEqual(built.events.map(e => e.type), [
    'compaction/start', 'compaction/summary', 'user/message', 'compaction/end',
  ])
  assert.deepEqual(built.events.map(e => e.seq), [
    result.lastSeq + 1, result.lastSeq + 2, result.lastSeq + 3, result.lastSeq + 4,
  ])
  const replacement = built.events[2]
  assert.deepEqual(replacement.surfaceOp, { op: 'replace', startSeq: plan.startSeq, endSeq: plan.endSeq })
  const summaryEvent = built.events[1]
  assert.deepEqual(summaryEvent.data.shadowedRange, { start: plan.startSeq, end: plan.endSeq })
  assert.deepEqual(summaryEvent.data.shadowedSeqs, plan.span)
})

test('折叠：摘要比被折叠的部分还大时拒绝（不能白折）', () => {
  const events = turnsSession(30)
  const result = planSession(plainSession(events), { keepTurns: 10, foldRecentEdits: true, estimateEvent: costOne, events })
  assert.ok(result.plan)
  const huge = 'x'.repeat(10000)
  assert.throws(() => buildTruncationEvents({
    plan: result.plan,
    lastSeq: result.lastSeq,
    summary: huge,
    estimateMessage: m => roughTokens(JSON.stringify(m)),
  }), /摘要未减少上下文占用|未减少/)
})

test('折叠：没有任何完成的轮次时不写入', () => {
  const events = [
    { type: 'sandbox/mode', seq: 0, time: 1, data: {} },
    { type: 'turn/start', seq: 1, time: 1, data: { turn: 0 } },
    { type: 'user/message', seq: 2, time: 1, data: { role: 'user', content: [] } },
  ]
  const result = planSession(plainSession(events), { keepTurns: 1, foldRecentEdits: true, estimateEvent: costOne, events })
  assert.equal(result.canApply, false)
  assert.equal(result.blocked, 'open_turn')
})

// ---------- 小工具 ----------

test('roughTokens 随文本长度单调增', () => {
  assert.ok(roughTokens('a'.repeat(100)) > roughTokens('a'.repeat(10)))
  assert.ok(roughTokens('') >= 1)
})

test('humanBytes 三种量级', () => {
  assert.equal(humanBytes(512), '512 B')
  assert.equal(humanBytes(2048), '2 KB')
  assert.equal(humanBytes(3 * 1024 * 1024), '3.0 MB')
})

// ---------- v0.1.1：保护性回归 ----------

test('折叠：表面全是替换节点、找不到保留锚点时拒绝', () => {
  // 模拟「最近这段全靠编辑维持」：保留窗口之后的每个节点都是替换节点。
  // 旧代码这时会把 keepIndex 落在 surface.length，于是保留窗口也被折掉。
  const events = turnsSession(30)
  const anchorTurn = events.find(e => e.type === 'turn/start' && e.data.turn === 20)
  for (const event of events) {
    if (event.seq >= anchorTurn.seq) {
      event.surfaceOp = { op: 'replace', startSeq: event.seq, endSeq: event.seq }
      event.sourceEventSeqs = [event.seq - 1]
    }
  }
  const result = planSession(plainSession(events), {
    keepTurns: 10, foldRecentEdits: true, estimateEvent: costOne, events,
  })
  assert.equal(result.plan, null, '找不到锚点就不能出折叠方案')
  assert.equal(result.reason, 'no_retention_anchor')
})

test('摘要保护：要盖掉旧检查点却没给 summary 就拒绝', () => {
  assert.throws(
    () => getSummary({ replacedCheckpoints: 2, keepFrom: 1, keepTo: 3 }, undefined),
    /合并旧摘要必须提供/,
  )
})

test('摘要保护：自己写了 summary 就接受，并去掉首尾空白', () => {
  const text = getSummary({ replacedCheckpoints: 2, keepFrom: 1, keepTo: 3 }, '  我的摘要  ')
  assert.equal(text, '我的摘要')
})

test('摘要保护：没动旧检查点时不强制要 summary', () => {
  const text = getSummary({ replacedCheckpoints: 0, keepFrom: 1, keepTo: 3 }, undefined)
  assert.ok(text.length > 0)
  assert.match(text, /1–3/)
})
