// Exercise the actual TSX handlers/formatters with the same lightweight approach as Garmin auth tests.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import vm from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'

const read = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const compile = (source) => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS },
}).outputText
const ast = (path) => ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const declaration = (file, name) => file.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name).getText(file)
const noop = () => null
const t = (text, vars = {}) => text.replace(/\{(\w+)\}/g, (_, key) => String(vars[key] ?? `{${key}}`))
const unitJs = ts.transpileModule(read('units.ts'), { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText
const units = await import(`data:text/javascript;base64,${Buffer.from(unitJs).toString('base64')}`)

function appHarness(api) {
  const states = [], effects = []
  let index = 0
  const context = vm.createContext({
    React, Fragment: React.Fragment, exports: {}, api, queueMicrotask, ...units, t,
    useState(initial) {
      const slot = index++
      if (!(slot in states)) states[slot] = typeof initial === 'function' ? initial() : initial
      return [states[slot], (value) => { states[slot] = typeof value === 'function' ? value(states[slot]) : value }]
    },
    useCallback: (fn) => fn, useEffect: (fn) => effects.push(fn),
    readHash: () => 'plan', inviteFromHash: () => null, resetFromHash: () => null,
    tabSlug: (tab) => tab, tabHash: (tab) => `#${tab}`, localizeHash() {},
    getLang: () => 'en', setLang() {}, TABS: [], TITLES: {}, REPO_URL: '',
    window: { addEventListener() {}, removeEventListener() {}, setInterval() {}, clearInterval() {}, location: { hash: '' } },
    document: { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' },
    Banner: ({ children }) => React.createElement('div', null, children), Icon: noop, SyncChip: noop,
    Onboarding: noop, TodayPage: noop, PlanPage: noop, ActivitiesPage: noop, RacesPage: noop,
    ProgressPage: noop, CoachPage: noop, SettingsPage: noop, Tour: noop, AuthScreen: noop,
  })
  vm.runInContext(compile(declaration(ast('App.tsx'), 'App')), context)
  const render = () => { index = 0; return context.exports.default() }
  const visit = (node, type) => {
    if (!node || typeof node !== 'object') return null
    if (node.type === type) return node
    for (const child of React.Children.toArray(node.props?.children)) {
      const found = visit(child, type)
      if (found) return found
    }
    return null
  }
  return {
    async mount() { render(); effects.splice(0).forEach((fn) => fn()); await setImmediate() },
    html: () => renderToStaticMarkup(render()),
    retry: () => visit(render(), 'button').props.onClick(),
  }
}

test('auth failure stays visible and Retry reloads account preferences before showing the app', async () => {
  let failed = true
  const api = {
    async get(url) {
      if (url === '/api/auth') {
        if (failed) throw new Error('synthetic HTTP 502')
        return { authed: true, user: { id: 2, lang: 'en' } }
      }
      if (url === '/api/settings') return { unit_system: 'imperial' }
      return null
    },
    async put() {},
  }
  units.setUnitSystem('imperial')
  const app = appHarness(api)
  await app.mount()
  assert.match(app.html(), /Cannot reach the OpenRun server: synthetic HTTP 502/)
  assert.match(app.html(), /Retry/)
  assert.doesNotMatch(app.html(), /class="shell"/)
  assert.equal(units.unitSystem(), 'metric')
  failed = false
  app.retry()
  assert.match(app.html(), /Loading/)
  await setImmediate()
  assert.equal(units.unitSystem(), 'imperial')
  assert.match(app.html(), /class="shell"/)
  assert.doesNotMatch(app.html(), /synthetic HTTP 502/)
})

function coachHarness(fetch) {
  const states = []
  let index = 0
  const modules = {
    react: {
      useState(initial) {
        const slot = index++
        if (!(slot in states)) states[slot] = initial
        return [states[slot], (value) => { states[slot] = typeof value === 'function' ? value(states[slot]) : value }]
      },
      useEffect: noop, useRef: () => ({ current: null }),
    },
    '../api': { useApi: () => ({ data: { configured: true } }) },
    '../ui': { Banner: ({ children }) => React.createElement('div', { role: 'alert' }, children), Icon: noop, Markdown: ({ text }) => text },
    '../i18n': { getLang: () => 'en', t },
    '../routes': { tabHash: (tab) => `#${tab}` },
  }
  const context = vm.createContext({ React, exports: {}, require: (name) => modules[name], fetch, TextDecoder })
  vm.runInContext(compile(read('pages/CoachPage.tsx')), context)
  const render = () => {
    index = 0
    return context.exports.default({ active: true, onChange: noop })
  }
  const form = () => React.Children.toArray(render().props.children).find((node) => node.type === 'form')
  const input = () => React.Children.toArray(form().props.children).find((node) => node.type === 'textarea')
  return {
    async send(text) {
      input().props.onChange({ target: { value: text } })
      form().props.onSubmit({ preventDefault: noop })
      await setImmediate()
    },
    draft: () => input().props.value,
    html: () => renderToStaticMarkup(render()),
  }
}

const coachEvents = (...events) => new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''))

test('a truncated coach stream keeps the prompt and partial reply out of the composer', async () => {
  const coach = coachHarness(async () => coachEvents({ type: 'text', delta: 'Partial reply' }))
  await coach.send('Review my training')
  assert.match(coach.html(), /class="msg user">Review my training/)
  assert.match(coach.html(), /class="msg assistant">Partial reply/)
  assert.match(coach.html(), /role="alert"[^>]*>.*before sending a follow-up/)
  assert.equal(coach.draft(), '')
})

test('an unconfirmed delivery without deltas is not offered for resubmission', async () => {
  const coach = coachHarness(async () => { throw new TypeError('connection lost') })
  await coach.send('Review my training')
  assert.match(coach.html(), /class="msg user">Review my training/)
  assert.equal(coach.draft(), '')
})

test('a coach quota rejection returns the unsaved prompt to the composer', async () => {
  const coach = coachHarness(async () => coachEvents({ type: 'done', error: true, code: 'quota', reply: 'Daily quota reached' }))
  await coach.send('Review my training')
  assert.doesNotMatch(coach.html(), /class="msg user"/)
  assert.match(coach.html(), /role="alert"[^>]*>Daily quota reached/)
  assert.equal(coach.draft(), 'Review my training')
})

test('Activities totals and race pace tooltips use the selected units', () => {
  const file = ast('pages/ActivitiesPage.tsx')
  const context = vm.createContext({
    React, exports: {}, ...units, t, api: {},
    useState: (initial) => [initial, noop],
    useApi: () => ({ data: [{ id: 1, name: 'Run', sport: 'running', distance_m: 1609.344, duration_s: 500, elevation_gain: 30.48 }], loading: false, reload: noop }),
    isRun: (a) => a.sport.includes('run'),
    fmtDate: () => '', fmtTime: () => '8:20', garminActivityUrl: () => null,
    VERDICT: {}, Icon: noop, Segmented: noop, UploadActivity: noop, Skeleton: noop, Empty: noop, Banner: noop, ActivityAnalysisSheet: noop,
  })
  vm.runInContext(compile(`${declaration(file, 'ActFacts')}\n${declaration(file, 'ActivitiesPage')}`), context)
  const strategy = ast('components/RaceStrategy.tsx')
  let formatter
  const visit = (node) => {
    if (ts.isJsxAttribute(node) && node.name.text === 'labelFormatter' && node.getText(strategy).includes('TERRAIN_LABEL')) formatter = node.initializer.expression
    ts.forEachChild(node, visit)
  }
  visit(strategy)
  assert.ok(formatter)
  vm.runInContext(compile(`exports.label = ${formatter.getText(strategy)}`), Object.assign(context, { TERRAIN_LABEL: { llano: 'flat' } }))
  for (const [system, elevation, label] of [['imperial', '100 ft', 'mi'], ['metric', '30 m', 'km']]) {
    units.setUnitSystem(system)
    const html = renderToStaticMarkup(context.exports.default())
    assert.ok(html.includes(elevation), html)
    assert.match(context.exports.label('1', [{ payload: { terrain: 'llano', cum_s: 500, grade_pct: 0 } }]), new RegExp(`^${label} 1`))
    assert.equal(context.exports.label('2', []), `${label} 2`)
  }
})


test('workout step rows and profile legends use imperial time symbols', () => {
  units.setUnitSystem('imperial')
  const context = vm.createContext({
    React, exports: {}, ...units, t, useState: () => [null, () => {}], useRef: () => ({ current: null }),
    KIND: {}, ZONE_LABEL: {}, HEIGHT: [0.2, 0.3, 0.45, 0.6, 0.75, 0.9, 1],
    zoneLevel: () => 2, zoneVar: () => '#000', levelLabel: () => 'Easy',
  })
  vm.runInContext(compile(declaration(ast('components/WorkoutDetail.tsx'), 'dur')), context)
  assert.equal(context.dur({ duration_type: 'time', duration_value: 30 }), '30 s')
  assert.equal(context.dur({ duration_type: 'time', duration_value: 90 }), '1 min 30 s')
  const file = ast('components/StepProfile.tsx')
  vm.runInContext(compile(['stepSeconds', 'flatten', 'zoneMinutes', 'StepProfile'].map((name) => declaration(file, name)).join('\n')), context)
  const html = renderToStaticMarkup(context.exports.default({ steps: [{ kind: 'run', duration_type: 'time', duration_value: 3900 }] }))
  assert.match(html, /1 h 05 min/)
  assert.match(html, /65 min/)
  assert.doesNotMatch(html, /[′″]/)
  const hillProfile = renderToStaticMarkup(context.exports.default({ steps: [
    { kind: 'warmup', duration_type: 'open', duration_value: 0 },
    { kind: 'run', duration_type: 'time', duration_value: 180 },
    { kind: 'recovery', duration_type: 'open', duration_value: 0, estimated_duration_s: 120 },
  ] }))
  assert.match(hillProfile, /Workout profile: 5 estimated minutes/)
  assert.match(hillProfile, /aria-label="warmup until lap button"/)
  assert.match(hillProfile, /aria-label="recovery until lap button"/)
  units.setUnitSystem('metric')
  assert.equal(context.dur({ duration_type: 'time', duration_value: 30 }), '30″')
})


test('Today and race strategy temperatures and dew points follow account units', () => {
  const weather = { available: true, temp: 20, dew: 10, hour: 8, sum_f: 118 }
  const context = vm.createContext({
    React, exports: {}, ...units, t, useApi: () => ({ data: weather }),
    Icon: noop, Banner: ({ children }) => React.createElement('div', null, children),
    w: weather, st: { heat_pct: 0 },
  })
  vm.runInContext(compile(declaration(ast('pages/TodayPage.tsx'), 'WeatherChip')), context)
  const race = ast('components/RaceStrategy.tsx')
  let chip
  const visit = (node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(race) === 'span' && node.getText(race).includes('fmtTemperature(w.temp)')) chip = node
    ts.forEachChild(node, visit)
  }
  visit(race)
  assert.ok(chip, 'actual race strategy weather chip')
  vm.runInContext(compile(`function RaceWeather() { return (${chip.getText(race)}) }`), context)
  for (const mode of ['imperial', 'metric']) {
    units.setUnitSystem(mode)
    const today = renderToStaticMarkup(context.WeatherChip({ date: '2030-01-01', w: { sport: 'running' } }))
    const strategy = renderToStaticMarkup(context.RaceWeather())
    for (const html of [today, strategy]) {
      assert.ok(html.includes(mode === 'imperial' ? '68 °F' : '20 °C'), html)
      assert.ok(html.includes(mode === 'imperial' ? '50 °F' : '10 °C'), html)
      if (mode === 'imperial') assert.ok(!html.includes('°C'), html)
    }
  }
  assert.equal(weather.temp, 20)
  assert.equal(weather.dew, 10)
})


