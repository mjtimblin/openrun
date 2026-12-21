// Exercise the real card and its handlers without a browser or extra test dependencies.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import vm from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { loadI18n } from './load-i18n.mjs'
import { design } from './load-design.mjs'

const { t } = loadI18n()

const source = await readFile(new URL('../src/pages/SettingsPage.tsx', import.meta.url), 'utf8')
const file = ts.createSourceFile('SettingsPage.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const card = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'GarminCard')
const retention = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'GarminWorkoutRetention')
const summarize = file.statements.find((node) => ts.isFunctionDeclaration(node) && node.name?.text === 'summarize')
assert.ok(card && retention && summarize)
const { outputText } = ts.transpileModule(`${card.getText(file)}\nexport ${retention.getText(file)}\nexport ${summarize.getText(file)}`, {
  compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS },
})

function harness(api, component = 'GarminCard', props = {}) {
  const states = []
  const effects = []
  let index = 0
  const context = vm.createContext({
    React, api, t, exports: {}, ...design,
    useState(initial) {
      const slot = index++
      if (!(slot in states)) states[slot] = initial
      return [states[slot], (value) => { states[slot] = typeof value === 'function' ? value(states[slot]) : value }]
    },
    useEffect(effect) { effects.push(effect) },
    useApi(url) {
      const [data, setData] = context.useState(null)
      context.useEffect(() => { api.get(url).then(setData) })
      return { data, setData }
    },
    ConnHead: () => null,
    GarminCoverage: () => null,
    GarminStrengthSettings: () => null,
    tabHash: tab => `#${tab}`,
    Icon: () => null,
    Banner: ({ children }) => React.createElement('div', null, children),
    locale: () => 'en-US',
  })
  vm.runInContext(outputText, context)
  const render = () => {
    index = 0
    return context.exports[component]({ onChange() {}, ...props })
  }
  const find = (type) => {
    const visit = (node) => {
      if (!node || typeof node !== 'object') return null
      if (node.type === type || node.props?.as === type || (type === 'button' && node.type === design.Button)) return node
      for (const child of React.Children.toArray(node.props?.children)) {
        const found = visit(child)
        if (found) return found
      }
      return null
    }
    return visit(render())
  }
  return {
    async mount() { render(); effects.splice(0).forEach((effect) => effect()); await setImmediate() },
    html: () => renderToStaticMarkup(render()),
    find,
    summarize: context.exports.summarize,
  }
}

test('daily log summarizes Garmin cleanup without exposing the raw payload', () => {
  const text = harness({}).summarize({ step: 'sync', ok: true, result: {
    activities: 1,
    workout_cleanup: {
      removed: 2, failed: 1, unverified: 3, stopped: 'rate_limit',
      failures: [{ garmin_workout_id: '123', error: 'Rate limit' }],
    },
  } })
  assert.match(text, /activities: 1/)
  assert.match(text, /Garmin workouts removed: 2/)
  assert.match(text, /Cleanup failures: 1/)
  assert.match(text, /Workout ownership unverified: 3/)
  assert.match(text, /Cleanup paused: Garmin rate limit/)
  assert.doesNotMatch(text, /workout_cleanup|garmin_workout_id|\{/)
})

test('Garmin settings display and save positive whole retention days', async () => {
  const requests = []
  const api = {
    get: async (url) => url === '/api/settings'
      ? { garmin_workout_retention_days: 7 }
      : { connected: false, state: 'disconnected' },
    put: async (url, body) => { requests.push([url, body]); return body },
  }
  const settings = harness(api, 'GarminCard', { showRetention: true })
  await settings.mount()
  assert.match(settings.html(), /Keep scheduled workouts for \(days\)/)
  assert.match(settings.html(), /Completed workouts are always removed on sync/)
  const form = harness(api, 'GarminWorkoutRetention')
  await form.mount()
  const change = (value) => form.find('input').props.onChange({ target: { value } })
  assert.equal(form.find('input').props.value, '7')
  assert.equal(form.find('input').props.min, 1)
  for (const invalid of ['0', '-1', '1.5', '']) {
    change(invalid)
    assert.equal(form.find('button').props.disabled, true)
  }
  change('12')
  assert.equal(form.find('button').props.disabled, false)
  await form.find('form').props.onSubmit({ preventDefault() {} })
  assert.equal(requests.length, 1)
  assert.equal(requests[0][0], '/api/settings')
  assert.equal(requests[0][1].garmin_workout_retention_days, 12)
  assert.equal(form.find('input').props.value, '12')
  assert.match(form.html(), /Saved/)
})

test('failed initial status offers a working retry instead of permanent loading', async () => {
  let requests = 0
  const card = harness({ get: async () => {
    if (++requests === 1) throw new Error('synthetic HTTP 502')
    return { connected: false, state: 'disconnected' }
  } })
  await card.mount()
  assert.match(card.html(), /synthetic HTTP 502/)
  assert.doesNotMatch(card.html(), /Loading…/)
  assert.match(card.html(), /Retry/)
  await card.find('button').props.onClick()
  assert.equal(requests, 2)
  assert.ok(card.find('form'))
  assert.match(card.html(), /Garmin Connect email/)
  assert.doesNotMatch(card.html(), /synthetic HTTP 502/)
})

test('a rejected code keeps the verification form only while the server retains MFA', async () => {
  let requests = 0
  const card = harness({
    get: async () => { requests++; return { connected: false, needs_mfa: true } },
    post: async () => { throw new Error('synthetic rejected code') },
  })
  await card.mount()
  card.find('form').props.onSubmit({ preventDefault() {} })
  await setImmediate()
  assert.equal(requests, 2)
  assert.match(card.html(), /Verification code/)
  assert.match(card.html(), /synthetic rejected code/)
})

for (const failure of ['profile loading failed', 'Could not save the Garmin session']) {
  test(`consumed MFA after ${failure} returns to credentials`, async () => {
    let pending = true
    const card = harness({
      get: async () => pending ? { connected: false, needs_mfa: true } : { connected: false, state: 'disconnected' },
      post: async () => { pending = false; throw new Error(failure) },
    })
    await card.mount()
    assert.match(card.html(), /Verification code/)
    card.find('form').props.onSubmit({ preventDefault() {} })
    await setImmediate()
    assert.doesNotMatch(card.html(), /Verification code/)
    assert.match(card.html(), /Garmin Connect email/)
    assert.ok(card.html().includes(failure))
  })
}
