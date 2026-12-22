import { useEffect, useRef, useState } from 'preact/hooks';
import type { OwnerOrder, Money } from './owner-model';
import type { ActRecord } from './owner-act-model';
import type { CustomOrder } from './custom-order-model';
import type { CustomOrderSummary } from './dashboard-model';
import type { Header } from './ledger-types';
import { decimal } from './pay-model';
import { dayLabel, taskName, participants } from './shift-model';
import { readRpc } from './workspace-rpc';
import { workshopDay, type Client } from './workspace-types';

type Item = { mechanic_id?: string; name: string; kopeks: number | null };
type Preview = { values: Record<string, string>; lines: string[]; notices: string[] };
type Choice = { origin: string; label: string; standard?: OwnerOrder; custom?: CustomOrderSummary };
const nameKey = (name: string) => name.trim().toLocaleLowerCase('ru-RU');

function unambiguousRecipients(items: Item[]) {
  // A workbook column identifies a person by name. Do not merge namesakes
  // or split one mechanic across different historical names.
  const namesById = new Map<string, string>();
  const idsByName = new Map<string, string>();
  for (const item of items) {
    const id = item.mechanic_id;
    if (!id) continue; // Legacy expenses have free-form labels only.
    const name = nameKey(item.name);
    if ((namesById.has(id) && namesById.get(id) !== name) ||
        (idsByName.has(name) && idsByName.get(name) !== id)) return false;
    namesById.set(id, name);
    idsByName.set(name, id);
  }
  return true;
}

function customOrderExpenses(order: CustomOrder): Item[] | null {
  const separate = new Set(order.payments.map(line => nameKey(line.name)));
  const expenses: Item[] = [...order.payments];
  for (const work of order.works ?? []) {
    if (!work.payments?.length) return null;
    const assigned = new Set<string>();
    for (const line of work.payments) {
      const id = line.mechanic_id;
      const name = nameKey(line.name);
      if (!id || !name || assigned.has(id) || separate.has(name) ||
          !Number.isSafeInteger(line.kopeks) || line.kopeks < 0) return null;
      assigned.add(id);
      expenses.push(line);
    }
  }
  return expenses;
}

function addAmounts(items: Item[], eligible: Header[], preview: Preview) {
  const amounts = new Map<string, number>();
  const incomplete = new Set<string>();
  for (const item of items) {
    preview.lines.push(`${item.name} · ${item.kopeks == null ? 'сумма не указана' : decimal(item.kopeks) + ' BYN'}`);
    const options = eligible.filter(h => nameKey(h.sourceLabel || h.label) === nameKey(item.name));
    if (item.kopeks == null || options.length !== 1) {
      if (options.length === 1) incomplete.add(options[0].column);
      preview.notices.push(`Проверьте распределение вручную: ${item.name}.`);
    } else {
      const column = options[0].column;
      amounts.set(column, (amounts.get(column) ?? 0) + item.kopeks);
    }
  }
  for (const [column, amount] of amounts) {
    if (!incomplete.has(column)) preview.values[column] = decimal(amount);
  }
}

async function previewOrder(client: Client, choice: Choice, headers: Header[], signal: AbortSignal) {
  const preview: Preview = { values: {}, lines: [], notices: [] };
  const peopleColumns = headers.filter(h => /^[H-R]$/.test(h.column));
  const values = preview.values;
  if (choice.custom) {
    const order = await readRpc<CustomOrder>(client, 'garage_custom_orders', { p_order_id: choice.custom.id }, signal);
    if (order.status !== 'closed') throw new Error();
    const expenses = customOrderExpenses(order);
    if (!expenses || !unambiguousRecipients(expenses)) return null;
    values.A = order.visit_date;
    values.C = order.vehicle;
    if (order.customer_kopeks != null) values.B = decimal(order.customer_kopeks);
    preview.lines.push(order.services, ...(order.works ?? []).map(work => work.name));
    addAmounts(expenses, peopleColumns, preview);
    addAmounts(order.allocations, headers.filter(h => ['F','G'].includes(h.column)), preview);
    // A partial import would inflate the calculated income in column U.
    if (order.works?.length && preview.notices.length) return null;
    return preview;
  }
  const order = choice.standard!;
  const args = { p_order_id: order.id };
  const [act, finance, film, payroll] = await Promise.all([
    readRpc<ActRecord>(client, 'garage_act_get', args, signal).catch(error => {
      if (error?.code !== '55000') throw error;
      preview.notices.push('Реквизиты акта недоступны. Проверьте номер документа перед сохранением.');
      return null;
    }),
    readRpc<Money>(client, 'garage_order_financials', args, signal),
    readRpc<{ amount_kopeks: number | null }>(client, 'garage_order_film', args, signal),
    readRpc<{ applicable: boolean; people?: Item[]; reserve_kopeks?: number | null; additional_kopeks?: number | null }>(client, 'garage_order_payroll', args, signal),
  ]);
  values.C = [order.vehicle, order.vin, order.manager_label].filter(Boolean).join(' ');
  values.A = order.planned_date || (order.closed_at ? workshopDay(order.closed_at) : '');
  if (act?.number) {
    values.W = act.number;
    if (act.customer_name) values.V = act.customer_name;
    if (finance.commercial?.internal_total_kopeks != null) values.B = decimal(finance.commercial.internal_total_kopeks);
  }
  if (film.amount_kopeks != null) values.F = decimal(film.amount_kopeks);
  for (const task of order.tasks.filter(t => t.status === 'completed')) {
    const people = participants(task).filter(p => p.status === 'confirmed').map(p => p.name);
    preview.lines.push([taskName(task), people.join(', ')].filter(Boolean).join(' — '));
  }
  if (payroll.applicable) {
    const people = payroll.people ?? [];
    if (!unambiguousRecipients(people)) return null;
    addAmounts(people, peopleColumns, preview);
    for (const [label, amount] of [['Резерв', payroll.reserve_kopeks], ['Дополнительная сумма', payroll.additional_kopeks]] as const) {
      if (amount) preview.lines.push(`${label} · ${decimal(amount)} BYN`);
    }
  }
  return preview;
}

