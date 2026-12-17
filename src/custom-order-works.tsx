import { hundredths, money } from './pay-model';
import type { Staff } from './owner-model';
import type { WorkDraft, PayDraft } from './custom-order-model';

export function WorkFields({ rows, change, fixedSteps }: {
  rows: WorkDraft[]; change(rows: WorkDraft[]): void; fixedSteps: boolean;
}) {
  const edit = (id: string, patch: Partial<WorkDraft>) => change(rows.map(row => row.id === id ? { ...row, ...patch } : row));
  let number = 0;
  return <fieldset class="custom-work-group custom-work-fields">
    <legend>Работы и цены</legend>
    {rows.map(row => {
      if (row.kind === 'work') number++;
      return <div key={row.id} class="custom-work-line">
        {row.kind === 'work' ? <>
          <label>Название работы<input aria-label={'Название работы ' + number} required maxLength={240} value={row.name}
            onInput={event => edit(row.id, { name: event.currentTarget.value })} /></label>
          <label>Цена, BYN<input class="custom-work-price" aria-label={'Цена, BYN · Работа ' + number} inputMode="decimal"
            value={row.price} onInput={event => edit(row.id, { price: event.currentTarget.value })} /></label>
          <label class="custom-wrap-choice"><input type="checkbox" checked={row.wrapping}
            onChange={event => edit(row.id, { wrapping: event.currentTarget.checked })} /> Работа по оклейке</label>
        </> : <div class="custom-work-stage"><strong>{row.name}</strong> <small>Этап оклейки</small></div>}
        {(row.kind === 'work' || !fixedSteps) && <button class="button" type="button"
          aria-label={'Убрать работу ' + (row.name || number)} onClick={() => {
            if (!row.payments.length || window.confirm('Убрать работу вместе с указанными начислениями?')) {
              change(rows.filter(line => line.id !== row.id));
            }
          }}>Убрать</button>}
      </div>;
    })}
    <button class="button" type="button" disabled={rows.filter(row => row.kind === 'work').length >= 100}
      onClick={() => change([...rows, { id: crypto.randomUUID(), kind: 'work', name: '', wrapping: false, price: '', payments: [] }])}>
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
