import { decimal, hundredths, money } from './pay-model';
import type { Staff } from './owner-model';

type Kind = 'work' | 'preparation' | 'heat';
type WorkPay = { mechanic_id: string; name: string; kopeks: number };
export type CustomWork = { id: string; name: string; kind: Kind; wrapping: boolean; payments: WorkPay[] };
type PayDraft = { key: string; mechanic_id: string; name: string; amount: string };
export type WorkDraft = Omit<CustomWork, 'payments'> & { payments: PayDraft[] };

const steps: WorkDraft[] = [
  { id: '00000000-0000-4000-8000-000000000001', name: 'Подготовка', kind: 'preparation', wrapping: false, payments: [] },
  { id: '00000000-0000-4000-8000-000000000002', name: 'Загрев', kind: 'heat', wrapping: false, payments: [] }
];

export function wrappingPresent(rows: WorkDraft[], services: string) {
  return rows.some(row => row.wrapping) || [services, ...rows.map(row => row.name)].join('\n').split('\n').some(line =>
    /(^|[^а-яё])(оклейка|поклейка)([^а-яё]|$)/iu.test(line) &&
    !/(^|[^а-яё])(без|не)\s+(оклейк|поклейк)/iu.test(line));
}

export function ensureWorkSteps(rows: WorkDraft[], services: string): WorkDraft[] {
  if (!wrappingPresent(rows, services)) return rows.filter(row => row.kind === 'work' || row.payments.length > 0);
  // Reuse pinned IDs, retaining pay rows and eliminating duplicates on repeat.
  return [...rows, ...steps.filter(step => !rows.some(row => row.id === step.id))];
}

export function asWorkDraft(works: CustomWork[]): WorkDraft[] {
  return works.map(row => ({ ...row, payments: row.payments.map(p =>
    ({ key: p.mechanic_id, mechanic_id: p.mechanic_id, name: p.name, amount: decimal(p.kopeks) })) }));
}

export function asWorks(rows: WorkDraft[], roster: Staff[]): CustomWork[] | null {
  const works: CustomWork[] = [];
  if (rows.length > 102) return null;
  for (const row of rows) {
    if (!row.name.trim() || (row.kind === "work" && /^(подготовка|загрев)$/iu.test(row.name.trim())) || row.payments.length > 50) return null;
    const payments: WorkPay[] = [];
    for (const pay of row.payments) {
      const kopeks = hundredths(pay.amount);
      const name = pay.name || roster.find(person => person.id === pay.mechanic_id)?.name;
      if (!pay.mechanic_id || !name || kopeks === null || payments.some(p => p.mechanic_id === pay.mechanic_id)) return null;
      payments.push({ mechanic_id: pay.mechanic_id, kopeks, name });
    }
    works.push({ id: row.id, kind: row.kind, wrapping: row.wrapping, name: row.name.trim(), payments });
  }
  return works;
}

export function WorkFields({ rows, change, fixedSteps }: {
  rows: WorkDraft[]; change(rows: WorkDraft[]): void; fixedSteps: boolean;
}) {
  const edit = (id: string, patch: Partial<WorkDraft>) => change(rows.map(row => row.id === id ? { ...row, ...patch } : row));
  return <fieldset class="custom-work-group">
    <legend>Отдельные работы в этом заказе</legend>
    {rows.map((row, i) => <div key={row.id} class="form-grid">
      {row.kind === 'work' ? <>
        <label>Название работы {i + 1}<input required maxLength={240} value={row.name}
          onInput={event => edit(row.id, { name: event.currentTarget.value })} /></label>
        <label class="custom-wrap-choice"><input type="checkbox" checked={row.wrapping}
          onChange={event => edit(row.id, { wrapping: event.currentTarget.checked })} /> Работа по оклейке</label>
      </> : <strong>{row.name} <small>• этап оклейки</small></strong>}
      {(row.kind === 'work' || !fixedSteps) && <button class="button" type="button" aria-label={'Убрать работу ' + (row.name || i + 1)}
        onClick={() => {
          if (!row.payments.length || window.confirm('Убрать работу вместе с указанными начислениями?')) {
            change(rows.filter(line => line.id !== row.id));
          }
        }}>Убрать</button>}
    </div>)}
    <button class="button" type="button" disabled={rows.filter(row => row.kind === 'work').length >= 100}
      onClick={() => change([...rows, { id: crypto.randomUUID(), kind: 'work', name: '', wrapping: false, payments: [] }])}>
      Добавить работу
    </button>
  </fieldset>;
}

export function WorkPayments({ rows, roster, change }: {
  rows: WorkDraft[]; roster: Staff[]; change(rows: WorkDraft[]): void;
}) {
  const apply = (id: string, payments: PayDraft[]) => change(rows.map(row => row.id === id ? { ...row, payments } : row));
  return <fieldset class="custom-work-group">
    <legend>Начисления по работам</legend>
    <p>Выберите тех, кто выполнил работу. Начисление учитывается в остатке. Выплата означает выдачу денег.</p>
    {rows.length === 0 && <p>Добавьте отдельные работы в данных заказа.</p>}
    {rows.map((row, index) => {
      const label = row.name.trim() || 'Работа ' + (index + 1);
      const total = row.payments.reduce<number | null>((sum, pay) => {
        const amount = hundredths(pay.amount);
        return sum === null || amount === null ? null : sum + amount;
      }, 0);
      return <fieldset class="custom-work-group" key={row.id}>
        <legend>{label}</legend>
        {row.payments.map((pay, i) => {
          const edit = (patch: Partial<PayDraft>) => apply(row.id, row.payments.map(p => p.key === pay.key ? { ...p, ...patch } : p));
          const former = pay.mechanic_id && !roster.some(person => person.id === pay.mechanic_id) ? pay : null;
          return <div key={pay.key} class="form-grid">
            <label>Механик {i + 1}<select required value={pay.mechanic_id} onChange={event => {
              const mechanic_id = event.currentTarget.value;
              edit({ mechanic_id, name: roster.find(person => person.id === mechanic_id)?.name ?? '' });
            }}>
              <option value="">Выберите механика</option>
              {former && <option value={former.mechanic_id}>{former.name} (ранее указан)</option>}
              {roster.map(person => <option value={person.id} key={person.id}
                disabled={row.payments.some(p => p.key !== pay.key && p.mechanic_id === person.id)}>{person.name}</option>)}
            </select></label>
            <label>Сумма начисления, BYN<input required inputMode="decimal" value={pay.amount}
              onInput={event => edit({ amount: event.currentTarget.value })} /></label>
            <button type="button" class="button" aria-label={'Убрать начисление ' + (i + 1) + ' · ' + label}
              onClick={() => apply(row.id, row.payments.filter(p => p.key !== pay.key))}>Убрать</button>
          </div>;
        })}
        {row.payments.length > 0 && total !== null && <p>Итого по работе: <strong>{money(total)}</strong></p>}
        <button type="button" class="button" disabled={row.payments.length >= 50 || !roster.some(person =>
          !row.payments.some(pay => pay.mechanic_id === person.id))}
          onClick={() => apply(row.id, [...row.payments, { key: crypto.randomUUID(), mechanic_id: '', name: '', amount: '' }])}>
          Добавить механика
        </button>
      </fieldset>;
    })}
  </fieldset>;
}
