// 扫会话：只靠文件系统，不依赖 DSH 的任何内部包。
// 这样即使注入的服务拿不到，诊断这一层也永远能用。
import { readdirSync, statSync, readFileSync, existsSync } from 'node:fs'
import { join, basename, dirname } from 'node:path'
import { homedir } from 'node:os'

export const SESSION_FILE = 'session.v4.jsonl.zstd'
/** 超过这个体积基本就打不开了——DSH 自己要把它整个读进内存。 */
export const DANGER_BYTES = 64 * 1024 * 1024
export const WARN_BYTES = 24 * 1024 * 1024

export function dshHome(explicit) {
  const home = explicit || process.env.DSH_HOME || join(homedir(), '.dsh')
  if (!existsSync(home)) throw new Error(`找不到 DSH 数据目录：${home}（可用 config.home 指定）`)
  return home
}

/**
 * 工作区路径怎么编码成 sessions 下的目录名：
 *   C:\Users\x\my-workspace  →  --C-Users-x-my-workspace--
 * 去掉冒号，斜杠换成横杠。
 *
 * 注意：这个编码**不可逆**（路径里本来就有横杠时，还原会把它们当分隔符）。
 * 所以匹配一律走「正向编码」——拿 workspace.json 里的真实路径编码后去比目录名，
 * 不要反过来从目录名猜路径。
 */
export function encodeProjectDir(path) {
  return '--' + String(path).replace(/:/g, '').replace(/[\\/]+/g, '-') + '--'
}

/** sessions 下的目录名 → 人看得懂的工作区名。键是编码后的目录名。 */
export function workspaceNames(home) {
  const names = new Map()
  try {
    const raw = JSON.parse(readFileSync(join(home, 'storages', 'workspace.json'), 'utf8'))
    const table = raw?.tables?.workspaces ?? {}
    const fallback = raw?.global?.defaultWorkspaceId
    for (const [id, entry] of Object.entries(table)) {
      const label = entry?.title || (id === fallback ? '默认工作区' : null)
      if (entry?.path && label) names.set(encodeProjectDir(entry.path), label)
    }
  } catch { /* 没有就当没有 */ }
  return names
}

/** 会话标题在 projcache 里；那份 JSON 是格式化过的，必须反序列化，不能用正则。 */
export function sessionTitle(home, id) {
  const candidates = [id, `session-${id}`]
  for (const name of candidates) {
    const file = join(home, 'storages', 'session_projcache', 'sessions', `${name}.json`)
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      const title = raw?.record?.rows?.title?.val
      if (typeof title === 'string' && title.trim()) return title.trim()
    } catch { /* 换下一个 */ }
  }
  return null
}

/**
 * 列出所有会话。
 * 只 stat，不解压——所以再大的会话也是秒出。
 */
export function listSessions(home, { minBytes = 0 } = {}) {
  const root = join(home, 'sessions')
  const names = workspaceNames(home)
  const out = []
  let projects = []
  try { projects = readdirSync(root) } catch { return out }

  for (const project of projects) {
    // 目录名本身就是编码后的路径，直接拿去查（不反向还原，见 encodeProjectDir 的说明）
    const projectLabel = names.get(project) || project
    let sessions = []
    try { sessions = readdirSync(join(root, project)) } catch { continue }
    for (const session of sessions) {
      const file = join(root, project, session, SESSION_FILE)
      let info
      try { info = statSync(file) } catch { continue }
      if (!info.isFile() || info.size < minBytes) continue
      const id = session.replace(/^session-/, '')
      out.push({
        id: session,
        title: sessionTitle(home, id),
        project,
        workspace: projectLabel,
        file,
        bytes: info.size,
        modified: info.mtime.toISOString(),
        level: info.size >= DANGER_BYTES ? 'danger' : info.size >= WARN_BYTES ? 'warn' : 'ok',
      })
    }
  }
  out.sort((a, b) => b.bytes - a.bytes)
  return out
}

/** 按名字 / ID / 工作区 模糊找一个会话；多个命中就报歧义，不猜。 */
export function resolveSession(home, query) {
  if (typeof query !== 'string' || !query.trim()) throw new Error('需要会话名或 ID')
  const needle = query.trim().toLowerCase()
  const all = listSessions(home)
  const exact = all.filter(s => s.id.toLowerCase() === needle || s.id.toLowerCase() === needle.replace(/^session-/, '')
    || (s.title || '').toLowerCase() === needle)
  if (exact.length === 1) return exact[0]
  const fuzzy = all.filter(s => s.id.toLowerCase().includes(needle) || (s.title || '').toLowerCase().includes(needle))
  if (fuzzy.length === 1) return fuzzy[0]
  if (fuzzy.length === 0) throw new Error(`没有找到匹配「${query}」的会话`)
  throw new Error(`「${query}」匹配到 ${fuzzy.length} 个会话，请说得更具体：`
    + fuzzy.slice(0, 5).map(s => `\n  · ${s.title || '(无标题)'}  ${(s.bytes / 1048576).toFixed(1)} MB  ${s.id}`).join(''))
}

export function humanBytes(bytes) {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}
