export const alfortColumns = [
  ['A', 'date', 'Плановая дата'],
  ['B', 'day', 'День'],
  ['C', 'manager_label', 'Менеджер'],
  ['D', 'vehicle', 'Автомобиль'],
  ['E', 'vin', 'VIN'],
  ['F', 'colour', 'Цвет'],
  ['G', 'wrapping', 'Оклейка'],
  ['H', 'tint', 'Тонировка'],
  ['I', 'completion', 'Готовность в таблице'],
  ['J', 'location', 'Место'],
  ['K', 'handover', 'Дата выдачи авто / примечание'],
  ['L', 'notes', 'Примечание'],
] as const;

type AlfortKey = typeof alfortColumns[number][1];
export type AlfortSource = { profile: 'alfort_v1' } & Partial<Record<AlfortKey, string | boolean | null>>;

export function isAlfortSource(value: unknown): value is AlfortSource {
  return !!value && typeof value === 'object' && 'profile' in value && value.profile === 'alfort_v1';
}

export function sourceText(value: AlfortSource[AlfortKey]) {
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return typeof value === 'string' && value.trim() ? value : '';
}

export function matchingAlfortFields(source?: AlfortSource) {
  return source ? alfortColumns.map(([, key]) => sourceText(source[key])) : [];
}

export function alfortCompletion(value: AlfortSource['completion']) {
  const raw = sourceText(value);
  switch (raw.trim().toUpperCase()) {
    case 'TRUE': return 'Отмечено (TRUE)';
    case 'FALSE': return 'Не отмечено (FALSE)';
    default: return raw;
  }
}
