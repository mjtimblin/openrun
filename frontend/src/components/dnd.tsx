import { locale, t } from '../i18n'
import type { DragState } from './useWorkoutDrag'

export function DragGhost({ drag }: { drag: DragState }) {
  if (!drag) return null
  return (
    <div className="drag-ghost" style={{ left: drag.x, top: drag.y }} aria-hidden>
      <b>{drag.w.title}</b>
      <span>{drag.over ? `→ ${new Date(drag.over + 'T12:00').toLocaleDateString(locale(), { weekday: 'short', day: 'numeric' })}` : t('plan.move.dropDay')}</span>
    </div>
  )
}
