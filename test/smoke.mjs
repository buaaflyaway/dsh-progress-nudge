/**
 * Offline smoke test for dsh-progress-nudge.
 *
 * The plugin is exercised through the same public entry points the Harness
 * uses (`Config` to resolve defaults, `apply` to register listeners), with a
 * fake Context that records listeners and fake Agent/Session objects handed to
 * the `agent/pre-step` waterfall and the `agent/turn-stopping` serial event.
 * No Harness process, no session persistence.
 *
 * Volatile fields are exercised in their real resolved shape: `Config(...)`
 * returns lazy wrappers, exactly what the Loader passes to `apply()`.
 *
 * Run: node test/smoke.mjs
 */
import assert from 'node:assert/strict'
import {
  Config,
  DEFAULT_CONTINUATIONS,
  DEFAULT_TEXTS,
  REPORT_EXCERPT_CHARS,
  apply,
  classifyAssistantMessage,
  digestReport,
  hasToolCall,
  readConfig,
  renderReminderText,
  resolveReminderText,
  textOfAssistantMessage,
} from '../index.js'

const TEXT = (text) => ({ type: 'text', text })
const REASONING = (text) => ({ type: 'reasoning', text })
const TOOL = (name = 'bash') => ({ type: 'tool-call', id: `call-${name}`, name, arguments: '{}' })

/** Build a plugin instance over fake services. */
function harness(overrides = {}, options = {}) {
  const listeners = new Map()
  const logs = { info: [], warn: [] }
  // Agent Teams models a teammate as a subagent of a Team-enabled tree, so the
  // fake service answers `ctx.agentTeams.isEnabled(agent)` like dsh-agent-team
  // in DSH 0.4.0-rc.1 (unchanged since 0.3.0-rc.1).
  const teamEnabledOf = options.teamEnabled ?? (() => false)
  // `ctx.agents.get()` resolves the live Agent behind one session id, which is
  // how the session/event counter reaches the Teams service.
  const liveAgents = new Map()

  const ctx = {
    on(name, listener) {
      const bucket = listeners.get(name) ?? []
      bucket.push(listener)
      listeners.set(name, bucket)
      return () => {}
    },
    get(name) {
      if (name === 'agents') return { get: (id) => liveAgents.get(id) }
      if (name === 'agentTeams') return { isEnabled: (agent) => teamEnabledOf(agent) }
      return undefined
    },
    logger: {
      info: (...args) => logs.info.push(args),
      warn: (...args) => logs.warn.push(args),
    },
  }

  const config = Config(overrides)
  apply(ctx, config)

  const session = (id = 'session-a', origin = undefined) => ({ id, header: { id, origin } })
  const agent = (id = 'session-a', origin = undefined) => {
    const steered = []
    const value = {
      id,
      session: session(id, origin),
      steered,
      steer(message) {
        steered.push(message)
      },
    }
    liveAgents.set(id, value)
    return value
  }

  const emit = (name, ...args) => {
    for (const listener of listeners.get(name) ?? []) listener(...args)
  }

  /** Run the agent/pre-step waterfall the way AgentLoop does. */
  const preStep = async (targetAgent, messages = []) => {
    let index = 0
    const base = { kind: 'enter', messages }
    const call = async () => {
      const chain = listeners.get('agent/pre-step') ?? []
      const listener = chain[index]
      if (listener === undefined) return base
      index += 1
      return listener({ agent: targetAgent, messages }, call)
    }
    return call()
  }

  const assistant = (content, extra = {}) => ({
    type: 'assistant/message',
    data: { turn: 1, step: 1, message: { role: 'assistant', content }, stream: [], ...extra },
  })

  return {
    ctx,
    config,
    logs,
    session,
    agent,
    emit,
    preStep,
    assistant,
    turnStart: () => ({ type: 'turn/start', data: { turn: 2 } }),
    turnStopping: (targetAgent, turn = 1) => ({
      agent: targetAgent,
      turn,
      signal: { aborted: false },
    }),
  }
}

const injected = (decision) =>
  (decision.messages ?? []).filter((message) => message.source?.kind === 'progress-nudge')

const reminderText = (decision) => injected(decision)[0].content[0].text

const silentRounds = (h, s, count) => {
  for (let i = 0; i < count; i += 1) h.emit('session/event', s, h.assistant([TOOL()]))
}

// --- config wrappers and defaults ------------------------------------------

