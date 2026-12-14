/**
 * dsh-progress-nudge — keep a long-running agent talking to its user, without
 * letting that reminder end the run.
 *
 * ## The problem this solves
 *
 * A model with a strong tool bias (DeepSeek V4.1 Flash with `reasoningEffort:
 * max` is the observed case) can run many steps in a row where every assistant
 * message contains only reasoning and tool calls. The user sees a wall of tool
 * cards and has no idea what the agent is doing, whether it is stuck, or how
 * far along it is. Every one of those steps is a *silent execution round*.
 *
 * ## How the plugin observes
 *
 * The session log is the only source of truth. This plugin does not poll agent
 * status and does not keep its own event list; it listens to the post-commit
 * `session/event` feed and folds exactly three durable event types:
 *
 * - `assistant/message` — one completed model step. The message content is
 *   inspected: a non-blank `text` block means the user was addressed; a
 *   `tool-call` block means the step executed work.
 * - `turn/start` — a fresh user turn. The per-turn streak starts over, so a
 *   number from an earlier turn can never produce a surprise reminder.
 * - `session/disposed` — the live session left the registry; its counter is
 *   dropped with it (the map cannot grow for sessions that no longer exist).
 *
 * ## How the reminder reaches the model
 *
 * The counter alone is inert. The reminder is merged into the *next* request by
 * an `agent/pre-step` waterfall listener: it calls `next()` to preserve every
 * downstream decision, and when the streak is due it returns the same decision
 * with one extra user message prepended to `messages`. `AgentLoop.step()` then
 * appends that message to the session as a durable `user/message` and includes
 * it in the immediate request, so the reminder is replayable, visible to the
 * user, and impossible to lose.
 *
 * Delivering it from inside the `session/event` listener would be a bug: the
 * loop's `Session.commit()` publishes observers while its own append is still
 * in flight (`appending = true`), and any listener that appends then (for
 * example through `agent.inject()` → `inbox.splice()` →
 * `session.append("agent/inbox/spliced")`) is rejected with "session append
 * cannot reenter while another append is being published". That rejection is
 * contained per listener, so the plugin would look active while doing nothing.
 * Writing the reminder at the step boundary avoids the reentrancy entirely.
 *
 * ## The report is incremental, not a full recap
 *
 * A reminder that asks "what have you done so far" makes the model retell work
 * it already reported ten rounds earlier: the user reads the same paragraph
 * twice and the plan ("next I will do C") gets buried. `AgentLoop.step()`
 * returns `completed` as soon as an assistant message carries no tool call, so
 * the model cannot look up its last report from the conversation cheaply — it
 * simply answers the question again from scratch.
 *
 * Therefore the plugin remembers the text of the message that *answered the
 * previous reminder* (the nudge-elicited report, not a self-initiated step) and
 * quotes it inside the next reminder, together with the rule "do not repeat
 * what that report already covered". The excerpt is deterministic: text blocks
 * of that one message, whitespace-normalised and capped at
 * {@link REPORT_EXCERPT_CHARS} characters. No extra model call is spent.
 *
 * ## A report must not end the turn
 *
 * Any request for the model to speak text conflicts with a long autonomous
 * run: a text-only assistant message ends the step, and with no tool call the
 * turn closes (`finish-reason: stop`) — exactly the stall users report. The
 * reminder wording avoids the trap ("continue the task: think or call tools,
 * do not stop here"), but wording alone cannot guarantee it, so the plugin also
 * watches `agent/turn-stopping`. That event is dispatched once the loop owes no
 * more work and is awaited before the boundary commits; a listener that
 * objects calls `agent.steer(...)` and the loop re-reads its inbox, running one
 * more step instead of closing. The plugin steers once, and only when:
 *
 * - the message that answered the reminder carried text but no tool call, and
 * - `continueAfterReport` is on (default).
 *
 * The extra step is bounded: the steering message is not answered by another
 * reminder, so a second text-only reply closes the turn normally.
 *
 * ## Agent Teams
 *
 * Since DSH 0.3.0-rc.1 a teammate is composed as an ordinary subagent of the
 * Lead's tree ("teammates are subagents"), so `includeSubagents` and
 * `teamScope` overlap. `ctx.agentTeams.isEnabled()` reports the Team mode of the
 * caller's whole subagent tree — the Lead included — and the durable `subagent`
 * origin of the session separates a teammate from the Lead; together they answer
 * "is this session a teammate". `teamScope` then decides whether a teammate may
 * be interrupted: the default `lead` keeps the reminder aimed at the session the
 * human is actually watching.
 *
 * ## Configuration
 *
 * Every field is `.volatile()`, which is what lets the Settings page (and the
 * plugin row) edit it live. Volatile values reach `apply()` as lazy wrappers,
 * so every read goes through {@link readConfig}.
 *
 * A repeat is delivered only after another full `threshold` of silent rounds
 * (20 → 40 → 60 …). That pokes a model that ignored the first reminder without
 * flooding the conversation, and any assistant text resets the count.
 *
 * @module dsh-progress-nudge
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'

/** Plugin row name used by the Loader and diagnostics. */
export const name = 'progress-nudge'

