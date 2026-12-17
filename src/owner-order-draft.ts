import { availableWorks, hood, sameWorkOrHoodVariant, workName, type EditorSeed, type Money, type OrderFields } from './owner-model';
import { isWrappingOperation, participants, type Task } from './shift-model';
import { findVehicleChoice, orderVehicleChoices, requiresOkavangoYear } from './vehicle-models';

export interface Choice {
  id?: string;
  work_code: string;
  options: { tint_percent?: number };
  assigned_to: string | null;
  mechanic_ids: string[];
  instructions: string;
}
export interface Draft {
  fields: OrderFields;
  choices: Choice[];
}

export const protectedTask = (t: Task) =>
  ['in_progress', 'blocked', 'completed'].includes(t.status) || Boolean(t.working_mechanic_id);

export function initialDraft({ mode, order, intake }: EditorSeed): Draft {
  const seed =
    order ||
    (mode === 'intake'
      ? { ...(intake?.latest || intake?.original || {}), ...intake?.suggested_order, source: 'manager' }
      : {});
  const fields: OrderFields = {
    vehicle: '',
    vin: '',
    colour: '',
    source: 'owner',
    manager_label: '',
    vehicle_group_code: '',
    planned_date: '',
    due_date: '',
    priority: 'normal',
    instructions: '',
  };
  for (const key of Object.keys(fields) as (keyof OrderFields)[]) {
    const value = (seed as Record<string, unknown>)[key];
    if (typeof value === 'string') fields[key] = value;
  }
  const tasks = order?.tasks || intake?.suggested_tasks || [];
  return {
    fields,
    choices: tasks
      .filter((t) => t.status !== 'cancelled' && t.work_code && !isWrappingOperation(t.work_code))
      .map((t) => ({
        ...(mode === 'edit' ? { id: t.id } : {}),
        work_code: t.work_code!,
        options: t.options || {},
        assigned_to: t.assigned_to || null,
        mechanic_ids: fields.source === 'owner' ? participants(t).map((m) => m.mechanic_id) : [],
        instructions: t.instructions || '',
      })),
  };
}

// The price preview excludes the team. Saving a private order requires it.
export function quoteTasks(choices: Choice[]) {
  return choices.map(({ mechanic_ids: _team, ...task }) => task);
}

const fieldLabel: Record<keyof OrderFields, string> = {
  vehicle: 'Автомобиль',
  vin: 'VIN',
  colour: 'Цвет',
  source: 'Источник заказа',
  manager_label: 'Менеджер',
  vehicle_group_code: 'Группа автомобилей',
  planned_date: 'Плановая дата',
  due_date: 'Срок выполнения',
  priority: 'Приоритет',
  instructions: 'Указания',
};

type ConflictRow = { key: string; title: string; mine: string; latest: string; choose: boolean };
export function mergeOrderDraft(
  original: EditorSeed,
  mine: Draft,
  current: EditorSeed,
  takeMine: Record<string, boolean>,
) {
  const base = initialDraft(original);
  const remote = initialDraft(current);
  const fixed = current.order?.tasks.filter(protectedTask) ?? [];
  const result = structuredClone(remote);
  const changes: ConflictRow[] = [];
  for (const key of Object.keys(fieldLabel) as (keyof OrderFields)[]) {
    const localChanged = mine.fields[key] !== base.fields[key];
    const savedChanged = remote.fields[key] !== base.fields[key];
    const locked = key === 'vehicle_group_code' && fixed.length > 0;
    const choose = Boolean(!locked && localChanged && savedChanged);
    if (mine.fields[key] !== remote.fields[key]) {
      changes.push({
        key,
        title: fieldLabel[key],
        mine: mine.fields[key],
        latest: remote.fields[key],
        choose,
      });
    }
    if (!localChanged || locked || (choose && !takeMine[key])) continue;
    result.fields[key] = mine.fields[key];
  }
  const codes = new Set([...base.choices, ...mine.choices, ...remote.choices].map((c) => c.work_code));
  const describe = (c: Choice | undefined) =>
    c
      ? [workName(c.work_code), c.options.tint_percent ? c.options.tint_percent + '%' : '', c.instructions]
          .filter(Boolean)
          .join(' · ')
      : 'Работа исключена';
  const equal = (a: Choice | undefined, b: Choice | undefined) => JSON.stringify(a) === JSON.stringify(b);
  for (const code of codes) {
    const previous = base.choices.find((c) => c.work_code === code),
      local = mine.choices.find((c) => c.work_code === code),
      latest = remote.choices.find((c) => c.work_code === code);
    const key = 'work-' + code;
    const localChanged = !equal(previous, local);
    const locked = fixed.some(task => sameWorkOrHoodVariant(code, task.work_code));
    const choose = Boolean(!locked && localChanged && !equal(previous, latest));
    if (!equal(latest, local)) {
      changes.push({ key, title: workName(code), mine: describe(local), latest: describe(latest), choose });
    }
    if (!localChanged || locked || (choose && !takeMine[key])) continue;
    result.choices = result.choices.filter((c) => c.work_code !== code);
    if (local && availableWorks(result.fields.vehicle_group_code).includes(code)) {
      const choice = { ...local, id: latest?.id };
      // A stale edit cannot replace the team assigned since the form was opened.
      if (latest?.id) {
        choice.mechanic_ids = latest.mechanic_ids;
        choice.assigned_to = latest.assigned_to;
      }
      result.choices.push(choice);
    }
  }
  return { result, changes };
}