{
  const config = Config({})
  assert.equal(readConfig(config.threshold, 0), 20, 'default threshold is 20')
  assert.equal(readConfig(config.repeat, false), true)
  assert.equal(readConfig(config.continueAfterReport, false), true)
  assert.equal(readConfig(config.includeSubagents, true), false)
  assert.equal(readConfig(config.teamScope, 'x'), 'lead')
  assert.equal(readConfig(config.language, 'x'), 'zh-CN')
  assert.equal(readConfig(undefined, 'fallback'), 'fallback')
  assert.equal(readConfig(7, 0), 7, 'plain values still read')
  assert.equal(typeof config.threshold.get, 'function', 'volatile fields resolve to lazy wrappers')
}

// --- built-in reminder text per language -----------------------------------

assert.match(resolveReminderText({ language: 'zh-CN' }), /进度提醒/)
assert.match(resolveReminderText({ language: 'zh-CN' }), /新增进展/)
assert.match(resolveReminderText({ language: 'zh-CN' }), /不要重复/)
assert.match(resolveReminderText({ language: 'zh-CN' }), /继续完成当前任务/)
assert.match(resolveReminderText({ language: 'zh-TW' }), /進度提醒/)
assert.match(resolveReminderText({ language: 'zh-TW' }), /繼續完成目前任務/)
assert.match(resolveReminderText({ language: 'en' }), /Progress nudge/)
assert.match(resolveReminderText({ language: 'en' }), /continue completing the current task/)
assert.match(resolveReminderText({ language: 'en', text: '自定义 {n}' }), /自定义 \{n\}/)
assert.equal(resolveReminderText({ language: 'en', text: '   ' }), DEFAULT_TEXTS.en)

// The two wording rules requested by the user: the next step may be thinking,
// and the reminder must not invite the model to wrap up early.
for (const language of ['zh-CN', 'zh-TW', 'en']) {
  const template = resolveReminderText({ language })
  assert.doesNotMatch(template, /汇报之后再继续调用工具/, `${language}: no tool-only continuation`)
  assert.doesNotMatch(template, /继续呼叫工具執行任務|继续调用工具执行任务/, `${language}: no tool-only continuation`)
  assert.doesNotMatch(template, /全部完成|final conclusion/, `${language}: no completion escape hatch`)
}

// --- classification ---------------------------------------------------------

assert.equal(classifyAssistantMessage({ content: [TOOL()] }), 'silent')
assert.equal(classifyAssistantMessage({ content: [TOOL(), TEXT('  ')] }), 'silent')
assert.equal(classifyAssistantMessage({ content: [TEXT('完成一半')] }), 'reported')
assert.equal(classifyAssistantMessage({ content: [TEXT('完成'), TOOL()] }), 'reported')
assert.equal(classifyAssistantMessage({ content: [REASONING('思考…'), TOOL()] }), 'silent')
assert.equal(classifyAssistantMessage({ content: [] }), 'neutral')
assert.equal(classifyAssistantMessage({}), 'neutral')

// --- text extraction and report excerpt ------------------------------------

assert.equal(textOfAssistantMessage({ content: [REASONING('思考'), TOOL()] }), '', 'reasoning is not user-visible text')
assert.equal(textOfAssistantMessage({ content: [TEXT(' 完成 A '), TOOL()] }), '完成 A')
assert.equal(textOfAssistantMessage({ content: [TEXT('一'), TEXT('二')] }), '一\n二')
assert.equal(hasToolCall({ content: [TEXT('完成')] }), false)
assert.equal(hasToolCall({ content: [TEXT('完成'), TOOL()] }), true)

assert.equal(digestReport('  完成 A。\n\n\n正在做 B。  '), '完成 A。\n\n正在做 B。', 'whitespace is normalised')
assert.equal(digestReport(''), '')
const longReport = 'x'.repeat(REPORT_EXCERPT_CHARS + 50)
assert.equal(digestReport(longReport).length, REPORT_EXCERPT_CHARS + 1, 'the cap plus the ellipsis')
assert.ok(digestReport(longReport).endsWith('…'))

// --- template rendering -----------------------------------------------------

const TEMPLATE = '首行 {n}\n【上一次】{last}\n尾行'
assert.equal(renderReminderText(TEMPLATE, { count: 3 }), '首行 3\n尾行', 'the {last} line disappears without a report')
assert.equal(
  renderReminderText(TEMPLATE, { count: 3, previousReport: '已完成 A' }),
  '首行 3\n【上一次】已完成 A\n尾行',
)
assert.equal(
  renderReminderText('包含 {n} 的原文：{last}', { count: 5, previousReport: '进度是 {n} 轮' }),
  '包含 5 的原文：进度是 {n} 轮',
  'braces inside the report are never re-interpreted',
)