/** Supported reminder languages. */
export const LANGUAGES = ['en', 'zh-CN', 'zh-TW']

/**
 * Maximum characters of the previous report quoted in the next reminder.
 *
 * A report is meant to be one or two sentences; the cap only protects the
 * context window from a model that ignores that instruction. Truncation is
 * marked with an ellipsis so the model can tell the quote was cut.
 */
export const REPORT_EXCERPT_CHARS = 400

/**
 * Built-in reminder text per language.
 *
 * Placeholders: `{n}` is the current silent-round count (also the number of
 * rounds since the previous report) and `{last}` is the previous report
 * excerpt. A *line* that contains `{last}` is dropped entirely when no previous
 * report exists, so the quote never leaves an empty heading behind.
 *
 * The wording deliberately avoids two traps:
 *
 * - It does not tell the model to "keep calling tools": after a report the next
 *   step may legitimately be thinking, and a forced tool call would derail the
 *   plan. It says "continue completing the task" and names both options.
 * - It does not offer a completion escape hatch. A model that has genuinely
 *   finished still ends the turn (the continuation is bounded to one step),
 *   but the reminder itself must not invite it to stop early.
 */
export const DEFAULT_TEXTS = {
  'zh-CN': [
    '【进度提醒 · 来自 Harness 的自动提醒，不是用户的新指令】\n',
    '你已连续 {n} 轮只调用工具、没有向用户输出任何文字，用户看不到你的执行情况。\n',
    '请用一两句话汇报「自上一次汇报之后的新增进展」：① 新增完成了什么；② 当前结果或关键发现；③ 接下来准备做什么。上一次汇报已经讲过的内容不要重复。\n',
    '【你上一次的汇报 · 约 {n} 轮前（下面这些内容不必再说）】{last}\n',
    '汇报完之后继续完成当前任务：该继续思考就继续思考，该调用工具就继续调用工具，不要停在这里，也不要等用户确认。',
  ].join(''),
  'zh-TW': [
    '【進度提醒 · 來自 Harness 的自動提醒，不是使用者的新指令】\n',
    '你已連續 {n} 輪只呼叫工具、沒有向使用者輸出任何文字，使用者看不到你的執行情況。\n',
    '請用一兩句話回報「自上一次回報之後的新增進展」：① 新增完成了什麼；② 目前結果或關鍵發現；③ 接下來準備做什麼。上一次回報已經講過的內容不要重複。\n',
    '【你上一次的回報 · 約 {n} 輪前（下面這些內容不必再說）】{last}\n',
    '回報完之後繼續完成目前任務：該繼續思考就繼續思考，該呼叫工具就繼續呼叫工具，不要停在這裡，也不要等使用者確認。',
  ].join(''),
  en: [
    '[Progress nudge — automated Harness reminder, not a new user instruction]\n',
    'You have made {n} consecutive tool-call rounds without writing anything to the user, so the user cannot see what you are doing.\n',
    'Report the new progress since your last report in one or two sentences: (1) what you finished since then, (2) the current result or key finding, (3) what you will do next. Do not repeat what you already reported.\n',
    '[Your previous report · about {n} rounds ago (these points need no repeating)] {last}\n',
    'After that, continue completing the current task: keep thinking or keep calling tools as the work requires; do not stop here and do not wait for the user to confirm.',
  ].join(''),
}

