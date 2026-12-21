import { HelpField } from '../ui'
import { Field, Stack } from '../design'
import { useState, type ReactNode } from 'react'
import { locale, t } from '../i18n'
import { nutrients, servingUnit, type Food, type Ingredient } from '../nutrition'
import IconButton from './IconButton'
import { NutrientLabel } from './NutrientFields'

type Props = {
  food: Food; initial?: Ingredient; submit: string; save: (item: Ingredient) => void
  remove?: () => void; children?: ReactNode
}

const fmt = new Intl.NumberFormat(locale(), { maximumFractionDigits: 2 }).format

export default function PortionForm({ food, initial, submit, save, remove, children }: Props) {
  const units = food.measures?.map(m => ({ ...servingUnit(m.label), grams: m.grams })) ?? []
  const [measure, setMeasure] = useState<number | null>(initial ? initial.measure ?? null : units.length ? 0 : null)
  const unit = measure == null ? null : units[measure]
  const scale = unit ? unit.grams / (100 * unit.count) : food.fdc_id ? .01 : 1
  const [quantity, setQuantity] = useState(() => initial
    ? String(+(initial.quantity / scale).toPrecision(12))
    : String(unit?.count ?? (food.fdc_id ? 100 : 1)))
  const amount = Number(quantity) * scale
  return <form className="food-step" onSubmit={e => { e.preventDefault(); save({ food_id: food.id, quantity: amount, measure }) }}>
    <Stack className="food-content">
      <div className="food-portion">
        <HelpField label={t('nutrition.quantity')} help={t('help.quantity')}>
          <input type="number" inputMode="decimal" required min={.001 / scale} max={10000 / scale} step="any" value={quantity} onChange={e => setQuantity(e.target.value)} />
        </HelpField>
        {units.length ? <Field>{t('nutrition.unit')}
          <select value={measure ?? ''} onChange={e => {
            const index = e.target.value === '' ? null : Number(e.target.value)
            setMeasure(index)
            setQuantity(index == null ? '100' : String(units[index].count))
          }}>
            {units.map((m, index) => <option key={index} value={index}>{m.label} ({+(m.grams / m.count).toFixed(3)} g)</option>)}
            {(measure == null || !units.some(m => /^g(rams?)?$/i.test(m.label) && m.count === m.grams)) &&
              <option value="">{t('nutrition.grams')}</option>}
          </select>
        </Field> : <span className="food-unit">{food.fdc_id ? t('nutrition.grams') : `× ${food.serving}`}</span>}
      </div>
      {!!units.length && <div className="muted">{amount > 0 ? `${+(amount * 100).toFixed(3)} g` : '—'}</div>}
      <div className="food-facts">{nutrients.map(k => <div key={k}>
        <span><NutrientLabel name={k} /></span>
        <b>{food.nutrients[k] == null || amount <= 0 ? '—' : fmt(food.nutrients[k] * amount)}</b>
      </div>)}</div>
      {children}
    </Stack>
    <div className="action-footer">
      {remove && <IconButton text icon="trash" variant="danger" label={t('nutrition.delete')} onClick={remove} />}
      <IconButton text type="submit" variant="primary" icon={initial ? 'check' : 'plus'} label={submit} />
    </div>
  </form>
}