// --- default threshold is 20 ----------------------------------------------

{
  const h = harness()
  const s = h.session()
  const a = h.agent()

  silentRounds(h, s, 19)
  assert.equal(injected(await h.preStep(a)).length, 0, 'nineteen silent rounds stay below the default threshold')

  silentRounds(h, s, 1)
  const decision = await h.preStep(a)
  assert.equal(injected(decision).length, 1, 'the twentieth silent round injects one reminder')
  const [reminder] = injected(decision)
  assert.equal(reminder.role, 'user')
  assert.equal(reminder.source.kind, 'progress-nudge')
  assert.match(reminder.content[0].text, /连续 20 轮/)
  assert.doesNotMatch(reminder.content[0].text, /你上一次的汇报/, 'the first reminder has no previous report')
  assert.ok(reminder.id)
  assert.equal(h.logs.info.length, 1)
}

// --- the report that answers a reminder is quoted by the next one ---------

{
  const h = harness()
  const s = h.session()
  const a = h.agent()

  silentRounds(h, s, 20)
  const firstDecision = await h.preStep(a)
  assert.equal(injected(firstDecision).length, 1)
  const firstReminder = reminderText(firstDecision)
  assert.doesNotMatch(firstReminder, /你上一次的汇报/)

  // The model answers the reminder: one more nudge-style report.
  h.emit('session/event', s, h.assistant([TEXT('已完成 A；B 正在做；接下来完成 C。'), TOOL()]))

  silentRounds(h, s, 20)
  const decision = await h.preStep(a)
  assert.equal(injected(decision).length, 1, 'a full threshold after the report reminds again')
  const text = reminderText(decision)
  assert.match(text, /你上一次的汇报/)
  assert.match(text, /已完成 A；B 正在做；接下来完成 C。/)
  assert.match(text, /连续 20 轮/)
}

// --- a self-initiated message is not a report -----------------------------

{
  const h = harness()
  const s = h.session()
  const a = h.agent()

  silentRounds(h, s, 20)
  assert.equal(injected(await h.preStep(a)).length, 1)
  // The model keeps working instead of answering, so no report was produced.
  h.emit('session/event', s, h.assistant([TOOL()]))
  // This text was not asked for by a reminder: it is not a report.
  h.emit('session/event', s, h.assistant([TEXT('顺手多说一句')]))
  silentRounds(h, s, 20)
  const text = reminderText(await h.preStep(a))
  assert.doesNotMatch(text, /顺手多说一句/, 'only a nudge-elicited report is quoted')
}

// --- a text-only report is steered into one more step ---------------------

{
  const h = harness()
  const s = h.session()
  const a = h.agent()

  silentRounds(h, s, 20)
  assert.equal(injected(await h.preStep(a)).length, 1)

  // The answer ends the step with no tool call, so the turn is about to close.
  h.emit('session/event', s, h.assistant([TEXT('已完成 A，正在执行 B，继续完成 C。')]))
  h.emit('agent/turn-stopping', h.turnStopping(a))

  assert.equal(a.steered.length, 1, 'the turn-stopping listener steers one more step')
  const [steered] = a.steered
  assert.equal(steered.role, 'user')
  assert.equal(steered.source.kind, 'progress-nudge')
  assert.match(steered.content[0].text, /继续完成当前任务/)
  assert.match(steered.content[0].text, /该继续思考就继续思考/)
  assert.match(steered.content[0].text, /不要停下来等用户确认/)
  assert.equal(DEFAULT_CONTINUATIONS['zh-CN'], steered.content[0].text)

  // Bounded: a second boundary does not steer again.
  h.emit('agent/turn-stopping', h.turnStopping(a))
  assert.equal(a.steered.length, 1, 'steering is spent once per reminder')
  assert.equal(h.logs.info.length, 2, 'reminder + steering are logged')
}

// --- no steering when the report also called tools ------------------------

{
  const h = harness()
  const s = h.session()
  const a = h.agent()

  silentRounds(h, s, 20)
  assert.equal(injected(await h.preStep(a)).length, 1)
  // Text plus a tool call never ends the turn, so nothing to steer.
  h.emit('session/event', s, h.assistant([TEXT('已完成 A，接着跑测试。'), TOOL()]))
  h.emit('agent/turn-stopping', h.turnStopping(a))
  assert.equal(a.steered.length, 0)
}