/**
 * Built-in continuation text per language.
 *
 * Delivered through `agent.steer()` from `agent/turn-stopping` when the answer
 * to a reminder was text-only. Same two rules as the reminder: continue the
 * *task* (thinking is a valid next action) and do not offer a stop hatch.
 */
export const DEFAULT_CONTINUATIONS = {
  'zh-CN': [
    '【进度提醒续 · 来自 Harness 的自动提醒，不是用户的新指令】\n',
    '你刚才只写了进度汇报，当前任务还没有完成，这一轮不会因为这次汇报而结束。\n',
    '请继续完成当前任务：该继续思考就继续思考，该调用工具就继续调用工具，不要停下来等用户确认。',
  ].join(''),
  'zh-TW': [
    '【進度提醒續 · 來自 Harness 的自動提醒，不是使用者的新指令】\n',
    '你剛才只寫了進度回報，目前任務還沒有完成，這一輪不會因為這次回報而結束。\n',
    '請繼續完成目前任務：該繼續思考就繼續思考，該呼叫工具就繼續呼叫工具，不要停下來等使用者確認。',
  ].join(''),
  en: [
    '[Progress nudge, continued — automated Harness reminder, not a new user instruction]\n',
    'You only wrote a progress report; the task is not finished and this turn does not end with that report.\n',
    'Continue completing the current task: keep thinking or keep calling tools as the work requires; do not stop here and do not wait for the user to confirm.',
  ].join(''),
}

/**
 * Read one config field.
 *
 * Schemastery's `.volatile()` turns a resolved value into a lazy wrapper whose
 * `.get()` returns the value; plain fields arrive as-is. Both shapes are
 * accepted here so the plugin works before and after the Loader resolves it.
 *
 * @param {unknown} value resolved config field.
 * @param {unknown} fallback value to use when the field is unset.
 * @returns {unknown} the plain value.
 */
export function readConfig(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value === 'object' && typeof value.get === 'function') {
    const resolved = value.get()
    return resolved === undefined || resolved === null ? fallback : resolved
  }
  return value
}

/** User-facing configuration; every field is editable from Settings. */
export const Config = z.object({
  threshold: z
    .number()
    .step(1)
    .min(1)
    .default(20)
    .volatile()
    .description('连续多少轮「只有工具调用、没有助手文本」后注入一次提醒（默认 20，最小 1）。'),
  repeat: z
    .boolean()
    .default(true)
    .volatile()
    .description(
      '模型无视提醒继续沉默时是否再次提醒：true 表示每再积累 threshold 轮提醒一次（20→40→60…），false 表示每段沉默只提醒一次。',
    ),
  continueAfterReport: z
    .boolean()
    .default(true)
    .volatile()
    .description(
      '提醒引发的那一次回复如果只有文字、没有工具调用（本轮会因此结束），是否自动补一条「继续完成任务」把一个 step 接下去。默认 true：不接的话，模型汇报完就停下，任务要等用户再催。',
    ),
  includeSubagents: z
    .boolean()
    .default(false)
    .volatile()
    .description(
      '是否同样提醒 subagent 子代理会话。默认 false：子代理的工作结果由父代理转述，向子代理注入「向用户汇报」会使它的输出偏离任务。',
    ),
  teamScope: z
    .union([z.const('lead'), z.const('all')])
    .default('lead')
    .volatile()
    .description(
      '启用「智能体团队」时的提醒范围：lead = 只提醒 Lead（以及不属于任何团队的独立智能体）；all = 团队成员也会收到提醒。',
    ),
  language: z
    .union([z.const('en'), z.const('zh-CN'), z.const('zh-TW')])
    .default('zh-CN')
    .volatile()
    .description('提醒文案的语言：en / zh-CN（简体中文）/ zh-TW（繁体中文）。设置页文案也随之切换。'),
  text: z
    .string()
    .default('')
    .volatile()
    .description(
      '自定义提醒文案；{n} 会替换为当前连续沉默轮数，{last} 会替换为上一次汇报的节选（含 {last} 的整行在没有上一次汇报时会被省略）。留空时使用所选语言的内置文案。',
    ),
})

