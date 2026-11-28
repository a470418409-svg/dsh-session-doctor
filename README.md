# dsh-session-doctor

[English](README-EN.md) · 中文

一个给 **DeepSeek Harness 的 agent 自己用**的插件。会话大到打不开的时候，agent 不用装外部程序，说一句话就能查、能修。

```
session_doctor_scan   列出会话，标出大到会出事的那些
session_doctor_fold   把早期历史折叠掉，让会话重新能打开
```

折叠**不删除任何事件**——只在末尾追加一条声明，原始内容永久留在文件里。

## 为什么做这个

DSH 的会话就是一个一直往上追加的 `jsonl.zstd` 文件。用得久了它会长——我这条到了 78 MB，某天早上就打不开了。

文件没坏。是它太大：DSH 要把整条会话解成一串事件才能显示，事件越多，打开那一下越撑不住。能选的只有两条路：删掉它，或者让它变小。

实测那条 78.6 MB、1,691,049 tok：表面节点从 374 降到 59，原文 113,385 条一条没少。

**它不是干什么用的**：不是平时省 context 的工具。日常压缩用官方 FOLD——那个会调模型写四行带引文的摘要，折完还读得懂。这个只补一种情况：**会话已经打不开了**。

---

# 给 agent 的用法

你不需要理解 DSH 的存储格式。你只需要按下面的顺序做。

## 情况一：用户说「某个会话打不开 / 一打开就卡」

```
1. session_doctor_scan({ minMb: 20 })
   → 拿到列表，看 level 字段
   → danger（≥64 MB）先处理，warn（≥24 MB）可以顺手提醒一句
   → 名字对不上就问用户是哪一条，不要猜

2. session_doctor_fold({ session: "那个会话的名字", keepTurns: 20 })
   → 这是预演，不写任何东西
   → 返回 preview：折掉多少事件、省多少 token、保留哪几轮

3. 把 preview 念给用户，问要不要执行
   → 得到同意后：session_doctor_fold({ ..., confirm: true })
```

## 情况二：用户说「帮我看看会话健康不健康」

```
session_doctor_scan({ limit: 10 })
```

只看大小和 level 就够了，不用逐个体检。

## 情况三：会话报错、怀疑文件坏了

```
session_doctor_fold({ session: "那条会话" })
```

**先跑预演**。如果它拒绝，`reason` 会告诉你哪一种：

| reason | 意思 | 怎么办 |
|---|---|---|
| `retention_window` | 轮次比要保留的还少 | 不需要折 |
| `unbalanced_tools` | 找不到工具调用收尾的位置 | 换个 keepTurns 试，或放弃 |
| `no_safe_span` | 没有可安全折叠的区间 | 放弃 |

如果它抛错说 `verdict` 不是 `readable`（尾残 / 坏行 / seq 断层），**别继续折**——折叠会加重损坏。先告诉用户文件本身有问题。

## keepTurns 怎么填

```
默认 20。不知道填什么就用默认，不要自己编一个大数字。
```

- 填**小** → 省得多，但更早的对话被折叠（原文还在，能查回）
- 填**大** → 更安全，但省得少
- 用户说「尽量保留」→ 40～100
- 用户说「能省多少省多少」→ 10～20

**不要**为了让用户高兴就自动填一个激进的值。这是别人的对话记录。

## 关键规矩

1. **默认只预演。** 不带 `confirm: true` 不会写任何东西。
2. **执行前一定要让用户看到 preview。** 折掉多少轮、省多少 token，念给他听。
3. **不要连续折同一条会话。** 已经折过的会被拒绝——那是保护，不是 bug。
4. **不要自己编摘要。** 不传 `summary` 时会给一份诚实的通用说明；要传就按用户的真实意思写，不许添油加醋。
5. **折完告诉用户**：原事件还在、可以重开看看、不行能退回（DSH 自带功能或备份）。

## 输出长什么样

```json
{
  "ok": true,
  "data": {
    "folded": false,
    "preview": {
      "title": "Refactor notes",
      "size": "78.3 MB",
      "turns": 6906,
      "keepTurns": 20,
      "foldEvents": 105517,
      "keepEvents": 7510,
      "foldSeqRange": [5, 105516],
      "shadowedTokens": 98274113
    },
    "next": "确认无误后带 confirm: true 再调一次"
  }
}
```

---

# 给人看的安装说明

## 装

把整个文件夹放进：

```
<DSH_HOME>/packages/local/dsh-session-doctor/
```

在 `profiles/<名字>/cordis.patch.yml` 里挂上——**写全路径**，裸包名在那个目录下解析不到：

```yaml
- insert:
    - id: dsh-session-doctor
      name: 'file:///C:/Users/你的名字/.dsh/packages/local/dsh-session-doctor/index.js'

- id: dsh-session-doctor
  disabled: false
```

重启 DSH。工具表里会出现两个 `session_doctor_*`。

## 它做了什么，没做什么

**做：**

- 读会话文件（自己解多帧 zstd，不依赖 DSH 的包）
- 体检：帧数、事件数、轮次、尾残、坏行、seq 断层、疑似 token
- 折叠：通过 `ctx.sessionPersistence` 追加一条 `surfaceOp: replace` 声明

**不做：**

- 不删事件、不改写已有字节
- 不碰 `workspace.json`（列表显示的问题不归它管）
- 不折已经折过的会话（那需要处理嵌套替换，超出范围）
- 不切半开的工具调用

## 为什么需要自己解 zstd

DSH 的会话文件是**多个 zstd 帧拼接**的，而 Node 内置的 zstd API 只解第一帧：

```
文件大小              43,033 字节
zstdDecompressSync   331 字节，1 行        ← 静默截断，不报错
这个包                85,309 字节，21 行   ← DSH 真正看到的
```

所以 `lib/zstd-frames.mjs` 自己走帧边界，只用 `node:zlib`。

## 依赖

- `@deepseek-ai/dsh-tools` —— 插件 SDK。裸名解析失败时，随包的 `lib/dsh-tools-bridge.mjs` 会去 DSH 安装目录找那份并转出来
- `sessionPersistence` 服务 —— DSH 标准服务。拿不到时只能诊断、不能折

**不需要**下载 npm 组件、不需要额外 Node、不需要外部 exe。

## 自检

不装 DSH 也能跑（只测纯逻辑那层）：

```
node --test
```

13 个测试，全是自包含的：造假的 DSH 目录、造多帧 zstd、验证文件破坏判定。

## 许可

MIT
