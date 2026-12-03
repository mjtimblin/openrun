/** Canonical API values remain metres, km, kg and seconds/km. No browser preference cache. */
export type UnitSystem = 'metric' | 'imperial'
export type DistanceUnit = 'mi' | 'km' | 'm'
export const MILE_M = 1609.344
export const LB_KG = 0.45359237
const METERS_PER_UNIT: Record<DistanceUnit, number> = { mi: MILE_M, km: 1000, m: 1 }
let current: UnitSystem = 'metric'
export const unitSystem = () => current
export const setUnitSystem = (value: UnitSystem) => { current = value === 'imperial' ? 'imperial' : 'metric' }
export const distanceUnit = () => current === 'imperial' ? 'mi' : 'km'
export const paceUnit = () => `/${distanceUnit()}`
export const elevationUnit = () => current === 'imperial' ? 'ft' : 'm'
export const weightUnit = () => current === 'imperial' ? 'lb' : 'kg'
export const distanceValue = (meters: number, unit: DistanceUnit = distanceUnit()) => meters / METERS_PER_UNIT[unit]
export const distanceMeters = (value: number, unit: DistanceUnit = distanceUnit()) => value * METERS_PER_UNIT[unit]
export const inputKm = (km: number) => distanceValue(km * 1000)
export const canonicalKm = (value: number) => distanceMeters(value) / 1000
export const elevationValue = (meters: number) => current === 'imperial' ? meters / 0.3048 : meters
export const weightValue = (kg: number) => current === 'imperial' ? kg / LB_KG : kg
export const weightKg = (value: number) => current === 'imperial' ? value * LB_KG : value
// Presentation only: never round canonical values or editable user input.
export const fmtDistanceValue = (value: number, precision = 2) => Number.isFinite(value) ? String(+value.toFixed(Math.max(0, Math.min(2, precision)))) : '–'
export const fmtDistance = (meters?: number | null, precision = 2) => meters == null || !Number.isFinite(meters) ? '–' : `${fmtDistanceValue(distanceValue(meters), precision)} ${distanceUnit()}`
export const fmtElevation = (meters?: number | null) => meters == null || !Number.isFinite(meters) ? '–' : `${Math.round(elevationValue(meters))} ${elevationUnit()}`
export const fmtWeight = (kg?: number | null) => kg == null || !Number.isFinite(kg) ? '–' : `${+weightValue(kg).toFixed(1)} ${weightUnit()}`
export const fmtSpeed = (kmh: number) => `${+(current === 'imperial' ? kmh / 1.609344 : kmh).toFixed(1)} ${current === 'imperial' ? 'mph' : 'km/h'}`
export const fmtPace = (s?: number | null) => {
  if (s == null || !Number.isFinite(s) || s <= 0) return '–'
  const r = Math.round(s * (current === 'imperial' ? 1.609344 : 1))
  return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')}`
}
// Lower seconds per distance means faster; accept endpoints in either order.
export const fmtPaceRange = (a: number, b: number, withUnit = true) => `${fmtPace(Math.min(a, b))}–${fmtPace(Math.max(a, b))}${withUnit ? ` ${paceUnit()}` : ''}`

export const fmtSmallLength = (cm: number) => `${+(current === 'imperial' ? cm / 2.54 : cm).toFixed(1)} ${current === 'imperial' ? 'in' : 'cm'}`

export const minuteSymbol = () => current === 'imperial' ? ' min' : '′'
export const fmtDur = (minutes: number) => {
  const m = Math.round(minutes)
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}${minuteSymbol()}` : `${m}${minuteSymbol()}`
}
export const fmtStepDuration = (seconds: number) => {
  if (current !== 'imperial') return seconds >= 60 ? `${+(seconds / 60).toFixed(1)}′` : `${seconds}″`
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = +(seconds % 60).toFixed(1)
  return [h ? `${h} h` : '', m ? `${m} min` : '', s || (!h && !m) ? `${s} s` : ''].filter(Boolean).join(' ')
}

export const temperatureUnit = () => current === 'imperial' ? '°F' : '°C'
export const temperatureValue = (celsius: number) => current === 'imperial' ? celsius * 9 / 5 + 32 : celsius
export const fmtTemperature = (celsius?: number | null) => celsius == null || !Number.isFinite(celsius) ? '–' : `${Math.round(temperatureValue(celsius))} ${temperatureUnit()}`