/**
 * Classify one assistant message for the silent-round counter.
 *
 * A blank text block (whitespace only) is not a report: models emit empty text
 * blocks around tool calls, and counting those as "the user was told" would
 * silence the reminder forever. Reasoning blocks are deliberately ignored —
 * the user cannot see them, which is the whole point of the plugin.
 *
 * @param {{ content?: ReadonlyArray<{ type?: string, text?: string }> }} message
 *   the committed assistant message.
 * @returns {'reported' | 'silent' | 'neutral'} `reported` when the user saw
 *   text, `silent` when the step ran tools without text, `neutral` otherwise
 *   (a message with neither, e.g. a cut-off attempt).
 */
export function classifyAssistantMessage(message) {
  let reported = false
  let executed = false
  for (const block of message?.content ?? []) {
    if (block?.type === 'text') {
      if (typeof block.text === 'string' && block.text.trim().length > 0) reported = true
    } else if (block?.type === 'tool-call') {
      executed = true
    }
  }
  if (reported) return 'reported'
  return executed ? 'silent' : 'neutral'
}

/**
 * Whether one assistant message requested at least one tool call.
 *
 * @param {{ content?: ReadonlyArray<{ type?: string }> }} message assistant message.
 * @returns {boolean} `true` when the step executed work.
 */
export function hasToolCall(message) {
  for (const block of message?.content ?? []) {
    if (block?.type === 'tool-call') return true
  }
  return false
}

/**
 * Concatenate the visible text of one assistant message.
 *
 * Only `text` blocks count: reasoning is invisible to the user, and quoting it
 * back into the next reminder would feed the model its own hidden scratchpad as
 * if it were a report.
 *
 * @param {{ content?: ReadonlyArray<{ type?: string, text?: string }> }} message assistant message.
 * @returns {string} trimmed text blocks joined by newlines, empty when none.
 */
export function textOfAssistantMessage(message) {
  const parts = []
  for (const block of message?.content ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      const text = block.text.trim()
      if (text.length > 0) parts.push(text)
    }
  }
  return parts.join('\n').trim()
}

/**
 * Condense a report into the bounded excerpt quoted by the next reminder.
 *
 * The transformation is deterministic and lossless until the cap: normalise
 * line endings, squeeze horizontal whitespace, collapse blank-line runs, trim,
 * then mark a truncation with an ellipsis.
 *
 * @param {string} text the previous report.
 * @param {number} [limit] maximum characters; defaults to
 *   {@link REPORT_EXCERPT_CHARS}.
 * @returns {string} the excerpt, empty for an empty report.
 */
export function digestReport(text, limit = REPORT_EXCERPT_CHARS) {
  const normalized = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (normalized.length === 0) return ''
  if (normalized.length <= limit) return normalized
  return `${normalized.slice(0, limit).trimEnd()}…`
}

/**
 * Resolve the effective reminder template for one configuration.
 *
 * @param {object} options row configuration (volatile wrappers accepted).
 * @returns {string} the custom text when set, else the built-in text of the
 *   selected language.
 */
export function resolveReminderText(options = {}) {
  const language = readConfig(options.language, 'zh-CN')
  const custom = readConfig(options.text, '')
  if (typeof custom === 'string' && custom.trim().length > 0) return custom
  return DEFAULT_TEXTS[language] ?? DEFAULT_TEXTS['zh-CN']
}

