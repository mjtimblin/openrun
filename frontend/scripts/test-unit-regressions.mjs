// Exercise the actual TSX handlers/formatters with the same lightweight approach as Garmin auth tests.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import vm from 'node:vm'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { loadI18n } from './load-i18n.mjs'
import { design } from './load-design.mjs'

const read = (path) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8')
const compile = (source) => ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS },
}).outputText
const ast = (path) => ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const declaration = (file, name) => file.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name).getText(file)
const noop = () => null
const { t } = loadI18n()
const unitJs = ts.transpileModule(read('units.ts'), { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText
const units = await import(`data:text/javascript;base64,${Buffer.from(unitJs).toString('base64')}`)

test('shared message IDs render the correct plural form in English and Spanish', () => {
  const { t: spanish } = loadI18n('es-ES')
  const id = 'race.countdown.daysToGo'
  assert.equal(t(id, { n: 1 }), '1 day to go')
  assert.equal(t(id, { n: 2 }), '2 days to go')
  assert.equal(spanish(id, { n: 1 }), 'Falta 1 día')
  assert.equal(spanish(id, { n: 2 }), 'Faltan 2 días')
  assert.equal(t('settings.changes', { n: 1 }), '1 change')
  assert.equal(spanish('settings.changes', { n: 1 }), '1 cambio')
  assert.equal(t('readiness.workoutsChangedRecoveryRuns', { n: 1 }), '1 workout changed to a recovery run.')
})

test('activity feedback remains visible without streams in both languages and unit systems', () => {
  const file = ast('components/ActivityDetail.tsx')
  const code = compile(['ActivityFeedback', 'ActivityDetail'].map((name) => declaration(file, name)).join('\n'))
  const detail = { activity: { self_evaluation: { source: 'garmin', rpe: 7, feeling: 'strong' } },
    coords: [], streams: {}, has_streams: false, streams_unavailable: true, can_refresh_feedback: true }
  for (const [locale, system, expected] of [
    ['en-US', 'metric', 'Effort 7/10 · Feeling Strong · Garmin'],
    ['en-US', 'imperial', 'Effort 7/10 · Feeling Strong · Garmin'],
    ['es-ES', 'metric', 'Esfuerzo 7/10 · Sensación: Fuerte · Garmin'],
    ['es-ES', 'imperial', 'Esfuerzo 7/10 · Sensación: Fuerte · Garmin'],
  ]) {
    units.setUnitSystem(system)
    let slot = 0
    const context = vm.createContext({ ...design,
      React, Fragment: React.Fragment, exports: {}, t: loadI18n(locale).t,
      useState: (initial) => [slot++ === 0 ? detail : initial, noop], useEffect: noop, useMemo: (fn) => fn(),
      Summary: noop, tokens: () => ({}), Icon: noop, Banner: ({ children }) => React.createElement('p', null, children),
    })
    vm.runInContext(code, context)
    const html = renderToStaticMarkup(context.exports.default({ activityId: 1 }))
    assert.equal(html.split(expected).length, 2)
    const feedback = (evaluation) => renderToStaticMarkup(React.createElement(context.exports.ActivityFeedback, { evaluation }))
    assert.equal(feedback(undefined), '')
    assert.equal(feedback({ source: 'garmin' }), '')
    assert.match(feedback({ source: 'garmin', rpe: 7 }), /7\/10 · Garmin/)
    assert.match(feedback({ source: 'garmin', feeling: 'very_weak' }), /(?:Very Weak|Muy débil) · Garmin/)
  }
  units.setUnitSystem('metric')
})

test('HRV readings translate the whole result and format its numbers for the selected language', () => {
  const i18n = loadI18n('es-ES')
  const context = vm.createContext({ exports: {}, require: () => i18n })
  vm.runInContext(compile(read('readiness.ts')), context)
  assert.equal(context.exports.formatHrvMeasurement({ rmssd: 35.6, ln_rmssd: 3.57, readiness: { status: 'green' } }),
    'RMSSD 35,6 ms (lnRMSSD 3,57) · Estado de recuperación: Listo para entrenar')
})

function appHarness(api) {
  const states = [], effects = []
  const TrainingDay = React.createContext(null)
  const TrainingDataVersion = React.createContext('')
  const documentListeners = new Map()
  let index = 0
  const context = vm.createContext({ ...design,
    React, Fragment: React.Fragment, TrainingDay, TrainingDataVersion, exports: {}, api, queueMicrotask, ...units, t,
    useState(initial) {
      const slot = index++
      if (!(slot in states)) states[slot] = typeof initial === 'function' ? initial() : initial
      return [states[slot], (value) => { states[slot] = typeof value === 'function' ? value(states[slot]) : value }]
    },
    useCallback: (fn) => fn, useEffect: (fn) => effects.push(fn),
    readHash: () => 'plan', inviteFromHash: () => null, resetFromHash: () => null,
    tabSlug: (tab) => tab, tabHash: (tab) => `#${tab}`, localizeHash() {},
    getLang: () => 'en', setLang() {}, PRIMARY: [], TITLES: {}, REPO_URL: '',
    window: { addEventListener() {}, removeEventListener() {}, setInterval() {}, clearInterval() {}, location: { hash: '' } },
    document: { addEventListener: (name, fn) => documentListeners.set(name, fn),
      removeEventListener: (name) => documentListeners.delete(name), visibilityState: 'visible' },
    Banner: ({ children }) => React.createElement('div', null, children), Icon: noop, Segmented: noop, SyncChip: noop,
    Onboarding: noop, TodayPage: noop, PlanPage: () => React.useContext(TrainingDay), ActivitiesPage: noop, RacesPage: noop,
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
    retry: () => visit(render(), design.Button).props.onClick(),
    async refreshOnVisibility() {
      render(); effects.splice(0).forEach((fn) => fn())
      documentListeners.get('visibilitychange')()
      await setImmediate()
    },
    trainingPage() {
      const tree = render()
      return { key: visit(tree, React.Fragment).key, version: visit(tree, TrainingDataVersion.Provider).props.value }
    },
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
      if (url === '/api/training-day') return { date: '2026-10-31', next_day_at: '2026-11-01T04:00:00+00:00' }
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
  assert.match(app.html(), /2026-10-31/)
  assert.doesNotMatch(app.html(), /synthetic HTTP 502/)
})

test('a background sync refresh changes the data version without remounting the training page', async () => {
  let updatedAt = '2026-10-31T10:00:00Z'
  const api = {
    async get(url) {
      if (url === '/api/auth') return { authed: true, user: { id: 2, lang: 'en' } }
      if (url === '/api/settings') return { unit_system: 'metric' }
      if (url === '/api/training-day') return { date: '2026-10-31', updated_at: updatedAt }
      return null
    },
  }
  const app = appHarness(api)
  await app.mount()
  const before = app.trainingPage()
  updatedAt = '2026-10-31T10:30:00Z'
  await app.refreshOnVisibility()
  assert.deepEqual(app.trainingPage(), { key: before.key, version: `2026-10-31:${updatedAt}` })
  assert.notEqual(app.trainingPage().version, before.version)
})

const markdownContext = vm.createContext({ React, exports: {} })
const ui = ast('ui.tsx')
vm.runInContext(compile(['inline', 'tableCells', 'Markdown'].map((name) => declaration(ui, name)).join('\n')), markdownContext)
const { Markdown } = markdownContext.exports

function coachHarness(fetch) {
  const states = []
  let index = 0
  const modules = {
    '../design': design,
    react: {
      useState(initial) {
        const slot = index++
        if (!(slot in states)) states[slot] = initial
        return [states[slot], (value) => { states[slot] = typeof value === 'function' ? value(states[slot]) : value }]
      },
      useEffect: noop, useRef: () => ({ current: null }),
    },
    '../api': { useApi: () => ({ data: { configured: true } }) },
    '../ui': { Banner: ({ children }) => React.createElement('div', { role: 'alert' }, children), Help: noop, Icon: noop, Markdown },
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

test('coach renders a streamed race prediction table between prose and a list', async () => {
  const table = 'Source | Predicted 5K\n--- | ---:\nPlan VDOT (38.4) | 24:57 (8:02/mi)\nYour goal | **24:00**'
  const coach = coachHarness(async () => coachEvents(
    { type: 'text', delta: 'Your next race is the **Winter time trial**.\n\n' },
    { type: 'text', delta: table },
    { type: 'text', delta: '\n\n- Race it as a tune-up.' },
    { type: 'done' },
  ))
  await coach.send(table)
  const html = coach.html()
  assert.match(html, /class="msg user">Source \| Predicted 5K/)
  assert.match(html, /<p>Your next race is the <strong>Winter time trial<\/strong>\.<\/p><div[^>]+><table>/)
  assert.match(html, /<th scope="col" style="text-align:right">Predicted 5K<\/th>/)
  assert.match(html, /<td style="text-align:right"><strong>24:00<\/strong><\/td>/)
  assert.match(html, /<\/table><\/div><ul><li>Race it as a tune-up\.<\/li><\/ul>/)
})

test('Markdown tables handle escaped pipes and incomplete rows without interpreting HTML', () => {
  const render = (text) => renderToStaticMarkup(React.createElement(Markdown, { text }))
  const html = render('| A | B |\n| --- | --- |\n| `a\\|b` | <img> |\n| pending |')
  assert.match(html, /<code>a\|b<\/code>/)
  assert.match(html, /&lt;img&gt;/)
  assert.match(html, /pending<\/td><td[^>]*><\/td>/)
  assert.doesNotMatch(render('| A | B |\n| --- |'), /<table>/)
  assert.doesNotMatch(render('```md\n| A | B |\n| --- | --- |\n```'), /<table>/)
})

test('a truncated coach stream keeps the prompt and partial reply out of the composer', async () => {
  const coach = coachHarness(async () => coachEvents({ type: 'text', delta: 'Partial reply' }))
  await coach.send('Review my training')
  assert.match(coach.html(), /class="msg user">Review my training/)
  assert.match(coach.html(), /class="msg assistant"><div class="markdown"><p>Partial reply<\/p>/)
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
  const context = vm.createContext({ ...design,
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
    const html = renderToStaticMarkup(context.exports.default({ onChanged: noop }))
    assert.ok(html.includes(elevation), html)
    assert.match(context.exports.label('1', [{ payload: { terrain: 'llano', cum_s: 500, grade_pct: 0 } }]), new RegExp(`^${label} 1`))
    assert.equal(context.exports.label('2', []), `${label} 2`)
  }
})


test('workout step rows and profile legends use imperial time symbols', () => {
  units.setUnitSystem('imperial')
  const context = vm.createContext({ ...design,
    React, exports: {}, ...units, t, useState: () => [null, () => {}], useRef: () => ({ current: null }),
    Icon: () => null, KIND: {}, ZONE_LABEL: {}, HEIGHT: [0.2, 0.3, 0.45, 0.6, 0.75, 0.9, 1],
    zoneLevel: () => 2, zoneVar: () => '#000', levelLabel: () => 'Easy',
  })
  vm.runInContext(compile(declaration(ast('components/WorkoutDetail.tsx'), 'dur')), context)
  assert.equal(context.dur({ duration_type: 'time', duration_value: 30 }), '30 s')
  assert.equal(context.dur({ duration_type: 'time', duration_value: 90 }), '1 min 30 s')
  const model = ast('components/stepProfileModel.ts')
  const profile = ast('components/StepProfile.tsx')
  vm.runInContext(compile(declaration(ast('components/IconButton.tsx'), 'IconButton')), context)
  vm.runInContext(compile([...['stepSeconds', 'flatten', 'zoneMinutes'].map((name) => declaration(model, name)), declaration(profile, 'StepProfile')].join('\n')), context)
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
  const context = vm.createContext({ ...design,
    React, exports: {}, ...units, t, useApi: () => ({ data: weather }),
    Icon: noop, Banner: ({ children }) => React.createElement('div', null, children),
    w: weather, st: { heat_pct: 0 },
  })
  vm.runInContext(compile(declaration(ast('pages/TodayPage.tsx'), 'WeatherChip')), context)
  const race = ast('components/RaceStrategy.tsx')
  let chip
  const visit = (node) => {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(race) === 'Chip' && node.getText(race).includes('fmtTemperature(w.temp)')) chip = node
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

test('rounded plan defaults save their exact canonical distances', () => {
  const locals = (file, name, variables) => {
    const fn = file.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === name)
    return fn.body.statements.filter(ts.isVariableStatement).filter((n) => n.declarationList.declarations.some((d) => variables.includes(d.name.getText(file)))).map((n) => n.getText(file)).join('\n')
  }
  units.setUnitSystem('imperial')
  const plan = vm.createContext({ ...units, f: { current_weekly_km: 21.0975 }, distanceEdits: {}, num: Number })
  vm.runInContext(compile(locals(ast('pages/PlanPage.tsx'), 'PlanForm', ['shownDistance', 'savedDistance'])), plan)
  assert.equal(vm.runInContext("shownDistance('current_weekly_km')", plan), '13.11')
  assert.equal(vm.runInContext("savedDistance('current_weekly_km')", plan), 21.0975)
  units.setUnitSystem('metric')
})

test('the race form converts manual entries and calendar presets without changing account units', async () => {
  const states = []
  let slot = 0
  let submitted
  const context = vm.createContext({ ...design,
    React, ...units, t, prioHelp: () => ({}), useTrainingDay: () => '2027-01-01',
    Sheet: noop, Segmented: noop, DateBox: noop, Icon: noop, Help: noop, HelpField: noop,
    useState(initial) {
      const index = slot++
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
      return [states[index], (value) => { states[index] = typeof value === 'function' ? value(states[index]) : value }]
    },
    useApi: () => ({ data: [{ name: 'Half', date: '2027-01-01', external_id: 'orycron:1' }] }),
    api: {
      get: async () => ({ distances_km: [21.0975, 10] }),
      post: async (_url, body) => { submitted = body; return body },
    },
  })
  vm.runInContext(compile(declaration(ast('pages/RacesPage.tsx'), 'AddRaceSheet')), context)
  const find = (node, matches) => {
    if (!React.isValidElement(node)) return undefined
    if (matches(node)) return node
    for (const child of React.Children.toArray(node.props.children)) {
      const match = find(child, matches)
      if (match) return match
    }
  }
  const control = (matches) => {
    slot = 0
    return find(context.AddRaceSheet({ onAdded: noop }), matches).props
  }
  const unit = () => control((node) => node.type === 'select')
  const distance = () => control((node) => node.type === 'input' && node.props.type === 'number')
  const save = () => control((node) => node.props.as === 'form').onSubmit({ preventDefault: noop })

  units.setUnitSystem('imperial')
  await control((node) => node.type === 'button' && node.props.className === 'list-row').onClick()
  assert.equal(unit().value, 'mi')
  assert.equal(distance().value, '13.11')
  unit().onChange({ target: { value: 'm' } })
  assert.equal(distance().value, '21097.5')
  await save()
  assert.equal(submitted.distance_m, 21097.5)
  assert.equal(units.fmtDistance(submitted.distance_m), '13.11 mi')

  states.length = 0
  units.setUnitSystem('metric')
  control((node) => node.type === context.Segmented && node.props.label === 'Source').onChange('manual')
  assert.equal(unit().value, 'km')
  assert.equal(distance().value, '')
  control((node) => node.type === 'input' && node.props.type === undefined && node.props.placeholder === undefined).onChange({ target: { value: 'Track race' } })
  control((node) => node.type === 'input' && node.props.type === 'date').onChange({ target: { value: '2027-01-01' } })

  for (const [entryUnit, value, meters] of [['mi', '0.125', 201.168], ['km', '1.25', 1250], ['m', '1500', 1500]]) {
    unit().onChange({ target: { value: entryUnit } })
    distance().onChange({ target: { value } })
    await save()
    assert.equal(submitted.distance_m, meters)
  }
  unit().onChange({ target: { value: 'km' } })
  assert.equal(distance().value, '1.5')
  await save()
  assert.equal(submitted.distance_m, 1500)
  assert.equal(submitted.source, 'manual')
  assert.equal(units.fmtDistance(submitted.distance_m), '1.5 km')
})


test('workout steps, profile tooltips, plan zones and lap targets render fastest first', () => {
  const files = ['components/WorkoutDetail.tsx', 'components/stepProfileModel.ts', 'pages/PlanPage.tsx', 'components/ActivityAnalysis.tsx']
  for (const path of files) assert.ok(read(path).includes('fmtPaceRange('), path)
  const context = vm.createContext({ React, exports: {}, ...design, ...units, t, ZONE_LABEL: {}, zoneLevel: () => 2, zoneVar: () => 'blue', KIND: {}, LAP_TYPE: {}, StatusChip: noop })
  const model = ast('components/stepProfileModel.ts')
  vm.runInContext(compile(declaration(model, 'flatten') + '\n' + declaration(model, 'stepSeconds') + '\n' + declaration(ast('components/ActivityAnalysis.tsx'), 'LapsTable')), context)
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
