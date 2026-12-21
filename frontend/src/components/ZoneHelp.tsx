import { ZONE_LABEL } from '../api'
import { t } from '../i18n'
import { Help } from '../ui'

const hints: Record<string, string> = {
  easy: t('help.easy'), recovery: t('help.recovery'), long: t('help.long'),
  threshold: t('help.threshold'), interval: t('help.interval'), repetition: t('help.repetition'),
}

export default function ZoneHelp({ zone }: { zone: string }) {
  if (!ZONE_LABEL[zone]) return null
  return <Help label={ZONE_LABEL[zone]} text={hints[zone] ?? t('help.racePace')} />
}