export function OrderSettlementPrefill({ client, headers, apply }: {
  client: Client; headers: Header[]; apply(values: Record<string, string>, note: string, origin: string): boolean;
}) {
  const [choices, setChoices] = useState<Choice[]>();
  const [selected, setSelected] = useState('');
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [applied, setApplied] = useState(false);
  const request = useRef<AbortController>();
  useEffect(() => () => request.current?.abort(), [client]);
  async function load(choice?: Choice) {
    request.current?.abort();
    const scope = new AbortController();
    request.current = scope;
    setError(''); setBusy(true); setPreview(undefined);
    try {
      if (choice) {
        const result = await previewOrder(client, choice, headers, scope.signal);
        if (scope.signal.aborted) return;
        if (result) setPreview(result);
        else setError('Не удалось однозначно перенести все начисления. Проверьте получателей и суммы вручную.');
      } else {
        const [orders, customs] = await Promise.all([
          readRpc<OwnerOrder[]>(client, 'garage_list_orders', {}, scope.signal),
          readRpc<CustomOrderSummary[]>(client, 'garage_custom_orders', {}, scope.signal),
        ]);
        if (!scope.signal.aborted) setChoices([
          ...orders.filter(o => o.status === 'closed').map(o => ({
            origin: 'standard:' + o.id,
            label: [o.vehicle, o.vin, o.planned_date && 'Запись ' + dayLabel(o.planned_date),
              o.closed_at && 'Закрыт ' + dayLabel(workshopDay(o.closed_at))].filter(Boolean).join(' · '),
            standard: o,
          })),
          ...customs.filter(o => o.status === 'closed').map(o => ({ origin: 'custom:' + o.id, label: [o.visit_date, o.vehicle].join(' · '), custom: o })),
        ]);
      }
    } catch {
      if (!scope.signal.aborted) setError('Не удалось прочитать заказ. Можно повторить загрузку или заполнить строку вручную.');
    } finally {
      if (!scope.signal.aborted) setBusy(false);
    }
  }
  if (applied) return <p role="status">Реквизиты заказа перенесены в форму. Проверьте суммы и способ оплаты.</p>;
  return <details class="ledger-source-detail">
    <summary>Заполнить из закрытого заказа</summary>
    {choices ? choices.length ? <label>Заказ
      <select value={selected} disabled={busy} onChange={e => {
        const id = e.currentTarget.value;
        setSelected(id); setPreview(undefined); setError('');
        const choice = choices.find(item => item.origin === id);
        if (choice) void load(choice);
      }}>
        <option value="">Выберите заказ</option>
        {choices.map(o => <option key={o.origin} value={o.origin}>{o.label}</option>)}
      </select>
    </label> : <p>Закрытых заказов пока нет.</p> : <button type="button" class="button" disabled={busy} onClick={() => void load()}>Показать заказы</button>}
    {busy && <p role="status">Загрузка…</p>}
    {error && <p role="alert">{error} {choices && <button class="button" type="button" onClick={() => void load(choices.find(c => c.origin === selected))}>Повторить</button>}</p>}
    {preview && <>
      <dl class="ledger-values">{Object.entries(preview.values).filter(([,v]) => v !== '').map(([col, value]) =>
        <div key={col}><dt>{headers.find(h => h.column === col)?.label || col}</dt><dd>{value}</dd></div>)}</dl>
      {preview.notices.map((message, i) => <p key={i}>{message}</p>)}
      <button type="button" class="button" onClick={() => {
        if (apply(preview.values, preview.lines.filter(Boolean).join('\n'), selected)) setApplied(true);
      }}>Подставить в запись</button>
    </>}
  </details>;
}
