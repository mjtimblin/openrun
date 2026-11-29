import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import ts from 'typescript'

const source = readFileSync(new URL('../src/units.ts', import.meta.url), 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
const u = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-10, `${a} != ${b}`)

test('canonical round trips, exact intervals and account reset', () => {
  assert.equal(u.unitSystem(), 'metric')
  assert.equal(u.fmtDistance(201.168), '0.2 km')
  assert.equal(u.fmtPace(300), '5:00')
  u.setUnitSystem('imperial')
  assert.equal(u.fmtDistance(201.168), '0.13 mi')
  assert.equal(u.fmtDistance(96.56064), '0.06 mi')
  assert.equal(u.fmtDistance(301.752), '0.19 mi')
  assert.equal(u.fmtPace(300), '8:03')
  assert.equal(u.paceUnit(), '/mi')
  assert.equal(u.fmtElevation(30.48), '100 ft')
  assert.equal(u.fmtSpeed(16.09344), '10 mph')
  assert.equal(u.fmtSmallLength(2.54), '1 in')
  for (const n of [0, .125, 5, 21.0975, 123.456789]) {
    close(u.canonicalKm(u.inputKm(n)), n)
    close(u.weightKg(u.weightValue(n)), n)
    close(u.distanceMeters(u.distanceValue(n)), n)
  }
  assert.equal(u.fmtWeight(u.LB_KG * 150), '150 lb')
  for (const n of [null, undefined, NaN, Infinity]) {
    assert.equal(u.fmtDistance(n), '–')
    assert.equal(u.fmtElevation(n), '–')
    assert.equal(u.fmtWeight(n), '–')
    assert.equal(u.fmtPace(n), '–')
  }
  assert.equal(u.fmtPace(0), '–')
  u.setUnitSystem('metric')
  assert.equal(u.distanceUnit(), 'km')
  assert.equal(u.weightUnit(), 'kg')
  assert.equal(u.fmtDistance(5000), '5 km')
})


test('imperial duration symbols and metric notation remain account-scoped', () => {
  u.setUnitSystem('metric')
  assert.equal(u.fmtDur(25), '25′')
  assert.equal(u.fmtStepDuration(30), '30″')
  assert.equal(u.fmtStepDuration(90), '1.5′')
  u.setUnitSystem('imperial')
  assert.equal(u.fmtDur(25), '25 min')
  assert.equal(u.fmtDur(65), '1 h 05 min')
  assert.equal(u.fmtStepDuration(30), '30 s')
  assert.equal(u.fmtStepDuration(90), '1 min 30 s')
  assert.equal(u.fmtStepDuration(3600), '1 h')
  assert.equal(u.fmtStepDuration(3665), '1 h 1 min 5 s')
  assert.equal(u.fmtStepDuration(0), '0 s')
  u.setUnitSystem('metric')
  assert.equal(u.fmtDur(25), '25′')
})


test('temperatures convert Celsius data only for imperial presentation', () => {
  u.setUnitSystem('imperial')
  assert.equal(u.temperatureUnit(), '°F')
  assert.equal(u.fmtTemperature(0), '32 °F')
  assert.equal(u.fmtTemperature(20), '68 °F')
  assert.equal(u.fmtTemperature(-40), '-40 °F')
  assert.equal(u.fmtTemperature(37.5), '100 °F')
  for (const value of [null, undefined, NaN, Infinity]) assert.equal(u.fmtTemperature(value), '–')
  u.setUnitSystem('metric')
  assert.equal(u.temperatureUnit(), '°C')
  assert.equal(u.fmtTemperature(0), '0 °C')
  assert.equal(u.fmtTemperature(20), '20 °C')
})

test('all distance labels have at most two decimals without rounding source data', () => {
  for (const system of ['metric', 'imperial']) {
    u.setUnitSystem(system)
    for (const meters of [0, 96.56064, 201.168, 301.752, 12345.6789, 42195]) {
      for (const precision of [undefined, 1, 2, 3, 4]) {
        assert.match(u.fmtDistance(meters, precision), /^-?\d+(?:\.\d{1,2})? (?:mi|km)$/)
      }
      close(u.distanceMeters(u.distanceValue(meters)), meters)
    }
  }
  assert.equal(u.fmtDistanceValue(1.23456789), '1.23')
  assert.equal(u.fmtDistanceValue(5), '5')
  u.setUnitSystem('metric')
})


test('pace ranges always show the faster endpoint first in either unit system', () => {
  for (const mode of ['metric', 'imperial']) {
    u.setUnitSystem(mode)
    const expected = `${u.fmtPace(380)}–${u.fmtPace(435)}`
    assert.equal(u.fmtPaceRange(435, 380), `${expected} ${u.paceUnit()}`)
    assert.equal(u.fmtPaceRange(380, 435), `${expected} ${u.paceUnit()}`)
    assert.equal(u.fmtPaceRange(435, 380, false), expected)
    assert.equal(u.fmtPaceRange(380, 380), `${u.fmtPace(380)}–${u.fmtPace(380)} ${u.paceUnit()}`)
  }
})
