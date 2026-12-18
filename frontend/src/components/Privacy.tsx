import { Button, Stack } from '../design'
import { Sheet } from '../ui'
import { t } from '../i18n'

/** Plain-language privacy notice, shown at sign-up and from Settings › Account. */
export function PrivacyText() {
  const items: [string, string][] = [
    [t('privacy.whatStored'), t('privacy.accountUsernameNameHash')],
    [t('privacy.where'), t('privacy.serverWhoeverInvitedNot')],
    [t('common.garmin'), t('privacy.garminPasswordOnlyUsed')],
    [t('nutrition.title'), t('privacy.nutrition')],
    [t('navigation.aiCoach'), t('privacy.whenUseCoachMessage')],
    [t('privacy.backups'), t('privacy.databaseCopiedEveryDay')],
    [t('privacy.noAdsNoTracking'), t('privacy.noAnalyticsNoAdvertising')],
    [t('privacy.rights'), t('privacy.settingsAccountDownloadAll')],
  ]
  return (
    <Stack className="gap-2">
      {items.map(([h, p]) => (
        <div key={h}>
          <div className="fw-semibold">{h}</div>
          <p className="small muted mt-1 mb-0">{p}</p>
        </div>
      ))}
    </Stack>
  )
}

export default function PrivacySheet({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title={t('common.privacy')} onClose={onClose}>
      <PrivacyText />
      <Button variant="primary" className="w-100 mt-3" onClick={onClose}>{t('privacy.got')}</Button>
    </Sheet>
  )
}