// --- no steering when the feature is off or no reminder was sent ----------

{
  const h = harness({ continueAfterReport: false })
  const s = h.session()
  const a = h.agent()
  silentRounds(h, s, 20)
  assert.equal(injected(await h.preStep(a)).length, 1)
  h.emit('session/event', s, h.assistant([TEXT('已完成 A')]))
  h.emit('agent/turn-stopping', h.turnStopping(a))
  assert.equal(a.steered.length, 0, 'continueAfterReport:false keeps the turn closing')
}
{
  const h = harness()
  const s = h.session()
  const a = h.agent()
  silentRounds(h, s, 5)
  h.emit('session/event', s, h.assistant([TEXT('没有提醒，自己说一句')]))
  h.emit('agent/turn-stopping', h.turnStopping(a))
  assert.equal(a.steered.length, 0, 'without a reminder there is nothing to continue')
}
{
  const h = harness()
  const s = h.session()
  const a = h.agent()
  silentRounds(h, s, 20)
  assert.equal(injected(await h.preStep(a)).length, 1)
  h.emit('session/event', s, h.assistant([TEXT('已完成 A')]))
  h.emit('agent/turn-stopping', { agent: a, turn: 1, signal: { aborted: true } })
  assert.equal(a.steered.length, 0, 'an aborted turn is never steered')
}

// --- repeat cadence (20 → 40) ---------------------------------------------

{
  const h = harness()
  const s = h.session()
  const a = h.agent()

  silentRounds(h, s, 20)
  assert.equal(injected(await h.preStep(a)).length, 1)

  silentRounds(h, s, 19)
  assert.equal(injected(await h.preStep(a)).length, 0, 'thirty-nine rounds have not reached the next threshold')
  silentRounds(h, s, 1)
  assert.equal(injected(await h.preStep(a)).length, 1, 'the fortieth silent round reminds again')
}

// --- text resets the counter ----------------------------------------------

{
  const h = harness()
  const s = h.session()
  const a = h.agent()

  silentRounds(h, s, 20)
  assert.equal(injected(await h.preStep(a)).length, 1)

  h.emit('session/event', s, h.assistant([TEXT('已处理 3 个文件，正在验证。')]))
  silentRounds(h, s, 19)
  assert.equal(injected(await h.preStep(a)).length, 0, 'the report cleared the streak')
  silentRounds(h, s, 1)
  assert.equal(injected(await h.preStep(a)).length, 1, 'a new streak starts from zero')
}

// --- a new user turn resets the counter -----------------------------------

{
  const h = harness()
  const s = h.session()
  const a = h.agent()

  silentRounds(h, s, 6)
  h.emit('session/event', s, h.turnStart())
  silentRounds(h, s, 19)
  assert.equal(injected(await h.preStep(a)).length, 0)
  silentRounds(h, s, 1)
  assert.equal(injected(await h.preStep(a)).length, 1)
}

// --- interrupted steps are not rounds -------------------------------------

{
  const h = harness()
  const s = h.session()
  const a = h.agent()
  for (let i = 0; i < 20; i += 1) h.emit('session/event', s, h.assistant([TOOL()], { interrupted: true }))
  assert.equal(injected(await h.preStep(a)).length, 0)
}

// --- subagents are skipped unless configured ------------------------------

{
  const h = harness()
  const s = h.session('child', 'subagent')
  silentRounds(h, s, 20)
  assert.equal(injected(await h.preStep({ id: 'child' })).length, 0)
}
{
  const h = harness({ includeSubagents: true })
  const s = h.session('child', 'subagent')
  silentRounds(h, s, 20)
  assert.equal(injected(await h.preStep({ id: 'child' })).length, 1)
}

// --- Agent Teams scope -----------------------------------------------------

