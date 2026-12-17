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
    <div className="stack" style={{ gap: 10 }}>
      {items.map(([h, p]) => (
        <div key={h}>
          <div style={{ fontWeight: 600 }}>{h}</div>
          <p className="small muted" style={{ margin: '2px 0 0' }}>{p}</p>
        </div>
      ))}
    </div>
  )
}

export default function PrivacySheet({ onClose }: { onClose: () => void }) {
  return (
    <Sheet title={t('common.privacy')} onClose={onClose}>
      <PrivacyText />
      <button className="btn btn-primary btn-block" style={{ marginTop: 16 }} onClick={onClose}>{t('privacy.got')}</button>
    </Sheet>
  )
}
