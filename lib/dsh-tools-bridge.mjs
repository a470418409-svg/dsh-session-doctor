// @deepseek-ai/dsh-tools 本地桥接层。
//
// 为什么需要它：插件装在 <DSH_HOME>/packages/local/<name>/ 下，Node 按真实路径解析，
// 裸 import '@deepseek-ai/dsh-tools' 永远走不到 DSH 安装目录里那份。
// 这个模块负责找到随 DSH 一起发布的那份，原样 re-export —— 不复制实现、不改插件源码。
//
// 找不到就直接抛错，不静默降级：宁可插件加载失败，也不要工具注册成半残。

import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const TAIL = ['dsh', 'node_modules', '@deepseek-ai', 'dsh-tools', 'lib', 'index.js']
const TAIL_ASAR = ['app.asar', ...TAIL]
const TAIL_APP = ['app', ...TAIL]

function bases() {
  const out = []
  const runtime = process.env.DSH_RUNTIME_DIR
  if (runtime) out.push(runtime)
  // electron 桌面版：resources/ 下面有 dsh/ 和解包后的 app.asar/
  const resources = process.resourcesPath
  if (typeof resources === 'string' && resources.length > 0) {
    out.push(resources)
    out.push(path.join(resources, 'app'))
  }
  // 命令行版 / 非 electron：exe 旁边或 exe 的 resources 子目录
  const exeDir = path.dirname(process.execPath)
  out.push(exeDir)
  out.push(path.join(exeDir, 'resources'))
  out.push(path.join(exeDir, 'dsh'))
  return out
}

function candidates() {
  const list = []
  for (const base of bases()) {
    list.push(path.join(base, ...TAIL))
    list.push(path.join(base, ...TAIL_ASAR))
    list.push(path.join(base, ...TAIL_APP))
  }
  return [...new Set(list)]
}

let entry
const tried = []
for (const candidate of candidates()) {
  tried.push(candidate)
  if (fs.existsSync(candidate)) { entry = candidate; break }
}

if (entry === undefined) {
  throw new Error(
    '@deepseek-ai/dsh-tools 桥接层：找不到 DSH 自带的那份实现。\n'
    + '试过这些位置：\n  ' + tried.join('\n  ') + '\n'
    + '如果 DSH 装在非标准位置，把环境变量 DSH_RUNTIME_DIR 指向包含 dsh/node_modules 的那一层。',
  )
}

const shipped = await import(pathToFileURL(entry).href)

export const defineTool = shipped.defineTool
export const ToolRuntime = shipped.ToolRuntime
export const validateArgs = shipped.validateArgs
export const validateJsonSchemaValue = shipped.validateJsonSchemaValue
export const assertObjectJsonSchema = shipped.assertObjectJsonSchema
export const assertSupportedJsonSchema = shipped.assertSupportedJsonSchema
export const parameterSchemaSpecToJsonSchema = shipped.parameterSchemaSpecToJsonSchema
export const valueSchemaSpecToJsonSchema = shipped.valueSchemaSpecToJsonSchema
export const ToolArgsError = shipped.ToolArgsError
export const ToolNotFoundError = shipped.ToolNotFoundError
export const ToolOutputError = shipped.ToolOutputError
export const RUN_CODE_NAME = shipped.RUN_CODE_NAME
export const TOOL_ABORTED = shipped.TOOL_ABORTED
export const TOOL_ABORTED_BEFORE_DISPATCH = shipped.TOOL_ABORTED_BEFORE_DISPATCH
export const TOOL_RUNTIME_SCHEDULER = shipped.TOOL_RUNTIME_SCHEDULER
export default shipped.default
