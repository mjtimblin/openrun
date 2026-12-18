import { Button, Inline, Stack } from '../design'
import { useState } from 'react'
import { canPromptInstall, isAndroid, isIOS, isStandalone, promptInstall } from '../device'
import { Icon, Sheet, type IconName } from '../ui'
import { t } from '../i18n'

/** How to put the app on the home screen, for the device in hand. */
export function InstallGuide() {
  const [installed, setInstalled] = useState(isStandalone())
  if (installed) return <p className="small muted m-0"><Icon name="check" size="sm" /> {t('tour.appAlreadyInstalledDevice')}</p>
  if (canPromptInstall()) {
    return (
      <Button variant="primary" onClick={async () => setInstalled(await promptInstall())}>
        <Icon name="download" size="sm" />{t('tour.installApp')}
      </Button>
    )
  }
  const steps = isIOS()
    ? [t('tour.openPageSafari'), t('tour.tapShareButtonSquare'), t('tour.chooseAddHomeScreen')]
    : isAndroid()
      ? [t('tour.openPageChrome'), t('tour.tapMenuTopRight'), t('tour.chooseInstallAppAdd')]
      : [t('tour.openSameAddressPhone'), t('tour.iphoneShareAddHome')]
  return (
    <ol className="small text-2 m-0 ps-3">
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
      <Stack className="tour text-center align-items-center">
        <div className="tour-icon"><Icon name={s.icon} size="display" /></div>
        <p className="text-2 m-0 compact-panel">{s.body}</p>
        {s.extra === 'install' && <div className="text-start w-100 compact-panel"><InstallGuide /></div>}
        <div className="tour-dots" role="tablist" aria-label={t('common.steps')}>
          {SLIDES.map((x, k) => (
            <button key={x.title} role="tab" aria-selected={k === i} aria-label={x.title} className={k === i ? 'on' : ''} onClick={() => setI(k)} />
          ))}
        </div>
        <Inline className="w-100 spread">
          {i > 0
            ? <Button variant="ghost" onClick={() => setI(i - 1)}>{t('common.back')}</Button>
            : <Button variant="ghost" onClick={onClose}>{t('common.skip')}</Button>}
          <Button variant="primary" autoFocus onClick={() => (last ? onClose() : setI(i + 1))}>
            {last ? t('tour.letSGo') : t('common.next')}{!last && <Icon name="chevronRight" size="sm" />}
          </Button>
        </Inline>
      </Stack>
    </Sheet>
  )
}
