/** Canonical API values remain metres, km, kg and seconds/km. No browser preference cache. */
export type UnitSystem = 'metric' | 'imperial'
export const MILE_M = 1609.344
export const LB_KG = 0.45359237
let current: UnitSystem = 'metric'
export const unitSystem = () => current
export const setUnitSystem = (value: UnitSystem) => { current = value === 'imperial' ? 'imperial' : 'metric' }
export const distanceUnit = () => current === 'imperial' ? 'mi' : 'km'
export const paceUnit = () => `/${distanceUnit()}`
export const elevationUnit = () => current === 'imperial' ? 'ft' : 'm'
export const weightUnit = () => current === 'imperial' ? 'lb' : 'kg'
export const distanceValue = (meters: number) => meters / (current === 'imperial' ? MILE_M : 1000)
export const distanceMeters = (value: number) => value * (current === 'imperial' ? MILE_M : 1000)
export const inputKm = (km: number) => distanceValue(km * 1000)
export const canonicalKm = (value: number) => distanceMeters(value) / 1000
export const elevationValue = (meters: number) => current === 'imperial' ? meters / 0.3048 : meters
export const weightValue = (kg: number) => current === 'imperial' ? kg / LB_KG : kg
export const weightKg = (value: number) => current === 'imperial' ? value * LB_KG : value
export const fmtDistance = (meters?: number | null, precision = 4) => meters == null || !Number.isFinite(meters) ? '–' : `${+distanceValue(meters).toFixed(precision)} ${distanceUnit()}`
export const fmtElevation = (meters?: number | null) => meters == null || !Number.isFinite(meters) ? '–' : `${Math.round(elevationValue(meters))} ${elevationUnit()}`
export const fmtWeight = (kg?: number | null) => kg == null || !Number.isFinite(kg) ? '–' : `${+weightValue(kg).toFixed(1)} ${weightUnit()}`
export const fmtSpeed = (kmh: number) => `${+(current === 'imperial' ? kmh / 1.609344 : kmh).toFixed(1)} ${current === 'imperial' ? 'mph' : 'km/h'}`
export const fmtPace = (s?: number | null) => {
  if (s == null || !Number.isFinite(s) || s <= 0) return '–'
  const r = Math.round(s * (current === 'imperial' ? 1.609344 : 1))
  return `${Math.floor(r / 60)}:${String(r % 60).padStart(2, '0')}`
}
export const fmtPaceRange = (slow: number, fast: number) => `${fmtPace(slow)}–${fmtPace(fast)} ${paceUnit()}`

export const fmtSmallLength = (cm: number) => `${+(current === 'imperial' ? cm / 2.54 : cm).toFixed(1)} ${current === 'imperial' ? 'in' : 'cm'}`
