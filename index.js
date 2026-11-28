// DSH Session Doctor — 给 agent 自己用的会话医生。
//
// 两个工具：
//   session_doctor_scan   列出会话，标出大到会出事的那些
//   session_doctor_fold   把早期历史折叠掉，让打不开的会话重新能用
//
// 读：逐帧解多帧 zstd（lib/zstd-frames.mjs），不依赖 DSH 的任何包，也不整份驻留。
// 写：走 ctx.sessionPersistence（DSH 官方服务），不碰文件字节。
//
// 写入前：做文件指纹 → 建备份 → 写 → 核对事件数与尾部类型。
// 预演给的那份指纹，执行时必须原样对上；对不上就拒绝，要求重新预演。
import { copyFileSync, existsSync, statSync } from 'node:fs'

import { diagnose, roughTokens, DEFAULT_MAX_BYTES } from './lib/diagnose.mjs'
import {
  planSession, buildTruncationEvents, getSummary,
  DEFAULT_KEEP_TURNS, MAX_KEEP_TURNS, MAX_SUMMARY_BYTES,
} from './lib/fold.mjs'
import { listSessions, resolveSession, humanBytes, dshHome, DANGER_BYTES, WARN_BYTES } from './lib/scan.mjs'

// @deepseek-ai/dsh-tools 在「插件装进 packages/local」这种布局下裸名解析不到，
// 所以先试裸名，失败就退回随包附带的桥接层（它去 DSH 安装目录找那份）。
let defineTool
try {
  ({ defineTool } = await import('@deepseek-ai/dsh-tools'))
} catch {
  ({ defineTool } = await import('./lib/dsh-tools-bridge.mjs'))
}

export const name = 'dsh-session-doctor'
export const inject = ['tools']

const output = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}
const json = value => JSON.stringify(value, null, 2)

/** 估一个事件的 token 数。拿不到官方 meter 时用它——宁可高估，低估会让摘要过不了检查。 */
const eventTokens = event => roughTokens(JSON.stringify(event?.data ?? event))
const messageTokens = message => roughTokens(JSON.stringify(message))

function stamp() {
  const d = new Date()
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/**
 * 文件指纹：体积 + 修改时间 + 事件数 + 末 seq。
 * 不做内容哈希——那要把整份文件再读一遍，代价和收益不成比例；
 * 这几样任何一次追加都会动，够用来发现「预演之后有人写过」。
 */
function fingerprint(file, report) {
  const st = statSync(file)
  return {
    bytes: st.size,
    mtimeMs: Math.round(st.mtimeMs),
    events: report.events,
    lastSeq: report.lastSeq,
  }
}

function sameFingerprint(a, b) {
  return a.bytes === b.bytes && a.mtimeMs === b.mtimeMs
    && a.events === b.events && a.lastSeq === b.lastSeq
}

function diffFingerprint(before, after) {
  const changed = []
  for (const key of ['bytes', 'mtimeMs', 'events', 'lastSeq']) {
    if (before[key] !== after[key]) changed.push(`${key}: ${before[key]} → ${after[key]}`)
  }
  return changed
}

/** 写完之后重新读一遍，确认「多出来的正好是这四条，别的一个没动」。 */
async function verifyAppend(persistence, sessionId, beforeCount, appended) {
  let handle
  try {
    handle = await persistence.open(sessionId, 'read')
    const read = await handle.read()
    const events = read.events ?? []
    const tail = events.slice(-appended.length)
    return {
      eventCount: events.length,
      expectedCount: beforeCount + appended.length,
      tailTypes: tail.map(e => e.type),
      ok: events.length === beforeCount + appended.length
        && tail.every((event, index) => event.type === appended[index].type),
    }
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error) }
  } finally {
    if (handle) { try { await handle.close() } catch { /* ignore */ } }
  }
}