/**
 * Render one reminder from a template.
 *
 * `{n}` and `{last}` are substituted per line: a line containing `{last}` is
 * dropped when there is no previous report, which keeps the quote section out
 * of the very first reminder without leaving a dangling heading. The excerpt is
 * inserted *after* the counters are substituted, so braces inside the model's
 * own report are never re-interpreted as placeholders.
 *
 * @param {string} template reminder template (built-in or custom).
 * @param {{ count: number, previousReport?: string }} values current silent
 *   round count and the optional previous report excerpt.
 * @returns {string} the reminder text ready to inject.
 */
export function renderReminderText(template, { count, previousReport = '' } = {}) {
  const excerpt = typeof previousReport === 'string' ? previousReport : ''
  const lines = []
  for (const line of String(template ?? '').split('\n')) {
    const counted = line.replaceAll('{n}', String(count))
    if (line.includes('{last}')) {
      if (excerpt.length === 0) continue
      lines.push(counted.replaceAll('{last}', excerpt))
      continue
    }
    lines.push(counted)
  }
  return lines.join('\n')
}

/**
 * Register the progress nudge for every live agent in this profile.
 *
 * State is plain per-session bookkeeping, never a competing source of truth: it
 * is derived from committed events and rebuilt from zero after a restart,
 * matching the practice that the session log owns what the model saw.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx plugin context.
 * @param {object} config resolved row configuration (volatile wrappers accepted).
 */
