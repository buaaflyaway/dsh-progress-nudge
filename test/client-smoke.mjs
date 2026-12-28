/**
 * Offline client smoke test for dsh-progress-nudge.
 *
 * Loads the shipped browser bundle with a stubbed module loader and checks the
 * 0.4 contract:
 *  - the plugin row is still named `dsh-progress-nudge`;
 *  - the settings page injects the `remote:settings` associated service key
 *    (DSH 0.4 moved associated keys from `.` to `:`), never the old dotted key;
 *  - apply() registers one `settings.section` entry whose inject face hands
 *    `ctx.remote.settings` to the page component.
 *
 * Run: node test/client-smoke.mjs
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
assert.equal(packageJson.engines.dsh, '^0.4.0-rc.1', 'declares the DSH 0.4 family')
assert.equal(packageJson.peerDependencies['@deepseek-ai/dsh-llm'], '^0.4.0-rc.1', 'dsh-llm peer matches the engine family')

const code = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
let registration
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      registration = entry
    },
  },
}

const React = {
  createElement: () => ({}),
  useState: (value) => [value, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useMemo: (fn) => fn(),
}

new Function('window', code)(globalThis.window)
assert.ok(registration !== undefined, 'bundle called __ModuleLoader__.load')
assert.equal(registration.id, 'dsh-progress-nudge', 'module id is the package name')

const exportsObject = registration.factory((specifier) => {
  if (specifier === 'react') return React
  throw new Error(`unexpected require: ${specifier}`)
})
assert.equal(typeof exportsObject.apply, 'function')
assert.deepEqual(exportsObject.inject, ['slots', 'remote', 'remote:settings'], 'uses the 0.4 associated service key')
assert.ok(!exportsObject.inject.includes('remote.settings'), 'never the removed dotted service key')

const settings = { describe() {}, update() {} }
const registrations = []
const injected = []
const ctx = {
  remote: { settings },
  effect(fn) {
    const disposer = fn()
    return typeof disposer === 'function' ? disposer : () => {}
  },
  slots: {
    inject(name, callback) {
      injected.push(name)
      return callback()
    },
    register(options, component) {
      registrations.push({ options, component })
      return () => {}
    },
  },
}
exportsObject.apply(ctx)

assert.deepEqual(injected, ['settings.section'], 'registers into the Settings section slot')
assert.equal(registrations.length, 1)
const [{ options, component }] = registrations
assert.equal(options.name, 'settings.section')
assert.equal(options.id, 'progress-nudge')
assert.equal(component, exportsObject.ProgressNudgeSection)
assert.deepEqual(options.inject(), { remote: settings }, 'inject face forwards ctx.remote.settings')
assert.equal(typeof options.label(), 'string')

console.log('dsh-progress-nudge client smoke test: all assertions passed')
