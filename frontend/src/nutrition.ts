export const nutrients = ['calories', 'protein', 'carbs', 'fat', 'fiber', 'addedSugar', 'saturatedFat', 'sodium'] as const
export type Nutrient = typeof nutrients[number]
export type Values = Partial<Record<Nutrient, number>>
export const meals = ['breakfast', 'lunch', 'dinner', 'snacks'] as const
export type Meal = typeof meals[number]
export type Result = { name: string; serving: string; nutrients: Values; fdc_id?: number; measures?: { label: string; grams: number }[] | null }
export type Food = Result & { id: number; favorite: boolean; ingredients: Ingredient[]; portions: number; fixed?: boolean }
export type Ingredient = { food_id: number; quantity: number; measure?: number | null }
export type Entry = Ingredient & { id: number; meal: Meal }
export type Profile = {
  age: number | null; weight: number | null; height: number | null; sex: 'male' | 'female' | null
  activity: 'low' | 'light' | 'moderate' | 'high'; goal: 'lose' | 'maintain' | 'gain'; overrides: Values
}
export type Snapshot = { id: number; meal: Meal; nutrients: Values }
export type Diary = { day: string; foods: Food[]; recent: number[]; entries: Entry[]; snapshots: Snapshot[]; profile: Profile }

// Keep the USDA serving intact for storage, but let people enter cups, slices, etc. directly.
export function servingUnit(label: string) {
  const fractions: Record<string, string> = { '¼': '1/4', '½': '1/2', '¾': '3/4', '⅓': '1/3', '⅔': '2/3', '⅛': '1/8' }
  const text = label.replace(/[¼½¾⅓⅔⅛]/g, c => ` ${fractions[c]}`).trim()
  const match = text.match(/^(?:(\d+)\s+)?(\d+(?:\.\d+)?)(?:\/(\d+))?\s+([a-zA-Z].*)$/)
  if (match) {
    const count = Number(match[1] ?? 0) + Number(match[2]) / Number(match[3] ?? 1)
    if (count > 0 && Number.isFinite(count)) return { count, label: match[4] }
  }
  return { count: 1, label }
}

export function servingSummary(food: Result) {
  const first = food.measures?.[0]
  const kcal = Math.round((food.nutrients.calories ?? 0) * (first?.grams ?? 100) / 100)
  return `${kcal} kcal · ${first?.label ?? food.serving}`
}

export function portion(food: Food, item: Ingredient) {
  if (!food.fdc_id) return `${item.quantity} × ${food.serving}`
  const measure = item.measure == null ? null : food.measures?.[item.measure]
  const grams = item.quantity * 100
  if (!measure) return `${+grams.toFixed(3)} g`
  const unit = servingUnit(measure.label)
  return `${+(grams * unit.count / measure.grams).toFixed(3)} ${unit.label}`
}

export function suggestions({ age, weight, height, sex, activity, goal, overrides }: Profile): Values {
  if (!age || age < 18 || !weight || !height || !sex) return {}
  const resting = 10 * weight + 6.25 * height - 5 * age + (sex === 'male' ? 5 : -161)
  const factor = { low: 1.2, light: 1.375, moderate: 1.55, high: 1.725 }[activity]
  const calories = Math.round(Math.max(resting, resting * factor + { lose: -250, maintain: 0, gain: 250 }[goal]))
  if (calories <= 0) return {}
  const energy = overrides.calories ?? calories
  // 20/50/30 energy split; 14 g fiber per 1000 kcal, 10% ceilings for sugar and saturated fat.
  return { calories, protein: Math.round(energy / 20), carbs: Math.round(energy / 8), fat: Math.round(energy / 30),
    fiber: Math.round(energy * .014), addedSugar: Math.floor(energy / 40), saturatedFat: Math.floor(energy / 90), sodium: 2300 }
}

export function total(entries: Ingredient[], foods: Map<number, Food>, key: Nutrient, snapshots: Snapshot[] = []) {
  const logged = snapshots.reduce((sum, e) => sum + (e.nutrients[key] ?? 0), 0)
  return entries.reduce((sum, e) => sum + (foods.get(e.food_id)?.nutrients[key] ?? 0) * e.quantity, logged)
}