export function apply(ctx, config) {
  const threshold = Math.max(1, Math.trunc(readConfig(config?.threshold, 20)))
  const repeat = readConfig(config?.repeat, true) !== false
  const continueAfterReport = readConfig(config?.continueAfterReport, true) !== false
  const includeSubagents = readConfig(config?.includeSubagents, false) === true
  const teamScope = readConfig(config?.teamScope, 'lead') === 'all' ? 'all' : 'lead'
  const template = resolveReminderText(config ?? {})
  const continuation =
    DEFAULT_CONTINUATIONS[readConfig(config?.language, 'zh-CN')] ?? DEFAULT_CONTINUATIONS['zh-CN']

  /**
   * session id (equal to agent id) → per-session bookkeeping.
   *
   * @type {Map<string, {
   *   streak: number,
   *   remindedAt: number,
   *   lastReport: { text: string } | null,
   *   pendingReport: boolean,
   *   awaitingContinuation: boolean,
   * }>}
   */
  const streaks = new Map()

  const stateOf = (sessionId) => {
    let state = streaks.get(sessionId)
    if (state === undefined) {
      state = {
        streak: 0,
        remindedAt: 0,
        lastReport: null,
        pendingReport: false,
        awaitingContinuation: false,
      }
      streaks.set(sessionId, state)
    }
    return state
  }

  /**
   * Whether one live Agent is an Agent Teams teammate.
   *
   * DSH 0.3.0-rc.1 composes teammates as ordinary subagents of the Lead's tree
   * (`dsh-agent-team`: "teammates are subagents"), and the former
   * `tryMembership()` role query does not exist any more. Two facts that are
   * still observable answer the same question: the session carries the durable
   * `subagent` origin, and `ctx.agentTeams.isEnabled()` reports the Team mode of
   * the caller's whole tree — the Lead included, which is why the origin test is
   * required to tell a teammate from the Lead.
   *
   * @param {object | undefined} agent live agent, when one is reachable.
   * @returns {boolean} `true` only for a subagent inside a Team-enabled tree.
   */
  const isTeammate = (agent) => {
    if (agent?.session?.header?.origin !== 'subagent') return false
    try {
      return ctx.get('agentTeams')?.isEnabled(agent) === true
    } catch {
      // A disposed or misbehaving Teams service must not block reminders.
      return false
    }
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'turn/start') {
      // A new user turn opens a new measurement window.
      streaks.delete(session.id)
      return
    }
    if (event?.type !== 'assistant/message') return

    // A cut-off attempt is not a completed round; the interrupted flag marks
    // the durable message written when the stream was aborted.
    if (event.data?.interrupted === true) return

    // Teammates are subagents since DSH 0.3.0-rc.1, so both switches can apply
    // to one session: `includeSubagents` covers plain subagents, and `teamScope`
    // keeps deciding an actual teammate (`all` is the only scope that counts one
    // on its own). The Agent behind the session is what `isEnabled()` needs.
    if (!includeSubagents && session.header?.origin === 'subagent') {
      if (teamScope !== 'all' || !isTeammate(ctx.get('agents')?.get(session.id))) return
    }

    const message = event.data?.message
    const state = stateOf(session.id)

    // A message that answers a reminder is the report the next reminder quotes.
    // Only that one: a self-initiated step can also carry text, but it is not a
    // progress report, and quoting it would pretend the user was told more than
    // they were.
    if (state.pendingReport) {
      state.pendingReport = false
      const text = textOfAssistantMessage(message)
      if (text.length > 0) {
        state.lastReport = { text: digestReport(text) }
        // Text without a tool call ends the step and closes the turn unless the
        // turn-stopping listener steers; remember that this is the case.
        state.awaitingContinuation = !hasToolCall(message)
      }
    }

    const verdict = classifyAssistantMessage(message)
    if (verdict === 'reported') {
      // The report was given. The next reminder counts from here, so `{n}` is
      // exactly the number of silent rounds since that report.
      state.streak = 0
      state.remindedAt = 0
      return
    }
    if (verdict !== 'silent') return

    state.streak += 1
  })

  ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
    const decision = await next()

    // A rejected step never reaches the model; keep the streak for later.
    if (decision?.kind !== 'enter') return decision

    const sessionId = agent.id
    const state = streaks.get(sessionId)
    if (state === undefined || state.streak < threshold) return decision

    if (state.remindedAt > 0) {
      if (!repeat) return decision
      if (state.streak - state.remindedAt < threshold) return decision
    }

    // Agent Teams: a teammate is a subagent of the Lead's tree, so the default
    // `lead` scope keeps the reminder on the session the human is actually
    // watching even when `includeSubagents` counts subagents.
    if (teamScope === 'lead' && isTeammate(agent)) return decision

    state.remindedAt = state.streak
    state.pendingReport = true
    const reminder = createUserMessage({
      content: [
        {
          type: 'text',
          text: renderReminderText(template, {
            count: state.streak,
            previousReport: state.lastReport?.text ?? '',
          }),
        },
      ],
      source: { kind: 'progress-nudge' },
    })
    ctx.logger.info(
      'progress-nudge: injecting a reminder into session %s after %d silent tool round(s)',
      sessionId,
      state.streak,
    )
    return { ...decision, messages: [reminder, ...decision.messages] }
  })

  /**
   * Keep the run alive when the reminder's own answer ended the turn.
   *
   * `agent/turn-stopping` is awaited before the turn boundary commits, and a
   * listener that steers makes the loop re-read its inbox: one more step runs
   * instead of closing the turn. Steering is spent once per reminder, so a
   * second text-only reply still closes the turn normally — the plugin nudges,
   * it does not fight the user.
   */
  ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (!continueAfterReport) return
    if (signal?.aborted === true) return
    const state = streaks.get(agent.id)
    if (state === undefined || state.awaitingContinuation !== true) return
    state.awaitingContinuation = false
    try {
      agent.steer(
        createUserMessage({
          content: [{ type: 'text', text: continuation }],
          source: { kind: 'progress-nudge' },
        }),
      )
      ctx.logger.info(
        'progress-nudge: the reminder only produced a report in session %s; steering one more step in turn %d',
        agent.id,
        turn,
      )
    } catch (error) {
      // An agent that is already going away cannot be steered; the turn closes
      // as it would have without the plugin.
      ctx.logger.warn('progress-nudge: steering session %s failed: %o', agent.id, error)
    }
  })

  ctx.on('session/disposed', (session) => {
    streaks.delete(session.id)
  })
}
