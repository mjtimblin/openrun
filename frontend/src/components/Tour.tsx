import { useState } from 'react'
import { canPromptInstall, isAndroid, isIOS, isStandalone, promptInstall } from '../device'
import { Icon, Sheet, type IconName } from '../ui'
import { t } from '../i18n'

/** How to put the app on the home screen, for the device in hand. */
export function InstallGuide() {
  const [installed, setInstalled] = useState(isStandalone())
  if (installed) return <p className="small muted" style={{ margin: 0 }}><Icon name="check" size={14} /> {t('tour.appAlreadyInstalledDevice')}</p>
  if (canPromptInstall()) {
    return (
      <button className="btn btn-primary" onClick={async () => setInstalled(await promptInstall())}>
        <Icon name="download" size={16} />{t('tour.installApp')}
      </button>
    )
  }
  const steps = isIOS()
    ? [t('tour.openPageSafari'), t('tour.tapShareButtonSquare'), t('tour.chooseAddHomeScreen')]
    : isAndroid()
      ? [t('tour.openPageChrome'), t('tour.tapMenuTopRight'), t('tour.chooseInstallAppAdd')]
      : [t('tour.openSameAddressPhone'), t('tour.iphoneShareAddHome')]
  return (
    <ol className="small text-2" style={{ margin: 0, paddingLeft: 18 }}>
      {steps.map((s) => <li key={s}>{s}</li>)}
    </ol>
  )
}

type Slide = { icon: IconName; title: string; body: string; extra?: 'install' }

const SLIDES: Slide[] = [
  { icon: 'sparkles', title: t('tour.welcomeOpenrun'), body: t('tour.trainingPlanAdaptsEvery') },
  { icon: 'home', title: t('navigation.today'), body: t('tour.workoutDayPacesMorning') },
  { icon: 'calendar', title: t('navigation.plan'), body: t('tour.allWeeksUntilGoal') },
  { icon: 'activity', title: t('tour.activitiesProgress'), body: t('tour.eachRunComparedWhat') },
  { icon: 'message', title: t('tour.coach'), body: t('tour.askAnythingIRace') },
  { icon: 'watch', title: t('common.garmin'), body: t('tour.connectGarminSettingsRuns') },
  { icon: 'smartphone', title: t('tour.phone'), body: t('tour.addOpenrunHomeScreen'), extra: 'install' },
]

export default function Tour({ onClose }: { onClose: () => void }) {
  const [i, setI] = useState(0)
  const s = SLIDES[i]
  const last = i === SLIDES.length - 1
  return (
    <Sheet title={s.title} onClose={onClose}>
      <div className="stack tour" style={{ textAlign: 'center', alignItems: 'center' }}>
        <div className="tour-icon"><Icon name={s.icon} size={34} /></div>
        <p className="text-2" style={{ margin: 0, maxWidth: 420 }}>{s.body}</p>
        {s.extra === 'install' && <div style={{ textAlign: 'left', width: '100%', maxWidth: 420 }}><InstallGuide /></div>}
        <div className="tour-dots" role="tablist" aria-label={t('common.steps')}>
          {SLIDES.map((x, k) => (
            <button key={x.title} role="tab" aria-selected={k === i} aria-label={x.title} className={k === i ? 'on' : ''} onClick={() => setI(k)} />
          ))}
        </div>
        <div className="row" style={{ width: '100%', justifyContent: 'space-between' }}>
          {i > 0
            ? <button className="btn btn-ghost" onClick={() => setI(i - 1)}>{t('common.back')}</button>
            : <button className="btn btn-ghost" onClick={onClose}>{t('common.skip')}</button>}
          <button className="btn btn-primary" autoFocus onClick={() => (last ? onClose() : setI(i + 1))}>
            {last ? t('tour.letSGo') : t('common.next')}{!last && <Icon name="chevronRight" size={16} />}
          </button>
        </div>
      </div>
    </Sheet>
  )
}
