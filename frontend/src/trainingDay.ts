import { createContext, useContext } from 'react'
import { iso } from './api'

export const TrainingDay = createContext<string | null>(null)
export const useTrainingDay = () => useContext(TrainingDay) ?? iso(new Date())
export const browserTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone ?? ''
export const trainingTimezoneChanged = () => window.dispatchEvent(new Event('openrun:training-timezone'))
