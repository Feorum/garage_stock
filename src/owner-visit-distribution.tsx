import { useEffect, useRef, useState } from 'preact/hooks';
import { decimal, hundredths, money } from './pay-model';
import { errorText, type OwnerOrder } from './owner-model';
import { participants, primaryTasks, taskName } from './shift-model';
import { readRpc } from './workspace-rpc';
import type { Client } from './workspace-types';

type SavedAmount = { task_id: string; mechanic_id: string; kopeks: number };
type NamedAmount = { task_id: string | null; kind: 'contractor' | 'cost'; name: string; kopeks: number };
type Distribution = { amounts: SavedAmount[]; named: NamedAmount[]; archived_named?: NamedAmount[] };
type NamedInput = Omit<NamedAmount, 'kopeks'> & { id: string; value: string };

function amountKey(task: string, mechanic: string) { return `${task}/${mechanic}`; }
function namedInputs(named: NamedAmount[]): NamedInput[] {
  return named.map(({ kopeks, ...row }) => ({ ...row, value: decimal(kopeks), id: crypto.randomUUID() }));
}

export function OwnerVisitDistribution({ client, order, base, refresh }: {
  client: Client; order: OwnerOrder; base: number | null; refresh(): Promise<void>;
}) {
  const [values, setValues] = useState<Record<string, string>>();
  const [named, setNamed] = useState<NamedInput[]>([]);
  const [archived, setArchived] = useState<NamedAmount[]>([]);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [retry, setRetry] = useState(0);
  const [savedVersion, setSavedVersion] = useState(order.version);
  const [booked, setBooked] = useState<{ mechanics: number | null; contractors: number; costs: number }>();
  const receipt = useRef<{ key: string; id: string }>();
  const tasks = primaryTasks(order.tasks).filter(item => item.status === 'completed');
  const editable = order.status === 'published';

  useEffect(() => {
    let active = true;
    setValues(undefined);
    const args = { p_order_id: order.id };
    Promise.all([readRpc<Distribution>(client, 'garage_owner_visit_distribution', args),
      readRpc<{ total_kopeks?: number | null }>(client, 'garage_order_payroll', args)]).then(([value, payroll]) => {
      if (!active) return;
      setValues(Object.fromEntries(value.amounts.map(row => [amountKey(row.task_id, row.mechanic_id), decimal(row.kopeks)])));
      setNamed(namedInputs(value.named));
      setArchived(value.archived_named ?? []);
      setSavedVersion(order.version);
      setBooked({ mechanics: payroll.total_kopeks ?? null,
        contractors: value.named.filter(row => row.kind === 'contractor').reduce((sum, row) => sum + row.kopeks, 0),
        costs: value.named.filter(row => row.kind === 'cost').reduce((sum, row) => sum + row.kopeks, 0) });
    }).catch(reason => { if (active) setMessage(errorText(reason)); });
    return () => { active = false; };
  }, [client, order.id, order.version, retry]);

  function changeNamed(id: string, partial: Partial<NamedInput>) {
    setNamed(rows => rows.map(row => row.id === id ? { ...row, ...partial } : row));
  }

  async function save() {
    if (!values || pending) return;
    const amounts = tasks.flatMap(task => participants(task).filter(person => person.status === 'confirmed').flatMap(person => {
      const value = values[amountKey(task.id, person.mechanic_id)]?.trim();
      return value ? [{ task_id: task.id, mechanic_id: person.mechanic_id, kopeks: hundredths(value) }] : [];
    }));
    const namedAmounts = named.map(row => ({ kind: row.kind, name: row.name.trim(),
      task_id: row.kind === 'contractor' ? row.task_id : null, kopeks: hundredths(row.value) }));
    if (amounts.some(row => row.kopeks === null) || namedAmounts.some(row => !row.name || row.kopeks === null || (row.kind === 'contractor' && !row.task_id))) {
      setMessage('Проверьте суммы, названия и работы исполнителей.');
      return;
    }
    const key = JSON.stringify([savedVersion, amounts, namedAmounts]);
    if (receipt.current?.key !== key) receipt.current = { key, id: crypto.randomUUID() };
    setPending(true);
    setMessage('');
    try {
      await readRpc(client, 'garage_save_owner_visit_distribution', { p_order_id: order.id, p_version: savedVersion,
        p_amounts: amounts, p_named: namedAmounts, p_request_id: receipt.current.id });
      await refresh();
      setMessage('Распределение сохранено.');
    } catch (reason) { setMessage(errorText(reason)); }
    finally { setPending(false); }
  }

  return <section class="owner-visit-box" aria-label="Распределение по работам">
    <h3>Распределение по работам</h3>
    {values && booked && <dl class="visit-value-list">
      <div><dt>Начислено механикам</dt><dd>{booked.mechanics == null ? 'Не определено' : money(booked.mechanics)}</dd></div>
      <div><dt>Начислено подрядчикам</dt><dd>{money(booked.contractors)}</dd></div>
      <div><dt>Указанные расходы</dt><dd>{money(booked.costs)}</dd></div>
      <div><dt>Остаток мастерской</dt><dd>{base == null || booked.mechanics == null ? 'Не определён'
        : money(base - booked.mechanics - booked.contractors - booked.costs)}</dd></div>
    </dl>}
    {!values && (message ? <button class="button" type="button" onClick={() => setRetry(value => value + 1)}>Повторить загрузку</button>
      : <p role="status">Загружаем распределение…</p>)}
    {values && <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <fieldset disabled={pending || !editable}>
        {tasks.map(task => <details class="owner-create-details" key={task.id}>
          <summary>{taskName(task)}</summary>
          {participants(task).filter(person => person.status === 'confirmed').map(person => {
            const key = amountKey(task.id, person.mechanic_id);
            return <label key={key} class="order-field">{person.name} · начисление, BYN
              <input inputMode="decimal" placeholder="По ставке" value={values[key] ?? ''}
                onInput={event => { const value = event.currentTarget.value; setValues(current => ({ ...current, [key]: value })); }} />
            </label>;
          })}
        </details>)}
        {named.map(row => <div class="owner-create-grid" key={row.id}>
          <label>{row.kind === 'contractor' ? 'Подрядчик' : 'Расход'}<input maxLength={200} required value={row.name}
            onInput={event => changeNamed(row.id, { name: event.currentTarget.value })} /></label>
          <label>Сумма, BYN<input inputMode="decimal" required value={row.value}
            onInput={event => changeNamed(row.id, { value: event.currentTarget.value })} /></label>
          {row.kind === 'contractor' && <label>Работа<select required value={row.task_id ?? ''}
            onChange={event => changeNamed(row.id, { task_id: event.currentTarget.value })}>
            <option value="">Выберите работу</option>
            {tasks.map(task => <option key={task.id} value={task.id}>{taskName(task)}</option>)}
          </select></label>}
          {editable && <button class="button" type="button" onClick={() => setNamed(current => current.filter(item => item.id !== row.id))}>Убрать</button>}
        </div>)}
        {named.length > 0 && named.every(row => hundredths(row.value) !== null) && <p>
          Подрядчики и расходы · {money(named.reduce((sum, row) => sum + (hundredths(row.value) ?? 0), 0))}
        </p>}
        {editable && <div class="button-row">
          <button type="button" class="button" disabled={!tasks.length} onClick={() => setNamed(current => [...current,
            { id: crypto.randomUUID(), kind: 'contractor', name: '', task_id: null, value: '' }])}>Добавить подрядчика</button>
          <button type="button" class="button" onClick={() => setNamed(current => [...current,
            { id: crypto.randomUUID(), kind: 'cost', name: '', task_id: null, value: '' }])}>Добавить расход</button>
          <button type="submit" class="button button-primary">Сохранить распределение</button>
        </div>}
      </fieldset>
    </form>}
    {message && <p role="status">{message}</p>}
    {values && archived.length > 0 && <details class="owner-create-details">
      <summary>Начисления по работам без подтверждения</summary>
      <ul>{archived.map((row, i) => <li key={i}>{row.name} · {money(row.kopeks)}</li>)}</ul>
    </details>}
  </section>;
}
