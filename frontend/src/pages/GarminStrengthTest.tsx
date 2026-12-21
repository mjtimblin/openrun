import { useState } from 'react'
import { api, fmtDate, useApi } from '../api'
import { Button, Card, Inline, Stack } from '../design'
import { t } from '../i18n'
import { Banner, Icon } from '../ui'

const endpoint = '/api/garmin/strength-test'
type Result = {
  reps: number[]
  rest: number
  name?: string
  date?: string
  remote?: string
  verified?: boolean
  scheduled?: boolean
  waiting?: boolean
  actual?: (number | null)[]
  matched?: boolean
  deleted?: boolean
}
type Action = 'send' | 'sync' | 'delete-garmin' | 'delete-local'

export default function GarminStrengthTest({ onChange }: { onChange: () => void }) {
  const { data, setData, error, reload, loading } = useApi<Result>(endpoint)
  const [busy, setBusy] = useState<Action | null>(null)
  const [failure, setFailure] = useState('')
  const [cleared, setCleared] = useState(false)
  async function run(action: Action) {
    setBusy(action)
    setCleared(false)
    setFailure('')
    try {
      setData(await api.post<Result>(`${endpoint}/${action}`, {}))
      if (action === 'delete-local') {
        setCleared(true)
        onChange()
      }
    } catch (e) {
      setFailure((e as Error).message)
      reload()
    } finally {
      setBusy(null)
    }
  }
  const disabled = busy !== null || loading
  return (
    <Stack className="gap-3">
      <Card className="vstack gap-3">
        <Inline>
          <Icon name="dumbbell" size="lg" />
          <h2>{t('probe.title')}</h2>
        </Inline>
        {error && (
          <>
            <Banner tone="bad">{error}</Banner>
            <Button onClick={reload}>{t('common.retry')}</Button>
          </>
        )}
        {failure && <Banner tone="bad">{failure}</Banner>}
        {loading && !data && t('common.loading')}
        {cleared && <Banner tone="ok">{t('probe.cleared')}</Banner>}
        {data && (
          <>
            <p className="m-0">
              {t('probe.plan', { first: data.reps[0], second: data.reps[1], rest: data.rest })}
            </p>
            {data.name && (
              <strong>
                {data.name} · {fmtDate(data.date!)}
              </strong>
            )}
            {data.deleted ? (
              <Banner tone="ok">{t('probe.deleted')}</Banner>
            ) : (
              <>
                {data.remote && (
                  <Stack className="gap-2" aria-live="polite">
                    <Inline>
                      <Icon name={data.verified ? 'check' : 'x'} />
                      {data.verified ? t('probe.readback') : t('probe.unverified')}
                    </Inline>
                    <Inline>
                      <Icon name={data.scheduled ? 'check' : 'x'} />
                      {data.scheduled ? t('probe.scheduled') : t('probe.unscheduled')}
                    </Inline>
                  </Stack>
                )}
                {data.scheduled && !data.actual && <p className="m-0">{t('probe.watch')}</p>}
                {data.waiting && <Banner tone="info">{t('probe.waiting')}</Banner>}
                {data.actual && (
                  <Banner tone={data.matched ? 'ok' : 'warn'}>
                    {data.matched ? t('probe.matched') : t('probe.different')}{' '}
                    {t('probe.received', { reps: data.actual.map((x) => x ?? '?').join(' / ') || '—' })}
                  </Banner>
                )}
                <Inline>
                  {!data.scheduled && !data.actual && (
                    <Button variant="primary" disabled={disabled} onClick={() => run('send')}>
                      <Icon name="send" />
                      {busy === 'send'
                        ? t('common.loading')
                        : data.name
                          ? t('common.retry')
                          : t('probe.send')}
                    </Button>
                  )}
                  <Button
                    variant={data.scheduled ? 'primary' : 'secondary'}
                    disabled={disabled || !data.remote}
                    onClick={() => run('sync')}
                  >
                    <Icon name="refresh" />
                    {busy === 'sync' ? t('common.loading') : t('probe.sync')}
                  </Button>
                </Inline>
              </>
            )}
          </>
        )}
      </Card>
      {data?.name && (
        <Card className="vstack gap-2">
          <h3>{t('probe.cleanup')}</h3>
          <p className="form-hint">{t('probe.cleanupHelp')}</p>
          <Inline>
            {!data.deleted && (
              <Button variant="danger" disabled={disabled} onClick={() => run('delete-garmin')}>
                <Icon name="trash" />
                {busy === 'delete-garmin' ? t('common.loading') : t('probe.deleteGarmin')}
              </Button>
            )}
            <Button
              disabled={disabled || (!!data.remote && !data.deleted)}
              onClick={() => run('delete-local')}
            >
              <Icon name="trash" />
              {busy === 'delete-local' ? t('common.loading') : t('probe.deleteLocal')}
            </Button>
          </Inline>
        </Card>
      )}
    </Stack>
  )
}