{
  // A teammate is a subagent of a Team-enabled Lead; the default lead scope skips it.
  const h = harness({}, { teamEnabled: (candidate) => candidate.id === 'teammate' })
  const mate = h.agent('teammate', 'subagent')
  silentRounds(h, mate.session, 20)
  assert.equal(injected(await h.preStep(mate)).length, 0, 'teamScope=lead skips teammates')

  const lead = h.agent('lead')
  silentRounds(h, lead.session, 20)
  assert.equal(injected(await h.preStep(lead)).length, 1, 'the Lead still gets reminders')
}
{
  const h = harness({ teamScope: 'all' }, { teamEnabled: (candidate) => candidate.id === 'teammate' })
  const mate = h.agent('teammate', 'subagent')
  silentRounds(h, mate.session, 20)
  assert.equal(injected(await h.preStep(mate)).length, 1, 'teamScope=all reminds teammates')
}
{
  // `includeSubagents` still counts a teammate, but `teamScope: lead` refuses to
  // remind it: the scope wins over the broader switch.
  const h = harness({ includeSubagents: true }, { teamEnabled: (candidate) => candidate.id === 'teammate' })
  const mate = h.agent('teammate', 'subagent')
  silentRounds(h, mate.session, 20)
  assert.equal(injected(await h.preStep(mate)).length, 0, 'lead scope keeps teammates quiet')
}
{
  // A subagent outside a Team tree is not a teammate: `includeSubagents` rules.
  const h = harness({}, { teamEnabled: () => false })
  const child = h.agent('child', 'subagent')
  silentRounds(h, child.session, 20)
  assert.equal(injected(await h.preStep(child)).length, 0, 'a plain subagent is skipped by default')
  const allowed = harness({ includeSubagents: true }, { teamEnabled: () => false })
  const allowedChild = allowed.agent('child', 'subagent')
  silentRounds(allowed, allowedChild.session, 20)
  assert.equal(
    injected(await allowed.preStep(allowedChild)).length,
    1,
    'a plain subagent is reminded when includeSubagents is on',
  )
}
{
  // Without Agent Teams every agent is independent and reminded.
  const h = harness({}, { teamEnabled: () => false })
  const s = h.session()
  silentRounds(h, s, 20)
  assert.equal(injected(await h.preStep(h.agent())).length, 1)
}

// --- repeat:false reminds once per streak ---------------------------------

{
  const h = harness({ repeat: false })
  const s = h.session()
  const a = h.agent()
  silentRounds(h, s, 60)
  assert.equal(injected(await h.preStep(a)).length, 1)
}

// --- custom threshold, text, and language ---------------------------------

{
  const h = harness({ threshold: 1, text: '第 {n} 轮了，说话！' })
  const s = h.session()
  const a = h.agent()
  silentRounds(h, s, 1)
  const decision = await h.preStep(a)
  assert.equal(injected(decision).length, 1)
  assert.equal(reminderText(decision), '第 1 轮了，说话！')
}
{
  const h = harness({ language: 'en' })
  const s = h.session()
  const a = h.agent()
  silentRounds(h, s, 20)
  const decision = await h.preStep(a)
  assert.match(reminderText(decision), /Progress nudge/)
  assert.match(reminderText(decision), /20 consecutive/)
}
{
  // A custom template that asks for {last} gets the recap appended.
  const h = harness({ threshold: 1, text: '进度 {n}\n上一次：{last}' })
  const s = h.session()
  const a = h.agent()
  silentRounds(h, s, 1)
  assert.equal(reminderText(await h.preStep(a)), '进度 1', 'no report yet, so the {last} line is dropped')
  h.emit('session/event', s, h.assistant([TEXT('完成 A')]))
  silentRounds(h, s, 1)
  assert.equal(reminderText(await h.preStep(a)), '进度 1\n上一次：完成 A')
}

// --- a rejected step is preserved untouched -------------------------------

{
  const h = harness()
  const s = h.session()
  const a = h.agent()
  silentRounds(h, s, 20)

  const reject = async () => ({ kind: 'reject', reason: 'blocked' })
  h.ctx.on('agent/pre-step', reject)
  const decision = await h.preStep(a)
  assert.equal(decision.kind, 'reject')
  assert.equal(decision.messages, undefined)
}

// --- no observed session never reminds ------------------------------------

{
  const h = harness()
  const decision = await h.preStep({ id: 'unknown' })
  assert.equal(injected(decision).length, 0)
}

// --- disposed sessions drop their state -----------------------------------

{
  const h = harness()
  const s = h.session()
  const a = h.agent()
  silentRounds(h, s, 10)
  h.emit('session/disposed', s)
  silentRounds(h, s, 19)
  assert.equal(injected(await h.preStep(a)).length, 0, 'the dropped state restarted the counter')
  silentRounds(h, s, 1)
  assert.equal(injected(await h.preStep(a)).length, 1)
}

console.log('dsh-progress-nudge smoke test: all assertions passed')
