import type { Readiness } from './api'
import { locale, t } from './i18n'

export const RADVICE = {
  green: t('readiness.haveRecoveredTrainPlanned'),
  amber: t('readiness.someFatigueDoSession'),
  red: t('readiness.bodyNeedsRecoverGo'),
  unknown: t('readiness.syncWatchDoCheck'),
}

export function readinessLabel(status: Readiness['status']): string {
  switch (status) {
    case 'green': return t('readiness.readyTrain')
    case 'amber': return t('readiness.moderateFatigue')
    case 'red': return t('readiness.recoverToday')
    default: return t('readiness.notEnoughData')
  }
}

export function formatHrvMeasurement(reading: { rmssd: number; ln_rmssd: number; readiness: Pick<Readiness, 'status'> }): string {
  const format = new Intl.NumberFormat(locale(), { maximumFractionDigits: 2 })
  return t('settings.hrvMeasurementResult', {
    rmssd: format.format(reading.rmssd),
    logRmssd: format.format(reading.ln_rmssd),
    readiness: readinessLabel(reading.readiness.status),
  })
}