export type SelectedGift = { code: string; added: boolean; needsConfirmation?: boolean };

export function giftAfterConflict(gift: SelectedGift | null, merged: Draft, current: EditorSeed): SelectedGift | null {
  if (!gift || !merged.choices.some(choice => choice.work_code === gift.code)) return null;
  // A concurrent save may have added this work independently. Declining a gift must keep that work.
  const saved = initialDraft(current).choices.some(choice => choice.work_code === gift.code);
  return { code: gift.code, added: gift.added && !saved, needsConfirmation: true };
}

type OrderSave =
  | { error: string; focus?: string }
  | { name: 'garage_save_order_with_gift' | 'garage_save_team_order'; args: Record<string, unknown> };

export function prepareOrderSave(
  base: EditorSeed,
  { fields, choices }: Draft,
  giftCode: string | undefined,
  quote: Money | null,
): OrderSave {
  const recognized = findVehicleChoice(fields.vehicle, orderVehicleChoices);
  // An unchanged vehicle keeps its recorded group, even after a catalogue update.
  const originalVehicle = base.mode === 'edit' && base.order?.vehicle === fields.vehicle
    && base.order?.vehicle_group_code === fields.vehicle_group_code;
  if (!originalVehicle && !recognized && requiresOkavangoYear(fields.vehicle)) {
    return { error: 'Укажите год OKAVANGO из актуального прайса. Для этого года ценовая группа ещё не выбрана.' };
  }
  if (!originalVehicle && recognized && recognized.group !== fields.vehicle_group_code) {
    return { error: 'Для выбранной модели укажите соответствующую группу прайса или выберите модель из списка.' };
  }
  if (!fields.vehicle.trim()) return { error: 'Укажите автомобиль.', focus: 'new-vehicle' };
  if (!choices.length) return { error: 'Выберите хотя бы одну доступную работу.', focus: 'work-legend' };

  // An unrelated edit can add a work while this draft is changing the vehicle group.
  const available = availableWorks(fields.vehicle_group_code);
  const unavailable = choices.find(choice => !available.includes(choice.work_code));
  if (unavailable) {
    return { error: 'Работа «' + workName(unavailable.work_code) + '» недоступна для выбранной группы. Измените группу или снимите работу.',
      focus: 'new-work-' + unavailable.work_code };
  }
  if (choices.filter(choice => hood.has(choice.work_code)).length > 1) {
    return { error: 'Оставьте один вариант оклейки капота.', focus: 'work-legend' };
  }

  const needsTeam = fields.source === 'owner';
  const missing = needsTeam && choices.find(choice => !choice.mechanic_ids.length);
  if (missing) {
    return { error: 'Назначьте механика для работы «' + workName(missing.work_code) + '».', focus: 'team-' + missing.work_code };
  }
  const gift = giftCode === undefined ? undefined : choices.find(choice => choice.work_code === giftCode);
  const giftVersion = gift?.id ? quote?.items?.find(item => item.task_id === gift.id)?.private_version : 0;
  if (giftVersion == null) {
    return { error: 'Дождитесь актуального расчёта цены подарка и повторите сохранение.' };
  }
  return {
    name: gift ? 'garage_save_order_with_gift' : 'garage_save_team_order',
    args: {
      ...(gift ? { p_gift_expected_version: giftVersion } : {}),
      p_mode: base.mode,
      p_id: base.order?.id || base.intake?.id || null,
      p_expected_version: base.order?.version || base.intake?.version || null,
      p_order: {
        ...fields,
        vehicle: !originalVehicle && recognized ? recognized.label : fields.vehicle,
        planned_date: fields.planned_date || null,
        due_date: fields.due_date || null,
        manager_label: needsTeam ? '' : fields.manager_label,
      },
      p_tasks: needsTeam ? choices : choices.map(choice => ({ ...choice, assigned_to: null, mechanic_ids: [] })),
    },
  };
}
