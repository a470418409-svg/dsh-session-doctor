# dsh-session-doctor

[English](README-EN.md) · 中文

一个给 **DeepSeek Harness 的 agent 自己用**的插件。会话大到打不开的时候，agent 不用装外部程序，说一句话就能查、能修。

```
session_doctor_scan   列出会话，标出大到会出事的那些
session_doctor_fold   把早期历史折叠掉，让会话重新能打开
```

折叠**不会删掉任何原始事件**——它在末尾追加一条声明，把某一段标记为「不再显示」。原文还在文件里，按 seq 仍然能查回。

---

## 它解决什么问题

DSH 的会话日志是一个一直往后追加的 `jsonl.zstd` 文件。打开一条会话时，DSH 要把整份日志解成一串事件；事件越多，那一下越吃内存，极端情况下就打不开了。

这个插件补的是**这一种**情况：

- 会话体积已经大到打开时卡住或报错
- 想先把早期历史折起来，换回一条能打开的会话
- 手里有很多会话，想知道哪几条快撑不住了

### 它不解决什么

| 现象 | 该用什么 |
|---|---|
| 模型上下文超限 | 官方 FOLD / 压缩，不是这个插件 |
| 会话投影过大但文件不大 | 也不是这个 |
| 日志真的损坏（尾残、坏行、seq 断层） | 折叠会加重损坏，先备份再排查 |
| 缺少投影插件（如图片卸载） | 装回对应插件，插件会明确拒绝写入 |
| 会话正在运行、有未结束的轮次 | 等它结束，插件会拒绝 |

**一句话**：它是抢救工具，不是日常省 context 的工具。日常压缩用官方 FOLD——那个会调模型写带引文的摘要，折完还读得懂。

---

## 真实救援前后对比

一条 78.6 MB、约 169 万 token 的会话：

| | 折叠前 | 折叠后 |
|---|---|---|
| 可见表面节点 | 374 | 59 |
| 估算 token | 1,691,049 | 约 200 |
| 原始事件 | 113,385 | **113,385（一条没少）** |
| 文件大小 | 78.6 MB | **78.6 MB（不变）** |

⚠️ **折叠只缩小可见表面，不会让日志文件变小。** 想回收磁盘空间要另外处理。

---

## 安装

**推荐：一条命令（bundle 形态，装完重启即挂载）**

```
dsh plugin add github:a470418409-svg/dsh-session-doctor
```

重启 DSH 后，工具表里会出现两个 `session_doctor_*`。包内声明的 `dsh.bundle.patch` 会由 dsh 自己应用，不用手工改 profile。

> npm 上同名包 `dsh-session-doctor` 是**别人的项目**（作者 imtokenxinluo），本项目暂未发布到 npm。要发就得加 scope，见下节。

**兜底：手工挂载（从 npx 或本地目录装不了时用）**

1. 把整个文件夹放到 `<DSH_HOME>/packages/local/dsh-session-doctor/`
2. 在 `profiles/<名字>/cordis.patch.yml` 里挂上——**必须写全路径**，裸包名在那个目录下解析不到：

```yaml
- insert:
    - id: dsh-session-doctor
      name: 'file:///C:/Users/<你>/.dsh/packages/local/dsh-session-doctor/index.js'
```

3. 重启 DSH。

**发布到 npm（可选，目前被同名占用）**

名字冲突，必须加 scope，例如：

```
npm publish --access public   # package.json 的 name 需改成 @<你的scope>/dsh-session-doctor
```


**依赖**：

| 依赖 | 用途 | 拿不到会怎样 |
|---|---|---|
| `@deepseek-ai/dsh-tools` | 插件 SDK | 随包的 `lib/dsh-tools-bridge.mjs` 会去 DSH 安装目录找，找不到才失败 |
| `sessionPersistence` 服务 | 读写会话日志 | 只能诊断，不能折叠 |
| `sessions` 服务 | 拿官方表面投影 | 只能诊断，不能折叠（不自己算表面） |

---

## 给 agent 的用法

你不需要理解 DSH 的存储格式，按顺序做就行。

### 情况一：用户说「某个会话打不开 / 一打开就卡」

```
1. session_doctor_scan({ minMb: 20 })
   → 看 level：danger 先处理，warn 可以顺手提一句
   → 名字对不上就问用户是哪一条，不要猜

2. session_doctor_fold({ session: "那条会话" })
   → 这是预演，不写任何东西
   → 返回 preview：折掉多少节点、省多少 token、保留哪几轮
   → preview 里会带上 fingerprint.token

3. 把 preview 念给用户，问要不要执行

4. session_doctor_fold({
     session: "那条会话",
     confirm: true,
     fingerprint: "<原样抄 preview.fingerprint.token>"
   })
   → 插件会先核对会话有没有被动过，再建备份，然后才写
```

### 情况二：用户说「帮我看看会话健康不健康」

```
session_doctor_scan({ limit: 10 })
```

只看大小和 level 就够了。

### 情况三：会话报错、怀疑坏了

```
session_doctor_fold({ session: "那条会话" })
```

看返回的 `diagnosis`：

