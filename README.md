# dsh-progress-nudge

[![npm version](https://img.shields.io/npm/v/dsh-progress-nudge.svg)](https://www.npmjs.com/package/dsh-progress-nudge)
[![license](https://img.shields.io/npm/l/dsh-progress-nudge.svg)](LICENSE)

一个 DeepSeek Harness（dsh）插件：当模型连续多轮只发起工具调用、不向用户输出任何文字时，
在**下一次模型请求之前**注入一条简短提醒，要求它汇报**新增**进展并继续完成任务；一旦模型输出文字，计数器立刻归零。

面向的现状痛点：DeepSeek V4.1 Flash 在 `reasoningEffort: max` 下容易陷入「思考 → 调工具 → 再思考 → 再调工具」的长循环，
界面上只有一串工具卡片，用户无法判断模型是在正常推进、卡住了，还是方向跑偏了。

只要求它「先说两句」还不够，插件还解决两个真实问题：

- **重复汇报**：模型不记得上一次提醒时已经详细讲过 A 的进展，下一次又会把 A 再讲一遍。插件把
  **上一次提醒引发的那条汇报**逐字带进下一次提醒，并明确要求「不要重复」，只讲增量；
- **汇报完就停**：只有文字、没有工具调用的助手消息会直接结束本轮（界面上 `finish-reason: stop`），
  任务停在「已完成 A，正在做 B」处等用户再催。插件监听 `agent/turn-stopping`，在这一刻补一条
  「继续完成任务」的 steering，让循环接着跑一个 step。

插件同时提供 **设置 → 过程汇报** 页面，用来调整提醒间隔（默认 20 轮）、提醒文案、语言、汇报后是否续跑、
以及启用「智能体团队」时只提醒 Lead 还是提醒所有智能体。

## 界面预览

插件安装后出现在「插件」页的已安装列表（图标 + 本地化标题 + 描述 + 启用开关）：

![插件页中的进度提醒](docs/screenshots/plugins-page.png)

「设置 → 过程汇报」页面（阈值、文案、语言、重复提醒、汇报后续跑、子代理、智能体团队范围，保存后立即生效。
截图为 v0.2.1；v0.3.0 在「模型继续沉默时重复提醒」下方新增「汇报后接着完成任务」勾选项，其余字段不变）：

![设置页中的过程汇报](docs/screenshots/settings-page.png)

---

## 1. 它具体做了什么

### 1.1 每个会话一份计数器与汇报记忆

插件为每个**存活的 Agent 会话**维护一份内存态状态（不落盘）：

| 字段 | 含义 |
| --- | --- |
| `streak` | 连续「只有工具调用、没有助手文本」的轮数；任何助手文本都会把它清零 |
| `remindedAt` | 上一次提醒发生时的 `streak` 值，用于控制重复提醒节奏 |
| `lastReport` | 上一次**提醒引发的**汇报文本（已归一化并截断），供下一次提醒引用 |
| `pendingReport` | 刚注入过提醒、还在等模型回应，用来判断下一条助手消息是不是「被提醒的汇报」 |
| `awaitingContinuation` | 那条汇报只有文字、没有工具调用，本轮即将因为汇报而结束 |

计数只从**已提交的会话日志**推导，不轮询 `agent/status`，也不自己缓存事件流。

### 1.2 判定一轮是否「对用户沉默」

每收到一条 `assistant/message`（即一个模型 step 完成）时，检查这条助手消息的 `content` 块：

- 含**非空白 `text` 块** → 说明用户看到了文字 → `streak` 清零；
- 只有 `tool-call` 块（可能还带 `reasoning` 块）→ `streak += 1`；
- 两者都没有（例如空消息）→ 不计数，保持原值。

`reasoning`（思考）块被**故意忽略**：用户看不见它，把它算作「已汇报」会让提醒永远不触发，这正是插件要抓的场景。

另外两种情况直接跳过：

- `interrupted: true` 的助手消息（用户点停止、流被中断）不算一轮，避免误判；
- `includeSubagents` 关闭时（默认），`session.header.origin === 'subagent'` 的子代理会话不被计数。

### 1.3 达到阈值后注入提醒（`agent/pre-step`）

`streak` 达到 `threshold`（默认 **20**）时，提醒在**下一个 step 的边界**写入：

1. 插件注册了一个 `agent/pre-step` 瀑布监听器；
2. 它先 `await next()`，完整保留其它插件/内核给出的决策（包括 `reject`）；
3. 若决策是 `enter` 且该 Agent 的 `streak` 到期，则把一条 `source.kind = "progress-nudge"`
   的 user 消息**前置**到 `decision.messages` 里返回；
4. 内核随后照常把 `decision.messages` 逐条以 `user/message` 事件写进会话日志，再组装本次请求。

```
agent/pre-step 瀑布 → 决策 messages 里多一条提醒
                   → 内核 append 成 user/message（可回放、用户可见）
                   → 组装进紧接着的那一次模型请求
```

因此提醒**必然出现在下一次模型请求里**，不需要打断当前工具执行，也不会被丢掉；同时它是一条真实会话事件，
用户能在对话流里看到（渲染为 `progress-nudge` 注入行），事后也能从日志复盘「第几轮提醒过」。

> **必须避开的坑**：不要在 `session/event` 监听器里同步调用 `agent.inject()`。
> 内核的 `Session.commit()` 在派发 `session/event` 观察者时，自身的追加仍处于「进行中」
> （`appending = true`）；此时任何再入追加（`agent.inject()` → `inbox.splice()` →
> `session.append("agent/inbox/spliced")`）都会被拒绝并抛出
> `session append cannot reenter while another append is being published`。
> 该异常被逐监听器吞掉，只留下一条 warn 日志——插件看起来是 active 的，却始终不产生任何注入。
> 把写入放到 step 边界（`agent/pre-step`）就完全绕开这个重入限制。

### 1.4 提醒只要求「增量汇报」，不要求「重讲一遍」

模型不会为了写汇报去翻查自己上一条汇报：它只会照着提醒里的问题重新组织一遍话术，
于是把十轮前已经讲过的 A 又详细讲一遍，用户读两遍同样的内容，真正的增量（B、C）被埋在中间。

因此插件在注入提醒时会把 `lastReport` 一起带上：

- **只取「被提醒引发」的那一条**：`agent/pre-step` 注入提醒时置 `pendingReport = true`，
  下一条到达的 `assistant/message` 才算汇报；模型自己主动说的一句话不算（它不是在回答提醒），不会被引用；
- **逐字节选，不做二次生成**：取该消息所有非空白 `text` 块，归一化空白后按
  `REPORT_EXCERPT_CHARS = 400` 字符截断，截断时补 `…`。不额外花一次模型调用；
- **整行可省略**：内置文案里「你上一次的汇报 · 约 {n} 轮前」这一行含 `{last}`；
  没有上一次汇报时整行被丢弃，第一次提醒不会留下空标题；
- **明确禁止重复**：提醒正文写着「上一次汇报已经讲过的内容不要重复」。

因为任何助手文本都会把 `streak` 清零，`{n}` 恰好就是「自上一次汇报之后又沉默了多少轮」，不需要额外计时器。

### 1.5 汇报不等于结束本轮（`agent/turn-stopping` 续跑）

`AgentLoop.step()` 一旦发现助手消息里没有 `tool-call`，就以 `completed` 结束该 step；
当 inbox 里没有排队的下一步工作时，本轮直接关闭。对「说了两句话就收工」的模型来说，
**任何要求它输出文字的提醒都会制造一次停轮**——这正是用户看到的「汇报完就不动了」。

提醒文案本身已经避开这个坑（要求它继续完成任务、明说不要停在这里），但措辞保证不了行为，所以插件还兜了一层：

1. 那条汇报只有文字、没有工具调用 → 记 `awaitingContinuation = true`；
2. 内核在本轮真正要关闭前派发 `agent/turn-stopping`（`serial`，**提交边界前被 await**）；
3. 插件在这个监听器里调用 `agent.steer(续跑消息)`；steering 进入 inbox 的 `next-step`，
   内核重新读取 inbox，发现有新输入，于是**再跑一个 step 而不是关闭本轮**；
4. 续跑只发生一次：这条续跑消息不会再次触发提醒，所以模型第二次仍然只写文字时，本轮正常结束。

`continueAfterReport: false` 可以关掉这一层，让行为退回「汇报即结束」。续跑消息同样用
`source.kind = "progress-nudge"`，在对话流里能和用户自己发的话区分开。

### 1.6 重复节奏与清零

- 达到阈值提醒一次；模型继续沉默时，**再积累满 `threshold` 轮**才提醒第二次（20 → 40 → 60 …），
  不会每轮刷屏；把 `repeat` 设为 `false` 则每段沉默只提醒一次。
- 任何一条含文字的助手消息都会把 `streak` 和 `remindedAt` 一起清掉。
- 每次 `turn/start`（新的用户回合）也会重置计数与 `lastReport`，避免上一回合的内容跨回合误伤。
- `session/disposed`（会话离开内存）时删除该会话的状态，`Map` 不会随会话数量无限增长。

### 1.7 子代理与「智能体团队」

- **子代理**（subagent / workflow 子会话）：产出是交给父代理回收的结果，不是给用户看的进度。
  默认不提醒（`includeSubagents: false`），避免它把 token 花在面向用户的措辞上。
- **智能体团队**（Agent Teams）：从 DSH 0.3.0-rc.1 起，团队成员就是 Lead 会话
  **子代理树里的普通 subagent**（`dsh-agent-team` 的说明是「teammates are subagents」），
  原来的 `ctx.agentTeams.tryMembership()` 角色查询已不存在。插件改用两个仍然可观测的事实判定
  「这个会话是团队成员」：会话携带持久的 `subagent` origin，且 `ctx.agentTeams.isEnabled(agent)`
  报告该调用方整棵子代理树的团队模式（Lead 自己也算 true，所以要用 origin 把 Lead 排除）。
  `teamScope` 决定提醒范围：
  - `lead`（默认）：只提醒 Lead 与独立智能体——用户真正在看的那个会话；
  - `all`：团队成员也会收到提醒。
- 两个开关的分工：`includeSubagents` 管普通子代理，`teamScope` 管真正的团队成员；
  团队成员即使被 `includeSubagents` 计入，`teamScope: lead` 仍然不会提醒它。
- 未启用智能体团队时，`teamScope` 不产生影响。

---

## 2. 设置页：设置 → 过程汇报

插件在 dsh 的 **Settings** 里注册一个独立页面（`settings.section` 槽位），标题随语言变化：
英文 `Progress nudge`、简体 `过程汇报`、繁體 `過程回報`。

页面字段：

| 界面字段 | 配置键 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| 提醒间隔阈值 | `threshold` | 整数 ≥ 1 | `20` | 连续多少轮沉默后提醒一次 |
| 提醒文案 | `text` | 字符串 | 空 | `{n}` 为当前连续沉默轮数，`{last}` 为上一次汇报节选（含 `{last}` 的整行在没有上一次汇报时被省略）；留空时使用所选语言的内置文案 |
| 语言 | `language` | `en` / `zh-CN` / `zh-TW` | `zh-CN` | 同时决定内置提醒文案与设置页自身文案 |
| 模型继续沉默时重复提醒 | `repeat` | 布尔 | `true` | 每再积累一个阈值轮数再次提醒 |
| 汇报后接着完成任务 | `continueAfterReport` | 布尔 | `true` | 汇报只有文字、本轮要结束时，补一条 steering 再跑一个 step |
| 同时提醒子代理 | `includeSubagents` | 布尔 | `false` | 是否也提醒 subagent 会话 |
| 智能体团队范围 | `teamScope` | `lead` / `all` | `lead` | 启用智能体团队时，只提醒 Lead 还是提醒所有成员 |

保存路径：页面向 Host 的 `ctx.remote.settings.describe()`（属性访问保持点号）读取当前解析值，修改后调用
`ctx.remote.settings.update(ns, patch, revision)`，由内核写进 profile 的 `cordis.patch.yml` 覆盖行并热重载插件，
所以**保存后立即生效**，且升级插件不会丢配置。页面带 revision 校验：并发改动会提示冲突而不是静默覆盖。

内置文案（三种语言；`{last}` 行只在有上一次汇报时出现）：

```
【进度提醒 · 来自 Harness 的自动提醒，不是用户的新指令】
你已连续 {n} 轮只调用工具、没有向用户输出任何文字，用户看不到你的执行情况。
请用一两句话汇报「自上一次汇报之后的新增进展」：① 新增完成了什么；② 当前结果或关键发现；③ 接下来准备做什么。上一次汇报已经讲过的内容不要重复。
【你上一次的汇报 · 约 {n} 轮前（下面这些内容不必再说）】{last}
汇报完之后继续完成当前任务：该继续思考就继续思考，该调用工具就继续调用工具，不要停在这里，也不要等用户确认。
```

汇报只有文字时补的续跑文案：

```
【进度提醒续 · 来自 Harness 的自动提醒，不是用户的新指令】
你刚才只写了进度汇报，当前任务还没有完成，这一轮不会因为这次汇报而结束。
请继续完成当前任务：该继续思考就继续思考，该调用工具就继续调用工具，不要停下来等用户确认。
```

英文与繁体中文版本在 `index.js` 的 `DEFAULT_TEXTS` / `DEFAULT_CONTINUATIONS` 中维护，设置页用同一份内容作为占位提示。

也可以不打开界面，直接在 profile 的 `cordis.patch.yml` 写顶层覆盖：

```yaml
- id: progress-nudge
  name: dsh-progress-nudge
  config:
    threshold: 20
    repeat: true
    continueAfterReport: true
    includeSubagents: false
    teamScope: lead
    language: zh-CN
```

---

## 3. 安装、验证与卸载

安装（任选其一）：

- **npm 源安装（推荐）**：在插件管理器的安装框里填 `dsh-progress-nudge`，或命令行
  `dsh plugin --profile <profile> add dsh-progress-nudge`；
- **本地目录安装**：插件管理器里选本地目录（`install_bundle`，target 写 `file:<本目录绝对路径>`），
  或命令行 `dsh plugin --profile <profile> add file:<本目录绝对路径>`。

> 路径写法提醒（仅本地目录安装需要）：Windows 上如果工作区（如 `D:`）与 profile（`C:`）不在同一个盘，
> 普通绝对路径或 `link:` 会被包管理器记成跨盘相对链接，装完解析不到这个包
> （报 `cannot resolve profile bundle ...`）。用 `file:` 前缀可以避免：它会把包内容**复制**进 profile，
> 代价是之后修改源码需要重新安装一次。

新增 bundle 通常会通过 HMR 直接生效；如果没有出现新的插件行或设置页，重启 dsh 后再看。

验证清单：

1. 插件管理页出现「进度提醒 / Progress Nudge」行，带本包 `icon.svg` 图标；
2. **设置 → 过程汇报**出现独立页面，七个字段可读写，阈值默认 20，保存后提示「已保存」；
3. 让某个会话连续 20 轮只调工具、不输出文字，第 21 次模型请求前对话里应出现一条 `progress-nudge` 注入消息；
4. 模型下一次回复文字后，计数器清零；再连续沉默 20 轮会再次提醒（`repeat: false` 时不会），
   第二次提醒里能看到上一次汇报的节选；
5. 如果模型只写汇报、没有工具调用，本轮不会停：对话里会紧接着出现一条「进度提醒续」注入，模型继续跑一个 step；
   把 `continueAfterReport` 关掉则汇报即结束；
6. 启用智能体团队后，`teamScope: lead` 时团队成员不触发，`all` 时触发。

### 实测记录

- 0.3.2: DSH 0.4.0-rc.1 兼容。`engines.dsh` 与 `@deepseek-ai/dsh-llm` peer 改为
  `^0.4.0-rc.1`（DSH 有 `engines.dsh` 时只按它判定，旧范围 `^0.3.0-rc.1` 在
  0.4.0-rc.1 下被 `incompatible-version` 拒装）。客户端关联服务键同步迁移：
  `inject` 中的 `remote.settings` 改为 `remote:settings`（0.4.0-alpha.1 起关联
  服务键用 `:`，属性访问 `ctx.remote.settings` 保持点号）；宿主半用到的
  `session/event`、`agent/pre-step`、`agent/turn-stopping`、`createUserMessage`、
  `ctx.agentTeams.isEnabled()` 与 `session.header.origin` 在 0.4.0-rc.1 中签名
  未变，代码与运行逻辑无其他改动。
- 0.3.1: DSH 0.3.0-rc.1 兼容（`engines.dsh` 改为 `^0.3.0-rc.1`；Agent Teams 按
  0.3.0-rc.1 的「teammate 即 subagent」模型重写范围判定，替代已移除的
  `ctx.agentTeams.tryMembership()`）。
- 2026-11-03（dsh 0.2.1-rc.5 / profile `desktop`，v0.1.1 阈值 3）：`include:progress-nudge` 为
  `enabled: true`、`fiberPhase: "active"`；会话日志中出现两条注入（`seq 856`、`seq 879`），
  均在连续 3 轮无文本之后；模型回复文字后计数清零，第二次触发文案仍是「连续 3 轮」而不是 6。
- v0.2.0：阈值默认值改为 10，并新增设置页与智能体团队范围。
- v0.3.0：阈值默认值改为 20；提醒改为只要求增量汇报并携带上一次汇报节选；新增 `agent/turn-stopping`
  续跑，避免「汇报完就停」。

卸载：插件管理器里移除该 bundle，或 `dsh plugin remove dsh-progress-nudge`。

---

## 4. 已知边界

- **计数不持久化**：进程重启后从 0 开始。它只影响「重启后第一次提醒出现的时机」，不影响正确性；会话日志仍是唯一事实来源。
- **历史替换不重算**：压缩（compaction）等操作替换会话表面时，插件不会回放重算，而是等下一次 `assistant/message` 自然修正。
- **只观察、不干预工具执行**：插件不修改工具调用、不改模型配置、不阻断 step。
- **续跑只补一次**：`agent/turn-stopping` 里只 steering 一次；模型第二次仍然只写文字时本轮正常结束，插件不会和用户抢方向。
- **任务真的完成时也会多跑一个 step**：提醒文案不提供「已完成就收工」的逃生口（按用户要求），所以任务恰好在那时做完，
  模型会收到一次「继续完成」的提醒并回复一句「已完成」，然后本轮结束。代价是一个空 step，换的是任务不会停在半途。
- **汇报节选有上限**：超过 400 字符会被截断并标记 `…`；模型如果无视「一两句话」的要求，节选仍然可控。
- **插入位置**：提醒在下一个 `agent/pre-step` 决策里写入，和该 step 原本要认领的消息一起进入同一个请求。
- **不打断 reject**：如果其它插件在 `agent/pre-step` 里拒绝了该 step，插件原样返回该拒绝，不追加提醒、不清零。
- **设置页依赖浏览器端 warm 服务**：页面通过 `remote:settings` 关联服务（属性访问 `ctx.remote.settings`）读写配置；Host 未挂载 settings/config-editor 时页面会显示不可用提示。

---

## 5. 设计取舍（为什么不是别的方式）

| 备选方案 | 结论 | 原因 |
| --- | --- | --- |
| 在 `session/event` 里调用 `agent.inject()` | 未采用（实测失败） | `Session.commit()` 派发观察者时仍在追加中（`appending = true`），再入 `session.append` 会被拒绝并抛出 `session append cannot reenter while another append is being published`；异常被逐监听器吞掉，插件 active 但零注入 |
| `ctx.systemPrompt.context()` 注册动态上下文 | 未采用 | 只要 `streak` 未清零，提醒会**每个请求都出现**；每次出现/消失都会改写请求前缀（prompt cache 抖动），而且看不出「第几轮提醒过」这条可见痕迹 |
| `agent.followup()` 唤醒空闲 Agent | 未采用 | `followup` 目标是 `next-turn`，会把本回合拆成新回合；续跑要的是**同一回合内再跑一个 step**，只有 `agent.steer()` 进入 `next-step` 能做到 |
| 在提醒里写「汇报后继续调用工具」 | 未采用 | 下一步可能是纯思考，强行要求工具调用会把计划带偏；文案改成「继续完成任务」，把思考与工具调用都算合法动作 |
| 提醒里写「已完成就直接给结论」 | 未采用（按用户要求删除） | 给了模型一个提前收工的借口，正是插件要防的行为；代价只是任务恰好完成时多一个空 step |
| 让模型自己总结上一次汇报 | 未采用 | 需要额外一次模型调用，且摘要质量不可控；逐字节选 + 400 字符上限确定、可测、零额外成本 |
| `tools/post-execute` + `additionalContexts` | 未采用 | 那条通道适合「某一次工具结果触发的提醒」（内置 `repeat-tool-reminder` 就这样做），而本插件判断的是**缺少助手文本**，这个事实只有在 step 边界才成立 |
| `sessionProjections` 单元 | 未采用 | projection 的 `apply` 必须是纯同步函数，提醒是副作用；状态也不需要暴露给其它插件 |
| 自建设置页自有存储 | 未采用 | 使用内核的 `settings` 命名空间可以直接复用 profile 覆盖行、revision 冲突检测与热重载，配置也随插件升级保留 |

`agent/pre-step` 是内核在每次模型请求前必经的瀑布扩展点：先 `next()` 再合并，既保留其它插件的决策，
又能让内核按正常路径把提醒落成 `user/message`，天然满足「下一次请求可见、可回放、失败不影响模型步进」。

`agent/turn-stopping` 是内核在关闭本轮前的最后一个 awaited 扩展点，也是唯一能在**不改动模型请求**的前提下
「否决停轮」的位置：监听器调用 `agent.steer()`，内核重新读 inbox，于是多跑一个 step。

---

## 6. 文件说明

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 半：配置 schema、事件折叠、`agent/pre-step` 注入、`agent/turn-stopping` 续跑、智能体团队/子代理过滤 |
| `client.js` | 浏览器半：设置 → 过程汇报 页面（React，自注册 ModuleLoader bundle，主题 token 样式） |
| `cordis.patch.yml` | Bundle 层，插入 `progress-nudge` 行并给默认配置 |
| `locale/en.json`、`locale/zh.json` | 插件管理页显示用的标题与描述 |
| `icon.svg` | 插件图标（原创图形） |
| `test/smoke.mjs` | 离线自测：配置读取、阈值、清零、重复节奏、汇报节选、续跑、团队范围、reject 透传等 |
| `README.md` / `LICENSE` | 本文档与 MIT 许可证 |

---

## 7. 开发自测

```bat
node test/smoke.mjs
```

覆盖内容：volatile 配置包装读取、三语言内置文案（含「不得只要求调用工具」「不得提供提前收工口子」两条措辞约束）、
分类判定（空白 text / reasoning / 多块混合）、默认阈值 20、提醒文案与 `{n}`/`{last}` 替换、`{last}` 行省略、
汇报节选归一化与 400 字符截断、只引用提醒引发的汇报、文本回复清零、重复节奏（20→40）、`repeat: false` 只提醒一次、
`turn/start` 重置、被中断消息不计、子代理默认跳过与开启、Agent Teams `lead`/`all` 两种范围、
汇报后仅文字时 `agent/turn-stopping` 只续跑一次、报告带工具调用时不续跑、`continueAfterReport: false` 不续跑、
中止的轮不续跑、`agent/pre-step` 返回 `reject` 时原样透传、无状态时不提醒、会话销毁后状态清理。

注意：`index.js` 在运行时从 Harness 安装处解析 `@deepseek-ai/dsh-llm` 与 `@deepseek-ai/schemastery`
（profile 解析层负责）。裸跑自测时需要让这两个包可解析，例如在插件目录里建一个指向某个 dsh 安装
`node_modules` 的临时链接，或 `pnpm add -D @deepseek-ai/dsh-llm @deepseek-ai/schemastery` 后运行。
两者必须是目标 dsh 版本的原样版本（`0.4.0-rc.1` / schemastery `3.21.0`），否则自测跑的是旧接口。
`node_modules/` 已在 `.gitignore` 中，不会进入 npm 包或仓库。

---

## 8. 发布信息

- npm：<https://www.npmjs.com/package/dsh-progress-nudge>（`dsh-progress-nudge@0.3.2`）
- 已收录进作者维护的 DSH 插件市场（内部地址不在本仓库公开）
- GitHub：<https://github.com/buaaflyaway/dsh-progress-nudge>
- 许可证：MIT
- 最低 dsh：`0.4.0-rc.1`（`engines.dsh: ^0.4.0-rc.1`；peer 只声明 `@deepseek-ai/dsh-llm: ^0.4.0-rc.1`）
