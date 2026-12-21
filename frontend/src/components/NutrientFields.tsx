import { Help, HelpField } from '../ui'
import { t } from '../i18n'
import { nutrients, type Nutrient, type Values } from '../nutrition'

const labels = {
  calories: t('nutrition.calories'), protein: t('nutrition.protein'), carbs: t('nutrition.carbs'), fat: t('nutrition.fat'),
  fiber: t('nutrition.fiber'), addedSugar: t('nutrition.addedSugar'), saturatedFat: t('nutrition.saturatedFat'), sodium: t('nutrition.sodium'),
}

const hints = {
  calories: t('help.calories'), protein: t('help.protein'), carbs: t('help.carbs'), fat: t('help.fat'),
  fiber: t('help.fiber'), addedSugar: t('help.addedSugar'), saturatedFat: t('help.saturatedFat'), sodium: t('help.sodium'),
}

function nutrientLabel(name: Nutrient) {
  return `${labels[name]} (${name === 'calories' ? 'kcal' : name === 'sodium' ? 'mg' : 'g'})`
}

export function NutrientLabel({ name }: { name: Nutrient }) {
  return <span>{nutrientLabel(name)}<Help label={labels[name]} text={hints[name]} /></span>
}

export function NutrientFields({ values, change, estimates }: { values: Values; change: (v: Values) => void; estimates?: Values }) {
  const fields = nutrients.map(k => <HelpField key={k} label={nutrientLabel(k)} help={hints[k]}>
    <input type="number" inputMode="decimal" min="0" max="10000000" step="any" required={!estimates && k === 'calories'}
      placeholder={String(estimates?.[k] ?? '—')} value={values[k] ?? ''} onChange={e => {
        const next = { ...values }
        if (e.target.value) next[k] = Number(e.target.value)
        else delete next[k]
        change(next)
      }} />
  </HelpField>)
  return <>
    <div className="pair-grid">{fields.slice(0, 4)}</div>
    <details><summary>{t('nutrition.more')}</summary><div className="pair-grid">{fields.slice(4)}</div></details>
  </>
}