export function apply(ctx, config = {}) {
  const home = () => dshHome(config.home)
  const maxDiagBytes = () => Number(config.maxDiagBytes) > 0 ? Number(config.maxDiagBytes) : DEFAULT_MAX_BYTES
  const service = serviceName => { try { return ctx.get(serviceName) } catch { return undefined } }

  const tool = (toolName, description, parameters, fn) => ctx.tools.register(defineTool({
    name: toolName,
    description,
    parameters,
    output,
    async execute(input) {
      try { return json({ ok: true, data: await fn(input ?? {}) }) }
      catch (error) { return json({ ok: false, error: error.code ?? 'error', message: error.message }) }
    },
  }))

  tool('session_doctor_scan',
    'List DSH sessions sorted by size, largest first. Reads directory metadata only (no decompression), '
    + 'so 900 sessions take under a second. level=danger means the session is big enough that opening it '
    + 'is likely to stall or fail; these thresholds are rules of thumb, not official limits. '
    + 'Use this first when someone says a session will not open.',
    {
      minMb: { type: 'number', description: 'Only show sessions larger than this, in MB. Default 0.' },
      limit: { type: 'number', description: 'Max rows to return. Default 20, max 200.' },
    },
    ({ minMb, limit }) => {
      const all = listSessions(home(), { minBytes: Math.max(0, Number(minMb) || 0) * 1024 * 1024 })
      const shown = all.slice(0, Math.min(Math.max(Number(limit) || 20, 1), 200))
      return {
        total: all.length,
        dangerThresholdMb: DANGER_BYTES / 1048576,
        warnThresholdMb: WARN_BYTES / 1048576,
        thresholdNote: 'Rules of thumb from field use, not documented DSH limits.',
        sessions: shown.map(s => ({
          title: s.title ?? '(untitled)',
          session: s.id,
          size: humanBytes(s.bytes),
          workspace: s.workspace,
          level: s.level,
          modified: s.modified,
        })),
        note: all.length > shown.length ? `${all.length} total, showing first ${shown.length}` : undefined,
      }
    })

  tool('session_doctor_fold',
    'Fold away a session\'s early history so an oversized session opens again. '
    + 'Nothing is deleted by the plugin: original events stay in the file and remain readable by seq; '
    + 'only a compaction summary event is appended that marks the covered range as replaced. '
    + 'The visible surface shrinks, the raw log file does not. '
    + 'Works on already-folded sessions too (it judges by surface position, not by source age) '
    + 'and replaces older checkpoints when needed — replacing an existing checkpoint requires '
    + 'an explicit summary, otherwise it is refused. '
    + 'Writes a file backup next to the session before appending, then re-reads the log and verifies. '
    + 'Default is a dry run — pass confirm:true (with the fingerprint from the dry run) to actually write. '
    + 'Requires the DSH runtime to expose both sessionPersistence and sessions services.',
    {
      session: { type: 'string', required: true, description: 'Session title or ID (fuzzy match supported)' },
      keepTurns: { type: 'number', description: `How many completed turns to keep at the end. Default ${DEFAULT_KEEP_TURNS}, max ${MAX_KEEP_TURNS}.` },
      confirm: { type: 'boolean', description: 'true writes the change; omit or false only previews.' },
      fingerprint: { type: 'string', description: 'Required with confirm:true. Pass preview.fingerprint.token verbatim from the dry run.' },
      summary: { type: 'string', description: `Optional hand-written summary of the folded history (max ${MAX_SUMMARY_BYTES} bytes). Required when the fold would replace an existing checkpoint.` },
    },
    async ({ session: query, keepTurns, confirm, summary, fingerprint: fingerToken }) => {
      const keep = Math.min(Math.max(Number(keepTurns) || DEFAULT_KEEP_TURNS, 1), MAX_KEEP_TURNS)
      const target = resolveSession(home(), query)

      // ── 体检：坏文件不往上走 ──
      const report = diagnose(target.file, { maxBytes: maxDiagBytes() })
      if (report.truncated) {
        return {
          folded: false,
          diagnosis: 'too_large_to_inspect',
          ...basicHeader(target, report),
          hint: `文件 ${humanBytes(target.bytes)} 超过诊断预算 ${humanBytes(maxDiagBytes())}，`
            + '本次没有整份解压。抬 config.maxDiagBytes 之后再试，或者先确认它是不是真的打不开。',
        }
      }
      if (report.verdict !== 'readable') {
        return {
          folded: false,
          diagnosis: 'log_damaged',
          ...basicHeader(target, report),
          hint: `会话状态 ${report.verdict}（尾残／坏行／seq 断层）。折叠不会修好这种损坏，可能让情况更糟——`
            + '先备份原文件，再用其它手段排查。',
        }
      }

      const persistence = service('sessionPersistence')
      const store = service('sessions')
      if (!persistence) throw new Error('这个 DSH 没有暴露 sessionPersistence 服务，只能诊断不能折叠。')

      const before = fingerprint(target.file, report)

      // ── 拿平面 ──
      let detached
      let events
      try {
        detached = await readDetached(persistence, store, target)
        events = detached.events
      } catch (error) {
        const message = String(error?.message ?? error)
        if (/requires a message projection|invalid seed event/.test(message)) {
          return {
            folded: false,
            diagnosis: 'missing_projection',
            ...basicHeader(target, report),
            hint: '这条会话里有「图片卸载」之类的投影事件，但这个 DSH 没加载对应的投影插件，'
              + '硬折会丢掉那部分信息。装回 dsh-compaction-image-offload 之后再试。',
            cause: message,
          }
        }
        return {
          folded: false,
          diagnosis: 'no_surface',
          ...basicHeader(target, report),
          hint: '拿不到这条会话的表面投影（sessions 服务不可用或 prepare 失败），无法安全规划折叠。',
          cause: message,
        }
      }

      // ── 规划 ──
      const result = planSession(detached.session, {
        keepTurns: keep,
        foldRecentEdits: true,
        estimateEvent: eventTokens,
        events,
      })

      const header = {
        ...basicHeader(target, report),
        eventsLoaded: events.length,
        surfaceNodes: result.surfaceNodes,
        completedTurns: result.completedTurns,
      }

      if (!result.canApply) {
        return {
          folded: false,
          diagnosis: result.blocked === 'open_turn' ? 'turn_in_progress' : 'compaction_in_progress',
          ...header,
          hint: result.blocked === 'open_turn'
            ? '这条会话还有一轮没结束（可能正在被使用）。先让那一轮结束，或者关掉那个会话。'
            : '这条会话正处在折叠过程中，先别动。',
        }
      }
      if (!result.plan) {
        return {
          folded: false,
          diagnosis: result.reason === 'retention_window' ? 'nothing_to_fold'
            : result.reason === 'no_retention_anchor' ? 'no_retention_anchor'
              : 'no_safe_span',
          ...header,
          protectedCheckpoints: result.protectedCheckpoints ?? 0,
          reason: result.reason ?? 'no_safe_span',
          hint: result.reason === 'retention_window' ? '轮次已经不多于要保留的数量，不需要折叠。'
            : result.reason === 'no_retention_anchor'
              ? '没找到「保留窗口从哪儿开始」的锚点（可能表面上全是替换节点）。为了不误伤最近的经历，拒绝折叠。'
              : '没有可安全折叠的区间（检查点全被保护住了，或工具调用配对不齐）。',
        }
      }

      const plan = result.plan
      const needsSummary = Boolean(plan.replacedCheckpoints)

      // 预演也要提前算出摘要——替换旧检查点时这里就会抛错，而不是等到写入那一步。
      let summaryText
      try {
        summaryText = getSummary(plan, summary)
      } catch (error) {
        return {
          folded: false,
          diagnosis: 'summary_required',
          ...header,
          replacedCheckpoints: plan.replacedCheckpoints,
          hint: '这次折叠会盖掉已有的旧摘要，必须自己写一份 summary 传进来，不能让它被悄悄替换掉。',
          cause: String(error?.message ?? error),
        }
      }

      const built = buildTruncationEvents({
        plan,
        lastSeq: result.lastSeq,
        summary: summaryText,
        estimateMessage: messageTokens,
      })

      const preview = {
        ...header,
        keepTurns: keep,
        keepTurnsRange: [plan.keepFrom, plan.keepTo],
        foldSeqRange: [plan.startSeq, plan.endSeq],
        foldedNodes: plan.span.length,
        replacedCheckpoints: plan.replacedCheckpoints,
        recentEditsFolded: plan.recentEditsFolded,
        injectedSystemFolded: plan.injectedSystemFolded,
        surfaceAfter: plan.afterNodes,
        surfaceTokensBefore: plan.surfaceTokens,
        shadowedTokens: plan.shadowedTokenCount,
        checkpointTokens: built.checkpointTokens,
        warnings: [
          plan.injectedSystemFolded > 0
            ? `会折掉 ${plan.injectedSystemFolded} 条 system/developer 注入。其中可能有热记忆、runtime-context 之类可重新生成的东西，`
              + '也可能夹着身份设定或长期约束——DSH 侧没有标记可以把两者分开，只能由人确认。'
            : null,
          needsSummary
            ? `会替换 ${plan.replacedCheckpoints} 个已有检查点（旧摘要）。执行时必须提供 summary，否则拒绝。`
            : null,
          '原始事件不会被删除；但日志文件本身不会变小，折叠只影响可见表面。',
          'token 数是估算值（按字节 / 2.2），不是模型真实计数。',
        ].filter(Boolean),
        fingerprint: { ...before, token: JSON.stringify(before) },
        note: '要执行就带上 confirm:true 和 fingerprint（原样抄 preview.fingerprint.token）。',
      }

      if (confirm !== true) return { folded: false, preview }

      // ── 执行前：指纹必须与预演一致 ──
      if (typeof fingerToken !== 'string' || !fingerToken.trim()) {
        return {
          folded: false,
          diagnosis: 'fingerprint_required',
          ...preview,
          hint: 'confirm:true 必须同时带上预演给出的 fingerprint，用来确认「预演之后这条会话没被动过」。',
        }
      }
      let supplied
      try { supplied = JSON.parse(fingerToken) } catch {
        return { folded: false, diagnosis: 'fingerprint_invalid', hint: 'fingerprint 不是预演返回的那串 JSON。' }
      }
      const nowReport = diagnose(target.file, { maxBytes: maxDiagBytes() })
      const nowFinger = fingerprint(target.file, nowReport)
      if (!sameFingerprint(supplied, nowFinger) || !sameFingerprint(before, nowFinger)) {
        return {
          folded: false,
          diagnosis: 'session_changed',
          changed: diffFingerprint(supplied, nowFinger),
          hint: '预演之后这条会话被改过（可能正在使用，或另一个进程写过）。为了不折错位置，拒绝执行——请重新预演。',
        }
      }

      // ── 备份 ──
      const backupFile = `${target.file}.bak-before-fold-${stamp()}`
      if (existsSync(backupFile)) throw new Error(`备份文件已存在，先处理它：${backupFile}`)
      copyFileSync(target.file, backupFile)
      const backupBytes = statSync(backupFile).size
      if (backupBytes !== before.bytes) {
        throw new Error(`备份校验失败（源 ${before.bytes} 字节，备份 ${backupBytes} 字节），已中止，没有写入任何东西。`)
      }

      // ── 写入 ──
      let writeHandle
      try {
        writeHandle = await persistence.open(target.id, 'write')
        await writeHandle.append(built.events)
      } catch (error) {
        const message = String(error?.message ?? error)
        if (/already owned|locked|busy/i.test(message)) {
          throw new Error(`这条会话正在被别的进程写入（可能正开着）。先关掉那个会话再试。\n备份已建好：${backupFile}`)
        }
        throw new Error(`${message}\n备份已建好：${backupFile}`)
      } finally {
        if (writeHandle) { try { await writeHandle.close() } catch { /* 关不掉不影响已写入的 */ } }
      }

      // ── 写后校验 ──
      const verified = await verifyAppend(persistence, target.id, before.events, built.events)

      return {
        folded: true,
        ...preview,
        appended: built.events.length,
        appendedSeqs: built.events.map(e => e.seq),
        backup: backupFile,
        verify: verified,
        rollback: `完全退出 DSH，然后把 ${backupFile} 复制回 ${target.file}（覆盖），再重新打开 DSH。`,
        note: verified.ok
          ? '完成并已核对：多出来的正好是这四条，原始事件一条没少。重新打开会话即可看到折叠后的上下文。'
          : '写入已提交，但写后核对没通过——先别继续操作，按 rollback 恢复，并把上面的 verify 结果发出来。',
      }
    })
}

function basicHeader(target, report) {
  return {
    title: target.title ?? '(untitled)',
    session: target.id,
    file: target.file,
    size: humanBytes(target.bytes),
    fileEvents: report.events,
    alreadyFolded: report.alreadyFolded,
    verdict: report.verdict,
  }
}

async function readDetached(persistence, store, target) {
  let handle
  let events
  try {
    handle = await persistence.open(target.id, 'read')
    const read = await handle.read()
    events = read.events
    if (!store || typeof store.prepare !== 'function') {
      throw new Error('sessions 服务不可用，拿不到表面投影')
    }
    const session = store.prepare(target.id, {
      eventState: 'detached',
      seed: events,
      meta: handle.header,
      inheritedEventCount: handle.inheritedEventCount ?? 0,
    })
    return { session, events }
  } finally {
    if (handle) { try { await handle.close() } catch { /* ignore */ } }
  }
}