test('Today workout summaries and step distances have no more than two decimals', () => {
  const file = ast('components/WorkoutDetail.tsx')
  const context = vm.createContext({ React, exports: {}, ...units, t })
  vm.runInContext(compile(declaration(file, 'WorkoutMeta') + '\n' + declaration(file, 'dur')), context)
  const workout = { sport: 'running', distance_km: 12.3456789, duration_min: 60 }
  for (const mode of ['metric', 'imperial']) {
    units.setUnitSystem(mode)
    const html = renderToStaticMarkup(context.exports.WorkoutMeta({ w: workout }))
    assert.ok(html.includes(mode === 'imperial' ? '7.67 mi' : '12.35 km'), html)
    assert.equal(context.dur({ duration_type: 'distance', duration_value: 201.168 }), mode === 'imperial' ? '0.13 mi' : '0.2 km')
  }
  assert.equal(workout.distance_km, 12.3456789)
})

test('rounded race presets and plan defaults save their exact canonical distances', async () => {
  const locals = (file, name, variables) => {
    const fn = file.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name)
    return fn.body.statements.filter(ts.isVariableStatement).filter((n) => n.declarationList.declarations.some((d) => variables.includes(d.name.getText(file)))).map((n) => n.getText(file)).join('\n')
  }
  let submitted
  const context = vm.createContext({
    ...units, presetKm: null, form: { name: 'Half', date: '2027-01-01' }, sel: null,
    setBusy: noop, setErr: noop, onAdded: noop,
    api: { post: async (_url, body) => { submitted = body; return body } },
  })
  context.setPresetKm = (n) => { context.presetKm = n }
  context.setForm = (fn) => { context.form = fn(context.form) }
  units.setUnitSystem('imperial')
  vm.runInContext(compile(locals(ast('pages/RacesPage.tsx'), 'AddRaceSheet', ['selectDistance', 'save'])), context)
  await vm.runInContext('selectDistance(21.0975); save()', context)
  assert.equal(context.form.km, '13.11')
  assert.equal(submitted.distance_m, 21097.5)
  context.presetKm = null
  context.form.km = '0.125'
  await vm.runInContext('save()', context)
  assert.equal(submitted.distance_m, 201.168)

  const plan = vm.createContext({ ...units, f: { current_weekly_km: 21.0975 }, distanceEdits: {}, num: Number })
  vm.runInContext(compile(locals(ast('pages/PlanPage.tsx'), 'PlanForm', ['shownDistance', 'savedDistance'])), plan)
  assert.equal(vm.runInContext("shownDistance('current_weekly_km')", plan), '13.11')
  assert.equal(vm.runInContext("savedDistance('current_weekly_km')", plan), 21.0975)
  units.setUnitSystem('metric')
})


