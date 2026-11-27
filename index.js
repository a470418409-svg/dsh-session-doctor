// DSH Session Doctor — 给 agent 自己用的会话医生。
//
// 两个工具：
//   session_doctor_scan   列出会话，标出大到会出事的那些
//   session_doctor_fold   把早期历史折叠掉，让打不开的会话重新能用
//
// 读：自己解多帧 zstd（lib/zstd-frames.mjs），不依赖 DSH 的任何包。
// 写：走 ctx.sessionPersistence（DSH 官方服务），不碰文件字节。
//
// 折叠算法在 lib/fold.mjs —— 那是经过生产验证的那一套：
// 它按「表面位置」而不是「来源」判断新旧（foldRecentEdits），
// 所以**已经折叠过的会话照样能再折**；同时它会替换旧检查点、
// 在工具调用配对的边界上下刀、保住会话初始化事件。
import { readFileSync } from 'node:fs'

import { decodeLines } from './lib/zstd-frames.mjs'
import { diagnose, roughTokens } from './lib/diagnose.mjs'
import { planSession, buildTruncationEvents, DEFAULT_KEEP_TURNS, MAX_SUMMARY_BYTES } from './lib/fold.mjs'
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

export function apply(ctx, config = {}) {
  const home = () => dshHome(config.home)
  const service = name => { try { return ctx.get(name) } catch { return undefined } }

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
    + 'is likely to stall or fail. Use this first when someone says a session will not open.',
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
    + 'Nothing is deleted: the original events stay in the file and remain readable by seq; '
    + 'only a compaction summary event is appended that marks the covered range as replaced. '
    + 'Works on already-folded sessions too (it judges by surface position, not by source age) '
    + 'and replaces older checkpoints when needed. '
    + 'Default is a dry run — pass confirm:true to actually write. '
    + 'Requires the DSH runtime to expose both sessionPersistence and sessions services.',
    {
      session: { type: 'string', required: true, description: 'Session title or ID (fuzzy match supported)' },
      keepTurns: { type: 'number', description: `How many completed turns to keep at the end. Default ${DEFAULT_KEEP_TURNS}.` },
      confirm: { type: 'boolean', description: 'true writes the change; omit or false only previews.' },
      summary: { type: 'string', description: `Optional hand-written summary of the folded history (max ${MAX_SUMMARY_BYTES} bytes). Omit to get an honest auto-generated note that makes no claims.` },
    },
    async ({ session: query, keepTurns, confirm, summary }) => {
      const keep = Math.min(Math.max(Number(keepTurns) || DEFAULT_KEEP_TURNS, 1), 10000)
      const target = resolveSession(home(), query)

      // 先体检一遍，坏文件不往上走
      const report = diagnose(target.file)
      if (report.truncated) {
        throw new Error(`${humanBytes(target.bytes)} 超过解压预算，先别在这层折叠。`)
      }
      if (report.verdict !== 'readable') {
        throw new Error(`会话当前状态 ${report.verdict}（尾残/坏行/seq 断层），先别折叠，可能加重损坏。`)
      }

      const persistence = service('sessionPersistence')
      const store = service('sessions')
      if (!persistence) throw new Error('这个 DSH 没有暴露 sessionPersistence 服务，只能诊断不能折叠。')

      // 用 detached session 拿平面：这是 DSH 自己的 Session.fromRestore
      let session
      let events
      let handle
      try {
        handle = await persistence.open(target.id, 'read')
        const read = await handle.read()
        events = read.events
        const eventState = typeof read.eventState === 'string' ? read.eventState : 'detached'

        if (store && typeof store.prepare === 'function') {
          try {
            session = store.prepare(target.id, {
              eventState: 'detached',
              seed: events,
              meta: handle.header,
              inheritedEventCount: handle.inheritedEventCount ?? 0,
            })
          } catch (error) {
            const message = String(error?.message ?? error)
            if (/requires a message projection|invalid seed event/.test(message)) {
              throw new Error(
                '这条会话里有「图片卸载」之类的投影事件，但这个 DSH 没加载对应的投影插件，'
                + '硬折会丢掉那部分信息。装回 dsh-compaction-image-offload 之后再试。\n'
                + `原始错误：${message}`,
              )
            }
            throw error
          }
        }
      } finally {
        if (handle) { try { await handle.close() } catch { /* ignore */ } }
      }
      if (!session) {
        throw new Error('拿不到这条会话的平面（sessions 服务不可用或 prepare 失败），无法安全规划折叠。')
      }

      // ── 规划：foldRecentEdits 是让「已折过的会话还能再折」的那个开关 ──
      const result = planSession(session, {
        keepTurns: keep,
        foldRecentEdits: true,
        estimateEvent: eventTokens,
        events,
      })

      const header = {
        title: target.title ?? '(untitled)',
        session: target.id,
        size: humanBytes(target.bytes),
        events: events.length,
        surfaceNodes: result.surfaceNodes,
        completedTurns: result.completedTurns,
        alreadyFolded: report.alreadyFolded,
      }

      if (!result.canApply) {
        return {
          folded: false,
          ...header,
          reason: result.blocked ?? 'not_applicable',
          hint: result.blocked === 'open_turn' ? '这条会话还有一轮没结束，先让它结束'
            : result.blocked === 'open_compaction' ? '这条会话正处在折叠过程中，先别动'
              : '暂不可写入',
        }
      }
      if (!result.plan) {
        return {
          folded: false,
          ...header,
          reason: result.reason ?? 'no_safe_span',
          protectedCheckpoints: result.protectedCheckpoints ?? 0,
          hint: result.reason === 'retention_window' ? '轮次已经不多于要保留的数量，不需要折叠'
            : result.reason === 'no_safe_span' ? '没有可安全折叠的区间（可能是检查点全被保护住了）'
              : '没有可折的区间',
        }
      }

      const plan = result.plan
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
        note: '折叠不删除原事件：它们在文件里还在，按 seq 随时能查回。',
      }
      if (confirm !== true) {
        return { folded: false, preview, next: '确认无误后带 confirm: true 再调一次' }
      }

      // ── 生成四条声明事件并追加 ──
      const text = summary === undefined
        ? '早期上下文已折叠，原始事件按 seq 完整保留，可查回。'
          + `本次保留最近 ${keep} 个已结束轮次（第 ${plan.keepFrom}–${plan.keepTo} 轮）。`
        : String(summary).trim()
      if (!text) throw new Error('摘要不能为空')
      if (Buffer.byteLength(text, 'utf8') > MAX_SUMMARY_BYTES) {
        throw new Error(`摘要最多 ${MAX_SUMMARY_BYTES} 字节`)
      }

      const built = buildTruncationEvents({
        plan,
        lastSeq: result.lastSeq,
        summary: text,
        estimateMessage: messageTokens,
      })

      const writeHandle = await persistence.open(target.id, 'write')
      try {
        await writeHandle.append(built.events)
      } catch (error) {
        if (/already owned|locked|busy/i.test(String(error?.message))) {
          throw new Error('这条会话正在被别的进程写入（可能正在用），先关掉那个会话再试。')
        }
        throw error
      } finally {
        try { await writeHandle.close() } catch { /* 关不掉不影响已经写进去的 */ }
      }

      return {
        folded: true,
        ...preview,
        appended: built.events.length,
        appendedSeqs: built.events.map(e => e.seq),
        checkpointTokens: built.checkpointTokens,
        note: '已完成。原始事件一条没少，重新打开会话即可看到折叠后的上下文。',
      }
    })
}
