import { useEffect, useRef, type ReactNode } from 'react'
import { t } from '../i18n'
import { Banner, Sheet } from '../ui'
import IconButton from './IconButton'

export type DialogProps = { busy: boolean; failure: string; close: () => void }

export default function FoodDialog({ title, back, busy, failure, close, children }: DialogProps & {
  title: string; back?: () => void; children: ReactNode
}) {
  const heading = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    heading.current?.focus({ preventScroll: true })
    heading.current?.closest('.sheet')?.querySelector('.sheet-body')?.scrollTo(0, 0)
  }, [title])
  return <Sheet title={<span className="food-heading">
    {back && <IconButton icon="chevronLeft" variant="ghost" label={t('common.back')} disabled={busy} onClick={back} />}
    <span ref={heading} tabIndex={-1}>{title}</span>
  </span>} onClose={close}>
    {failure && <Banner tone="bad">{failure}</Banner>}
    <fieldset className="food-fields" disabled={busy}>{children}</fieldset>
  </Sheet>
}