test('workout steps, profile tooltips, plan zones and lap targets render fastest first', () => {
  const files = ['components/WorkoutDetail.tsx', 'components/StepProfile.tsx', 'pages/PlanPage.tsx', 'components/ActivityAnalysis.tsx']
  for (const path of files) assert.ok(read(path).includes('fmtPaceRange('), path)
  const context = vm.createContext({ React, exports: {}, ...units, t, ZONE_LABEL: {}, zoneLevel: () => 2, zoneVar: () => 'blue', KIND: {}, LAP_TYPE: {}, StatusChip: noop })
  vm.runInContext(compile(declaration(ast('components/StepProfile.tsx'), 'flatten') + '\n' + declaration(ast('components/StepProfile.tsx'), 'stepSeconds') + '\n' + declaration(ast('components/ActivityAnalysis.tsx'), 'LapsTable')), context)
  const step = { kind: 'run', duration_type: 'time', duration_value: 60, pace_slow: 435, pace_fast: 380 }
  for (const mode of ['metric', 'imperial']) {
    units.setUnitSystem(mode)
    const expected = units.fmtPaceRange(435, 380, false)
    assert.equal(context.exports.flatten([step])[0].pace, units.fmtPaceRange(435, 380))
    const html = renderToStaticMarkup(context.exports.LapsTable({ laps: [{ i: 1, distance_m: 1000, pace: 400, target: [435, 380] }] }))
    assert.equal(html.split(expected).length - 1, 2, html) // mobile and desktop
  }
  assert.equal(step.pace_slow, 435)
})