| diagnosis | 意思 | 怎么办 |
|---|---|---|
| `too_large_to_inspect` | 超过诊断解压预算 | 抬 `config.maxDiagBytes`，或确认它是不是真打不开 |
| `log_damaged` | 尾残／坏行／seq 断层 | **别折**，先备份再排查 |
| `turn_in_progress` | 有轮次没结束 | 等它结束，或关掉那个会话 |
| `compaction_in_progress` | 正在折叠中 | 等 |
| `missing_projection` | 缺投影插件 | 装回对应插件 |
| `summary_required` | 会替换旧检查点但没给摘要 | 自己写一份 `summary` |
| `nothing_to_fold` | 轮次不超过保留窗口 | 不需要折 |
| `no_retention_anchor` | 找不到保留窗口的起点 | 拒绝折叠（保护最近的历史） |
| `no_safe_span` | 没有可安全折叠的区间 | 放弃，或换 `keepTurns` |
| `session_changed` | 预演之后会话被改过 | 重新预演 |
| `fingerprint_required` | 执行时没带指纹 | 带上预演给的那串 |

### keepTurns 怎么填

```
默认 100，上限 100000。不知道填什么就用默认。
```

- 填**小** → 省得多，但更早的对话被折叠（原文还在，能查回）
- 填**大** → 更安全，但省得少
- 用户说「尽量保留」→ 200 以上
- 用户说「能省多少省多少」→ 20～50

**不要**为了让数字好看就自动填一个激进的值。这是别人的对话记录。

### 硬规矩

1. **默认只预演。** 不带 `confirm: true` 不写任何东西。
2. **执行前一定让用户看到 preview。** 折掉多少、省多少，念给他听。
3. **带上 fingerprint。** 不带就拒绝——这是防止「预演时看的是 A，执行时改成 B」。
4. **不要自己编摘要。** 不传 `summary` 时插件给一份诚实的通用说明；要传就按用户真实意思写。
5. **替换旧检查点必须给摘要。** 否则拒绝——不能把别人的旧摘要悄悄盖掉。
6. **折完告诉用户**：备份在哪、原文还在、可以重开看看。

---

## 安全机制

写入前依次做这些，任何一步不过就停：

1. **体检** —— 尾残 / 坏行 / seq 断层直接拒；超预算拒。
2. **指纹** —— 记下体积、mtime、事件数、末 seq。执行时重算一遍，不一致就要求重新预演。
3. **备份** —— 写入前 `copyFileSync` 到 `session.v4.jsonl.zstd.bak-before-fold-<时间戳>`，并核对字节数一致。
4. **写入** —— 走 `sessionPersistence`，只追加四条事件，不改已有字节。
5. **写后校验** —— 重新读一遍，确认「多出来的正好是这四条」，否则返回失败并给出回滚路径。

**回滚**：

```
1. 完全退出 DSH
2. 把 session.v4.jsonl.zstd.bak-before-fold-<时间戳> 复制回 session.v4.jsonl.zstd（覆盖）
3. 重新打开 DSH
```

### 已知的取舍

- **会折掉 system/developer 注入。** 救援模式下，中途注入的热记忆、runtime-context 之类一起折。DSH 侧没有标记能区分「可重新生成的注入」和「身份、长期约束」——所以预演里会明确告诉你折了多少条，由人决定。
- **token 是估算值**（按字节 ÷ 2.2），不是模型真实计数。
- **24 MB / 64 MB 是经验警戒值**，不是 DSH 官方限制。
- **插件自身不删除、不改写原始事件**；但它不承诺「永久保存」——磁盘、备份、DSH 升级都不是它管得了的。
- **不保证所有超大会话都能救**。损坏的和结构异常的救不回来。

---

## 兼容与测试

| 项 | 值 |
|---|---|
| DSH | **仅 0.2.1-rc.5 实测通过**；0.2.2 系列未实测 |
| Node | ≥ 22.15（`node:zlib` 的 zstd API 从这个版本可用；开发机用 v24.21） |
| 平台 | Windows 实测；路径逻辑本身与平台无关，macOS/Linux 未测 |

**测试**：`node --test test/smoke.test.mjs` —— **23 项**，全部自包含（造假的 DSH 目录、多帧 zstd、损坏用例），不需要装 DSH。

**没测的**：真实 DSH 里连续折叠同一条会话、写入中断（断电）、磁盘满、并发写入、0.2.2 系列。

---

## 为什么自己解 zstd

DSH 的会话文件是**多个 zstd 帧拼接**的。Node 内置的 `zstdDecompressSync` 对拼接文件的行为**随版本变**：

- **Node 22.x**：只解第一帧，剩下的静默丢掉——不报错，看不出少了东西
- **Node 24.x**：会把全部帧解开

所以这个包不依赖内置行为，自己走帧边界，两种版本上结果一致。

（22.x 上的实测对比）

```
文件大小              43,033 字节
zstdDecompressSync    331 字节，1 行        ← 只解第一帧，静默截断
这个包                85,309 字节，21 行    ← DSH 真正看到的
```

诊断时**逐帧解压、边解边统计**，不保留全文，也不把事件重新序列化一遍——内存占用和文件大小同一量级，不是它的几倍。默认解压预算 256 MB（`config.maxDiagBytes` 可改），超了就只做帧级检查，不硬解。

---

## 常见问题

**Q：折完会话还是打不开？**
先看是不是「文件损坏」——`diagnosis` 会给 `log_damaged`。折叠不修损坏。

**Q：文件怎么没变小？**
折叠只改可见表面，不动原始日志。文件大小不变是正常的。

**Q：能不能折第二次？**
可以。判定按表面位置而不是来源新旧，已折过的会话还能再折（旧检查点会被替换，这时必须提供摘要）。

**Q：写了一半断电怎么办？**
备份在会话目录旁边，按上面的「回滚」走。写后校验会返回 `verified.ok: false`。

**Q：我不用 DSH 全功能，只想诊断？**
`session_doctor_scan` 只读目录元数据，不依赖任何 DSH 服务。

---

## 许可

MIT
